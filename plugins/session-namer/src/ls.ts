import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { BRIDGE_FILE, BRIDGE_HINT_FILE, logLine } from "./types.ts";

export interface LsCredentials {
  address: string;
  token: string;
  source: "env" | "bridge";
  checkedAt?: number;
}

export interface ConversationAnnotations {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  tags?: string[];
  conversationGroupId?: string;
  [k: string]: unknown;
}

export interface Conversation {
  id: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    environmentId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: ConversationAnnotations;
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

const ROUTES = [
  "product.v1.ConversationService",
  "jetski.product.v1.ConversationService",
  "ConversationService",
];

const BRIDGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const BRIDGE_REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;
const cachedRouteByOrigin = new Map<string, string>();

function normalizeBaseUrl(rawAddress: string): string | null {
  const trimmed = rawAddress.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const u = new URL(withScheme);
    const isLoopback =
      u.hostname === "127.0.0.1" ||
      u.hostname === "localhost" ||
      u.hostname === "::1" ||
      u.hostname === "[::1]";
    if (u.protocol !== "https:" && !isLoopback) return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function atomicWritePrivateJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore
  }
  renameSync(tmp, path);
}

export function saveBridgeFromEnv(force = false): boolean {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!address || !token) return false;
  if (!normalizeBaseUrl(address)) return false;

  if (!force) {
    const existing = readBridge();
    if (
      existing &&
      existing.address === address &&
      existing.token === token &&
      typeof existing.checkedAt === "number" &&
      Date.now() - existing.checkedAt < BRIDGE_REFRESH_MIN_INTERVAL_MS
    ) {
      return true;
    }
  }

  atomicWritePrivateJson(BRIDGE_FILE, {
    address,
    token,
    checkedAt: Date.now(),
  });
  return true;
}

export function readBridge(): LsCredentials | null {
  try {
    if (!existsSync(BRIDGE_FILE)) return null;
    const st = lstatSync(BRIDGE_FILE);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const raw = JSON.parse(readFileSync(BRIDGE_FILE, "utf8"));
    if (typeof raw?.address !== "string" || typeof raw?.token !== "string") return null;
    if (typeof raw?.checkedAt === "number" && Date.now() - raw.checkedAt > BRIDGE_MAX_AGE_MS) {
      return null;
    }
    return {
      address: raw.address,
      token: raw.token,
      source: "bridge",
      checkedAt: raw.checkedAt,
    };
  } catch {
    return null;
  }
}

export function evictBridgeIfMatches(creds: LsCredentials): void {
  if (creds.source !== "bridge") return;
  try {
    const cur = readBridge();
    if (
      cur &&
      cur.address === creds.address &&
      cur.token === creds.token &&
      cur.checkedAt === creds.checkedAt
    ) {
      unlinkSync(BRIDGE_FILE);
      // Clear hint cooldowns on confirmed LS restart so the very next turn can self-heal immediately
      try {
        unlinkSync(BRIDGE_HINT_FILE);
      } catch {
        // ignore
      }
      logLine("WARN", "Evicted stale ls_bridge.json");
    }
  } catch {
    // ignore
  }
}

export function resolveCredentials(): LsCredentials | null {
  const envAddr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const envToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (envAddr && envToken && normalizeBaseUrl(envAddr)) {
    return { address: envAddr, token: envToken, source: "env" };
  }
  return readBridge();
}

export function shouldEmitBridgeHint(conversationId: string): boolean {
  try {
    const now = Date.now();
    let data: { lastGlobal?: number; byConv?: Record<string, number> } = {};
    if (existsSync(BRIDGE_HINT_FILE)) {
      data = JSON.parse(readFileSync(BRIDGE_HINT_FILE, "utf8"));
    }
    if (data.lastGlobal && now - data.lastGlobal < 15_000) return false;
    if (data.byConv?.[conversationId] && now - data.byConv[conversationId] < 60_000) {
      return false;
    }
    const byConv = { ...(data.byConv ?? {}), [conversationId]: now };
    for (const [k, v] of Object.entries(byConv)) {
      if (now - v > 60 * 60_000) delete byConv[k];
    }
    atomicWritePrivateJson(BRIDGE_HINT_FILE, { lastGlobal: now, byConv });
    return true;
  } catch {
    return false;
  }
}

export class LsError extends Error {
  constructor(
    public code:
      | "NO_CREDS"
      | "AUTH_FAILED"
      | "SANDBOX_BLOCKED"
      | "UNREACHABLE"
      | "HTTP_ERROR"
      | "ROUTE_MISS"
      | "WRITE_UNVERIFIED",
    message: string
  ) {
    super(message);
  }
}

export async function rpc<T>(
  method: string,
  body: Record<string, unknown>,
  credsInput?: LsCredentials | null,
  timeoutMs = 3000
): Promise<T> {
  const creds = credsInput ?? resolveCredentials();
  if (!creds) throw new LsError("NO_CREDS", "No LS credentials in env or ls_bridge.json");
  const origin = normalizeBaseUrl(creds.address);
  if (!origin) throw new LsError("UNREACHABLE", `Invalid LS address: ${creds.address}`);

  const preferred = cachedRouteByOrigin.get(origin);
  const routesToTry = preferred ? [preferred, ...ROUTES.filter((r) => r !== preferred)] : ROUTES;

  let lastErr: unknown;
  let allRefused = true;

  for (const route of routesToTry) {
    const url = `${origin}/${route}/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": creds.token,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
      allRefused = false;
      const contentType = res.headers.get("content-type") ?? "";
      if (res.status === 401 || res.status === 403) {
        const text = await res.text().catch(() => "");
        // Do NOT evict a valid ls_bridge.json when a sandboxed shell proxy blocks localhost HTTP
        if (res.status === 403 && /not allowed for HTTP|sandbox/i.test(text)) {
          throw new LsError("SANDBOX_BLOCKED", `Sandbox blocked ${method}: ${text.slice(0, 160)}`);
        }
        evictBridgeIfMatches(creds);
        throw new LsError("AUTH_FAILED", `LS HTTP ${res.status} on ${method}`);
      }
      if (res.status === 404 || res.status === 501 || contentType.includes("text/html")) {
        lastErr = new LsError("ROUTE_MISS", `Route ${route} returned ${res.status} (${contentType})`);
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new LsError("HTTP_ERROR", `LS HTTP ${res.status} on ${method}: ${text.slice(0, 200)}`);
      }
      const json = (await res.json()) as T;
      cachedRouteByOrigin.set(origin, route);
      return json;
    } catch (err: any) {
      if (err instanceof LsError) {
        if (err.code === "ROUTE_MISS") {
          lastErr = err;
          continue;
        }
        // Rethrow AUTH_FAILED, SANDBOX_BLOCKED, and real 400/500 HTTP_ERRORs without retrying across routes
        throw err;
      }
      const code = err?.cause?.code ?? err?.code;
      if (code !== "ECONNREFUSED") allRefused = false;
      lastErr = err;
      break;
    } finally {
      clearTimeout(timer);
    }
  }

  if (allRefused) {
    evictBridgeIfMatches(creds);
    throw new LsError("UNREACHABLE", `LS ECONNREFUSED at ${origin}`);
  }
  throw lastErr instanceof Error ? lastErr : new LsError("UNREACHABLE", String(lastErr));
}

export async function probeBridge(timeoutMs = 750): Promise<{ ok: boolean; reason?: string }> {
  const creds = resolveCredentials();
  if (!creds) return { ok: false, reason: "missing_bridge" };
  try {
    await rpc("ListConversations", { pageSize: 1 }, creds, timeoutMs);
    return { ok: true };
  } catch (err: any) {
    return { ok: false, reason: err?.code ?? err?.message ?? "unreachable" };
  }
}

export async function listConversations(
  opts: { pageSize?: number; includeArchived?: boolean; parentConversationId?: string } = {},
  creds?: LsCredentials | null
): Promise<Conversation[]> {
  const all: Conversation[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page++) {
    const body: Record<string, unknown> = {
      pageSize: opts.pageSize ?? 100,
      includeArchived: opts.includeArchived ?? false,
    };
    if (opts.parentConversationId !== undefined) {
      body.parentConversationId = opts.parentConversationId;
    }
    if (pageToken) body.pageToken = pageToken;
    const res = await rpc<{ conversations?: Conversation[]; nextPageToken?: string }>(
      "ListConversations",
      body,
      creds,
      5000
    );
    if (Array.isArray(res.conversations)) all.push(...res.conversations);
    if (!res.nextPageToken) break;
    pageToken = res.nextPageToken;
  }
  return all;
}

export async function getConversation(
  conversationId: string,
  creds?: LsCredentials | null,
  timeoutMs = 3000
): Promise<Conversation> {
  const res = await rpc<any>("GetConversation", { conversationId }, creds, timeoutMs);
  return (res?.conversation ?? res) as Conversation;
}

export async function updateConversationTitle(
  conversationId: string,
  newTitle: string,
  creds?: LsCredentials | null
): Promise<{ conversation: Conversation; unchanged: boolean }> {
  const before = await getConversation(conversationId, creds);
  const currentTitle = before.annotations?.title ?? "";
  if (currentTitle === newTitle) {
    return { conversation: before, unchanged: true };
  }
  const mergedAnnotations: ConversationAnnotations = {
    ...(before.annotations ?? {}),
    title: newTitle,
  };
  const updatedRaw = await rpc<any>(
    "UpdateConversation",
    { conversationId, annotations: mergedAnnotations },
    creds,
    4000
  );
  let after = (updatedRaw?.conversation ?? updatedRaw) as Conversation;
  if ((after?.annotations?.title ?? "") !== newTitle) {
    after = await getConversation(conversationId, creds);
  }
  if ((after?.annotations?.title ?? "") !== newTitle) {
    throw new LsError(
      "WRITE_UNVERIFIED",
      `Expected title "${newTitle}", observed "${after?.annotations?.title ?? ""}"`
    );
  }
  return { conversation: after, unchanged: false };
}

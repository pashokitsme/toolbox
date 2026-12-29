import {
  accessSync,
  appendFileSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type SessionStatus = "Running" | "Ask" | "Review" | "Done";
export const VALID_STATUSES: readonly SessionStatus[] = ["Running", "Ask", "Review", "Done"];

export interface NamerConfig {
  enabled: boolean;
  model: string;
  language: string;
  agyBin: string;
  bunBin: string;
  shorthandsPath: string;
  heliumTimeoutMs: number;
  finalizeTurn: number;
  slidingWindowUserMsgs: number;
  statusEmoji: Record<SessionStatus, string>;
}

export interface ShorthandEntry {
  shorthand: string;
  matches: string;
}

export const HOME = homedir();
export const NAMER_DIR =
  process.env.SESSION_NAMER_DATA_DIR?.trim() || join(HOME, ".gemini", "session-namer");
export const STATE_DIR = join(NAMER_DIR, "state");
export const LOG_DIR = join(NAMER_DIR, "logs");
export const LOG_FILE = join(LOG_DIR, "namer.log");
export const BRIDGE_FILE = join(NAMER_DIR, "ls_bridge.json");
export const BRIDGE_HINT_FILE = join(NAMER_DIR, "bridge_hint.json");
export const CONFIG_FILE = join(NAMER_DIR, "config.json");
export const DEFAULT_BRAIN_DIR =
  process.env.ANTIGRAVITY_BRAIN_DIR?.trim() || join(HOME, ".gemini", "antigravity", "brain");
export const PROJECTS_DIR = join(HOME, ".gemini", "config", "projects");

export const DEFAULT_STATUS_EMOJI: Record<SessionStatus, string> = {
  Running: "\u{F006A}", // nf-md-autorenew (U+F006A)
  Ask: "\u{F02D6}",     // nf-md-help (U+F02D6)
  Review: "\u{F1238}",  // nf-md-exclamation_thick (U+F1238)
  Done: "\u{F42E}",     // nf-oct-check (U+F42E)
};

export function normalizeStatus(raw?: string): SessionStatus {
  if (raw === "Needs Check" || raw === "Check") return "Review";
  if (raw === "Waits") return "Ask";
  if (raw === "Running" || raw === "Ask" || raw === "Review" || raw === "Done") {
    return raw;
  }
  return "Done";
}

export function parseStrictStatus(raw?: string): SessionStatus | null {
  if (raw === "Running" || raw === "Ask" || raw === "Review" || raw === "Done") {
    return raw;
  }
  return null;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBinary(name: string, candidates: string[]): string {
  for (const c of candidates) {
    if (c && isExecutable(c)) return c;
  }
  const fromPath = Bun.which(name);
  if (fromPath) return fromPath;
  return name;
}

export function defaultBunBin(): string {
  if (process.execPath && isExecutable(process.execPath)) return process.execPath;
  return resolveBinary("bun", [
    join(HOME, ".bun", "bin", "bun"),
    join(HOME, ".local", "bin", "bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
  ]);
}

export function defaultAgyBin(): string {
  return resolveBinary("agy", [
    join(HOME, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ]);
}

export function resolveProjectHints(projectId?: string): string[] {
  if (!projectId || projectId === "outside-of-project" || projectId === "default-cli-project") {
    return [];
  }
  try {
    const safe = projectId.replace(/[^a-zA-Z0-9._-]/g, "");
    const p = join(PROJECTS_DIR, `${safe}.json`);
    if (!existsSync(p)) return [];
    const data = JSON.parse(readFileSync(p, "utf8"));
    const out: string[] = [];
    if (typeof data?.name === "string" && data.name.trim()) {
      out.push(`Project: ${data.name.trim()}`);
    }
    const resources = data?.projectResources?.resources;
    if (Array.isArray(resources)) {
      for (const r of resources) {
        const uri = r?.gitFolder?.folderUri ?? r?.folder?.folderUri ?? r?.localFolder?.folderUri;
        if (typeof uri === "string" && uri.trim()) {
          let decoded = uri.replace(/^file:\/\//, "");
          try {
            decoded = decodeURIComponent(decoded);
          } catch {
            // keep raw on malformed percent sequence
          }
          out.push(decoded);
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function loadConfig(): NamerConfig {
  const defaults: NamerConfig = {
    enabled: true,
    model: "gemini-helium-low",
    language: "ru",
    agyBin: defaultAgyBin(),
    bunBin: defaultBunBin(),
    shorthandsPath: join(HOME, ".gemini", "project-shorthands.json"),
    heliumTimeoutMs: 30_000,
    finalizeTurn: 2,
    slidingWindowUserMsgs: 4,
    statusEmoji: { ...DEFAULT_STATUS_EMOJI },
  };
  try {
    if (existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
      return {
        ...defaults,
        ...parsed,
        agyBin:
          typeof parsed?.agyBin === "string" && isExecutable(parsed.agyBin)
            ? parsed.agyBin
            : defaults.agyBin,
        bunBin:
          typeof parsed?.bunBin === "string" && isExecutable(parsed.bunBin)
            ? parsed.bunBin
            : defaults.bunBin,
        shorthandsPath:
          typeof parsed?.shorthandsPath === "string" && parsed.shorthandsPath.trim()
            ? parsed.shorthandsPath.replace(/^~\//, `${HOME}/`)
            : defaults.shorthandsPath,
        statusEmoji: { ...DEFAULT_STATUS_EMOJI, ...(parsed?.statusEmoji ?? {}) },
      };
    }
  } catch {
    // ignore malformed config
  }
  return defaults;
}

export function loadShorthands(path: string): ShorthandEntry[] {
  try {
    if (!existsSync(path)) return [];
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(raw?.shorthands)) return raw.shorthands;
  } catch {
    // ignore
  }
  return [];
}

export function splitSummaryParts(summary: string): { goal: string; step: string } {
  const idx = summary.indexOf(" – ");
  if (idx > 0) {
    return {
      goal: summary.slice(0, idx).trim(),
      step: summary.slice(idx + 3).trim(),
    };
  }
  return { goal: summary.trim(), step: "" };
}

export function parseFormattedTitle(
  title: string,
  config?: NamerConfig
): {
  project: string;
  status: SessionStatus;
  summary: string;
} | null {
  const trimmed = title.trim();
  if (!trimmed) return null;
  const emojiMap = (config ?? loadConfig()).statusEmoji;
  let matchedStatus: SessionStatus | null = null;
  let rest = "";
  for (const [status, glyph] of Object.entries(emojiMap) as [SessionStatus, string][]) {
    if (glyph && trimmed.startsWith(`${glyph} `)) {
      matchedStatus = status;
      rest = trimmed.slice(glyph.length + 1).trim();
      break;
    }
  }
  if (!matchedStatus) {
    // Only allow glyph-less match when a status is explicitly configured with ""
    const emptyStatus = (Object.entries(emojiMap) as [SessionStatus, string][]).find(
      ([, glyph]) => glyph === ""
    )?.[0];
    if (emptyStatus) {
      matchedStatus = emptyStatus;
      rest = trimmed;
    } else {
      return null;
    }
  }
  const m = /^([^:\r\n]{1,24}):\s*(.+)$/.exec(rest);
  if (!m) return null;
  const project = m[1].trim();
  const summary = m[2].trim();
  if (!project || !summary) return null;
  return { project, status: matchedStatus, summary };
}

export function composeSummary(goal: string, step?: string, language = "ru"): string {
  const fallbackWord = language.toLowerCase().startsWith("en") ? "Task" : "Задача";
  const fallbackNew = language.toLowerCase().startsWith("en") ? "New task" : "Новая задача";
  const cleanGoal = goal
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。．，、；：！？,.!?;:–—-]+$/, "")
    .slice(0, 44);
  const cleanStep = (step ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[–—-]+\s*/, "")
    .replace(/[。．，、；：！？,.!?;:]+$/, "")
    .slice(0, 28);
  if (!cleanStep || cleanStep.toLowerCase() === cleanGoal.toLowerCase()) {
    return cleanGoal || fallbackNew;
  }
  const combined = `${cleanGoal || fallbackWord} – ${cleanStep}`;
  return combined.length <= 64 ? combined : combined.slice(0, 64).trimEnd();
}

export function formatTitle(
  project: string,
  status: SessionStatus,
  summary: string,
  config?: NamerConfig
): string {
  const cfg = config ?? loadConfig();
  const glyph = cfg.statusEmoji[status] ?? DEFAULT_STATUS_EMOJI[status];
  const fallbackNew = cfg.language.toLowerCase().startsWith("en") ? "New task" : "Новая задача";
  const cleanProj =
    project
      .replace(/[()[\]\r\n:]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 20) || "Gen";
  const cleanSummary = summary
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。．，、；：！？,.!?;:]+$/, "")
    .slice(0, 64);
  const body = `${cleanProj}: ${cleanSummary || fallbackNew}`;
  return glyph ? `${glyph} ${body}` : body;
}

export function logLine(level: "INFO" | "WARN" | "ERR", msg: string, extra?: unknown): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    try {
      const st = statSync(LOG_FILE);
      if (st.size > 512 * 1024) {
        const raw = readFileSync(LOG_FILE, "utf8").slice(-128 * 1024);
        const nl = raw.indexOf("\n");
        const tail = nl >= 0 ? raw.slice(nl + 1) : raw;
        const tmp = `${LOG_FILE}.tmp.${process.pid}.${randomUUID()}`;
        writeFileSync(tmp, tail, "utf8");
        renameSync(tmp, LOG_FILE);
      }
    } catch {
      // file doesn't exist yet
    }
    const ts = new Date().toISOString();
    const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : "";
    appendFileSync(LOG_FILE, `${ts} [${level}] ${msg}${suffix}\n`, "utf8");
  } catch {
    // never crash on logging
  }
}

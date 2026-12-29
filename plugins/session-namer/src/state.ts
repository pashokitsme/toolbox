import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { STATE_DIR, type SessionStatus, parseFormattedTitle, splitSummaryParts } from "./types.ts";

export interface PendingTitleWrite {
  target: string;
  project: string;
  status: SessionStatus;
  goal: string;
  step: string;
  summary: string;
  summaryDraft?: boolean;
  summaryTurn?: number;
  lastUserTurns?: number;
  writtenAt: number;
}

export interface ConversationState {
  conversationId: string;
  project?: string;
  status?: SessionStatus;
  goal?: string;
  step?: string;
  summary?: string;
  lastWrittenTitle?: string;
  originalTitle?: string;
  summaryDraft?: boolean;
  summaryTurn?: number;
  lastUserTurns?: number;
  lastHeliumAt?: number;
  activeRunSeq: number;
  stopSeq: number;
  lastStopCompletedAt?: number;
  lockedByUser?: boolean;
  summaryLocked?: boolean;
  pending?: PendingTitleWrite;
  updatedAt: number;
}

function statePath(conversationId: string): string {
  const safe = conversationId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(STATE_DIR, `${safe}.json`);
}

function lockPath(conversationId: string): string {
  const safe = conversationId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(STATE_DIR, `${safe}.lock`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function tryReapStaleLock(lockFile: string): void {
  try {
    const st = statSync(lockFile);
    if (Date.now() - st.mtimeMs < 2000) return;
    const raw = readFileSync(lockFile, "utf8").trim();
    const pid = Number(raw.split(":")[0]);
    const dead = !isPidAlive(pid);
    const tooOld = Date.now() - st.mtimeMs > 90_000;
    if (dead || tooOld) {
      const st2 = statSync(lockFile);
      if (st2.ino === st.ino && st2.mtimeMs === st.mtimeMs) {
        unlinkSync(lockFile);
      }
    }
  } catch {
    // lock vanished or unreadable
  }
}

export async function withConvLock<T>(
  conversationId: string,
  waitMs: number,
  fn: () => Promise<T>
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  mkdirSync(STATE_DIR, { recursive: true });
  const lockFile = lockPath(conversationId);
  const token = randomUUID();
  const marker = `${process.pid}:${token}\n`;
  const claimFile = `${lockFile}.claim.${process.pid}.${token}`;
  const deadline = Date.now() + waitMs;
  let acquired = false;
  let claimIno = 0;

  try {
    writeFileSync(claimFile, marker, { flag: "wx", mode: 0o600 });
    try {
      claimIno = statSync(claimFile).ino;
    } catch {
      claimIno = 0;
    }
    while (true) {
      try {
        linkSync(claimFile, lockFile);
        acquired = true;
        break;
      } catch (err: any) {
        if (err?.code !== "EEXIST") throw err;
        tryReapStaleLock(lockFile);
        if (Date.now() >= deadline) break;
        await Bun.sleep(40);
      }
    }
  } finally {
    try {
      unlinkSync(claimFile);
    } catch {
      // ignore
    }
  }

  if (!acquired) return { acquired: false };
  try {
    const value = await fn();
    return { acquired: true, value };
  } finally {
    // Verify lock ownership (token + inode) before unlinking to prevent ABA deletion
    try {
      const curRaw = readFileSync(lockFile, "utf8");
      const curIno = statSync(lockFile).ino;
      if (curRaw === marker && (claimIno === 0 || curIno === claimIno)) {
        unlinkSync(lockFile);
      }
    } catch {
      // lock already gone or replaced
    }
  }
}

export function loadState(conversationId: string): ConversationState {
  const path = statePath(conversationId);
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ConversationState>;
      return {
        activeRunSeq: 0,
        stopSeq: 0,
        updatedAt: Date.now(),
        ...parsed,
        conversationId,
      };
    }
  } catch {
    // start fresh on corrupt file
  }
  return {
    conversationId,
    activeRunSeq: 0,
    stopSeq: 0,
    updatedAt: Date.now(),
  };
}

export function saveState(state: ConversationState): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const path = statePath(state.conversationId);
  state.updatedAt = Date.now();
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Reconciles any crash-in-flight write (`pending`) and detects manual user edits.
 * Two-tier protection:
 *   - User edited title keeping `<Status Glyph> <Project>: <custom summary>` -> locks summary+project only, keeps updating status!
 *   - User renamed to arbitrary text without our format -> full lock (`lockedByUser = true`), never touch again.
 */
export function reconcileAndDetectManualEdit(
  state: ConversationState,
  liveAnnotationTitle: string
): ConversationState {
  const live = liveAnnotationTitle.trim();

  if (state.pending) {
    if (live === state.pending.target) {
      state.project = state.pending.project;
      state.status = state.pending.status;
      state.goal = state.pending.goal;
      state.step = state.pending.step;
      state.summary = state.pending.summary;
      if (state.pending.summaryDraft !== undefined) state.summaryDraft = state.pending.summaryDraft;
      if (state.pending.summaryTurn !== undefined) state.summaryTurn = state.pending.summaryTurn;
      if (state.pending.lastUserTurns !== undefined) state.lastUserTurns = state.pending.lastUserTurns;
      state.lastWrittenTitle = state.pending.target;
    }
    delete state.pending;
  }

  if (!state.lastWrittenTitle) {
    if (live && !state.originalTitle) {
      state.originalTitle = live;
    }
    return state;
  }

  if (!live) {
    state.lockedByUser = false;
    state.summaryLocked = false;
    delete state.lastWrittenTitle;
    return state;
  }

  if (live === state.lastWrittenTitle) {
    return state;
  }

  const parsed = parseFormattedTitle(live);
  if (parsed) {
    const parts = splitSummaryParts(parsed.summary);
    state.summaryLocked = true;
    state.project = parsed.project;
    state.goal = parts.goal;
    state.step = parts.step;
    state.summary = parsed.summary;
    state.status = parsed.status;
    state.lastWrittenTitle = live;
    return state;
  }

  state.lockedByUser = true;
  return state;
}

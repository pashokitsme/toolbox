import { existsSync, fstatSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BRAIN_DIR, HOME } from "./types.ts";

export interface TranscriptContext {
  exists: boolean;
  userTurnCount: number;
  firstUserMessage: string;
  recentUserMessages: string[];
  recentAssistantMessages: string[];
  lastAssistantMessage: string;
  hasAssistantAfterLastUser: boolean;
  lastTurnHadEdits: boolean;
  lastTurnHadCommands: boolean;
  lastTurnHadError: boolean;
}

const CONTROL_SLASH_RE =
  /^\/(compact|clear|reset|new|help|status|cost|context|history|model|undo|exit|quit)\b/i;

export function resolveTranscriptPath(conversationId: string, provided?: string): string {
  if (provided && typeof provided === "string" && provided.trim()) {
    const p = provided.trim();
    return p.startsWith("~/") ? join(HOME, p.slice(2)) : p;
  }
  return join(DEFAULT_BRAIN_DIR, conversationId, ".system_generated", "logs", "transcript.jsonl");
}

export function cleanUserText(raw: string): string | null {
  if (!raw) return null;
  let text = raw;
  if (text.includes("<SYSTEM_MESSAGE>") && !text.includes("<USER_REQUEST>")) {
    return null;
  }
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(text);
  if (reqMatch) {
    text = reqMatch[1];
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, " ");
  }
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (CONTROL_SLASH_RE.test(text) && text.length < 30) return null;
  return text;
}

function readRangeSync(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return buf.subarray(0, total);
}

function readTranscriptSlices(
  path: string,
  maxTailBytes: number
): { tailText: string; headText: string; truncatedHead: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= maxTailBytes) {
      const full = readRangeSync(fd, 0, size).toString("utf8").replace(/^\uFEFF/, "");
      return { tailText: full, headText: "", truncatedHead: false };
    }
    const tailBuf = readRangeSync(fd, size - maxTailBytes, maxTailBytes);
    // Find newline byte on the Buffer BEFORE UTF-8 decoding so we never decode a split multibyte char
    const nlIdx = tailBuf.indexOf(0x0a);
    const alignedTail = nlIdx >= 0 ? tailBuf.subarray(nlIdx + 1) : tailBuf;
    const headBuf = readRangeSync(fd, 0, Math.min(64 * 1024, size));
    return {
      tailText: alignedTail.toString("utf8"),
      headText: headBuf.toString("utf8").replace(/^\uFEFF/, ""),
      truncatedHead: true,
    };
  } finally {
    closeSync(fd);
  }
}

function extractTextField(obj: any): string {
  for (const key of ["content", "text", "message", "response"]) {
    if (typeof obj?.[key] === "string" && obj[key].trim()) return obj[key];
  }
  return "";
}

function extractFirstUserFromHead(headText: string): string {
  for (const line of headText.split(/\r?\n/)) {
    if (!line.includes('"USER_INPUT"') && !line.includes('"user"')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.parentConversationId || obj?.parent_conversation_id || obj?.nested === true) {
        continue;
      }
      const type = String(obj?.type ?? obj?.role ?? "").toUpperCase();
      if (type !== "USER_INPUT" && type !== "USER") continue;
      const src = obj?.source;
      if (src && src !== "USER" && src !== "USER_EXPLICIT") continue;
      const cleaned = cleanUserText(extractTextField(obj));
      if (cleaned) return cleaned.slice(0, 260);
    } catch {
      continue;
    }
  }
  return "";
}

export function readTranscriptContext(
  transcriptPath: string,
  windowSize = 4,
  maxTailBytes = 16 * 1024 * 1024
): TranscriptContext {
  const empty: TranscriptContext = {
    exists: false,
    userTurnCount: 0,
    firstUserMessage: "",
    recentUserMessages: [],
    recentAssistantMessages: [],
    lastAssistantMessage: "",
    hasAssistantAfterLastUser: false,
    lastTurnHadEdits: false,
    lastTurnHadCommands: false,
    lastTurnHadError: false,
  };
  if (!existsSync(transcriptPath)) return empty;

  let tailText = "";
  let headText = "";
  let truncatedHead = false;
  try {
    const slices = readTranscriptSlices(transcriptPath, maxTailBytes);
    tailText = slices.tailText;
    headText = slices.headText;
    truncatedHead = slices.truncatedHead;
  } catch {
    return empty;
  }

  const lines = tailText.split(/\r?\n/);
  const userMessages: string[] = [];
  const assistantMessages: string[] = [];
  let hasAssistantAfterLastUser = false;
  let lastTurnHadEdits = false;
  let lastTurnHadCommands = false;
  let lastTurnHadError = false;

  for (const line of lines) {
    if (!line.trim()) continue;

    const isUserOrAssistantCandidate =
      line.includes('"USER_INPUT"') ||
      line.includes('"PLANNER_RESPONSE"') ||
      line.includes('"user"') ||
      line.includes('"assistant"') ||
      line.includes('"model"');

    if (isUserOrAssistantCandidate) {
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.parentConversationId || obj?.parent_conversation_id || obj?.nested === true) {
        continue;
      }
      const type = String(obj?.type ?? obj?.role ?? "").toUpperCase();

      if (type === "USER_INPUT" || type === "USER") {
        const src = obj?.source;
        if (src && src !== "USER" && src !== "USER_EXPLICIT") continue;
        const cleaned = cleanUserText(extractTextField(obj));
        if (!cleaned) continue;
        userMessages.push(cleaned);
        hasAssistantAfterLastUser = false;
        lastTurnHadEdits = false;
        lastTurnHadCommands = false;
        lastTurnHadError = false;
        continue;
      }

      if (type === "PLANNER_RESPONSE" || type === "ASSISTANT" || type === "MODEL") {
        const txt = extractTextField(obj).replace(/\s+/g, " ").trim();
        if (txt) {
          assistantMessages.push(txt);
          hasAssistantAfterLastUser = true;
        }
        continue;
      }
    }

    // Track tool calls & errors only on non-prose tool/generic rows
    if (
      line.includes('"name":"edit_file"') ||
      line.includes('"name": "edit_file"') ||
      line.includes('"name":"write_file"') ||
      line.includes('"name": "write_file"') ||
      line.includes('"name":"replace_file_content"') ||
      line.includes('"name":"write_to_file"')
    ) {
      lastTurnHadEdits = true;
    }
    if (line.includes('"name":"run_command"') || line.includes('"name": "run_command"')) {
      lastTurnHadCommands = true;
    }
    if (line.includes('"status":"CORTEX_STEP_STATUS_ERROR"') || line.includes('"status": "CORTEX_STEP_STATUS_ERROR"')) {
      lastTurnHadError = true;
    }
  }

  const effectiveTurnCount = truncatedHead
    ? Math.max(userMessages.length, windowSize + 1)
    : userMessages.length;

  const firstUserMessage = truncatedHead
    ? extractFirstUserFromHead(headText) || (userMessages[0] ?? "").slice(0, 260)
    : (userMessages[0] ?? "").slice(0, 260);

  const recentAssistantMessages = assistantMessages.slice(-3).map((m) => m.slice(-360));
  const lastAssistantMessage = (assistantMessages[assistantMessages.length - 1] ?? "").slice(-550);

  return {
    exists: true,
    userTurnCount: effectiveTurnCount,
    firstUserMessage,
    recentUserMessages: userMessages.slice(-windowSize).map((m) => m.slice(0, 320)),
    recentAssistantMessages,
    lastAssistantMessage,
    hasAssistantAfterLastUser,
    lastTurnHadEdits,
    lastTurnHadCommands,
    lastTurnHadError,
  };
}

function matchesExpectedUser(latest: string, expected: string): boolean {
  if (!latest || !expected) return false;
  if (expected.length < 24 || latest.length < 24) {
    return latest === expected;
  }
  const probe = expected.slice(0, 60);
  return latest.startsWith(probe) || expected.startsWith(latest.slice(0, 60));
}

/**
 * Waits briefly if Antigravity hasn't flushed the latest user turn or final assistant response to transcript.jsonl yet.
 */
export async function readTranscriptWithFlushWait(
  transcriptPath: string,
  expectedLastUserInput: string | undefined,
  windowSize = 4
): Promise<TranscriptContext> {
  const expected = expectedLastUserInput ? cleanUserText(expectedLastUserInput)?.slice(0, 320) : null;
  const delays = [0, 250, 500, 900];
  let ctx = readTranscriptContext(transcriptPath, windowSize);

  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) {
      await Bun.sleep(delays[i]);
      ctx = readTranscriptContext(transcriptPath, windowSize);
    }
    const latest = ctx.recentUserMessages[ctx.recentUserMessages.length - 1] ?? "";
    const userReady = !expected || matchesExpectedUser(latest, expected);
    if (userReady && ctx.hasAssistantAfterLastUser) {
      return ctx;
    }
  }
  return ctx;
}

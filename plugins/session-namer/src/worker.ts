import {
  composeSummary,
  formatTitle,
  loadConfig,
  loadShorthands,
  logLine,
  parseFormattedTitle,
  resolveProjectHints,
  splitSummaryParts,
  type SessionStatus,
} from "./types.ts";
import {
  getConversation,
  resolveCredentials,
  saveBridgeFromEnv,
  updateConversationTitle,
} from "./ls.ts";
import {
  loadState,
  reconcileAndDetectManualEdit,
  saveState,
  withConvLock,
  type PendingTitleWrite,
} from "./state.ts";
import { readTranscriptWithFlushWait, resolveTranscriptPath } from "./transcript.ts";
import { buildPrompt, classifyWithHelium } from "./helium.ts";

interface HookPayload {
  event: "pre" | "ask" | "resume" | "stop";
  emittedAt?: number;
  payload: Record<string, any>;
}

function pickStr(obj: any, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function isSubagentPayload(p: any): boolean {
  if (!p) return false;
  if (p.parentConversationId || p.parent_conversation_id) return true;
  if (p.metadata?.parentConversationId || p.metadata?.parent_conversation_id) return true;
  if (p.nested === true || p.metadata?.nested === true) return true;
  const depth = Number(p.nestingDepth ?? p.nesting_depth ?? p.metadata?.nestingDepth ?? 0);
  return depth > 0;
}

async function applyTitleWrite(
  conversationId: string,
  write: Omit<PendingTitleWrite, "target" | "writtenAt">,
  state: ReturnType<typeof loadState>,
  creds: ReturnType<typeof resolveCredentials>
): Promise<boolean> {
  const target = formatTitle(write.project, write.status, write.summary);
  state.pending = {
    ...write,
    target,
    writtenAt: Date.now(),
  };
  saveState(state);

  try {
    const { unchanged } = await updateConversationTitle(conversationId, target, creds);
    state.project = write.project;
    state.status = write.status;
    state.goal = write.goal;
    state.step = write.step;
    state.summary = write.summary;
    if (write.summaryDraft !== undefined) state.summaryDraft = write.summaryDraft;
    if (write.summaryTurn !== undefined) state.summaryTurn = write.summaryTurn;
    if (write.lastUserTurns !== undefined) state.lastUserTurns = write.lastUserTurns;
    state.lastWrittenTitle = target;
    delete state.pending;
    saveState(state);
    logLine("INFO", unchanged ? "Title unchanged" : "Updated title", { conversationId, target });
    return true;
  } catch (err: any) {
    // Roll back pending without mutating committed goal/step/summaryDraft!
    delete state.pending;
    saveState(state);
    logLine("ERR", "Failed to update title", {
      conversationId,
      target,
      err: err?.message ?? String(err),
    });
    return false;
  }
}

async function handlePreInvocation(p: any, emittedAt: number): Promise<void> {
  if (isSubagentPayload(p)) return;
  const invocationNum = Number(p.invocationNum ?? p.invocation_num ?? 0);
  if (invocationNum !== 0) return;

  const conversationId = pickStr(p, "conversationId", "conversation_id", "session_id");
  if (!conversationId) return;

  saveBridgeFromEnv();
  const creds = resolveCredentials();
  if (!creds) return;

  await withConvLock(conversationId, 3000, async () => {
    let conv;
    try {
      conv = await getConversation(conversationId, creds);
    } catch (err: any) {
      logLine("WARN", "PreInvocation GetConversation failed", {
        conversationId,
        err: err?.message,
      });
      return;
    }

    if (conv.metadata?.parentConversationId || conv.annotations?.archived) return;

    const state = reconcileAndDetectManualEdit(
      loadState(conversationId),
      conv.annotations?.title ?? ""
    );

    // Drop delayed PreInvocation workers that boot after a fast Stop/cancel already completed
    if (state.lastStopCompletedAt && emittedAt < state.lastStopCompletedAt) {
      return;
    }

    state.activeRunSeq = (state.activeRunSeq ?? 0) + 1;

    if (state.lockedByUser) {
      saveState(state);
      return;
    }

    // Only flip title to Running if the conversation is actually still running
    if (conv.state?.runState && conv.state.runState !== "RUN_STATE_RUNNING") {
      saveState(state);
      return;
    }

    const existingParsed = parseFormattedTitle(conv.annotations?.title ?? "");
    const project = state.project ?? existingParsed?.project;
    const summary = state.summary ?? existingParsed?.summary;

    if (project && summary) {
      const parts = splitSummaryParts(summary);
      await applyTitleWrite(
        conversationId,
        {
          project,
          status: "Running",
          goal: state.goal ?? parts.goal,
          step: state.step ?? parts.step,
          summary,
        },
        state,
        creds
      );
    } else {
      saveState(state);
    }
  });
}

async function handleToolStatusFlip(
  p: any,
  targetStatus: "Ask" | "Running"
): Promise<void> {
  if (isSubagentPayload(p)) return;
  const conversationId = pickStr(p, "conversationId", "conversation_id", "session_id");
  if (!conversationId) return;

  saveBridgeFromEnv();
  const creds = resolveCredentials();
  if (!creds) return;

  await withConvLock(conversationId, 3000, async () => {
    let conv;
    try {
      conv = await getConversation(conversationId, creds);
    } catch {
      return;
    }
    if (conv.metadata?.parentConversationId || conv.annotations?.archived) return;

    const liveTitle = conv.annotations?.title ?? "";
    const state = reconcileAndDetectManualEdit(loadState(conversationId), liveTitle);
    if (state.lockedByUser) {
      saveState(state);
      return;
    }

    const existingParsed = parseFormattedTitle(liveTitle);
    const project = state.project ?? existingParsed?.project;
    const summary = state.summary ?? existingParsed?.summary;
    if (!project || !summary) {
      saveState(state);
      return;
    }

    const parts = splitSummaryParts(summary);
    await applyTitleWrite(
      conversationId,
      {
        project,
        status: targetStatus,
        goal: state.goal ?? parts.goal,
        step: state.step ?? parts.step,
        summary,
      },
      state,
      creds
    );
  });
}

async function handleStop(p: any): Promise<void> {
  if (isSubagentPayload(p)) return;

  const conversationId = pickStr(p, "conversationId", "conversation_id", "session_id");
  if (!conversationId) return;

  saveBridgeFromEnv();
  const creds = resolveCredentials();
  if (!creds) {
    logLine("WARN", "Stop skipped: no LS credentials", { conversationId });
    return;
  }

  const config = loadConfig();
  if (!config.enabled) return;

  const fullyIdle = p.fullyIdle ?? p.fully_idle;
  const continuationActive = p.continuationActive ?? p.continuation_active;
  const terminationReason = pickStr(p, "terminationReason", "termination_reason") ?? "NO_TOOL_CALL";
  const transcriptPath = resolveTranscriptPath(
    conversationId,
    pickStr(p, "transcriptPath", "transcript_path")
  );
  const lastUserInput = pickStr(p, "lastUserInput", "last_user_input");
  const workspacePaths: string[] = Array.isArray(p.workspacePaths ?? p.workspace_paths)
    ? (p.workspacePaths ?? p.workspace_paths)
    : p.cwd
      ? [String(p.cwd)]
      : [];

  let prep:
    | { proceed: false }
    | {
        proceed: true;
        expectedRunSeq: number;
        myStopSeq: number;
        currentTitle: string;
        currentProject: string;
        currentGoal: string;
        currentStep: string;
        currentSummary: string;
        originalTitle?: string;
        summaryLocked: boolean;
        summaryDraft: boolean;
        forceRunningStatus: boolean;
        projectId?: string;
      } = { proceed: false };

  const preLock = await withConvLock(conversationId, 5000, async () => {
    let conv;
    try {
      conv = await getConversation(conversationId, creds);
    } catch (err: any) {
      logLine("WARN", "Stop GetConversation failed", { conversationId, err: err?.message });
      return;
    }

    if (conv.metadata?.parentConversationId || conv.annotations?.archived) return;

    const liveTitle = conv.annotations?.title ?? "";
    const state = reconcileAndDetectManualEdit(loadState(conversationId), liveTitle);

    const isBusy = fullyIdle === false || continuationActive === true;
    const myStopSeq = (state.stopSeq ?? 0) + 1;
    state.stopSeq = myStopSeq;
    if (!isBusy) {
      state.lastStopCompletedAt = Date.now();
    }

    if (state.lockedByUser) {
      saveState(state);
      return;
    }

    const existingParsed = parseFormattedTitle(liveTitle);
    const currentProject = state.project ?? existingParsed?.project ?? "";
    const currentSummary = state.summary ?? existingParsed?.summary ?? "";
    const parts = splitSummaryParts(currentSummary);
    const currentGoal = state.goal ?? parts.goal;
    const currentStep = state.step ?? parts.step;

    if (isBusy) {
      if (currentProject && currentSummary) {
        await applyTitleWrite(
          conversationId,
          {
            project: currentProject,
            status: "Running",
            goal: currentGoal,
            step: currentStep,
            summary: currentSummary,
          },
          state,
          creds
        );
      } else {
        saveState(state);
      }
      // In long autonomous swarms/GSD loops, allow throttled (every 2m) summary-only updates while keeping Running
      const recentlyChecked =
        typeof state.lastHeliumAt === "number" && Date.now() - state.lastHeliumAt < 120_000;
      if (state.summaryLocked || (currentSummary && recentlyChecked)) {
        return;
      }
    }

    if (
      !isBusy &&
      (terminationReason === "USER_CANCELED" ||
        terminationReason === "ERROR" ||
        terminationReason === "MAX_INVOCATIONS") &&
      currentProject &&
      currentSummary
    ) {
      await applyTitleWrite(
        conversationId,
        {
          project: currentProject,
          status: "Ask",
          goal: currentGoal,
          step: currentStep,
          summary: currentSummary,
        },
        state,
        creds
      );
      return;
    }

    // Reserve Helium slot immediately under lock to prevent swarm stampedes
    state.lastHeliumAt = Date.now();
    saveState(state);

    prep = {
      proceed: true,
      expectedRunSeq: state.activeRunSeq,
      myStopSeq,
      currentTitle: liveTitle || conv.state?.summary || "",
      currentProject,
      currentGoal,
      currentStep,
      currentSummary,
      originalTitle: state.originalTitle,
      summaryLocked: Boolean(state.summaryLocked),
      summaryDraft: state.summaryDraft !== false,
      forceRunningStatus: isBusy,
      projectId: conv.metadata?.projectId,
    };
  });

  if (!preLock.acquired || !prep.proceed) return;

  const ctx = await readTranscriptWithFlushWait(
    transcriptPath,
    lastUserInput,
    config.slidingWindowUserMsgs
  );
  if (!ctx.exists || ctx.userTurnCount === 0) {
    logLine("INFO", "Stop skipped: empty transcript", { conversationId });
    return;
  }

  let allowSummaryChange: "draft" | "finalize" | "topic_shift_only" | "locked";
  if (prep.summaryLocked) {
    allowSummaryChange = "locked";
  } else if (ctx.userTurnCount < config.finalizeTurn) {
    allowSummaryChange = "draft";
  } else if (!prep.currentSummary || prep.summaryDraft) {
    allowSummaryChange = "finalize";
  } else {
    allowSummaryChange = "topic_shift_only";
  }

  const shorthands = loadShorthands(config.shorthandsPath);
  const effectiveWorkspacePaths = [...resolveProjectHints(prep.projectId), ...workspacePaths];
  const prompt = buildPrompt({
    language: config.language,
    shorthands,
    workspacePaths: effectiveWorkspacePaths,
    currentTitle: prep.currentTitle,
    currentProject: prep.currentProject,
    currentGoal: prep.currentGoal,
    currentStep: prep.currentStep,
    originalTitle: prep.originalTitle,
    allowSummaryChange,
    ctx,
    terminationReason,
  });

  const result = await classifyWithHelium(config, prompt);
  if (!result) return;

  await withConvLock(conversationId, 10_000, async () => {
    let conv;
    try {
      conv = await getConversation(conversationId, creds);
    } catch {
      return;
    }
    if (conv.annotations?.archived) return;

    const liveTitle = conv.annotations?.title ?? "";
    const state = reconcileAndDetectManualEdit(loadState(conversationId), liveTitle);
    if (state.lockedByUser) {
      saveState(state);
      return;
    }

    // Abort stale worker if a newer Stop event already started/finished while Helium was running!
    if (state.stopSeq !== prep.myStopSeq) {
      logLine("INFO", "Dropping stale Stop result (superseded by newer Stop)", {
        conversationId,
        myStopSeq: prep.myStopSeq,
        liveStopSeq: state.stopSeq,
      });
      return;
    }

    const liveIsRunning = conv.state?.runState === "RUN_STATE_RUNNING";
    const runChanged = state.activeRunSeq !== prep.expectedRunSeq;

    // If a new user turn started while Helium ran, keep status Running and avoid overwriting with stale Turn N-1 data
    const effectiveStatus: SessionStatus =
      prep.forceRunningStatus || liveIsRunning || runChanged ? "Running" : result.status;

    let effectiveProject = state.project || result.project;
    let effectiveGoal = state.goal || state.summary || result.goal;
    let effectiveStep = state.step ?? "";
    let effectiveSummary = state.summary || composeSummary(result.goal, result.step, config.language);
    let nextDraft = state.summaryDraft;
    let nextSummaryTurn = state.summaryTurn;

    if (!state.summaryLocked) {
      if (allowSummaryChange === "draft" || allowSummaryChange === "finalize" || !result.keep_goal) {
        effectiveProject = result.project || effectiveProject;
        effectiveGoal = result.goal || effectiveGoal;
      }
      effectiveStep = allowSummaryChange === "draft" ? "" : result.step;
      effectiveSummary = composeSummary(effectiveGoal, effectiveStep, config.language);
      if (allowSummaryChange === "draft") {
        nextDraft = true;
      } else if (allowSummaryChange === "finalize") {
        nextDraft = false;
      }
      nextSummaryTurn = ctx.userTurnCount;
    }

    await applyTitleWrite(
      conversationId,
      {
        project: effectiveProject,
        status: effectiveStatus,
        goal: effectiveGoal,
        step: effectiveStep,
        summary: effectiveSummary,
        summaryDraft: nextDraft,
        summaryTurn: nextSummaryTurn,
        lastUserTurns: ctx.userTurnCount,
      },
      state,
      creds
    );
  });
}

async function main(): Promise<void> {
  const raw = await new Response(Bun.stdin.stream()).text();
  if (!raw.trim()) return;
  let job: HookPayload;
  try {
    job = JSON.parse(raw);
  } catch {
    return;
  }
  if (job.event === "pre") {
    await handlePreInvocation(job.payload, job.emittedAt ?? Date.now());
  } else if (job.event === "ask") {
    await handleToolStatusFlip(job.payload, "Ask");
  } else if (job.event === "resume") {
    await handleToolStatusFlip(job.payload, "Running");
  } else if (job.event === "stop") {
    await handleStop(job.payload);
  }
}

main().catch((err) => {
  logLine("ERR", "Worker unhandled error", { err: err?.message ?? String(err) });
});

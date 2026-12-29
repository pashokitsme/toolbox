#!/usr/bin/env bun
import {
  CONFIG_FILE,
  LOG_FILE,
  NAMER_DIR,
  VALID_STATUSES,
  composeSummary,
  formatTitle,
  loadConfig,
  loadShorthands,
  normalizeStatus,
  parseStrictStatus,
  resolveProjectHints,
  type SessionStatus,
} from "./types.ts";
import {
  getConversation,
  listConversations,
  probeBridge,
  resolveCredentials,
  saveBridgeFromEnv,
  updateConversationTitle,
} from "./ls.ts";
import {
  loadState,
  reconcileAndDetectManualEdit,
  saveState,
  withConvLock,
} from "./state.ts";
import { readTranscriptContext, resolveTranscriptPath } from "./transcript.ts";
import { buildPrompt, classifyWithHelium } from "./helium.ts";

const HELP = `session-namer — Antigravity live session naming & status glyph manager

Formats conversation titles as: <Status Glyph> <Project>: <Goal> [– <Step>]
Default Nerd Font v3 glyphs (customizable in config.json):
  \u{F006A} (U+F006A)  Running — active turn / background tasks
  \u{F02D6} (U+F02D6)  Ask     — quick reply (~10s: yes/no, A/B choice, commit?, input)
  \u{F1238} (U+F1238)  Review  — deep check (5+ min: diff/MR, UI, hardware test, plan)
  \u{F42E} (U+F42E)   Done    — finished / no action needed

Usage:
  session-namer --status                            Check LS bridge & config paths
  session-namer --cache-ls                          Cache ANTIGRAVITY_LS_ADDRESS/CSRF into ls_bridge.json
  session-namer --reformat                          Re-render tracked chats with current format/glyphs (0 LLM)
  session-namer --retitle <id> [--status <Status>]  Re-classify a single chat via Helium now
  session-namer --batch-rename [--dry-run] [--include-current] [--force]
                                                    Classify & rename active top-level chats via Helium
  session-namer --unlock <conversationId>           Clear manual-rename lock on a conversation
  session-namer --rollback <conversationId>         Restore original title and lock the conversation
  session-namer -h, --help                          Show this help

Files & Environment:
  Config:     ${CONFIG_FILE}
  Shorthands: ~/.gemini/project-shorthands.json
  Data dir:   ${NAMER_DIR} (override with SESSION_NAMER_DATA_DIR)
  Log file:   ${LOG_FILE}
`;

const args = process.argv.slice(2);

function requireIdArg(value: string | undefined, flag: string): string {
  if (!value || value.startsWith("-")) {
    console.error(`${flag} requires a conversationId`);
    process.exit(2);
  }
  return value;
}

async function cmdCacheLs(): Promise<void> {
  const ok = saveBridgeFromEnv(true);
  if (!ok) {
    console.error("ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set in env");
    process.exit(1);
  }
  const probe = await probeBridge(1500);
  let syncedRunning = 0;
  if (probe.ok) {
    // Immediately sync any currently-running tracked chats that missed PreInvocation while bridge was dead
    try {
      const creds = resolveCredentials();
      const config = loadConfig();
      const convs = await listConversations({ pageSize: 50, parentConversationId: "" }, creds);
      for (const conv of convs) {
        if (conv.state?.runState !== "RUN_STATE_RUNNING" || conv.annotations?.archived) continue;
        await withConvLock(conv.id, 1500, async () => {
          const liveTitle = conv.annotations?.title ?? "";
          const state = reconcileAndDetectManualEdit(loadState(conv.id), liveTitle);
          if (state.lockedByUser || !state.project || !state.summary) return;
          const desired = formatTitle(state.project, "Running", state.summary, config);
          if (liveTitle === desired) return;
          await updateConversationTitle(conv.id, desired, creds);
          state.status = "Running";
          state.lastWrittenTitle = desired;
          saveState(state);
          syncedRunning++;
        });
      }
    } catch {
      // best-effort sync only
    }
  }
  console.log(JSON.stringify({ cached: true, probe, syncedRunning }));
}

async function cmdStatus(): Promise<void> {
  saveBridgeFromEnv();
  const config = loadConfig();
  const creds = resolveCredentials();
  const probe = await probeBridge(1500);
  console.log(
    JSON.stringify(
      {
        enabled: config.enabled,
        model: config.model,
        language: config.language,
        statusEmoji: config.statusEmoji,
        shorthandsPath: config.shorthandsPath,
        dataDir: NAMER_DIR,
        credsSource: creds?.source ?? null,
        probe,
      },
      null,
      2
    )
  );
}

async function cmdUnlock(convId: string): Promise<void> {
  await withConvLock(convId, 5000, async () => {
    const state = loadState(convId);
    state.lockedByUser = false;
    state.summaryLocked = false;
    delete state.lastWrittenTitle;
    saveState(state);
  });
  console.log(`Unlocked ${convId}`);
}

async function cmdRollback(convId: string): Promise<void> {
  saveBridgeFromEnv();
  const creds = resolveCredentials();
  if (!creds) {
    console.error("No LS credentials available");
    process.exit(1);
  }
  await withConvLock(convId, 5000, async () => {
    const state = loadState(convId);
    if (!state.originalTitle) {
      console.error(`No originalTitle saved for ${convId}`);
      process.exit(1);
    }
    await updateConversationTitle(convId, state.originalTitle, creds);
    state.lockedByUser = true;
    saveState(state);
    console.log(`Restored ${convId} -> "${state.originalTitle}" (and locked)`);
  });
}

async function cmdReformat(): Promise<void> {
  saveBridgeFromEnv();
  const creds = resolveCredentials();
  if (!creds) {
    console.error("No LS credentials available");
    process.exit(1);
  }
  const config = loadConfig();
  const convs = await listConversations({ pageSize: 100, parentConversationId: "" }, creds);
  const ordered = [...convs].reverse();
  let updated = 0;

  for (const conv of ordered) {
    const cid = conv.id;
    await withConvLock(cid, 5000, async () => {
      const fresh = await getConversation(cid, creds);
      const oldTitle = fresh.annotations?.title ?? "";
      const state = reconcileAndDetectManualEdit(loadState(cid), oldTitle);
      if (state.lockedByUser || !state.project || !state.summary) {
        saveState(state);
        return;
      }
      const migrated = normalizeStatus(state.status as string | undefined);
      const status: SessionStatus =
        fresh.state?.runState === "RUN_STATE_RUNNING" ? "Running" : migrated;
      const newTitle = formatTitle(state.project, status, state.summary, config);
      if (oldTitle === newTitle) {
        saveState(state);
        return;
      }
      await updateConversationTitle(cid, newTitle, creds);
      state.status = status;
      state.lastWrittenTitle = newTitle;
      if ((state.lastUserTurns ?? 0) >= config.finalizeTurn) {
        state.summaryDraft = false;
      }
      saveState(state);
      updated++;
      console.log(`[REFORMAT] ${cid.slice(0, 8)} | "${newTitle}"`);
    });
    await Bun.sleep(120);
  }
  console.log(`\nReformatted ${updated} conversations.`);
}

async function cmdRetitle(convId: string, forcedStatus?: SessionStatus): Promise<void> {
  saveBridgeFromEnv();
  const creds = resolveCredentials();
  if (!creds) {
    console.error("No LS credentials available");
    process.exit(1);
  }
  const config = loadConfig();
  const shorthands = loadShorthands(config.shorthandsPath);
  const conv = await getConversation(convId, creds);
  const ctx = readTranscriptContext(resolveTranscriptPath(convId), config.slidingWindowUserMsgs);
  if (!ctx.exists) {
    console.error(`Transcript not found for ${convId}`);
    process.exit(1);
  }
  const oldTitle = conv.annotations?.title ?? conv.state?.summary ?? "";
  const existingState = loadState(convId);
  const prompt = buildPrompt({
    language: config.language,
    shorthands,
    workspacePaths: resolveProjectHints(conv.metadata?.projectId),
    currentTitle: oldTitle,
    currentProject: "",
    currentGoal: "",
    currentStep: "",
    originalTitle: existingState.originalTitle || conv.state?.summary,
    allowSummaryChange: "finalize",
    ctx,
    terminationReason: "NO_TOOL_CALL",
  });
  const res = await classifyWithHelium(config, prompt);
  if (!res) {
    console.error("Helium classification failed");
    process.exit(1);
  }
  await withConvLock(convId, 5000, async () => {
    const fresh = await getConversation(convId, creds);
    const state = loadState(convId);
    const finalStatus: SessionStatus =
      forcedStatus ?? (fresh.state?.runState === "RUN_STATE_RUNNING" ? "Running" : res.status);
    const summary = composeSummary(res.goal, res.step, config.language);
    const newTitle = formatTitle(res.project, finalStatus, summary, config);
    if (!state.originalTitle && (fresh.annotations?.title ?? "")) {
      state.originalTitle = fresh.annotations?.title;
    }
    await updateConversationTitle(convId, newTitle, creds);
    state.project = res.project;
    state.status = finalStatus;
    state.goal = res.goal;
    state.step = res.step;
    state.summary = summary;
    state.lastWrittenTitle = newTitle;
    state.summaryDraft = false;
    state.summaryTurn = ctx.userTurnCount;
    state.lastUserTurns = ctx.userTurnCount;
    state.lastHeliumAt = Date.now();
    state.lockedByUser = false;
    state.summaryLocked = false;
    saveState(state);
    console.log(`[RETITLE] ${convId.slice(0, 8)} | "${oldTitle}" ==> "${newTitle}"`);
  });
}

async function cmdBatchRename(
  dryRun: boolean,
  includeCurrent: boolean,
  force: boolean
): Promise<void> {
  saveBridgeFromEnv();
  const creds = resolveCredentials();
  if (!creds) {
    console.error("No LS credentials available");
    process.exit(1);
  }
  const config = loadConfig();
  const shorthands = loadShorthands(config.shorthandsPath);
  const selfId = process.env.ANTIGRAVITY_CONVERSATION_ID ?? "";
  const convs = await listConversations({ pageSize: 100, parentConversationId: "" }, creds);

  const ordered = [...convs].reverse();
  console.log(`Found ${ordered.length} top-level active conversations (dryRun=${dryRun}).\n`);

  interface Candidate {
    cid: string;
    oldTitle: string;
    summaryLocked: boolean;
    lockedProject: string;
    lockedGoal: string;
    lockedStep: string;
    ctx: ReturnType<typeof readTranscriptContext>;
    prompt: string;
  }

  const candidates: Candidate[] = [];
  for (const conv of ordered) {
    const cid = conv.id;
    if (cid === selfId && !includeCurrent) {
      console.log(`[SKIP self] ${cid.slice(0, 8)} (will be named by live Stop hook)`);
      continue;
    }
    if (conv.annotations?.archived) {
      console.log(`[SKIP archived] ${cid.slice(0, 8)}`);
      continue;
    }
    const oldTitle = conv.annotations?.title ?? conv.state?.summary ?? "";
    const state = reconcileAndDetectManualEdit(loadState(cid), conv.annotations?.title ?? "");
    if (!force && state.lockedByUser) {
      console.log(`[SKIP locked] ${cid.slice(0, 8)} | "${oldTitle}"`);
      continue;
    }
    const tpath = resolveTranscriptPath(cid);
    const ctx = readTranscriptContext(tpath, config.slidingWindowUserMsgs);
    if (!ctx.exists || ctx.userTurnCount === 0) {
      console.log(`[SKIP empty] ${cid.slice(0, 8)}`);
      continue;
    }
    const summaryLocked = !force && Boolean(state.summaryLocked);
    const projectHints = resolveProjectHints(conv.metadata?.projectId);
    const prompt = buildPrompt({
      language: config.language,
      shorthands,
      workspacePaths: projectHints,
      currentTitle: oldTitle,
      currentProject: summaryLocked ? (state.project ?? "") : "",
      currentGoal: summaryLocked ? (state.goal ?? state.summary ?? "") : "",
      currentStep: summaryLocked ? (state.step ?? "") : "",
      originalTitle: state.originalTitle || conv.state?.summary,
      allowSummaryChange: summaryLocked ? "locked" : "finalize",
      ctx,
      terminationReason: "NO_TOOL_CALL",
    });
    candidates.push({
      cid,
      oldTitle,
      summaryLocked,
      lockedProject: state.project ?? "",
      lockedGoal: state.goal ?? state.summary ?? "",
      lockedStep: state.step ?? "",
      ctx,
      prompt,
    });
  }

  const results = new Map<string, Awaited<ReturnType<typeof classifyWithHelium>>>();
  if (candidates.length > 0) {
    results.set(candidates[0].cid, await classifyWithHelium(config, candidates[0].prompt));
  }
  const rest = candidates.slice(1);
  const CONCURRENCY = 3;
  for (let i = 0; i < rest.length; i += CONCURRENCY) {
    const batch = rest.slice(i, i + CONCURRENCY);
    const batchOut = await Promise.all(
      batch.map(async (item) => [item.cid, await classifyWithHelium(config, item.prompt)] as const)
    );
    for (const [cid, res] of batchOut) results.set(cid, res);
  }

  let renamed = 0;
  let failed = 0;
  for (const item of candidates) {
    const res = results.get(item.cid);
    if (!res) {
      failed++;
      console.log(`[FAIL helium] ${item.cid.slice(0, 8)} | "${item.oldTitle}"`);
      continue;
    }
    const project = item.summaryLocked ? item.lockedProject || res.project : res.project;
    const goal = item.summaryLocked ? item.lockedGoal || res.goal : res.goal;
    const step = item.summaryLocked ? item.lockedStep : res.step;
    const summary = composeSummary(goal, step, config.language);

    if (dryRun) {
      const prev = loadState(item.cid);
      const previewStatus: SessionStatus = prev.status === "Running" ? "Running" : res.status;
      const newTitle = formatTitle(project, previewStatus, summary, config);
      console.log(`[DRY] ${item.cid.slice(0, 8)} | "${item.oldTitle}"  ==>  "${newTitle}"`);
      continue;
    }

    await withConvLock(item.cid, 5000, async () => {
      const fresh = await getConversation(item.cid, creds);
      const state = reconcileAndDetectManualEdit(loadState(item.cid), fresh.annotations?.title ?? "");
      if (!force && state.lockedByUser) {
        saveState(state);
        console.log(`[SKIP locked] ${item.cid.slice(0, 8)}`);
        return;
      }
      const finalStatus: SessionStatus =
        fresh.state?.runState === "RUN_STATE_RUNNING" || state.status === "Running"
          ? "Running"
          : res.status;
      const newTitle = formatTitle(project, finalStatus, summary, config);
      if (!state.originalTitle && (fresh.annotations?.title ?? "")) {
        state.originalTitle = fresh.annotations?.title;
      }
      await updateConversationTitle(item.cid, newTitle, creds);
      state.project = project;
      state.status = finalStatus;
      state.goal = goal;
      state.step = step;
      state.summary = summary;
      state.lastWrittenTitle = newTitle;
      state.summaryDraft = item.ctx.userTurnCount < config.finalizeTurn;
      state.summaryTurn = item.ctx.userTurnCount;
      state.lastUserTurns = item.ctx.userTurnCount;
      state.lastHeliumAt = Date.now();
      if (force) {
        state.lockedByUser = false;
        state.summaryLocked = false;
      }
      saveState(state);
      renamed++;
      console.log(`[SET] ${item.cid.slice(0, 8)} | "${item.oldTitle}"  ==>  "${newTitle}"`);
    });
    await Bun.sleep(200);
  }
  console.log(`\nDone: renamed=${renamed}, failed=${failed}, total_candidates=${candidates.length}`);
}

async function main(): Promise<void> {
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    console.log(HELP.trimEnd());
    return;
  }
  if (args[0] === "--cache-ls") {
    await cmdCacheLs();
  } else if (args[0] === "--status") {
    await cmdStatus();
  } else if (args[0] === "--reformat") {
    await cmdReformat();
  } else if (args[0] === "--retitle") {
    const id = requireIdArg(args[1], "--retitle");
    const statusIdx = args.indexOf("--status");
    let forcedStatus: SessionStatus | undefined;
    if (statusIdx >= 0) {
      const parsed = parseStrictStatus(args[statusIdx + 1]);
      if (!parsed) {
        console.error(
          `Invalid --status "${args[statusIdx + 1] ?? ""}". Expected one of: ${VALID_STATUSES.join(", ")}`
        );
        process.exit(2);
      }
      forcedStatus = parsed;
    }
    await cmdRetitle(id, forcedStatus);
  } else if (args[0] === "--unlock") {
    await cmdUnlock(requireIdArg(args[1], "--unlock"));
  } else if (args[0] === "--rollback") {
    await cmdRollback(requireIdArg(args[1], "--rollback"));
  } else if (args[0] === "--batch-rename") {
    await cmdBatchRename(
      args.includes("--dry-run"),
      args.includes("--include-current"),
      args.includes("--force")
    );
  } else {
    console.error(`Unknown option: ${args.join(" ")}\n`);
    console.error(HELP.trimEnd());
    process.exit(2);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

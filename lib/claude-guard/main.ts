#!/usr/bin/env bun
// claude-guard (cguard) — local telemetry and tracker firewall for Claude Desktop & Claude Code.
//
// Claude Desktop ignores its own `disableEssentialTelemetry`, `disableNonessentialTelemetry`
// and `disableNonessentialServices` config keys when signed into a regular (`1p`) Claude.ai
// account (`RBe()` strips keys whose scope is `["3p"]` only). However, it honors
// `egressProxyUrl` in both `1p` and `3p` modes and trusts the macOS System Keychain CA store.
//
// `claude-guard` runs a lightweight local HTTPS/WSS filter proxy on 127.0.0.1:8899 (via launchd,
// using certificates from the local mkcert CA) and wires Claude Desktop's `egressProxyUrl` to it
// so only Claude Desktop and its child Claude Code / MCP processes go through the filter, leaving
// the rest of macOS untouched.
//
// What it blocks (answering locally with 200/202/204 so queues flush and never retry):
//   - Anthropic Event Logging:  claude.ai/api/event_logging/*, api.anthropic.com/api/event_logging/*
//   - Datadog RUM & Logs:       claude.ai/api/v2/rum*, *.datadoghq.com, *.datadoghq.eu, *.ddog-gov.com
//   - Sentry Crash & Breadcrumbs: *.sentry.io, o1158394.ingest.us.sentry.io
//   - Intercom Widget & WSS:    *.intercom.io, *.intercomcdn.com (HTTP & WebSockets)
//   - Stripe Fingerprinting:    m.stripe.com, r.stripe.com, m.stripe.network
//   - Behavioral / Segment:     a.claude.ai, s-cdn.anthropic.com, /reflections/time_spent, ReportViewing
//   - Google Favicon / Play:    www.google.com/s2/favicons, *.gstatic.com/faviconV2, play.googleapis.com/log
//   - Boot Preconnect Ping:     assets-proxy.anthropic.com/claude-ai/v2/ping.txt
//
// What it allows:
//   - Authentication, bootstrap, account & organization settings
//   - Model inference, chat completions, token counting, Claude Code sessions
//   - Auto-updates (releases.claude.com, /api/desktop/darwin/update, downloads.claude.ai)
//   - Static UI bundles and user-configured MCP / Git / remote-control connections

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOME = homedir();
const PORT = Number(process.env.CLAUDE_GUARD_PORT || 8899);
const PROXY_URL = `http://127.0.0.1:${PORT}`;
const LABEL = "local.toolbox.claude-guard";
const PLIST_PATH = join(HOME, "Library", "LaunchAgents", `${LABEL}.plist`);
const STATE_DIR = process.env.CLAUDE_GUARD_STATE_DIR || join(HOME, ".local", "state", "claude-guard");
const STATS_FILE = join(STATE_DIR, "stats.json");
const RECENT_BLOCKED_FILE = join(STATE_DIR, "recent-blocked.json");
const LOG_FILE = join(HOME, "Library", "Logs", "claude-guard.log");

const CONFIG_LIB_DIR = join(HOME, "Library", "Application Support", "Claude-3p", "configLibrary");
const CONFIG_META_FILE = join(CONFIG_LIB_DIR, "_meta.json");
const GUARD_PROFILE_ID = "00000000-0000-4000-8000-000000000001";
const GUARD_PROFILE_FILE = join(CONFIG_LIB_DIR, `${GUARD_PROFILE_ID}.json`);

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const PROXY_SCRIPT = join(SELF_DIR, "proxy.mjs");

const CSI = "\x1b[";
const plain = process.env.NO_COLOR !== undefined || !process.stdout.isTTY;
const wrap = (code: string) => (s: string) => (plain ? s : `${CSI}${code}m${s}${CSI}0m`);
const C = {
	bold: wrap("1"),
	dim: wrap("2"),
	red: wrap("31"),
	green: wrap("32"),
	yellow: wrap("33"),
	cyan: wrap("36"),
	magenta: wrap("35"),
};

const HELP = `${C.bold("claude-guard")} (${C.bold("cguard")}) — telemetry & tracker firewall for Claude Desktop & Claude CLI

  ${C.cyan("cguard")}                     show status, blocked/allowed totals, and recent blocked requests
  ${C.cyan("cguard status")}              same as above
  ${C.cyan("cguard on")} ${C.dim("[--no-restart]")}   enable the firewall, start the launchd agent, wire Claude Desktop
  ${C.cyan("cguard off")} ${C.dim("[--no-restart]")}  disable the firewall and restore direct connection
  ${C.cyan("cguard events")} ${C.dim("[limit]")}      list top blocked telemetry event names (default: top 30)
  ${C.cyan("cguard log")} ${C.dim("[--blocked]")}     follow the live traffic log (${C.dim("--blocked")} for blocked only)
  ${C.cyan("cguard reset")}               reset accumulated counters
  ${C.cyan("cguard uninstall")}           disable firewall and remove the launchd agent
  ${C.cyan("cguard --shell-init")}        print zsh/bash wrapper so terminal \`claude\` routes through the firewall
  ${C.cyan("cguard --help")}              show this help

${C.dim("How it works:")}
  ${C.dim("Runs a local TLS filter proxy on")} ${PROXY_URL} ${C.dim("(launchd agent")} ${LABEL}${C.dim(")")}
  ${C.dim("and sets")} egressProxyUrl ${C.dim("in")} ~/Library/Application Support/Claude-3p/configLibrary/
  ${C.dim("plus wraps terminal")} claude ${C.dim("via")} eval "$(cguard --shell-init)" ${C.dim("in ~/.zshrc.")}

${C.dim("Files:")}
  ~/.local/state/claude-guard/stats.json           accumulated counters by category, host & event name
  ~/.local/state/claude-guard/recent-blocked.json  last 50 blocked requests
  ~/Library/Logs/claude-guard.log                  live request log (auto-rotated at 10 MB)
  ~/Library/LaunchAgents/${LABEL}.plist`;

interface CategoryStat {
	count: number;
	bytes?: number;
	events?: number;
	reqBytes?: number;
	resBytes?: number;
}

interface Stats {
	startedAt: string;
	updatedAt: string;
	totalBlockedRequests: number;
	totalBlockedBytes: number;
	totalBlockedEvents: number;
	totalAllowedRequests: number;
	totalAllowedReqBytes: number;
	totalAllowedResBytes: number;
	blockedByCategory: Record<string, CategoryStat>;
	allowedByCategory: Record<string, CategoryStat>;
	blockedByHost: Record<string, { count: number; bytes: number }>;
	blockedEventNames: Record<string, number>;
}

interface RecentBlockedItem {
	timestamp: string;
	category: string;
	method: string;
	url: string;
	bytes: number;
	events?: string[];
	totalEventsInBatch?: number;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatNum(n: number): string {
	return n.toLocaleString("en-US");
}

function findNodeBinary(): string {
	for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
		if (existsSync(candidate)) return candidate;
	}
	try {
		return execFileSync("which", ["node"], { encoding: "utf8" }).trim();
	} catch {
		return "/opt/homebrew/bin/node";
	}
}

function uidDomain(): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : 501;
	return `gui/${uid}`;
}

function agentPid(): number | null {
	try {
		const out = execFileSync("launchctl", ["print", `${uidDomain()}/${LABEL}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const m = /pid\s*=\s*(\d+)/.exec(out);
		return m?.[1] ? Number(m[1]) : null;
	} catch {
		return null;
	}
}

async function probeProxy(): Promise<{ ok: boolean; pid?: number; stats?: Stats; recentBlocked?: RecentBlockedItem[] }> {
	try {
		const res = await fetch(`${PROXY_URL}/__claude_guard_status`, {
			signal: AbortSignal.timeout(800),
		});
		if (!res.ok) return { ok: false };
		return (await res.json()) as { ok: boolean; pid?: number; stats?: Stats; recentBlocked?: RecentBlockedItem[] };
	} catch {
		return { ok: false };
	}
}

function isConfigWired(): { wired: boolean; proxyUrl?: string } {
	try {
		const meta = JSON.parse(readFileSync(CONFIG_META_FILE, "utf8")) as { appliedId?: string };
		if (!meta.appliedId) return { wired: false };
		const cfgPath = join(CONFIG_LIB_DIR, `${meta.appliedId}.json`);
		const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { egressProxyUrl?: string };
		return {
			wired: cfg.egressProxyUrl === PROXY_URL,
			proxyUrl: cfg.egressProxyUrl,
		};
	} catch {
		return { wired: false };
	}
}

function wireConfig(): void {
	mkdirSync(CONFIG_LIB_DIR, { recursive: true });
	let appliedId = GUARD_PROFILE_ID;
	try {
		const meta = JSON.parse(readFileSync(CONFIG_META_FILE, "utf8")) as { appliedId?: string };
		if (meta.appliedId) appliedId = meta.appliedId;
	} catch {}

	const profilePath = join(CONFIG_LIB_DIR, `${appliedId}.json`);
	let existing: Record<string, unknown> = {};
	try {
		existing = JSON.parse(readFileSync(profilePath, "utf8")) as Record<string, unknown>;
	} catch {}

	existing.egressProxyUrl = PROXY_URL;
	writeFileSync(profilePath, `${JSON.stringify(existing, null, 2)}\n`);
	writeFileSync(CONFIG_META_FILE, `${JSON.stringify({ appliedId }, null, 2)}\n`);
}

function unwireConfig(): void {
	try {
		const meta = JSON.parse(readFileSync(CONFIG_META_FILE, "utf8")) as { appliedId?: string };
		if (!meta.appliedId) return;
		const profilePath = join(CONFIG_LIB_DIR, `${meta.appliedId}.json`);
		const existing = JSON.parse(readFileSync(profilePath, "utf8")) as Record<string, unknown>;
		if (existing.egressProxyUrl === PROXY_URL) {
			delete existing.egressProxyUrl;
		}
		if (Object.keys(existing).length === 0) {
			rmSync(profilePath, { force: true });
			rmSync(CONFIG_META_FILE, { force: true });
		} else {
			writeFileSync(profilePath, `${JSON.stringify(existing, null, 2)}\n`);
		}
	} catch {}
}

function claudeRunning(): boolean {
	try {
		execFileSync("pgrep", ["-f", "/Applications/Claude.app/Contents/MacOS/Claude"], {
			stdio: "ignore",
		});
		return true;
	} catch {
		return false;
	}
}

function restartClaudeDesktop(): void {
	const wasRunning = claudeRunning();
	if (!wasRunning) return;
	console.log(C.dim("  restarting Claude Desktop..."));
	try {
		execFileSync("osascript", ["-e", 'quit app "Claude"'], { stdio: "ignore", timeout: 4000 });
	} catch {}
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline && claudeRunning()) {
		Bun.sleepSync(150);
	}
	if (claudeRunning()) {
		try {
			execFileSync("killall", ["Claude"], { stdio: "ignore" });
			Bun.sleepSync(400);
		} catch {}
	}
	try {
		execFileSync("open", ["-a", "/Applications/Claude.app"], { stdio: "ignore" });
	} catch {}
}

function stopAgent(): void {
	try {
		execFileSync("launchctl", ["bootout", `${uidDomain()}/${LABEL}`], { stdio: "ignore" });
	} catch {}
}

function installAndStartAgent(): void {
	mkdirSync(STATE_DIR, { recursive: true });
	mkdirSync(dirname(PLIST_PATH), { recursive: true });
	mkdirSync(dirname(LOG_FILE), { recursive: true });

	const nodeBin = findNodeBinary();
	const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${nodeBin}</string>
		<string>${PROXY_SCRIPT}</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>CLAUDE_GUARD_PORT</key>
		<string>${PORT}</string>
		<key>CLAUDE_GUARD_STATE_DIR</key>
		<string>${STATE_DIR}</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>StandardOutPath</key>
	<string>${LOG_FILE}</string>
	<key>StandardErrorPath</key>
	<string>${LOG_FILE}</string>
</dict>
</plist>
`;
	writeFileSync(PLIST_PATH, plist);
	stopAgent();
	execFileSync("launchctl", ["bootstrap", uidDomain(), PLIST_PATH], { stdio: "ignore" });
}

function loadDiskStats(): Stats | null {
	try {
		return JSON.parse(readFileSync(STATS_FILE, "utf8")) as Stats;
	} catch {
		return null;
	}
}

function loadDiskRecent(): RecentBlockedItem[] {
	try {
		return JSON.parse(readFileSync(RECENT_BLOCKED_FILE, "utf8")) as RecentBlockedItem[];
	} catch {
		return [];
	}
}

const CATEGORY_LABELS: Record<string, string> = {
	"anthropic-telemetry": "Anthropic Event Logging (/api/event_logging)",
	"datadog-rum": "Datadog RUM & Logs (/api/v2/rum, datadoghq.com)",
	"intercom-tracker": "Intercom Widget, Metrics & WebSockets",
	"stripe-fingerprinting": "Stripe Device & Behavioral Fingerprinting",
	"anthropic-behavioral-tracker": "Anthropic Attention & Segment Beacons",
	"sentry": "Sentry Crash & Breadcrumb Envelopes",
	"google-telemetry-and-favicons": "Google Favicon Leak & Play Telemetry",
	"boot-preconnect-ping": "Boot Preconnect Ping (assets-proxy)",
};

function mkcertRootCA(): string {
	const defaultPath = join(HOME, "Library", "Application Support", "mkcert", "rootCA.pem");
	if (existsSync(defaultPath)) return defaultPath;
	try {
		const out = execFileSync("mkcert", ["-CAROOT"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (out) {
			const p = join(out, "rootCA.pem");
			if (existsSync(p)) return p;
		}
	} catch {}
	return defaultPath;
}

function isCliShellWired(): boolean {
	if (process.env.CLAUDE_GUARD_SHELL_INIT === "1") return true;
	const candidates = [
		join(HOME, ".config", "zsh", "zshrc"),
		join(HOME, ".zshrc"),
	];
	for (const p of candidates) {
		try {
			if (existsSync(p) && readFileSync(p, "utf8").includes("--shell-init")) {
				const content = readFileSync(p, "utf8");
				if (content.includes("cguard --shell-init") || content.includes("claude-guard --shell-init")) {
					return true;
				}
			}
		} catch {}
	}
	return false;
}

function cmdShellInit(): void {
	const caPath = mkcertRootCA();
	console.log(`export CLAUDE_GUARD_SHELL_INIT=1
function claude {
	if nc -z 127.0.0.1 ${PORT} 2>/dev/null; then
		HTTPS_PROXY="${PROXY_URL}" \\
		HTTP_PROXY="${PROXY_URL}" \\
		NO_PROXY="localhost,127.0.0.1,::1" \\
		NODE_EXTRA_CA_CERTS="${caPath}" \\
		command claude "$@"
	else
		command claude "$@"
	fi
}`);
}

async function cmdStatus(): Promise<void> {
	const live = await probeProxy();
	const lctlPid = agentPid();
	const cfg = isConfigWired();
	const cliWired = isCliShellWired();
	const appUp = claudeRunning();

	const stats = live.stats ?? loadDiskStats();
	const recent = live.recentBlocked ?? loadDiskRecent();

	const proxyState = live.ok
		? `${C.green("● running")} ${C.dim(`(pid ${live.pid ?? lctlPid ?? "?"}, ${PROXY_URL})`)}`
		: `${C.red("○ stopped")} ${C.dim(`(${PROXY_URL})`)}`;

	const configState = cfg.wired
		? `${C.green("● wired")} ${C.dim(`(egressProxyUrl → ${PROXY_URL})`)}`
		: `${C.yellow("○ direct / bypassed")}${cfg.proxyUrl ? ` ${C.dim(`(${cfg.proxyUrl})`)}` : ""}`;

	const cliState =
		cliWired && live.ok
			? `${C.green("● wired")} ${C.dim(`(HTTPS_PROXY → ${PROXY_URL} via --shell-init)`)}`
			: cliWired
				? `${C.yellow("○ standby")} ${C.dim("(wrapper active, proxy stopped → direct fallback)")}`
				: `${C.yellow("○ not wired")} ${C.dim('(add eval "$(cguard --shell-init)" to ~/.zshrc)')}`;

	const appState = appUp ? C.green("running") : C.dim("not running");

	console.log(`${C.bold("claude-guard")} — Telemetry & Tracker Firewall`);
	console.log(`  Proxy daemon:    ${proxyState}`);
	console.log(`  Claude Desktop:  ${configState}  ${C.dim(`[app: ${appState}]`)}`);
	console.log(`  Claude CLI:      ${cliState}`);

	if (!stats) {
		console.log(`\n  ${C.dim("No statistics recorded yet.")}`);
		return;
	}

	console.log();
	console.log(
		`  ${C.bold("Blocked Total:")}   ${C.red(C.bold(formatNum(stats.totalBlockedRequests)))} requests  |  ` +
			`${C.red(C.bold(formatBytes(stats.totalBlockedBytes)))} payload stopped  |  ` +
			`${C.yellow(C.bold(formatNum(stats.totalBlockedEvents)))} telemetry events dropped`,
	);
	console.log(
		`  ${C.bold("Allowed Total:")}   ${C.green(formatNum(stats.totalAllowedRequests))} requests  |  ` +
			`${C.dim(`${formatBytes(stats.totalAllowedReqBytes)} sent / ${formatBytes(stats.totalAllowedResBytes)} received`)}`,
	);

	const blockedEntries = Object.entries(stats.blockedByCategory || {}).sort((a, b) => b[1].count - a[1].count);
	if (blockedEntries.length > 0) {
		console.log(`\n${C.bold("Blocked by Channel:")}`);
		for (const [cat, info] of blockedEntries) {
			const label = CATEGORY_LABELS[cat] ?? cat;
			const evPart = info.events ? ` ${C.dim(`(${formatNum(info.events)} events)`)}` : "";
			console.log(
				`  ${C.red(formatNum(info.count).padStart(6))}x  ${formatBytes(info.bytes ?? 0).padStart(9)}  ${C.bold(cat.padEnd(30))} ${C.dim(label)}${evPart}`,
			);
		}
	}

	const allowedEntries = Object.entries(stats.allowedByCategory || {}).sort((a, b) => b[1].count - a[1].count);
	if (allowedEntries.length > 0) {
		console.log(`\n${C.bold("Allowed by Category:")}`);
		for (const [cat, info] of allowedEntries) {
			console.log(
				`  ${C.green(formatNum(info.count).padStart(6))}x  ${formatBytes((info.reqBytes ?? 0) + (info.resBytes ?? 0)).padStart(9)}  ${cat}`,
			);
		}
	}

	if (recent.length > 0) {
		console.log(`\n${C.bold("Last Intercepted & Blocked:")}`);
		for (const item of recent.slice(-6)) {
			const time = (item.timestamp || "").slice(11, 19) || "--:--:--";
			const urlStr = item.url || "";
			const shortUrl = urlStr.length > 68 ? `${urlStr.slice(0, 65)}...` : urlStr;
			const evNote = item.totalEventsInBatch ? ` ${C.yellow(`[${item.totalEventsInBatch} ev]`)}` : "";
			console.log(
				`  ${C.dim(time)}  ${C.red((item.category || "telemetry").padEnd(28))} ${(item.method || "POST").padEnd(4)} ${shortUrl} ${C.dim(`(${formatBytes(item.bytes ?? 0)})`)}${evNote}`,
			);
		}
	}
}

async function cmdEvents(limit = 30): Promise<void> {
	const live = await probeProxy();
	const stats = live.stats ?? loadDiskStats();
	if (!stats || Object.keys(stats.blockedEventNames || {}).length === 0) {
		console.log(C.dim("No blocked telemetry events recorded yet."));
		return;
	}
	const sorted = Object.entries(stats.blockedEventNames).sort((a, b) => b[1] - a[1]);
	console.log(
		`${C.bold(`Top ${Math.min(limit, sorted.length)} Blocked Telemetry Events`)} ${C.dim(`(out of ${sorted.length} distinct event types, ${formatNum(stats.totalBlockedEvents)} total)`)}:\n`,
	);
	for (const [name, count] of sorted.slice(0, limit)) {
		console.log(`  ${C.red(formatNum(count).padStart(7))}x  ${name}`);
	}
}

async function cmdOn(restart = true): Promise<void> {
	installAndStartAgent();
	wireConfig();
	for (let i = 0; i < 15; i++) {
		const res = await probeProxy();
		if (res.ok) break;
		Bun.sleepSync(150);
	}
	if (restart) restartClaudeDesktop();
	console.log(`${C.green("✓")} claude-guard enabled on ${PROXY_URL}`);
	await cmdStatus();
}

async function cmdOff(restart = true): Promise<void> {
	unwireConfig();
	stopAgent();
	if (restart) restartClaudeDesktop();
	console.log(`${C.yellow("○")} claude-guard disabled; Claude Desktop now connects directly.`);
}

async function cmdUninstall(): Promise<void> {
	unwireConfig();
	stopAgent();
	if (existsSync(PLIST_PATH)) unlinkSync(PLIST_PATH);
	restartClaudeDesktop();
	console.log(`${C.yellow("○")} claude-guard launchd agent removed and direct connection restored.`);
}

async function cmdReset(): Promise<void> {
	mkdirSync(STATE_DIR, { recursive: true });
	const empty: Stats = {
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		totalBlockedRequests: 0,
		totalBlockedBytes: 0,
		totalBlockedEvents: 0,
		totalAllowedRequests: 0,
		totalAllowedReqBytes: 0,
		totalAllowedResBytes: 0,
		blockedByCategory: {},
		allowedByCategory: {},
		blockedByHost: {},
		blockedEventNames: {},
	};
	writeFileSync(STATS_FILE, JSON.stringify(empty, null, 2));
	writeFileSync(RECENT_BLOCKED_FILE, "[]");
	const live = await probeProxy();
	if (live.pid) {
		try {
			process.kill(live.pid, "SIGUSR1");
		} catch {}
	}
	console.log(`${C.green("✓")} Statistics reset.`);
}

function cmdLog(blockedOnly: boolean): void {
	if (!existsSync(LOG_FILE)) {
		console.log(C.dim(`Log file not created yet: ${LOG_FILE}`));
		return;
	}
	if (blockedOnly) {
		const child = spawn("sh", ["-c", `tail -n 40 -F "${LOG_FILE}" | grep --line-buffered "\\[BLOCKED"`], {
			stdio: "inherit",
		});
		child.on("exit", (code) => process.exit(code ?? 0));
	} else {
		const child = spawn("tail", ["-n", "40", "-F", LOG_FILE], { stdio: "inherit" });
		child.on("exit", (code) => process.exit(code ?? 0));
	}
}

const args = process.argv.slice(2);
const noRestart = args.includes("--no-restart");
const blockedOnly = args.includes("--blocked");
const pos = args.filter((a) => !a.startsWith("-"));
const cmd = pos[0] ?? "status";

if (args.includes("-h") || args.includes("--help") || cmd === "help") {
	console.log(HELP);
	process.exit(0);
}

if (args.includes("--shell-init") || cmd === "shell-init") {
	cmdShellInit();
	process.exit(0);
}

switch (cmd) {
	case "status":
	case "st":
		await cmdStatus();
		break;
	case "on":
	case "enable":
	case "start":
	case "install":
		await cmdOn(!noRestart);
		break;
	case "off":
	case "disable":
	case "stop":
		await cmdOff(!noRestart);
		break;
	case "uninstall":
		await cmdUninstall();
		break;
	case "events":
	case "top":
		await cmdEvents(pos[1] ? Number(pos[1]) : 30);
		break;
	case "log":
	case "logs":
		cmdLog(blockedOnly);
		break;
	case "reset":
		await cmdReset();
		break;
	default:
		console.error(`${C.red("claude-guard:")} unknown command "${cmd}" (see --help)`);
		process.exit(1);
}

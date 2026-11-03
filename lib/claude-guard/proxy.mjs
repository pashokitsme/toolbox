#!/usr/bin/env node
// Local HTTPS/WSS filter proxy for Claude Desktop & Claude Code.
// Blocks telemetry, crash dumps, RUM, Intercom, Stripe fingerprinting, and behavioral beacons
// while passing through authentication, model inference, and auto-updates.

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const HOME = os.homedir();
const PORT = Number(process.env.CLAUDE_GUARD_PORT || 8899);
const STATE_DIR = process.env.CLAUDE_GUARD_STATE_DIR || path.join(HOME, ".local", "state", "claude-guard");
const CERT_DIR = path.join(STATE_DIR, "certs");
const STATS_FILE = path.join(STATE_DIR, "stats.json");
const RECENT_BLOCKED_FILE = path.join(STATE_DIR, "recent-blocked.json");
const LOG_FILE = path.join(HOME, "Library", "Logs", "claude-guard.log");
const MAX_LOG_BYTES = 10 * 1024 * 1024; // 10 MB rotation

fs.mkdirSync(CERT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });

const CERT_HOSTS = [
	"claude.ai", "*.claude.ai",
	"anthropic.com", "*.anthropic.com",
	"claude.com", "*.claude.com", "*.mcp.claude.com",
	"claudeusercontent.com", "*.claudeusercontent.com",
	"sentry.io", "*.sentry.io", "*.ingest.us.sentry.io",
	"datadoghq.com", "*.datadoghq.com", "datadoghq.eu", "*.datadoghq.eu", "ddog-gov.com", "*.ddog-gov.com",
	"intercom.io", "*.intercom.io", "intercomcdn.com", "*.intercomcdn.com",
	"stripe.com", "*.stripe.com", "stripe.network", "*.stripe.network",
	"google.com", "*.google.com", "gstatic.com", "*.gstatic.com",
	"googleapis.com", "*.googleapis.com", "cloudflare.com", "*.cloudflare.com", "jsdelivr.net", "*.jsdelivr.net",
	"localhost", "127.0.0.1",
];

function findMkcert() {
	for (const candidate of ["/opt/homebrew/bin/mkcert", "/usr/local/bin/mkcert", "mkcert"]) {
		try {
			execFileSync(candidate, ["-version"], { stdio: "ignore" });
			return candidate;
		} catch {}
	}
	return "mkcert";
}

const MKCERT_BIN = findMkcert();
const defaultCertPath = path.join(CERT_DIR, "cert.pem");
const defaultKeyPath = path.join(CERT_DIR, "key.pem");

if (!fs.existsSync(defaultCertPath) || !fs.existsSync(defaultKeyPath)) {
	execFileSync(MKCERT_BIN, ["-cert-file", defaultCertPath, "-key-file", defaultKeyPath, ...CERT_HOSTS], {
		stdio: "ignore",
	});
}

const defaultCert = fs.readFileSync(defaultCertPath);
const defaultKey = fs.readFileSync(defaultKeyPath);
const defaultCtx = tls.createSecureContext({ cert: defaultCert, key: defaultKey });

const coveredPatterns = [
	/^claude\.ai$/i, /^[^.]+\.claude\.ai$/i,
	/^anthropic\.com$/i, /^[^.]+\.anthropic\.com$/i,
	/^claude\.com$/i, /^[^.]+\.claude\.com$/i, /^[^.]+\.mcp\.claude\.com$/i,
	/^claudeusercontent\.com$/i, /^[^.]+\.claudeusercontent\.com$/i,
	/^sentry\.io$/i, /^[^.]+\.sentry\.io$/i, /^[^.]+\.ingest\.us\.sentry\.io$/i,
	/^datadoghq\.com$/i, /^[^.]+\.datadoghq\.com$/i, /^datadoghq\.eu$/i, /^[^.]+\.datadoghq\.eu$/i,
	/^ddog-gov\.com$/i, /^[^.]+\.ddog-gov\.com$/i,
	/^intercom\.io$/i, /^[^.]+\.intercom\.io$/i, /^intercomcdn\.com$/i, /^[^.]+\.intercomcdn\.com$/i,
	/^stripe\.com$/i, /^[^.]+\.stripe\.com$/i, /^stripe\.network$/i, /^[^.]+\.stripe\.network$/i,
	/^google\.com$/i, /^[^.]+\.google\.com$/i, /^gstatic\.com$/i, /^[^.]+\.gstatic\.com$/i,
	/^googleapis\.com$/i, /^[^.]+\.googleapis\.com$/i,
	/^cloudflare\.com$/i, /^[^.]+\.cloudflare\.com$/i, /^jsdelivr\.net$/i, /^[^.]+\.jsdelivr\.net$/i,
	/^localhost$/i, /^127\.0\.0\.1$/,
];

const dynamicContexts = new Map();

function getContextForHost(servername) {
	if (!servername) return defaultCtx;
	if (coveredPatterns.some((re) => re.test(servername))) return defaultCtx;
	if (dynamicContexts.has(servername)) return dynamicContexts.get(servername);
	try {
		const safeName = servername.replace(/[^a-zA-Z0-9._-]/g, "_");
		const certPath = path.join(CERT_DIR, `dyn_${safeName}.pem`);
		const keyPath = path.join(CERT_DIR, `dyn_${safeName}-key.pem`);
		if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
			execFileSync(MKCERT_BIN, ["-cert-file", certPath, "-key-file", keyPath, servername], {
				stdio: "ignore",
			});
		}
		const ctx = tls.createSecureContext({
			cert: fs.readFileSync(certPath),
			key: fs.readFileSync(keyPath),
		});
		dynamicContexts.set(servername, ctx);
		return ctx;
	} catch {
		return defaultCtx;
	}
}

function emptyStats() {
	return {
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
}

function loadStats() {
	try {
		return { ...emptyStats(), ...JSON.parse(fs.readFileSync(STATS_FILE, "utf8")) };
	} catch {
		return emptyStats();
	}
}

function loadRecentBlocked() {
	try {
		const arr = JSON.parse(fs.readFileSync(RECENT_BLOCKED_FILE, "utf8"));
		return Array.isArray(arr) ? arr : [];
	} catch {
		return [];
	}
}

let stats = loadStats();
let recentBlocked = loadRecentBlocked();
let flushTimer = null;

function scheduleFlush() {
	if (flushTimer) return;
	flushTimer = setTimeout(() => {
		flushTimer = null;
		try {
			stats.updatedAt = new Date().toISOString();
			const tmpStats = `${STATS_FILE}.tmp`;
			fs.writeFileSync(tmpStats, JSON.stringify(stats, null, 2));
			fs.renameSync(tmpStats, STATS_FILE);

			const tmpRecent = `${RECENT_BLOCKED_FILE}.tmp`;
			fs.writeFileSync(tmpRecent, JSON.stringify(recentBlocked.slice(-50), null, 2));
			fs.renameSync(tmpRecent, RECENT_BLOCKED_FILE);
		} catch {}
	}, 500);
}

// Re-read stats on SIGUSR1 (used by `claude-guard reset`)
process.on("SIGUSR1", () => {
	stats = loadStats();
	recentBlocked = loadRecentBlocked();
});

function logLine(msg) {
	const line = `${new Date().toISOString()} ${msg}\n`;
	try {
		if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
			fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
		}
		fs.appendFileSync(LOG_FILE, line);
	} catch {}
}

export function classifyRequest(host, pathname) {
	const h = (host || "").toLowerCase().split(":")[0];
	const p = pathname || "/";

	// 1. Anthropic Event Logging (claude.ai & api.anthropic.com)
	if (p.startsWith("/api/event_logging")) {
		return {
			block: true,
			category: "anthropic-telemetry",
			reason: "Anthropic Event Logging (/api/event_logging)",
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ ok: true }),
		};
	}

	// 2. Datadog RUM & Direct Log Intake (claude.ai/api/v2/rum & *.datadoghq.com)
	if (p.startsWith("/api/v2/rum") || h.includes("datadoghq.") || h.includes("ddog-gov.com")) {
		return {
			block: true,
			category: "datadog-rum",
			reason: "Datadog RUM & Log Intake",
			status: 202,
			contentType: "application/json",
			body: JSON.stringify({ status: "ok" }),
		};
	}

	// 3. Sentry Crash & Breadcrumb Collector
	if (h === "sentry.io" || h.endsWith(".sentry.io")) {
		return {
			block: true,
			category: "sentry",
			reason: "Sentry Crash & Breadcrumb Collector",
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ id: "00000000000000000000000000000000" }),
		};
	}

	// 4. Boot Preconnect Ping
	if (h === "assets-proxy.anthropic.com" && p.startsWith("/claude-ai/v2/ping.txt")) {
		return {
			block: true,
			category: "boot-preconnect-ping",
			reason: "Boot Preconnect Ping (assets-proxy.anthropic.com)",
			status: 200,
			contentType: "text/plain",
			body: "ok",
		};
	}

	// 5. Google / GStatic Connector Favicons & Play Telemetry Log
	if (
		(h === "www.google.com" && p.startsWith("/s2/favicons")) ||
		(h.endsWith("gstatic.com") && p.startsWith("/faviconV2")) ||
		(h === "play.googleapis.com" && p.startsWith("/log"))
	) {
		return {
			block: true,
			category: "google-telemetry-and-favicons",
			reason: "Google Favicon Leak & Play Telemetry",
			status: 204,
			contentType: "text/plain",
			body: "",
		};
	}

	// 6. Intercom Widget, Metrics & WebSockets
	if (h.endsWith("intercom.io") || h.endsWith("intercomcdn.com")) {
		return {
			block: true,
			category: "intercom-tracker",
			reason: "Intercom Messenger & Metrics Tracker",
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({}),
		};
	}

	// 7. Stripe Device Fingerprinting & Behavioral Beacons
	if (h === "m.stripe.com" || h === "r.stripe.com" || h === "m.stripe.network") {
		return {
			block: true,
			category: "stripe-fingerprinting",
			reason: "Stripe Device Fingerprinting Beacon",
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({}),
		};
	}

	// 8. Additional Anthropic Behavioral & Segment Trackers
	if (
		h === "a.claude.ai" ||
		h === "s-cdn.anthropic.com" ||
		p.endsWith("/reflections/time_spent") ||
		p.includes("ConversationService/ReportViewing")
	) {
		return {
			block: true,
			category: "anthropic-behavioral-tracker",
			reason: "Anthropic Behavioral / Attention / Segment Tracker",
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({}),
		};
	}

	// Categorize allowed requests
	let category = "app-other";
	if (h === "releases.claude.com" || p.startsWith("/api/desktop/darwin/update") || p.startsWith("/api/desktop/")) {
		category = "auto-updater";
	} else if (p.includes("/chat_conversations") || p.includes("/completion") || p.startsWith("/v1/messages")) {
		category = "model-inference-and-chat";
	} else if (
		p.startsWith("/api/auth") ||
		p.startsWith("/api/account") ||
		p.startsWith("/api/organizations") ||
		p.startsWith("/api/bootstrap") ||
		p.startsWith("/api/settings")
	) {
		category = "auth-and-account-state";
	} else if (
		p.startsWith("/assets/") ||
		p.endsWith(".js") ||
		p.endsWith(".css") ||
		p.endsWith(".woff2") ||
		p.endsWith(".svg") ||
		p.endsWith(".png")
	) {
		category = "ui-static-asset";
	} else if (h === "downloads.claude.ai") {
		category = "model-catalog-or-bundle";
	}

	return {
		block: false,
		category,
		reason: `Allowed (${category})`,
	};
}

function recordBlocked(category, host, method, url, reqBytes, eventNames = []) {
	stats.totalBlockedRequests++;
	stats.totalBlockedBytes += reqBytes;
	stats.totalBlockedEvents += eventNames.length;

	const cat = stats.blockedByCategory[category] || { count: 0, bytes: 0, events: 0 };
	cat.count++;
	cat.bytes += reqBytes;
	cat.events += eventNames.length;
	stats.blockedByCategory[category] = cat;

	const hStat = stats.blockedByHost[host] || { count: 0, bytes: 0 };
	hStat.count++;
	hStat.bytes += reqBytes;
	stats.blockedByHost[host] = hStat;

	for (const evName of eventNames) {
		const key = `${host} :: ${evName}`;
		stats.blockedEventNames[key] = (stats.blockedEventNames[key] || 0) + 1;
	}

	recentBlocked.push({
		timestamp: new Date().toISOString(),
		category,
		method,
		url,
		bytes: reqBytes,
		events: eventNames.length ? eventNames.slice(0, 8) : undefined,
		totalEventsInBatch: eventNames.length || undefined,
	});
	if (recentBlocked.length > 50) recentBlocked = recentBlocked.slice(-50);
	scheduleFlush();
}

function recordAllowed(category, reqBytes, resBytes) {
	stats.totalAllowedRequests++;
	stats.totalAllowedReqBytes += reqBytes;
	stats.totalAllowedResBytes += resBytes;

	const cat = stats.allowedByCategory[category] || { count: 0, reqBytes: 0, resBytes: 0 };
	cat.count++;
	cat.reqBytes += reqBytes;
	cat.resBytes += resBytes;
	stats.allowedByCategory[category] = cat;
	scheduleFlush();
}

function handleDecryptedRequest(req, res, isTls = true) {
	const startMs = Date.now();
	const hostHeader = req.headers.host || "unknown";
	const [hostname, portStr] = hostHeader.split(":");
	const port = portStr ? Number(portStr) : isTls ? 443 : 80;
	const fullUrl = `${isTls ? "https" : "http"}://${hostHeader}${req.url}`;

	let parsedUrl;
	try {
		parsedUrl = new URL(fullUrl);
	} catch {
		parsedUrl = { pathname: req.url || "/", search: "" };
	}

	const reqChunks = [];
	req.on("data", (chunk) => reqChunks.push(chunk));
	req.on("end", () => {
		const reqBodyBuf = Buffer.concat(reqChunks);
		const decision = classifyRequest(hostname, parsedUrl.pathname);

		if (decision.block) {
			const eventNames = [];
			if (reqBodyBuf.length > 0) {
				try {
					const parsed = JSON.parse(reqBodyBuf.toString("utf8"));
					if (Array.isArray(parsed?.events)) {
						for (const e of parsed.events) {
							eventNames.push(e?.event_data?.event_name || e?.event_type || "unknown");
						}
					} else if (Array.isArray(parsed)) {
						for (const e of parsed) {
							if (e?.message) eventNames.push(e.message);
						}
					}
				} catch {}
			}

			const bodyBuf = Buffer.from(decision.body || "");
			res.writeHead(decision.status, {
				"Content-Type": decision.contentType,
				"Content-Length": String(bodyBuf.length),
				"Access-Control-Allow-Origin": req.headers.origin || "*",
				"Access-Control-Allow-Credentials": "true",
			});
			res.end(bodyBuf);

			recordBlocked(decision.category, hostname, req.method, fullUrl, reqBodyBuf.length, eventNames);
			logLine(
				`[BLOCKED:${decision.category}] ${req.method} ${fullUrl} (${reqBodyBuf.length}B)${
					eventNames.length ? ` | ${eventNames.length} events: ${eventNames.slice(0, 6).join(", ")}` : ""
				}`,
			);
			return;
		}

		const forwardHeaders = { ...req.headers };
		delete forwardHeaders["proxy-connection"];
		delete forwardHeaders["proxy-authorization"];

		const transport = isTls ? https : http;
		const upReq = transport.request(
			{
				hostname,
				port,
				path: req.url,
				method: req.method,
				headers: forwardHeaders,
				servername: hostname,
			},
			(upRes) => {
				res.writeHead(upRes.statusCode || 200, upRes.headers);
				let resBytes = 0;
				upRes.on("data", (chunk) => {
					resBytes += chunk.length;
					res.write(chunk);
				});
				upRes.on("end", () => {
					res.end();
					recordAllowed(decision.category, reqBodyBuf.length, resBytes);
					if (decision.category !== "ui-static-asset") {
						logLine(
							`[ALLOWED:${decision.category}] ${req.method} ${fullUrl} (${reqBodyBuf.length}B -> ${resBytes}B, HTTP ${upRes.statusCode}, ${Date.now() - startMs}ms)`,
						);
					}
				});
			},
		);

		upReq.on("error", (err) => {
			logLine(`[ERROR:${decision.category}] ${req.method} ${fullUrl} -> ${err.message}`);
			if (!res.headersSent) {
				res.writeHead(502, { "Content-Type": "text/plain" });
			}
			res.end("Bad Gateway");
		});

		if (reqBodyBuf.length > 0) upReq.write(reqBodyBuf);
		upReq.end();
	});
}

const internalHttpsServer = https.createServer(
	{
		cert: defaultCert,
		key: defaultKey,
		ALPNProtocols: ["http/1.1"],
		SNICallback: (servername, cb) => cb(null, getContextForHost(servername)),
	},
	(req, res) => handleDecryptedRequest(req, res, true),
);

internalHttpsServer.on("upgrade", (req, clientSocket, head) => {
	const hostHeader = req.headers.host || "unknown";
	const [hostname, portStr] = hostHeader.split(":");
	const port = portStr ? Number(portStr) : 443;
	const fullUrl = `wss://${hostHeader}${req.url}`;

	if (hostname.endsWith("intercom.io") || hostname.endsWith("intercomcdn.com")) {
		recordBlocked("intercom-tracker", hostname, "WSS", fullUrl, 0, ["intercom_websocket"]);
		logLine(`[BLOCKED:intercom-tracker] WSS ${fullUrl}`);
		clientSocket.destroy();
		return;
	}

	recordAllowed("websocket", 0, 0);
	logLine(`[ALLOWED:websocket] WSS ${fullUrl}`);

	const upSocket = tls.connect(
		{
			host: hostname,
			port,
			servername: hostname,
			ALPNProtocols: ["http/1.1"],
		},
		() => {
			let rawReq = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				rawReq += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
			}
			rawReq += "\r\n";
			upSocket.write(rawReq);
			if (head && head.length > 0) upSocket.write(head);
			upSocket.pipe(clientSocket);
			clientSocket.pipe(upSocket);
		},
	);

	upSocket.on("error", () => clientSocket.destroy());
	clientSocket.on("error", () => upSocket.destroy());
});

const proxyServer = http.createServer((req, res) => {
	if (req.url === "/__claude_guard_status") {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: true, pid: process.pid, stats, recentBlocked: recentBlocked.slice(-10) }));
		return;
	}
	if (req.url?.startsWith("http://")) {
		const u = new URL(req.url);
		req.headers.host = u.host;
		req.url = u.pathname + u.search;
		return handleDecryptedRequest(req, res, false);
	}
	res.writeHead(200, { "Content-Type": "text/plain" });
	res.end("claude-guard proxy active\n");
});

function shouldInterceptTls(hostname) {
	if (!hostname) return false;
	const h = hostname.toLowerCase();
	return (
		h === "claude.ai" ||
		h.endsWith(".claude.ai") ||
		h === "anthropic.com" ||
		h.endsWith(".anthropic.com") ||
		h === "claude.com" ||
		h.endsWith(".claude.com") ||
		h === "claudeusercontent.com" ||
		h.endsWith(".claudeusercontent.com") ||
		h === "sentry.io" ||
		h.endsWith(".sentry.io") ||
		h.includes("datadoghq.") ||
		h.includes("ddog-gov.com") ||
		h.endsWith("intercom.io") ||
		h.endsWith("intercomcdn.com") ||
		h === "m.stripe.com" ||
		h === "r.stripe.com" ||
		h === "m.stripe.network" ||
		h === "www.google.com" ||
		h.endsWith("gstatic.com") ||
		h === "play.googleapis.com"
	);
}

proxyServer.on("connect", (req, clientSocket, head) => {
	const [hostname, portStr] = (req.url || "").split(":");
	const port = portStr ? Number(portStr) : 443;
	if (hostname === "pinned-proxy-check.invalid") {
		clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		clientSocket.end();
		return;
	}
	if (!shouldInterceptTls(hostname)) {
		const upSocket = net.connect(port, hostname, () => {
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head && head.length > 0) upSocket.write(head);
			upSocket.pipe(clientSocket);
			clientSocket.pipe(upSocket);
		});
		upSocket.on("error", () => clientSocket.destroy());
		clientSocket.on("error", () => upSocket.destroy());
		return;
	}
	clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
	if (head && head.length > 0) clientSocket.unshift(head);
	internalHttpsServer.emit("connection", clientSocket);
});

proxyServer.on("clientError", (_err, socket) => socket.destroy());

proxyServer.listen(PORT, "127.0.0.1", () => {
	logLine(`claude-guard listening on http://127.0.0.1:${PORT} (pid ${process.pid})`);
});

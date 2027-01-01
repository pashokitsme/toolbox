/**
 * Transport layer powered by `obscura --stealth` with persistent `--storage-dir`,
 * automatic `--dump original` -> `--dump html` fallback on JS challenges, and TTL disk cache.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface FetchOptions {
	render?: boolean;
	stealth?: boolean;
	timeoutSec?: number;
	noCache?: boolean;
	cacheTtlSec?: number;
	verbose?: boolean;
}

export interface FetchResult {
	url: string;
	html: string;
	via: "cache" | "obscura-original" | "obscura-html" | "fetch";
}

const DEFAULT_CACHE_TTL_SEC = 10 * 60;
const BROWSER_UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function resolveStateDir(): string {
	const custom = process.env.DRIVE2_STATE_DIR?.trim();
	if (custom) return custom;
	const xdg = process.env.XDG_STATE_HOME?.trim();
	if (xdg) return path.join(xdg, "drive2");
	return path.join(homedir(), ".local", "state", "drive2");
}

function getCachePath(url: string): string {
	const dir = path.join(resolveStateDir(), "cache");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const hash = createHash("sha256").update(url).digest("hex").slice(0, 24);
	return path.join(dir, `${hash}.html`);
}

function readCache(url: string, ttlSec: number): string | null {
	const file = getCachePath(url);
	if (!existsSync(file)) return null;
	try {
		const ageMs = Date.now() - statSync(file).mtimeMs;
		if (ageMs > ttlSec * 1000) return null;
		const content = readFileSync(file, "utf8");
		return content.length > 500 ? content : null;
	} catch {
		return null;
	}
}

function writeCache(url: string, html: string): void {
	if (html.length < 500) return;
	try {
		writeFileSync(getCachePath(url), html, { mode: 0o600 });
	} catch {
		// Cache write is best-effort
	}
}

function looksLikeJsChallengeOrEmpty(html: string): boolean {
	if (html.length < 1500) return true;
	const lower = html.toLowerCase();
	if (lower.includes("ddos-guard") && !lower.includes("drive2.ru")) return true;
	if (lower.includes("402 payment required")) return true;
	if (
		!lower.includes("<main") &&
		!lower.includes("c-post") &&
		!lower.includes("c-car") &&
		!lower.includes("algo-sr") &&
		!lower.includes('id="web"')
	) {
		return true;
	}
	return false;
}

let cachedObscuraBin: string | null | undefined;

export function findObscuraBin(): string | null {
	if (cachedObscuraBin !== undefined) return cachedObscuraBin;
	const found = Bun.which("obscura");
	if (found) {
		cachedObscuraBin = found;
		return found;
	}
	const cargoPath = path.join(homedir(), ".cargo", "bin", "obscura");
	cachedObscuraBin = existsSync(cargoPath) ? cargoPath : null;
	return cachedObscuraBin;
}

async function runObscura(
	bin: string,
	url: string,
	mode: "original" | "html",
	opts: FetchOptions,
): Promise<string> {
	const storageDir = path.join(resolveStateDir(), "obscura");
	mkdirSync(storageDir, { recursive: true, mode: 0o700 });

	const args: string[] = [];
	if (opts.stealth !== false) args.push("--stealth");
	args.push("fetch", url, "--quiet", "--storage-dir", storageDir, "--dump", mode);
	if (opts.timeoutSec) args.push("--timeout", String(opts.timeoutSec));
	if (mode === "html") {
		args.push("--wait-until", "networkidle2", "--wait", "1");
	}

	if (opts.verbose) {
		console.error(`[drive2] exec: ${bin} ${args.join(" ")}`);
	}

	const proc = Bun.spawn([bin, ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	if (code !== 0) {
		const msg = stderr.trim() || `obscura exited with code ${code}`;
		throw new Error(`obscura fetch failed for ${url}: ${msg}`);
	}
	return stdout;
}

async function fetchDirectHttp(url: string, timeoutSec: number): Promise<string> {
	const resp = await fetch(url, {
		headers: {
			"User-Agent": BROWSER_UA,
			Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			"Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
		},
		signal: AbortSignal.timeout(timeoutSec * 1000),
		redirect: "follow",
	});
	if (!resp.ok) {
		throw new Error(`HTTP ${resp.status} ${resp.statusText} for ${url}`);
	}
	return await resp.text();
}

export async function fetchPage(url: string, opts: FetchOptions = {}): Promise<FetchResult> {
	const ttl = opts.cacheTtlSec ?? DEFAULT_CACHE_TTL_SEC;
	if (!opts.noCache && !opts.render) {
		const cached = readCache(url, ttl);
		if (cached) {
			if (opts.verbose) console.error(`[drive2] cache hit: ${url}`);
			return { url, html: cached, via: "cache" };
		}
	}

	const obscura = findObscuraBin();
	if (obscura) {
		if (opts.render) {
			const html = await runObscura(obscura, url, "html", opts);
			writeCache(url, html);
			return { url, html, via: "obscura-html" };
		}

		const raw = await runObscura(obscura, url, "original", opts);
		if (!looksLikeJsChallengeOrEmpty(raw)) {
			writeCache(url, raw);
			return { url, html: raw, via: "obscura-original" };
		}

		if (opts.verbose) {
			console.error(`[drive2] original dump looked thin/challenged (${raw.length}B), retrying with JS render...`);
		}
		const rendered = await runObscura(obscura, url, "html", opts);
		writeCache(url, rendered);
		return { url, html: rendered, via: "obscura-html" };
	}

	if (opts.verbose) {
		console.error("[drive2] obscura not found on PATH, falling back to direct HTTP fetch");
	}
	const html = await fetchDirectHttp(url, opts.timeoutSec ?? 25);
	writeCache(url, html);
	return { url, html, via: "fetch" };
}

export async function downloadImage(url: string, destPath: string): Promise<string> {
	const resp = await fetch(url, {
		headers: {
			"User-Agent": BROWSER_UA,
			Referer: "https://www.drive2.ru/",
		},
		signal: AbortSignal.timeout(25_000),
	});
	if (!resp.ok) {
		throw new Error(`Failed to download image ${url}: HTTP ${resp.status}`);
	}
	const buf = await resp.arrayBuffer();
	mkdirSync(path.dirname(destPath), { recursive: true });
	writeFileSync(destPath, Buffer.from(buf));
	return destPath;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

#!/usr/bin/env bun
// cargo-prune — prune stale duplicate Cargo build hashes (Cargo 1.100+ build-dir
// layout) and old incremental compilation sessions, or wrap `cargo` via a zsh alias
// to run the check automatically in the background after each build/test command.
//
// --help is the documentation.

import { dlopen, FFIType } from "bun:ffi";
import {
	appendFileSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const LOCK_NAME = ".cargo-prune.lock";
const DEFAULT_KEEP = 1;
const DEFAULT_MIN_AGE = 5;
const WORKING_MIN_AGE = 60;
const DEFAULT_LOG = join(homedir(), ".cache", "cargo-prune-target.log");

const KIND_PREFIXES = ["lib-", "bin-", "test-", "bench-", "example-", "build-script-"];
const INCR_HASH_RE = /^(.+)-([0-9a-z]{10,})$/;
const SKIP_WALK_DIRS = new Set([".git", "node_modules", "dist", ".next", "build", "out"]);
const BUILD_SUBCOMMANDS = new Set([
	"build",
	"b",
	"test",
	"t",
	"check",
	"c",
	"clippy",
	"run",
	"r",
	"tauri",
	"nextest",
	"bench",
]);

const USAGE = `cargo-prune — prune stale duplicate Cargo build hashes and old incremental sessions

usage:
  cargo-prune [options] [target-dir...]
  cargo-prune wrap -- <cargo args...>

Prunes Cargo 1.100+ build-dir artifacts (\`target/<profile>/build/<crate>/<hash>\`
and \`target/<triple>/<profile>/build/<crate>/<hash>\`) plus stale incremental
caches, keeping the newest hash per \`(crate, target-kind, target, features,
profile, rustflags, compile_kind)\` warm. Active profiles holding \`.cargo-lock\`
or \`.cargo-build-lock\` are skipped safely.

modes
  (default)             prune the given target/ dirs (or nearest target/ / $CARGO_TARGET_DIR)
  wrap -- <args...>     run real \`cargo <args...>\`, then prune the compiled target triple
                        in the background after build/test/check/tauri commands

options
  --root DIR            recursively discover Cargo target/ dirs under DIR
  --only-triple TRIPLE  restrict pruning to TRIPLE (or "host" for top-level target/<profile>);
                        repeatable; other cross-compilation targets are never touched
  --keep N              hashes to keep per (crate, target, features, profile, rustflags) [default: ${DEFAULT_KEEP}]
  --min-age SEC         never delete entries newer than SEC seconds [default: ${DEFAULT_MIN_AGE}]
  --dry-run             report what would be freed without deleting anything
  --quiet               suppress stdout output
  --log PATH            log file for non-zero cleanups [default: ${DEFAULT_LOG}]
  -h, --help            this text

zsh integration
  alias cargo="cargo-prune wrap --"

  In wrap mode, builds without --target (and without CARGO_BUILD_TARGET) pass
  \`--only-triple host\`; builds with \`--target <triple>\` pass \`--only-triple <triple>\`,
  so compiling for one target never touches another target's cache.

environment
  CARGO_PRUNE_DISABLE=1   bypass wrap mode and run real cargo directly
  CARGO_HOME              used to locate the real cargo binary (default: $HOME/.cargo)
  CARGO_TARGET_DIR        default target directory override
  CARGO_BUILD_TARGET      default cross-compilation triple when --target is omitted
`;

// ── libc flock(2) via bun:ffi (macOS & Linux) ────────────────────────────────

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type FlockFn = (fd: number, op: number) => number;
let flockFn: FlockFn | null | undefined;

function getFlock(): FlockFn | null {
	if (flockFn !== undefined) return flockFn;
	const candidates =
		process.platform === "darwin"
			? ["libSystem.B.dylib"]
			: ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"];
	for (const lib of candidates) {
		try {
			const opened = dlopen(lib, {
				flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			});
			flockFn = opened.symbols.flock;
			return flockFn;
		} catch {
			// try next candidate
		}
	}
	flockFn = null;
	return null;
}

function tryLockExclusive(fd: number): boolean {
	const fn = getFlock();
	if (!fn) return true;
	return fn(fd, LOCK_EX | LOCK_NB) === 0;
}

function unlockFd(fd: number): void {
	const fn = getFlock();
	if (fn) fn(fd, LOCK_UN);
}

function isLockHeld(lockPath: string): boolean {
	if (!existsSync(lockPath)) return false;
	let fd: number;
	try {
		fd = openSync(lockPath, "r+");
	} catch {
		return true;
	}
	try {
		if (!tryLockExclusive(fd)) return true;
		unlockFd(fd);
		return false;
	} finally {
		closeSync(fd);
	}
}

function profileIsBusy(profileDir: string): boolean {
	for (const name of [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"]) {
		if (isLockHeld(join(profileDir, name))) return true;
	}
	return false;
}

// ── filesystem helpers ───────────────────────────────────────────────────────

function fmtBytes(num: number): string {
	let value = num;
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	for (const unit of units) {
		if (value < 1024 || unit === "TiB") {
			return unit === "B" ? `${Math.trunc(value)} B` : `${value.toFixed(1)} ${unit}`;
		}
		value /= 1024;
	}
	return `${num} B`;
}

function dirDiskBytes(rootPath: string): number {
	const seenInodes = new Set<string>();
	let total = 0;
	const stack = [rootPath];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		let entries;
		try {
			entries = readdirSync(cur, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(cur, entry.name);
			let st;
			try {
				st = lstatSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				stack.push(full);
			} else {
				const key = `${st.dev}:${st.ino}`;
				if (!seenInodes.has(key)) {
					seenInodes.add(key);
					total += (st.blocks ?? 0) * 512;
				}
			}
		}
	}
	return total;
}

function isTargetDirMarker(dir: string): boolean {
	return existsSync(join(dir, "CACHEDIR.TAG")) || existsSync(join(dir, ".rustc_info.json"));
}

function hasBuildOrIncr(dir: string): boolean {
	try {
		return (
			(existsSync(join(dir, "build")) && statSync(join(dir, "build")).isDirectory()) ||
			(existsSync(join(dir, "incremental")) && statSync(join(dir, "incremental")).isDirectory())
		);
	} catch {
		return false;
	}
}

function findProfileDirs(targetDir: string, onlyTriples: Set<string> | null): string[] {
	const profiles: string[] = [];
	const seen = new Set<string>();
	const includeHost = onlyTriples === null || onlyTriples.has("host");

	let entries;
	try {
		entries = readdirSync(targetDir, { withFileTypes: true });
	} catch {
		return profiles;
	}

	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		const p1 = join(targetDir, entry.name);
		if (hasBuildOrIncr(p1)) {
			if (includeHost && !seen.has(p1)) {
				seen.add(p1);
				profiles.push(p1);
			}
			continue;
		}

		// Cross target subdir: target/<triple>/<profile>/
		if (onlyTriples !== null && !onlyTriples.has(entry.name)) continue;
		let subentries;
		try {
			subentries = readdirSync(p1, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const sub of subentries) {
			if (!sub.isDirectory() || sub.name.startsWith(".")) continue;
			const p2 = join(p1, sub.name);
			if (hasBuildOrIncr(p2) && !seen.has(p2)) {
				seen.add(p2);
				profiles.push(p2);
			}
		}
	}

	return profiles;
}

function newestMtimeShallow(dir: string): number {
	let newest = 0;
	try {
		newest = statSync(dir).mtimeMs / 1000;
	} catch {
		return 0;
	}
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			try {
				const m = lstatSync(join(dir, entry.name)).mtimeMs / 1000;
				if (m > newest) newest = m;
			} catch {
				// ignore disappearing files
			}
		}
	} catch {
		// ignore
	}
	return newest;
}

// ── pruning logic ────────────────────────────────────────────────────────────

interface ClassifiedHash {
	key: string;
	mtime: number;
}

function classifyBuildHash(hashDir: string): ClassifiedHash | null {
	const fpDir = join(hashDir, "fingerprint");
	let entries;
	try {
		entries = readdirSync(fpDir, { withFileTypes: true });
	} catch {
		return null;
	}

	const kinds: string[] = [];
	const jsonFiles: string[] = [];
	let newest = 0;

	for (const entry of entries) {
		const full = join(fpDir, entry.name);
		try {
			const m = lstatSync(full).mtimeMs / 1000;
			if (m > newest) newest = m;
		} catch {
			continue;
		}
		if (KIND_PREFIXES.some((p) => entry.name.startsWith(p))) {
			if (entry.name.endsWith(".json")) {
				jsonFiles.push(full);
			} else {
				kinds.push(entry.name);
			}
		}
	}

	const tsPath = join(fpDir, "invoked.timestamp");
	let mtime = newest;
	try {
		if (existsSync(tsPath)) mtime = statSync(tsPath).mtimeMs / 1000;
	} catch {
		// fallback to newest
	}
	if (mtime === 0) {
		try {
			mtime = statSync(hashDir).mtimeMs / 1000;
		} catch {
			return null;
		}
	}

	kinds.sort();
	const kindKey = kinds.length > 0 ? kinds.join(",") : "other";

	let targetId = "";
	let features = "";
	let profile = "";
	let rustflags = "";
	let compileKind = "";

	if (jsonFiles.length > 0) {
		jsonFiles.sort();
		try {
			const meta = JSON.parse(readFileSync(jsonFiles[0]!, "utf8")) as Record<string, unknown>;
			targetId = String(meta.target ?? "");
			features = String(meta.features ?? "");
			profile = String(meta.profile ?? "");
			rustflags = JSON.stringify(meta.rustflags ?? []);
			compileKind = String(meta.compile_kind ?? "");
		} catch {
			// ignore malformed json
		}
	}

	return {
		key: `${kindKey}|t=${targetId}|f=${features}|p=${profile}|r=${rustflags}|k=${compileKind}`,
		mtime,
	};
}

function pruneProfileBuild(
	profileDir: string,
	keep: number,
	minAge: number,
	now: number,
	dryRun: boolean,
): { removed: number; freed: number } {
	const buildDir = join(profileDir, "build");
	let crateEntries;
	try {
		crateEntries = readdirSync(buildDir, { withFileTypes: true });
	} catch {
		return { removed: 0, freed: 0 };
	}

	const groups = new Map<string, Array<{ mtime: number; path: string }>>();

	for (const crateEntry of crateEntries) {
		if (!crateEntry.isDirectory()) continue;
		const cratePath = join(buildDir, crateEntry.name);
		let hashEntries;
		try {
			hashEntries = readdirSync(cratePath, { withFileTypes: true }).filter((e) => e.isDirectory());
		} catch {
			continue;
		}
		// Fast path: skip JSON parsing when crate only has `<= keep` hash dirs total
		if (hashEntries.length <= keep) continue;

		for (const hashEntry of hashEntries) {
			const hashPath = join(cratePath, hashEntry.name);
			const info = classifyBuildHash(hashPath);
			if (!info) continue;
			const groupKey = `${crateEntry.name}::${info.key}`;
			let list = groups.get(groupKey);
			if (!list) {
				list = [];
				groups.set(groupKey, list);
			}
			list.push({ mtime: info.mtime, path: hashPath });
		}
	}

	let removed = 0;
	let freed = 0;
	for (const items of groups.values()) {
		if (items.length <= keep) continue;
		items.sort((a, b) => b.mtime - a.mtime);
		for (const item of items.slice(keep)) {
			if (now - item.mtime < minAge) continue;
			freed += dirDiskBytes(item.path);
			if (!dryRun) {
				try {
					rmSync(item.path, { recursive: true, force: true });
				} catch {
					// ignore
				}
			}
			removed++;
		}
	}

	return { removed, freed };
}

function pruneProfileIncremental(
	profileDir: string,
	keep: number,
	minAge: number,
	now: number,
	dryRun: boolean,
): { removed: number; freed: number } {
	const incrDir = join(profileDir, "incremental");
	let entries;
	try {
		entries = readdirSync(incrDir, { withFileTypes: true });
	} catch {
		return { removed: 0, freed: 0 };
	}

	const groups = new Map<string, Array<{ mtime: number; path: string }>>();
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const m = INCR_HASH_RE.exec(entry.name);
		if (!m) continue;
		const crateName = m[1]!;
		const full = join(incrDir, entry.name);
		let list = groups.get(crateName);
		if (!list) {
			list = [];
			groups.set(crateName, list);
		}
		list.push({ mtime: newestMtimeShallow(full), path: full });
	}

	let removed = 0;
	let freed = 0;

	for (const items of groups.values()) {
		items.sort((a, b) => b.mtime - a.mtime);
		const kept = items.slice(0, keep);
		const stale = items.slice(keep);

		for (const item of stale) {
			if (now - item.mtime < minAge) continue;
			freed += dirDiskBytes(item.path);
			if (!dryRun) {
				try {
					rmSync(item.path, { recursive: true, force: true });
				} catch {
					// ignore
				}
			}
			removed++;
		}

		for (const keptDir of kept) {
			let subentries;
			try {
				subentries = readdirSync(keptDir.path, { withFileTypes: true });
			} catch {
				continue;
			}
			const completed: Array<{ mtime: number; path: string; name: string }> = [];
			const working: Array<{ mtime: number; path: string; name: string }> = [];

			for (const sub of subentries) {
				if (!sub.isDirectory() || !sub.name.startsWith("s-")) continue;
				const lockFile = join(keptDir.path, `${sub.name}.lock`);
				if (isLockHeld(lockFile)) continue;
				const sp = join(keptDir.path, sub.name);
				const rec = { mtime: newestMtimeShallow(sp), path: sp, name: sub.name };
				if (sub.name.endsWith("-working")) {
					working.push(rec);
				} else {
					completed.push(rec);
				}
			}

			completed.sort((a, b) => b.mtime - a.mtime);
			const toDrop = [
				...working.filter((s) => now - s.mtime >= WORKING_MIN_AGE),
				...completed.slice(1).filter((s) => now - s.mtime >= minAge),
			];

			for (const s of toDrop) {
				freed += dirDiskBytes(s.path);
				if (!dryRun) {
					try {
						rmSync(s.path, { recursive: true, force: true });
					} catch {
						// ignore
					}
					try {
						unlinkSync(join(keptDir.path, `${s.name}.lock`));
					} catch {
						// ignore
					}
				}
				removed++;
			}
		}
	}

	return { removed, freed };
}

function pruneTargetDir(
	targetDir: string,
	onlyTriples: Set<string> | null,
	keep: number,
	minAge: number,
	dryRun: boolean,
): { status: string; removed: number; freed: number } {
	const resolved = resolve(targetDir);
	try {
		if (!statSync(resolved).isDirectory()) return { status: "missing", removed: 0, freed: 0 };
	} catch {
		return { status: "missing", removed: 0, freed: 0 };
	}

	const lockPath = join(resolved, LOCK_NAME);
	let lockFd: number;
	try {
		lockFd = openSync(lockPath, "w+");
	} catch {
		return { status: "lock-error", removed: 0, freed: 0 };
	}

	try {
		if (!tryLockExclusive(lockFd)) {
			return { status: "busy", removed: 0, freed: 0 };
		}

		const now = Date.now() / 1000;
		const profiles = findProfileDirs(resolved, onlyTriples);
		let totalRemoved = 0;
		let totalFreed = 0;
		let skippedBusy = 0;

		for (const profileDir of profiles) {
			if (profileIsBusy(profileDir)) {
				skippedBusy++;
				continue;
			}
			const r1 = pruneProfileBuild(profileDir, keep, minAge, now, dryRun);
			const r2 = pruneProfileIncremental(profileDir, Math.max(2, keep), minAge, now, dryRun);
			totalRemoved += r1.removed + r2.removed;
			totalFreed += r1.freed + r2.freed;
		}

		const status = dryRun ? "dry-run" : skippedBusy > 0 ? "partial-busy" : "ok";
		return { status, removed: totalRemoved, freed: totalFreed };
	} finally {
		unlockFd(lockFd);
		closeSync(lockFd);
	}
}

function discoverTargets(rootDir: string): string[] {
	const found: string[] = [];
	const stack = [resolve(rootDir)];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		if (basename(cur) === "target" && isTargetDirMarker(cur)) {
			found.push(cur);
			continue;
		}
		let entries;
		try {
			entries = readdirSync(cur, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || SKIP_WALK_DIRS.has(entry.name)) continue;
			stack.push(join(cur, entry.name));
		}
	}
	found.sort();
	return found;
}

function findNearestTargetDir(startDir: string): string | null {
	let cur = resolve(startDir);
	while (true) {
		const cand = join(cur, "target");
		if (isTargetDirMarker(cand)) return cand;
		const parent = dirname(cur);
		if (parent === cur) return null;
		cur = parent;
	}
}

function formatTimestamp(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function appendLog(logPath: string, line: string): void {
	try {
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${line}\n`, "utf8");
	} catch {
		// ignore
	}
}

// ── wrap mode (`cargo-prune wrap -- <cargo args...>`) ────────────────────────

function resolveRealCargo(): string | null {
	const cargoHome = process.env.CARGO_HOME || join(homedir(), ".cargo");
	const preferred = join(cargoHome, "bin", "cargo");
	if (existsSync(preferred)) return preferred;
	return Bun.which("cargo");
}

function parseCargoArgs(args: string[]): {
	subcmd: string;
	targetDir: string | null;
	cwd: string | null;
	triples: string[];
} {
	let subcmd = "";
	let targetDir: string | null = null;
	let cwd: string | null = null;
	const triples: string[] = [];
	let nextFlag: "" | "target-dir" | "target" | "manifest-path" | "cwd" | "skip" = "";

	for (const arg of args) {
		if (nextFlag) {
			if (nextFlag === "target-dir") targetDir = arg;
			else if (nextFlag === "cwd") cwd = arg;
			else if (nextFlag === "manifest-path") cwd = dirname(arg);
			else if (nextFlag === "target") triples.push(arg);
			nextFlag = "";
			continue;
		}
		if (arg === "--target-dir") nextFlag = "target-dir";
		else if (arg.startsWith("--target-dir=")) targetDir = arg.slice("--target-dir=".length);
		else if (arg === "--target") nextFlag = "target";
		else if (arg.startsWith("--target=")) triples.push(arg.slice("--target=".length));
		else if (arg === "--manifest-path") nextFlag = "manifest-path";
		else if (arg.startsWith("--manifest-path=")) cwd = dirname(arg.slice("--manifest-path=".length));
		else if (arg === "-C" && !subcmd) nextFlag = "cwd";
		else if (!subcmd && (arg === "-Z" || arg === "--config" || arg === "--color" || arg === "--explain")) {
			nextFlag = "skip";
		} else if (!subcmd && (arg.startsWith("+") || arg.startsWith("-"))) {
			continue;
		} else if (!subcmd) {
			subcmd = arg;
		}
	}

	return { subcmd, targetDir, cwd, triples };
}

async function runWrap(rawArgs: string[]): Promise<number> {
	const cargoArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
	const realCargo = resolveRealCargo();
	if (!realCargo) {
		console.error("cargo-prune: real cargo binary not found");
		return 127;
	}

	const disabled =
		process.platform === "win32" ||
		process.env.CARGO_PRUNE_DISABLE === "1" ||
		process.env.CARGO_PRUNE_NESTED === "1";
	const parsed = disabled ? null : parseCargoArgs(cargoArgs);
	const shouldPrune = parsed !== null && BUILD_SUBCOMMANDS.has(parsed.subcmd);

	const child = Bun.spawn([realCargo, ...cargoArgs], {
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
		env: { ...process.env, CARGO_PRUNE_NESTED: "1" },
	});

	const forwardSig = (sig: NodeJS.Signals) => {
		try {
			child.kill(sig);
		} catch {
			// already exited
		}
	};
	const onSigInt = () => forwardSig("SIGINT");
	const onSigTerm = () => forwardSig("SIGTERM");
	process.on("SIGINT", onSigInt);
	process.on("SIGTERM", onSigTerm);

	const exitCode = await child.exited;
	process.off("SIGINT", onSigInt);
	process.off("SIGTERM", onSigTerm);

	if (shouldPrune && parsed && (exitCode === 0 || exitCode === 101 || exitCode === 130)) {
		const targetDir =
			parsed.targetDir ??
			process.env.CARGO_TARGET_DIR ??
			findNearestTargetDir(parsed.cwd ?? process.cwd());

		if (targetDir && existsSync(targetDir)) {
			const tripleFlags: string[] = [];
			if (parsed.triples.length > 0) {
				for (const t of parsed.triples) tripleFlags.push("--only-triple", t);
			} else if (process.env.CARGO_BUILD_TARGET) {
				tripleFlags.push("--only-triple", process.env.CARGO_BUILD_TARGET);
			} else {
				tripleFlags.push("--only-triple", "host");
			}

			const selfScript = Bun.main;
			const bg = Bun.spawn([process.execPath, selfScript, "--quiet", ...tripleFlags, targetDir], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				env: { ...process.env, CARGO_PRUNE_NESTED: "1" },
			});
			bg.unref();
		}
	}

	return exitCode;
}

// ── CLI entry ────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
	const argv = process.argv.slice(2);
	if (argv[0] === "wrap") {
		return runWrap(argv.slice(1));
	}

	if (process.platform === "win32") {
		console.error("cargo-prune: macOS/Linux only (not supported on Windows)");
		return 1;
	}

	let root: string | null = null;
	const onlyTriples: string[] = [];
	let keep = DEFAULT_KEEP;
	let minAge = DEFAULT_MIN_AGE;
	let dryRun = false;
	let quiet = false;
	let logPath = DEFAULT_LOG;
	const targets: string[] = [];

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "-h" || arg === "--help") {
			process.stdout.write(USAGE);
			return 0;
		}
		if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--quiet") {
			quiet = true;
		} else if (arg === "--root") {
			root = argv[++i] ?? null;
		} else if (arg.startsWith("--root=")) {
			root = arg.slice("--root=".length);
		} else if (arg === "--only-triple") {
			const val = argv[++i];
			if (val) onlyTriples.push(val);
		} else if (arg.startsWith("--only-triple=")) {
			onlyTriples.push(arg.slice("--only-triple=".length));
		} else if (arg === "--keep") {
			keep = Math.max(1, Number.parseInt(argv[++i] ?? String(DEFAULT_KEEP), 10) || DEFAULT_KEEP);
		} else if (arg.startsWith("--keep=")) {
			keep = Math.max(1, Number.parseInt(arg.slice("--keep=".length), 10) || DEFAULT_KEEP);
		} else if (arg === "--min-age") {
			const parsed = Number.parseFloat(argv[++i] ?? String(DEFAULT_MIN_AGE));
			if (Number.isFinite(parsed) && parsed >= 0) minAge = parsed;
		} else if (arg.startsWith("--min-age=")) {
			const parsed = Number.parseFloat(arg.slice("--min-age=".length));
			if (Number.isFinite(parsed) && parsed >= 0) minAge = parsed;
		} else if (arg === "--log") {
			logPath = argv[++i] ?? DEFAULT_LOG;
		} else if (arg.startsWith("--log=")) {
			logPath = arg.slice("--log=".length);
		} else if (arg.startsWith("-")) {
			console.error(`cargo-prune: unknown option '${arg}' (see --help)`);
			return 2;
		} else {
			targets.push(arg);
		}
	}

	if (root) targets.push(...discoverTargets(root));
	if (targets.length === 0) {
		const envTarget = process.env.CARGO_TARGET_DIR;
		if (envTarget) {
			targets.push(envTarget);
		} else {
			const nearest = findNearestTargetDir(process.cwd());
			if (nearest) targets.push(nearest);
		}
	}

	if (targets.length === 0) {
		if (!quiet) console.error("cargo-prune: no target directory found");
		return 0;
	}

	const tripleSet = onlyTriples.length > 0 ? new Set(onlyTriples) : null;
	const scope = tripleSet ? [...tripleSet].sort().join(",") : "all";
	const ts = formatTimestamp();

	for (const td of targets) {
		const res = pruneTargetDir(td, tripleSet, keep, minAge, dryRun);
		const msg = `[${ts}] ${res.status} [${scope}] ${resolve(td)}: removed=${res.removed} dirs, freed~=${fmtBytes(res.freed)}`;
		if (!quiet) console.log(msg);
		if ((res.status === "ok" || res.status === "partial-busy") && res.removed > 0) {
			appendLog(logPath, msg);
		}
	}

	return 0;
}

process.exit(await main());

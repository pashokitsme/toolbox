#!/usr/bin/env bun
/**
 * drive2 — zero-login CLI for DRIVE2 (drive2.ru) powered by obscura.
 */

import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	formatBrandsText,
	formatCarMarkdown,
	formatFeedText,
	formatGenerationsText,
	formatJson,
	formatModelsText,
	formatPartsText,
	formatPostMarkdown,
	formatSearchText,
	formatTopicsText,
	type OutputFormat,
} from "./format.ts";
import {
	matchCatalogItem,
	matchesGrep,
	parseBrands,
	parseCarProfile,
	parseCatalogCars,
	parseFeed,
	parseGenerations,
	parseModels,
	parsePartDetail,
	parsePartsSearch,
	parsePost,
	parseYahooSearch,
	type FeedPost,
	type PartDetail,
	type SearchHit,
	type SearchItemKind,
} from "./parsers.ts";
import {
	ENGINE_MAP,
	SORT_MAP,
	TRANSMISSION_MAP,
	WHEEL_DRIVE_MAP,
	foldText,
	resolveTopic,
	searchTopics,
} from "./topics.ts";
import { downloadImage, fetchPage, sleep, type FetchOptions } from "./transport.ts";

const BASE = "https://www.drive2.ru";

const HELP = `drive2 — zero-login CLI for DRIVE2 (drive2.ru), powered by obscura --stealth.

Usage:
  drive2 search <query...> [options]             Full-text search across all of DRIVE2 (default if no subcommand matches)
  drive2 part <code|oem|url> [options]           Search DRIVE2 /parts/ (OEM numbers & OBD-2 codes) and list owner posts
  drive2 read <url|id> [options]                 Read a post (/l/, /b/, /c/ or numeric ID) with comments & photos
  drive2 car <url> [options]                     Read a car profile (/r/...) and its logbook
  drive2 cars [brand] [model] [gen] [options]    Browse /cars/ catalog (brands -> models -> generations -> cars)
  drive2 exp <brand> [model] [gen] [options]     Browse /experience/ logbook feed by model/gen/topic (aliases: feed, logbooks)
  drive2 topics [filter] [options]               List/search all 107 DRIVE2 logbook topics offline

Common options:
  -o, --output <text|markdown|json|jsonl>        Output format (default: text for lists, markdown for read/car)
      --json / --jsonl / --markdown              Shorthand output flags
      --render                                   Force full JS render via obscura (--dump html) instead of fast raw stealth
      --no-stealth                               Disable obscura --stealth
      --no-cache                                 Bypass 10-minute local HTML cache
      --timeout <s>                              Request timeout in seconds (default: 30)
  -v, --verbose                                  Log fetch details to stderr
  -h, --help                                     Show this help and exit

Options for 'search':
      --kind <logbook|blog|community|car|parts>  Restrict search to a specific DRIVE2 section (e.g. logbook -> /l/)
  -g, --grep <pattern>                           Extra client-side filter on title+snippet (comma=AND, |=OR)
      --pages <N>                                Result pages to fetch (default: 1, max: 5)
      --limit <N>                                Max results to print (default: 10)
      --delay <ms>                               Delay between pages in ms (default: 400)
      --compact                                  Hide snippets in text output

Options for 'part' (alias: parts):
      --list                                     Only list matching part/OBD entries, do not fetch mentions
  -g, --grep <pattern>                           Filter mentions by car/title (e.g. --grep "octavia|skoda")
      --limit <N>                                Max mentions to print (default: 20)

Options for 'exp' (logbooks feed) & 'car --logbook':
  -t, --topic <name|id>                          Filter by topic (repeatable or comma-separated, fuzzy Russian/aliases:
                                                 e.g. dsg, робот, чип, масло, свечи, подвеска, диагностика, тормоза)
      --engine <type>                            бензин | дизель | гибрид | электро | 1..6
      --transmission <type>                      механика | автомат | робот (dsg) | вариатор (cvt) | 1..4
      --drive <type>                             передний (fwd) | задний (rwd) | полный (awd) | 1..3
      --sort <new|likes|comments>                Sort order (default: new)
  -g, --grep <pattern>                           Client-side filter on recent feed cards (comma=AND, |=OR)
      --pages <N>                                Pages to scan (default: 1, or 3 when --grep is set; max 10)
      --limit <N>                                Max posts to print (default: 20)
      --cursor <url|token>                       Continue from previous page's "Next page" URL or ?to= token
      --delay <ms>                               Delay between pages in ms (default: 400)
      --compact                                  Hide snippets in text output

Options for 'read' (post reader):
      --no-comments                              Omit comments from output
      --max-comments <N>                         Max comments to show in markdown/text (default: 30, 0 = all)
      --fetch-images [N]                         Download first N full-res photos (default: 5) to --images-dir
      --images-dir <dir>                         Directory for downloaded photos (default: $TMPDIR/drive2-images/<id>)

Options for 'car':
      --no-logbook                               Skip fetching the car's /logbook/ feed

Environment:
  DRIVE2_STATE_DIR                               State/cache/obscura storage dir (default: ~/.local/state/drive2)

Examples:
  drive2 search "skoda octavia a7 лямбда"        # Full-text search across all DRIVE2 posts
  drive2 "skoda octavia a7 замена масла dsg"     # Shorthand for 'drive2 search ...'
  drive2 search "octavia a7 P2015" --kind logbook --pages 2
  drive2 part P0135 --grep skoda                 # OBD-2 code mentions on DRIVE2 /parts/
  drive2 part 06K105266J                         # OEM part number mentions on DRIVE2 /parts/
  drive2 read 680653224004292855                 # Read /l/680653224004292855/ with comments
  drive2 read 680653224004292855 --fetch-images 3 -o json
  drive2 exp skoda octavia a7 --topic dsg --sort likes --limit 5
  drive2 cars skoda octavia                      # List Octavia generations (with g<id> codes)
  drive2 car https://www.drive2.ru/r/skoda/octavia/1543513/ --grep "шумоизоляция"
`;

class CliUsageError extends Error {}

interface ParsedArgs {
	command: string;
	positionals: string[];
	output?: OutputFormat;
	render: boolean;
	stealth: boolean;
	noCache: boolean;
	timeoutSec: number;
	verbose: boolean;
	topics: string[];
	kind?: SearchItemKind;
	engine?: string;
	transmission?: string;
	drive?: string;
	sort?: string;
	grep?: string;
	pages?: number;
	limit?: number;
	cursor?: string;
	delayMs: number;
	compact: boolean;
	noComments: boolean;
	maxComments: number;
	fetchImages?: number;
	imagesDir?: string;
	noLogbook: boolean;
	listOnly: boolean;
	help: boolean;
}

const KNOWN_COMMANDS = new Set([
	"search",
	"s",
	"part",
	"parts",
	"cars",
	"catalog",
	"exp",
	"experience",
	"feed",
	"logbooks",
	"read",
	"post",
	"car",
	"topics",
]);

function parseIntFlag(flag: string, raw: string, min = 0): number {
	if (!/^\d+$/.test(raw)) {
		throw new CliUsageError(`${flag} expects an integer >= ${min}, got '${raw}'`);
	}
	const n = Number.parseInt(raw, 10);
	if (n < min) throw new CliUsageError(`${flag} must be >= ${min}, got ${n}`);
	return n;
}

function parseCliArgs(argv: string[]): ParsedArgs {
	const out: ParsedArgs = {
		command: "",
		positionals: [],
		render: false,
		stealth: true,
		noCache: false,
		timeoutSec: 30,
		verbose: false,
		topics: [],
		delayMs: 400,
		compact: false,
		noComments: false,
		maxComments: 30,
		noLogbook: false,
		listOnly: false,
		help: false,
	};

	const takeVal = (i: number, flag: string): [string, number] => {
		const eq = argv[i]!.indexOf("=");
		if (eq !== -1) return [argv[i]!.slice(eq + 1), i];
		const next = argv[i + 1];
		if (next === undefined) throw new CliUsageError(`${flag} requires a value`);
		return [next, i + 1];
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") {
			out.positionals.push(...argv.slice(i + 1));
			break;
		}
		if (arg === "-h" || arg === "--help") {
			out.help = true;
			continue;
		}
		if (arg === "-v" || arg === "--verbose") {
			out.verbose = true;
			continue;
		}
		if (arg === "--render") {
			out.render = true;
			continue;
		}
		if (arg === "--no-stealth") {
			out.stealth = false;
			continue;
		}
		if (arg === "--no-cache") {
			out.noCache = true;
			continue;
		}
		if (arg === "--compact") {
			out.compact = true;
			continue;
		}
		if (arg === "--no-comments") {
			out.noComments = true;
			continue;
		}
		if (arg === "--no-logbook") {
			out.noLogbook = true;
			continue;
		}
		if (arg === "--list") {
			out.listOnly = true;
			continue;
		}
		if (arg === "--json") {
			out.output = "json";
			continue;
		}
		if (arg === "--jsonl") {
			out.output = "jsonl";
			continue;
		}
		if (arg === "--markdown" || arg === "--md") {
			out.output = "markdown";
			continue;
		}
		if (arg === "-o" || arg === "--output" || arg.startsWith("--output=")) {
			const [val, ni] = takeVal(i, "--output");
			i = ni;
			if (!["text", "markdown", "json", "jsonl"].includes(val)) {
				throw new CliUsageError(`Invalid --output '${val}' (use text|markdown|json|jsonl)`);
			}
			out.output = val as OutputFormat;
			continue;
		}
		if (arg === "--kind" || arg.startsWith("--kind=")) {
			const [val, ni] = takeVal(i, "--kind");
			i = ni;
			const map: Record<string, SearchItemKind> = {
				logbook: "logbook",
				l: "logbook",
				post: "logbook",
				blog: "blog",
				b: "blog",
				community: "community",
				c: "community",
				car: "car",
				r: "car",
				parts: "parts",
				part: "parts",
			};
			const mapped = map[val.toLowerCase()];
			if (!mapped) {
				throw new CliUsageError(
					`Invalid --kind '${val}' (use logbook|blog|community|car|parts)`,
				);
			}
			out.kind = mapped;
			continue;
		}
		if (arg === "--timeout" || arg.startsWith("--timeout=")) {
			const [val, ni] = takeVal(i, "--timeout");
			i = ni;
			out.timeoutSec = parseIntFlag("--timeout", val, 1);
			continue;
		}
		if (arg === "-t" || arg === "--topic" || arg.startsWith("--topic=")) {
			const [val, ni] = takeVal(i, "--topic");
			i = ni;
			out.topics.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
			continue;
		}
		if (arg === "--engine" || arg.startsWith("--engine=")) {
			const [val, ni] = takeVal(i, "--engine");
			i = ni;
			out.engine = val;
			continue;
		}
		if (arg === "--transmission" || arg.startsWith("--transmission=")) {
			const [val, ni] = takeVal(i, "--transmission");
			i = ni;
			out.transmission = val;
			continue;
		}
		if (arg === "--drive" || arg.startsWith("--drive=")) {
			const [val, ni] = takeVal(i, "--drive");
			i = ni;
			out.drive = val;
			continue;
		}
		if (arg === "--sort" || arg.startsWith("--sort=")) {
			const [val, ni] = takeVal(i, "--sort");
			i = ni;
			out.sort = val;
			continue;
		}
		if (arg === "-g" || arg === "--grep" || arg.startsWith("--grep=")) {
			const [val, ni] = takeVal(i, "--grep");
			i = ni;
			out.grep = val;
			continue;
		}
		if (arg === "--pages" || arg.startsWith("--pages=")) {
			const [val, ni] = takeVal(i, "--pages");
			i = ni;
			out.pages = Math.min(10, parseIntFlag("--pages", val, 1));
			continue;
		}
		if (arg === "--limit" || arg.startsWith("--limit=")) {
			const [val, ni] = takeVal(i, "--limit");
			i = ni;
			out.limit = parseIntFlag("--limit", val, 1);
			continue;
		}
		if (arg === "--cursor" || arg.startsWith("--cursor=")) {
			const [val, ni] = takeVal(i, "--cursor");
			i = ni;
			out.cursor = val;
			continue;
		}
		if (arg === "--delay" || arg.startsWith("--delay=")) {
			const [val, ni] = takeVal(i, "--delay");
			i = ni;
			out.delayMs = parseIntFlag("--delay", val, 0);
			continue;
		}
		if (arg === "--max-comments" || arg.startsWith("--max-comments=")) {
			const [val, ni] = takeVal(i, "--max-comments");
			i = ni;
			out.maxComments = parseIntFlag("--max-comments", val, 0);
			continue;
		}
		if (arg === "--fetch-images" || arg.startsWith("--fetch-images=")) {
			const eq = arg.indexOf("=");
			if (eq !== -1) {
				out.fetchImages = parseIntFlag("--fetch-images", arg.slice(eq + 1), 1);
			} else if (argv[i + 1] && /^\d+$/.test(argv[i + 1]!)) {
				out.fetchImages = parseIntFlag("--fetch-images", argv[++i]!, 1);
			} else {
				out.fetchImages = 5;
			}
			continue;
		}
		if (arg === "--images-dir" || arg.startsWith("--images-dir=")) {
			const [val, ni] = takeVal(i, "--images-dir");
			i = ni;
			out.imagesDir = val;
			continue;
		}
		if (arg.startsWith("-")) {
			throw new CliUsageError(`Unknown option '${arg}'. Run 'drive2 --help' for usage.`);
		}

		if (!out.command) {
			out.command = arg;
		} else {
			out.positionals.push(arg);
		}
	}

	return out;
}

function makeFetchOpts(args: ParsedArgs, cacheTtlSec?: number): FetchOptions {
	return {
		render: args.render,
		stealth: args.stealth,
		timeoutSec: args.timeoutSec,
		noCache: args.noCache,
		cacheTtlSec,
		verbose: args.verbose,
	};
}

function normalizePostUrl(input: string): string {
	const trimmed = input.trim();
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	if (trimmed.startsWith("/")) return `${BASE}${trimmed}`;
	if (/^\d+$/.test(trimmed)) return `${BASE}/l/${trimmed}/`;
	if (/^[lbc]\/\d+/i.test(trimmed)) return `${BASE}/${trimmed.replace(/\/?$/, "/")}`;
	throw new CliUsageError(
		`Invalid post target '${input}'. Pass a DRIVE2 post URL (/l/, /b/, /c/) or numeric ID.`,
	);
}

function normalizeCarUrl(input: string): string {
	const trimmed = input.trim();
	if (/^https?:\/\/[^/]*drive2\.(?:ru|com)\/r\//i.test(trimmed)) {
		return trimmed.replace(/\/logbook\/?.*$/, "/").replace(/\/?$/, "/");
	}
	if (trimmed.startsWith("/r/")) {
		return `${BASE}${trimmed.replace(/\/logbook\/?.*$/, "/").replace(/\/?$/, "/")}`;
	}
	throw new CliUsageError(
		`Invalid car URL '${input}'. Expected https://www.drive2.ru/r/<brand>/<model>/<id>/`,
	);
}

async function resolveBrandSlug(brandQuery: string, opts: FetchOptions): Promise<{ slug: string; name: string }> {
	const clean = brandQuery.trim().toLowerCase();
	const page = await fetchPage(`${BASE}/cars/`, { ...opts, cacheTtlSec: 24 * 3600 });
	const brands = parseBrands(page.html);
	const matched = matchCatalogItem(brands, brandQuery);
	if (matched) return { slug: matched.slug, name: matched.name };
	if (/^[a-z0-9_-]+$/.test(clean)) return { slug: clean, name: brandQuery };
	throw new CliUsageError(`Brand '${brandQuery}' not found. Run 'drive2 cars' to list brands.`);
}

async function resolveExperienceTarget(
	positionals: string[],
	opts: FetchOptions,
): Promise<{ pathUrl: string; label: string }> {
	if (positionals.length === 0) {
		throw new CliUsageError(
			"Missing brand. Example: drive2 exp skoda octavia a7  (or: drive2 exp skoda g4179)",
		);
	}

	const first = positionals[0]!.trim();
	if (/^https?:\/\/[^/]*drive2\.(?:ru|com)\/experience\//i.test(first)) {
		return { pathUrl: first, label: first };
	}

	const brand = await resolveBrandSlug(first, opts);
	if (positionals.length === 1) {
		return {
			pathUrl: `${BASE}/experience/${brand.slug}/`,
			label: brand.name,
		};
	}

	const second = positionals[1]!.trim();
	if (/^[mg]\d+$/i.test(second)) {
		const id = second.toLowerCase();
		return {
			pathUrl: `${BASE}/experience/${brand.slug}/${id}/`,
			label: `${brand.name} ${id}`,
		};
	}

	const brandPage = await fetchPage(`${BASE}/cars/${brand.slug}/`, {
		...opts,
		cacheTtlSec: 6 * 3600,
	});
	const models = parseModels(brandPage.html, brand.slug);
	const model = matchCatalogItem(models, second);
	if (!model) {
		const suggestions = models
			.filter((m) => foldText(m.name).includes(foldText(second).slice(0, 3)))
			.slice(0, 5)
			.map((m) => `${m.name} (${m.id})`)
			.join(", ");
		throw new CliUsageError(
			`Model '${second}' not found for ${brand.name}.${suggestions ? ` Try: ${suggestions}` : ` Run 'drive2 cars ${brand.slug}'.`}`,
		);
	}

	if (positionals.length === 2) {
		return {
			pathUrl: `${BASE}/experience/${brand.slug}/${model.id}/`,
			label: `${brand.name} ${model.name}`,
		};
	}

	const genQuery = positionals.slice(2).join(" ").trim();
	if (/^g\d+$/i.test(genQuery)) {
		const gid = genQuery.toLowerCase();
		return {
			pathUrl: `${BASE}/experience/${brand.slug}/${gid}/`,
			label: `${brand.name} ${model.name} ${gid}`,
		};
	}

	const modelPage = await fetchPage(model.url, { ...opts, cacheTtlSec: 6 * 3600 });
	const gens = parseGenerations(modelPage.html);
	const gen = matchCatalogItem(gens, genQuery);
	if (!gen) {
		const avail = gens.map((g) => `${g.name} (${g.id})`).join(", ");
		throw new CliUsageError(
			`Generation '${genQuery}' not found for ${brand.name} ${model.name}. Available: ${avail || "none"}`,
		);
	}

	return {
		pathUrl: `${BASE}/experience/${brand.slug}/${gen.id}/`,
		label: `${brand.name} ${gen.name}`,
	};
}

async function scanFeedPages(
	startUrl: string,
	args: ParsedArgs,
	fetchOpts: FetchOptions,
): Promise<{
	title: string;
	items: FeedPost[];
	nextUrl?: string;
	pagesScanned: number;
	totalBeforeGrep: number;
}> {
	const limit = args.limit ?? 20;
	const maxPages = args.pages ?? (args.grep ? 3 : 1);
	let currentUrl: string | undefined = startUrl;
	let title = "";
	const matched: FeedPost[] = [];
	const seenIds = new Set<string>();
	let pagesScanned = 0;
	let totalBeforeGrep = 0;
	let nextUrl: string | undefined;

	for (let p = 0; p < maxPages && currentUrl; p++) {
		if (p > 0 && args.delayMs > 0) await sleep(args.delayMs);
		const res = await fetchPage(currentUrl, fetchOpts);
		const feed = parseFeed(res.html);
		if (feed.requiresLogin) {
			throw new Error(
				`DRIVE2 returned a login prompt for ${currentUrl}. Public browsing works on /cars/, /experience/<brand>/[m|g<id>]/, /parts/, /l/, /b/, /c/, and /r/.`,
			);
		}
		if (!title) title = feed.title;
		pagesScanned++;
		nextUrl = feed.nextUrl;

		for (const item of feed.items) {
			if (seenIds.has(item.id)) continue;
			seenIds.add(item.id);
			totalBeforeGrep++;
			if (args.grep) {
				const hay = `${item.title} ${item.snippet} ${item.car?.title ?? ""} ${item.author?.name ?? ""}`;
				if (!matchesGrep(hay, args.grep)) continue;
			}
			matched.push(item);
			if (matched.length >= limit) break;
		}

		if (matched.length >= limit || !feed.nextUrl) break;
		currentUrl = feed.nextUrl;
	}

	return {
		title,
		items: matched.slice(0, limit),
		nextUrl,
		pagesScanned,
		totalBeforeGrep,
	};
}

async function cmdSearch(args: ParsedArgs): Promise<void> {
	const query = args.positionals.join(" ").trim();
	if (!query) {
		throw new CliUsageError(
			'Missing search query. Example: drive2 search "skoda octavia a7 лямбда"',
		);
	}

	const sitePrefixMap: Record<SearchItemKind, string> = {
		logbook: "site:drive2.ru/l/",
		blog: "site:drive2.ru/b/",
		community: "site:drive2.ru/c/",
		car: "site:drive2.ru/r/",
		parts: "site:drive2.ru/parts/",
		other: "site:drive2.ru",
	};
	const sitePrefix = args.kind ? sitePrefixMap[args.kind] : "site:drive2.ru";
	const fullQuery = `${sitePrefix} ${query}`;

	const fetchOpts = makeFetchOpts(args, 15 * 60);
	const limit = args.limit ?? 10;
	const maxPages = Math.min(5, args.pages ?? (limit > 7 ? 2 : 1));
	const results: SearchHit[] = [];
	const seen = new Set<string>();
	let pagesScanned = 0;

	let currentUrl: string | undefined = `https://search.yahoo.com/search?p=${encodeURIComponent(fullQuery)}`;

	for (let p = 0; p < maxPages && currentUrl; p++) {
		if (p > 0 && args.delayMs > 0) await sleep(args.delayMs);
		const res = await fetchPage(currentUrl, fetchOpts);
		const page = parseYahooSearch(res.html);
		pagesScanned++;

		for (const item of page.items) {
			if (seen.has(item.url)) continue;
			if (args.kind && item.kind !== args.kind) continue;
			if (args.grep && !matchesGrep(`${item.title} ${item.snippet} ${item.url}`, args.grep)) {
				continue;
			}
			seen.add(item.url);
			results.push(item);
			if (results.length >= limit) break;
		}

		if (results.length >= limit || page.items.length === 0) break;
		currentUrl = page.nextUrl ?? `https://search.yahoo.com/search?p=${encodeURIComponent(fullQuery)}&b=${p * 7 + 8}`;
	}

	const fmt = args.output ?? "text";
	if (fmt === "json") {
		console.log(
			formatJson(
				{
					query,
					kind: args.kind ?? null,
					pagesScanned,
					items: results.slice(0, limit),
				},
				"json",
			),
		);
	} else if (fmt === "jsonl") {
		console.log(formatJson(results.slice(0, limit), "jsonl"));
	} else {
		console.log(
			formatSearchText(query, results.slice(0, limit), {
				compact: args.compact,
				pagesScanned,
			}),
		);
	}
}

async function cmdPart(args: ParsedArgs): Promise<void> {
	const raw = args.positionals.join(" ").trim();
	if (!raw) {
		throw new CliUsageError(
			"Missing part number, OBD code, or /parts/ URL. Example: drive2 part P0135",
		);
	}

	const fetchOpts = makeFetchOpts(args, 30 * 60);
	const limit = args.limit ?? 20;
	const fmt = args.output ?? "text";

	if (/^https?:\/\/[^/]*drive2\.(?:ru|com)\/parts\//i.test(raw) || raw.startsWith("/parts/")) {
		const url = raw.startsWith("/") ? `${BASE}${raw}` : raw;
		const res = await fetchPage(url, fetchOpts);
		const detail = parsePartDetail(res.html, url);
		if (args.grep) {
			detail.mentions = detail.mentions.filter((m) =>
				matchesGrep(`${m.title} ${m.category ?? ""}`, args.grep!),
			);
		}
		if (fmt === "json" || fmt === "jsonl") {
			console.log(
				formatJson(
					fmt === "jsonl" ? detail.mentions.slice(0, limit) : { ...detail, mentions: detail.mentions.slice(0, limit) },
					fmt,
				),
			);
		} else {
			console.log(formatPartsText(raw, [], detail, { limit }));
		}
		return;
	}

	const searchUrl = `${BASE}/parts?query=${encodeURIComponent(raw)}`;
	const searchRes = await fetchPage(searchUrl, fetchOpts);
	const hits = parsePartsSearch(searchRes.html);

	let detail: PartDetail | undefined;
	if (!args.listOnly && hits.length > 0) {
		// Prefer OBD-2 hit if query looks like an OBD fault code (e.g. P0135, B1168, U0100)
		const isObd = /^[PBCU][0-9A-F]{4}$/i.test(raw);
		const best =
			(isObd && hits.find((h) => h.url.includes("/parts/obd-2/"))) ||
			hits[0]!;
		const detRes = await fetchPage(best.url, fetchOpts);
		detail = parsePartDetail(detRes.html, best.url);
		if (args.grep) {
			detail.mentions = detail.mentions.filter((m) =>
				matchesGrep(`${m.title} ${m.category ?? ""}`, args.grep!),
			);
		}
	}

	if (fmt === "json") {
		console.log(
			formatJson(
				{
					query: raw,
					parts: hits,
					detail: detail
						? { ...detail, mentions: detail.mentions.slice(0, limit) }
						: null,
				},
				"json",
			),
		);
	} else if (fmt === "jsonl") {
		console.log(formatJson(detail ? detail.mentions.slice(0, limit) : hits, "jsonl"));
	} else {
		console.log(formatPartsText(raw, hits, detail, { limit }));
	}
}

async function cmdTopics(args: ParsedArgs): Promise<void> {
	const filter = args.positionals.join(" ").trim() || undefined;
	const list = searchTopics(filter);
	const fmt = args.output ?? "text";
	if (fmt === "json" || fmt === "jsonl") {
		console.log(formatJson(list, fmt));
	} else {
		console.log(formatTopicsText(list));
	}
}

async function cmdCars(args: ParsedArgs): Promise<void> {
	const fetchOpts = makeFetchOpts(args, 6 * 3600);
	const fmt = args.output ?? "text";

	if (args.positionals.length === 0) {
		const page = await fetchPage(`${BASE}/cars/`, { ...fetchOpts, cacheTtlSec: 24 * 3600 });
		const brands = parseBrands(page.html);
		if (fmt === "json" || fmt === "jsonl") {
			console.log(formatJson(brands, fmt));
		} else {
			console.log(formatBrandsText(brands));
		}
		return;
	}

	const brand = await resolveBrandSlug(args.positionals[0]!, fetchOpts);
	const brandPage = await fetchPage(`${BASE}/cars/${brand.slug}/`, fetchOpts);
	const models = parseModels(brandPage.html, brand.slug);

	if (args.positionals.length === 1) {
		if (fmt === "json" || fmt === "jsonl") {
			console.log(formatJson(models, fmt));
		} else {
			console.log(formatModelsText(brand.name, models));
		}
		return;
	}

	const modelQuery = args.positionals[1]!;
	const model = matchCatalogItem(models, modelQuery);
	if (!model) {
		throw new CliUsageError(
			`Model '${modelQuery}' not found for ${brand.name}. Run 'drive2 cars ${brand.slug}' to see models.`,
		);
	}

	const modelPage = await fetchPage(model.url, fetchOpts);
	const gens = parseGenerations(modelPage.html);

	if (args.positionals.length === 2) {
		const cars = parseCatalogCars(modelPage.html);
		if (fmt === "json" || fmt === "jsonl") {
			console.log(formatJson({ brand, model, generations: gens, cars }, fmt));
		} else {
			console.log(formatGenerationsText(`${brand.name} ${model.name}`, gens, cars));
		}
		return;
	}

	const genQuery = args.positionals.slice(2).join(" ");
	const gen = matchCatalogItem(gens, genQuery);
	if (!gen) {
		const avail = gens.map((g) => `${g.name} (${g.id})`).join(", ");
		throw new CliUsageError(
			`Generation '${genQuery}' not found for ${brand.name} ${model.name}. Available: ${avail || "none"}`,
		);
	}

	const genPage = await fetchPage(gen.url, fetchOpts);
	const cars = parseCatalogCars(genPage.html);
	if (fmt === "json" || fmt === "jsonl") {
		console.log(formatJson({ brand, model, generation: gen, cars }, fmt));
	} else {
		console.log(formatGenerationsText(`${brand.name} ${gen.name}`, [], cars));
	}
}

async function cmdExp(args: ParsedArgs): Promise<void> {
	const fetchOpts = makeFetchOpts(args);
	const fmt = args.output ?? "text";

	let targetUrl: string;
	let label: string;

	if (args.cursor && /^https?:\/\//i.test(args.cursor)) {
		targetUrl = args.cursor;
		label = "DRIVE2 Experience";
	} else {
		const target = await resolveExperienceTarget(args.positionals, fetchOpts);
		const url = new URL(target.pathUrl);
		label = target.label;

		if (args.topics.length > 0) {
			const resolvedIds: string[] = [];
			const resolvedNames: string[] = [];
			for (const tq of args.topics) {
				const found = resolveTopic(tq);
				if (!found) {
					const hints = searchTopics(tq.slice(0, 4))
						.slice(0, 5)
						.map((t) => t.name)
						.join(", ");
					throw new CliUsageError(
						`Unknown topic '${tq}'.${hints ? ` Similar: ${hints}.` : ""} Run 'drive2 topics' to list all.`,
					);
				}
				resolvedIds.push(found.id);
				resolvedNames.push(found.name);
			}
			url.searchParams.set("t", resolvedIds.join(","));
			label += ` · ${resolvedNames.join(", ")}`;
		}

		if (args.engine) {
			const e = ENGINE_MAP[foldText(args.engine)];
			if (!e) {
				throw new CliUsageError(
					`Invalid --engine '${args.engine}'. Use: бензин, дизель, гибрид, электро, 1..6`,
				);
			}
			url.searchParams.set("engine", e.id);
		}

		if (args.transmission) {
			const tr = TRANSMISSION_MAP[foldText(args.transmission)];
			if (!tr) {
				throw new CliUsageError(
					`Invalid --transmission '${args.transmission}'. Use: механика, автомат, робот (dsg), вариатор (cvt), 1..4`,
				);
			}
			url.searchParams.set("transmission", tr.id);
		}

		if (args.drive) {
			const wd = WHEEL_DRIVE_MAP[foldText(args.drive)];
			if (!wd) {
				throw new CliUsageError(
					`Invalid --drive '${args.drive}'. Use: передний (fwd), задний (rwd), полный (awd), 1..3`,
				);
			}
			url.searchParams.set("wheeldrive", wd.id);
		}

		if (args.sort) {
			const s = SORT_MAP[foldText(args.sort)];
			if (s === undefined) {
				throw new CliUsageError(`Invalid --sort '${args.sort}'. Use: new, likes, comments`);
			}
			if (s) url.searchParams.set("sort", s);
		}

		if (args.cursor) {
			url.searchParams.set("to", args.cursor);
		}

		targetUrl = url.toString();
	}

	const scanned = await scanFeedPages(targetUrl, args, fetchOpts);
	if (fmt === "json") {
		console.log(
			formatJson(
				{
					url: targetUrl,
					title: scanned.title || label,
					pagesScanned: scanned.pagesScanned,
					totalBeforeGrep: scanned.totalBeforeGrep,
					nextUrl: scanned.nextUrl ?? null,
					items: scanned.items,
				},
				"json",
			),
		);
	} else if (fmt === "jsonl") {
		console.log(formatJson(scanned.items, "jsonl"));
	} else {
		console.log(
			formatFeedText(scanned.title || label, scanned.items, {
				compact: args.compact,
				nextUrl: scanned.nextUrl,
				pagesScanned: scanned.pagesScanned,
				totalBeforeGrep: scanned.totalBeforeGrep,
			}),
		);
	}
}

async function cmdRead(args: ParsedArgs): Promise<void> {
	if (args.positionals.length === 0) {
		throw new CliUsageError("Missing post URL or ID. Example: drive2 read 680653224004292855");
	}

	const url = normalizePostUrl(args.positionals[0]!);
	const fetchOpts = makeFetchOpts(args);
	const res = await fetchPage(url, fetchOpts);
	const post = parsePost(res.html, url);

	if (post.requiresLogin) {
		throw new Error(`Post ${url} requires a DRIVE2 login.`);
	}

	if (args.fetchImages && args.fetchImages > 0 && post.images.length > 0) {
		const dir =
			args.imagesDir ?? path.join(tmpdir(), "drive2-images", post.id || "post");
		mkdirSync(dir, { recursive: true });
		const count = Math.min(args.fetchImages, post.images.length);
		for (let i = 0; i < count; i++) {
			const img = post.images[i]!;
			const extMatch = img.url.match(/\.(jpg|jpeg|png|webp)(?:\?|$)/i);
			const ext = extMatch ? extMatch[1]!.toLowerCase() : "jpg";
			const dest = path.join(dir, `${String(i + 1).padStart(2, "0")}.${ext}`);
			img.localPath = await downloadImage(img.url, dest);
		}
	}

	const fmt = args.output ?? "markdown";
	if (fmt === "json" || fmt === "jsonl") {
		const payload = args.noComments ? { ...post, comments: [] } : post;
		console.log(formatJson(payload, fmt));
	} else {
		console.log(
			formatPostMarkdown(post, {
				includeComments: !args.noComments,
				maxComments: args.maxComments,
			}),
		);
	}
}

async function cmdCar(args: ParsedArgs): Promise<void> {
	if (args.positionals.length === 0) {
		throw new CliUsageError(
			"Missing car URL. Example: drive2 car https://www.drive2.ru/r/skoda/octavia/1543513/",
		);
	}

	const url = normalizeCarUrl(args.positionals[0]!);
	const fetchOpts = makeFetchOpts(args);
	const res = await fetchPage(url, fetchOpts);
	const car = parseCarProfile(res.html, url);

	if (!args.noLogbook) {
		const lbStart = args.cursor
			? /^https?:\/\//i.test(args.cursor)
				? args.cursor
				: `${car.logbookUrl}?to=${encodeURIComponent(args.cursor)}`
			: car.logbookUrl;
		const scanned = await scanFeedPages(lbStart, args, fetchOpts);
		car.logbookItems = scanned.items;
		car.logbookNextUrl = scanned.nextUrl;
	}

	const fmt = args.output ?? "markdown";
	if (fmt === "json" || fmt === "jsonl") {
		console.log(formatJson(car, fmt));
	} else {
		console.log(formatCarMarkdown(car, { compact: args.compact }));
	}
}

async function main(): Promise<void> {
	const args = parseCliArgs(process.argv.slice(2));
	if (args.help || !args.command) {
		console.log(HELP.trimEnd());
		process.exit(0);
	}

	// Convenience 1: direct DRIVE2 URL auto-routing
	if (/^https?:\/\/[^/]*drive2\.(?:ru|com)\//i.test(args.command)) {
		const directUrl = args.command;
		args.positionals.unshift(directUrl);
		if (/\/[lbc]\/\d+/.test(directUrl)) {
			args.command = "read";
		} else if (/\/r\//.test(directUrl)) {
			args.command = "car";
		} else if (/\/parts\//.test(directUrl)) {
			args.command = "part";
		} else if (/\/experience\//.test(directUrl)) {
			args.command = "exp";
		} else {
			throw new CliUsageError(`Unsupported direct URL: ${directUrl}`);
		}
	} else if (!KNOWN_COMMANDS.has(args.command)) {
		// Convenience 2: unknown first positional defaults to full-text search (like `avito <query>`)
		args.positionals.unshift(args.command);
		args.command = "search";
	}

	switch (args.command) {
		case "search":
		case "s":
			await cmdSearch(args);
			break;
		case "part":
		case "parts":
			await cmdPart(args);
			break;
		case "cars":
		case "catalog":
			await cmdCars(args);
			break;
		case "exp":
		case "experience":
		case "feed":
		case "logbooks":
			await cmdExp(args);
			break;
		case "read":
		case "post":
			await cmdRead(args);
			break;
		case "car":
			await cmdCar(args);
			break;
		case "topics":
			await cmdTopics(args);
			break;
		default:
			throw new CliUsageError(
				`Unknown command '${args.command}'. Use: search, part, read, car, cars, exp, topics (or --help).`,
			);
	}
}

main().catch((err: unknown) => {
	const msg = err instanceof Error ? err.message : String(err);
	if (err instanceof CliUsageError) {
		console.error(`drive2: ${msg}`);
		process.exit(2);
	}
	console.error(`drive2: ${msg}`);
	process.exit(1);
});

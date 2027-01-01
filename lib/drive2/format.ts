/**
 * Output formatters (text, markdown, json, jsonl) for DRIVE2 CLI commands.
 */

import type {
	BrandItem,
	CarProfile,
	CatalogCarItem,
	FeedPost,
	GenerationItem,
	ModelItem,
	PartDetail,
	PartSearchHit,
	PostDetail,
	SearchHit,
} from "./parsers.ts";
import type { Drive2Topic } from "./topics.ts";

export type OutputFormat = "text" | "markdown" | "json" | "jsonl";

export function formatJson(data: unknown, format: "json" | "jsonl"): string {
	if (format === "jsonl") {
		if (Array.isArray(data)) {
			return data.map((item) => JSON.stringify(item)).join("\n");
		}
		return JSON.stringify(data);
	}
	return JSON.stringify(data, null, 2);
}

export function formatTopicsText(topics: Drive2Topic[]): string {
	if (topics.length === 0) return "No matching topics.";
	const lines = [`Topics (${topics.length}):`];
	for (const t of topics) {
		lines.push(`  ${t.id}  ${t.name}`);
	}
	return lines.join("\n");
}

export function formatBrandsText(brands: BrandItem[]): string {
	if (brands.length === 0) return "No brands found.";
	const lines = [`Brands (${brands.length}):`];
	for (const b of brands) {
		lines.push(`  ${b.slug.padEnd(20)} ${b.name}  ${b.url}`);
	}
	return lines.join("\n");
}

export function formatModelsText(brand: string, models: ModelItem[]): string {
	if (models.length === 0) return `No models found for ${brand}.`;
	const lines = [`Models for ${brand} (${models.length}):`];
	for (const m of models) {
		lines.push(`  ${m.id.padEnd(20)} ${m.name}  (${m.slug})  ${m.url}`);
	}
	return lines.join("\n");
}

export function formatGenerationsText(
	title: string,
	gens: GenerationItem[],
	cars?: CatalogCarItem[],
): string {
	const lines: string[] = [];
	if (gens.length > 0) {
		lines.push(`Generations for ${title} (${gens.length}):`);
		for (const g of gens) {
			const yr = g.year ? ` (${g.year})` : "";
			lines.push(`  ${g.id.padEnd(10)} ${g.name}${yr}  ${g.url}`);
		}
	}
	if (cars && cars.length > 0) {
		if (lines.length > 0) lines.push("");
		lines.push(`Cars (${cars.length}):`);
		for (const c of cars) {
			const meta = [c.owner, c.location].filter(Boolean).join(" · ");
			lines.push(`  [${c.id}] ${c.title}${meta ? ` — ${meta}` : ""}`);
			lines.push(`    ${c.url}`);
		}
	}
	if (lines.length === 0) return `Nothing found for ${title}.`;
	return lines.join("\n");
}

export function formatFeedText(
	header: string,
	items: FeedPost[],
	opts: { compact?: boolean; nextUrl?: string; pagesScanned?: number; totalBeforeGrep?: number },
): string {
	const metaParts: string[] = [];
	if (opts.pagesScanned && opts.pagesScanned > 1) {
		metaParts.push(`${opts.pagesScanned} pages`);
	}
	if (opts.totalBeforeGrep !== undefined && opts.totalBeforeGrep !== items.length) {
		metaParts.push(`${items.length} matched of ${opts.totalBeforeGrep}`);
	} else {
		metaParts.push(`${items.length} posts`);
	}

	const lines = [`${header} (${metaParts.join(", ")})`];
	if (items.length === 0) {
		lines.push("  No matching posts.");
		if (opts.nextUrl) lines.push(`\nNext page: ${opts.nextUrl}`);
		return lines.join("\n");
	}

	for (const item of items) {
		const stats: string[] = [];
		if (item.likes > 0) stats.push(`♥${item.likes}`);
		if (item.comments > 0) stats.push(`💬${item.comments}`);
		if (item.photosCount) stats.push(`📷${item.photosCount}`);
		if (item.date) stats.push(item.date);
		const statStr = stats.length > 0 ? `  [${stats.join(" · ")}]` : "";

		lines.push("");
		lines.push(`[${item.id}] ${item.title}${statStr}`);
		if (item.car || item.author) {
			const by = [item.car?.title, item.author ? `@${item.author.name}` : undefined]
				.filter(Boolean)
				.join(" — ");
			lines.push(`  ${by}`);
		}
		if (!opts.compact && item.snippet) {
			const snip = item.snippet.length > 260 ? `${item.snippet.slice(0, 257)}…` : item.snippet;
			lines.push(`  ${snip}`);
		}
		lines.push(`  ${item.url}`);
	}

	if (opts.nextUrl) {
		lines.push("");
		lines.push(`Next page (--cursor): ${opts.nextUrl}`);
	}

	return lines.join("\n");
}

export function formatPostMarkdown(
	post: PostDetail,
	opts: { includeComments?: boolean; maxComments?: number } = {},
): string {
	const lines: string[] = [];
	lines.push(`# ${post.title}`);
	lines.push("");

	const meta: string[] = [`URL: ${post.url}`];
	if (post.author) meta.push(`Author: ${post.author.name} (${post.author.url})`);
	if (post.date) meta.push(`Date: ${post.date}`);
	if (post.car) {
		const carInfo = post.car.specs ? `${post.car.title} — ${post.car.specs}` : post.car.title;
		meta.push(`Car: ${carInfo} (${post.car.url})`);
	}
	if (post.mileage) meta.push(post.mileage);
	if (post.cost) meta.push(post.cost);
	meta.push(`Likes: ${post.likes} · Comments: ${post.commentsCount} · Photos: ${post.images.length}`);

	for (const m of meta) lines.push(`- ${m}`);

	if (post.parts.length > 0) {
		lines.push(`- Parts/OBD: ${post.parts.map((p) => p.name).join(", ")}`);
	}

	lines.push("");
	lines.push(post.bodyMarkdown || "_(empty body)_");

	const downloaded = post.images.filter((i) => i.localPath);
	if (downloaded.length > 0) {
		lines.push("");
		lines.push("## Downloaded Images");
		for (const img of downloaded) {
			lines.push(`- ${img.localPath}${img.caption ? ` — ${img.caption}` : ""}`);
		}
	}

	if (opts.includeComments !== false && post.comments.length > 0) {
		const maxC = opts.maxComments ?? 30;
		const shown = maxC > 0 ? post.comments.slice(0, maxC) : post.comments;
		lines.push("");
		lines.push(`## Comments (${shown.length}/${post.comments.length})`);
		for (const c of shown) {
			const prefix = c.isReply ? "  ↳ " : "- ";
			const headerParts = [`**${c.author}**`];
			if (c.authorCar) headerParts.push(`(${c.authorCar})`);
			if (c.date) headerParts.push(`· ${c.date}`);
			if (c.likes > 0) headerParts.push(`· ♥${c.likes}`);
			lines.push(`${prefix}${headerParts.join(" ")}`);
			const indent = c.isReply ? "    " : "  ";
			for (const line of c.text.split("\n")) {
				if (line.trim()) lines.push(`${indent}${line}`);
			}
		}
		if (post.comments.length > shown.length) {
			lines.push(`\n... ${post.comments.length - shown.length} more comments (pass --max-comments 0 for all)`);
		}
	}

	return lines.join("\n");
}

export function formatCarMarkdown(car: CarProfile, opts: { compact?: boolean } = {}): string {
	const lines: string[] = [];
	lines.push(`# ${car.isFormer ? "[Бывшая] " : ""}${car.title}`);
	lines.push("");
	lines.push(`- URL: ${car.url}`);
	lines.push(`- Logbook: ${car.logbookUrl}`);
	if (car.owner) lines.push(`- Owner: ${car.owner.name} (${car.owner.url})`);
	if (car.generationUrl) lines.push(`- Generation: ${car.generationUrl}`);

	const s = car.specs;
	const specLine = [
		s.brand && s.model ? `${s.brand} ${s.model}` : undefined,
		s.prodYear ? `${s.prodYear} г.` : undefined,
		s.displacement ? `${s.displacement} л` : undefined,
		s.horsePower ? `${s.horsePower} л.с.` : undefined,
		s.engineType,
		s.transmission,
		s.gearType ? `привод ${s.gearType}` : undefined,
		s.owningTime ? `владение ${s.owningTime}` : undefined,
	].filter(Boolean);
	if (specLine.length > 0) {
		lines.push(`- Specs: ${specLine.join(", ")}`);
	}

	if (car.descriptionMarkdown) {
		lines.push("");
		lines.push("## Description");
		lines.push("");
		lines.push(car.descriptionMarkdown);
	}

	if (car.logbookItems && car.logbookItems.length > 0) {
		lines.push("");
		lines.push(`## Logbook (${car.logbookItems.length})`);
		for (const item of car.logbookItems) {
			const stats = [
				item.likes > 0 ? `♥${item.likes}` : undefined,
				item.comments > 0 ? `💬${item.comments}` : undefined,
				item.date,
			]
				.filter(Boolean)
				.join(" · ");
			lines.push(`- [${item.id}] **${item.title}**${stats ? ` [${stats}]` : ""}`);
			if (!opts.compact && item.snippet) {
				const snip = item.snippet.length > 200 ? `${item.snippet.slice(0, 197)}…` : item.snippet;
				lines.push(`  ${snip}`);
			}
			lines.push(`  ${item.url}`);
		}
		if (car.logbookNextUrl) {
			lines.push("");
			lines.push(`Next logbook page (--cursor): ${car.logbookNextUrl}`);
		}
	}

	return lines.join("\n");
}

export function formatSearchText(
	query: string,
	items: SearchHit[],
	opts: { compact?: boolean; pagesScanned?: number },
): string {
	const meta = [
		`${items.length} results`,
		opts.pagesScanned && opts.pagesScanned > 1 ? `${opts.pagesScanned} pages` : undefined,
	]
		.filter(Boolean)
		.join(", ");
	const lines = [`DRIVE2 search: "${query}" (${meta})`];
	if (items.length === 0) {
		lines.push("  No results found.");
		return lines.join("\n");
	}
	for (const item of items) {
		const idTag = item.id ? `[${item.id}] ` : "";
		const tags = [item.kind !== "logbook" ? item.kind : undefined, item.date]
			.filter(Boolean)
			.join(" · ");
		const tagStr = tags ? `  [${tags}]` : "";
		lines.push("");
		lines.push(`${idTag}${item.title}${tagStr}`);
		if (!opts.compact && item.snippet) {
			lines.push(`  ${item.snippet}`);
		}
		lines.push(`  ${item.url}`);
	}
	return lines.join("\n");
}

export function formatPartsText(
	query: string,
	hits: PartSearchHit[],
	detail?: PartDetail,
	opts: { limit?: number } = {},
): string {
	const lines: string[] = [];
	if (hits.length > 0) {
		lines.push(`DRIVE2 parts for "${query}" (${hits.length}):`);
		for (const h of hits) {
			const meta = [h.subtitle, h.brand].filter(Boolean).join(" · ");
			lines.push(`  - ${h.title}${meta ? ` (${meta})` : ""}`);
			lines.push(`    ${h.url}`);
		}
	}
	if (detail) {
		if (lines.length > 0) lines.push("");
		const shown = opts.limit ? detail.mentions.slice(0, opts.limit) : detail.mentions;
		lines.push(`${detail.title} — ${shown.length}/${detail.mentions.length} mentions (${detail.url})`);
		for (const m of shown) {
			const stats = [
				m.likes > 0 ? `♥${m.likes}` : undefined,
				m.comments > 0 ? `💬${m.comments}` : undefined,
				m.date,
			]
				.filter(Boolean)
				.join(" · ");
			lines.push("");
			lines.push(`[${m.id}] ${m.title}${stats ? `  [${stats}]` : ""}`);
			if (m.category) lines.push(`  ${m.category}`);
			lines.push(`  ${m.url}`);
		}
	}
	if (lines.length === 0) return `No DRIVE2 parts found for "${query}".`;
	return lines.join("\n");
}

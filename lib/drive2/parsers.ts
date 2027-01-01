/**
 * Parsers for DRIVE2 public HTML pages:
 * - /cars/, /cars/<brand>/, /cars/<brand>/<model>/m<id>/, /cars/<brand>/<model>/g<id>/
 * - /experience/<brand>/[m|g<id>]/ and /r/.../logbook/
 * - /l/<id>/, /b/<id>/, /c/<id>/
 * - /r/<brand>/<model>/<id>/
 */

import {
	cleanText,
	findAll,
	findFirst,
	hasClass,
	htmlToMarkdown,
	normalizeSpace,
	parseHtml,
	resolveDrive2Url,
	type HtmlElement,
} from "./html.ts";
import { foldText } from "./topics.ts";

export interface BrandItem {
	slug: string;
	name: string;
	url: string;
}

export interface ModelItem {
	id: string;
	slug: string;
	name: string;
	url: string;
}

export interface GenerationItem {
	id: string;
	name: string;
	year?: string;
	url: string;
}

export interface CatalogCarItem {
	id: string;
	title: string;
	url: string;
	owner?: string;
	ownerUrl?: string;
	location?: string;
	image?: string;
}

export interface FeedPost {
	id: string;
	kind: "logbook" | "blog" | "community" | "other";
	url: string;
	title: string;
	snippet: string;
	date?: string;
	likes: number;
	comments: number;
	photosCount?: number;
	car?: { title: string; url: string };
	author?: { name: string; url: string };
	thumbnail?: string;
}

export interface FeedPage {
	title: string;
	items: FeedPost[];
	nextUrl?: string;
	prevUrl?: string;
	requiresLogin?: boolean;
}

export interface PostImage {
	url: string;
	thumbUrl?: string;
	caption?: string;
	localPath?: string;
}

export interface PostPartRef {
	name: string;
	url: string;
}

export interface PostComment {
	id: string;
	author: string;
	authorUrl?: string;
	authorCar?: string;
	date?: string;
	dateIso?: string;
	isReply: boolean;
	likes: number;
	text: string;
}

export interface PostDetail {
	id: string;
	kind: "logbook" | "blog" | "community" | "other";
	url: string;
	title: string;
	date?: string;
	author?: { name: string; url: string };
	car?: { title: string; specs?: string; url: string };
	mileage?: string;
	cost?: string;
	likes: number;
	commentsCount: number;
	parts: PostPartRef[];
	bodyMarkdown: string;
	images: PostImage[];
	comments: PostComment[];
	requiresLogin?: boolean;
}

export interface CarSpecs {
	brand?: string;
	model?: string;
	prodYear?: string;
	generationYear?: string;
	datePurchased?: string;
	displacement?: string;
	horsePower?: string;
	engineType?: string;
	gearType?: string;
	transmission?: string;
	owningTime?: string;
}

export interface CarProfile {
	id: string;
	url: string;
	logbookUrl: string;
	generationUrl?: string;
	title: string;
	isFormer: boolean;
	owner?: { name: string; url: string };
	specs: CarSpecs;
	descriptionMarkdown: string;
	logbookItems?: FeedPost[];
	logbookNextUrl?: string;
}

export type SearchItemKind = "logbook" | "blog" | "community" | "car" | "parts" | "other";

export interface SearchHit {
	id: string;
	kind: SearchItemKind;
	url: string;
	title: string;
	snippet: string;
	date?: string;
}

export interface SearchPage {
	items: SearchHit[];
	nextUrl?: string;
}

export interface PartSearchHit {
	title: string;
	subtitle?: string;
	brand?: string;
	url: string;
}

export interface PartMention {
	id: string;
	kind: FeedPost["kind"];
	url: string;
	title: string;
	category?: string;
	date?: string;
	likes: number;
	comments: number;
}

export interface PartDetail {
	title: string;
	url: string;
	mentions: PartMention[];
}

export function detectSearchKind(urlOrPath: string): SearchItemKind {
	if (/\/l\/\d+/.test(urlOrPath)) return "logbook";
	if (/\/b\/\d+/.test(urlOrPath)) return "blog";
	if (/\/c\/\d+/.test(urlOrPath)) return "community";
	if (/\/r\/[^/]+\/[^/]+\/\d+/.test(urlOrPath)) return "car";
	if (/\/parts\//.test(urlOrPath)) return "parts";
	return "other";
}

export function detectPostKind(urlOrPath: string): FeedPost["kind"] {
	if (/\/l\/\d+/.test(urlOrPath)) return "logbook";
	if (/\/b\/\d+/.test(urlOrPath)) return "blog";
	if (/\/c\/\d+/.test(urlOrPath)) return "community";
	return "other";
}

export function extractNumericId(urlOrPath: string): string {
	const m = urlOrPath.match(/\/([lbcr])\/(?:[^/]+\/[^/]+\/)?(\d+)/);
	if (m) return m[2]!;
	const fallback = urlOrPath.match(/(\d{4,})/);
	return fallback ? fallback[1]! : "";
}

function parseIntLoose(raw: string | undefined): number {
	if (!raw) return 0;
	const digits = raw.replace(/[^\d]/g, "");
	if (!digits) return 0;
	const n = Number.parseInt(digits, 10);
	return Number.isFinite(n) ? n : 0;
}

function getPageTitle(root: HtmlElement): string {
	const h1 = findFirst(root, (e) => e.tag === "h1");
	if (h1) {
		const t = cleanText(h1);
		if (t) return t;
	}
	const title = findFirst(root, (e) => e.tag === "title");
	return title ? cleanText(title) : "";
}

export function hasLoginGate(root: HtmlElement): boolean {
	return findFirst(root, (e) => hasClass(e, "c-signup-prompt")) !== null;
}

export function parseBrands(html: string): BrandItem[] {
	const root = parseHtml(html);
	const seen = new Set<string>();
	const items: BrandItem[] = [];
	const links = findAll(root, (e) => e.tag === "a" && Boolean(e.attrs.href));

	for (const a of links) {
		const href = a.attrs.href!;
		const m = href.match(/^\/cars\/([a-z0-9_-]+)\/?$/i);
		if (!m) continue;
		const slug = m[1]!.toLowerCase();
		if (seen.has(slug)) continue;
		const name = cleanText(a);
		if (!name) continue;
		seen.add(slug);
		items.push({
			slug,
			name,
			url: resolveDrive2Url(`/cars/${slug}/`),
		});
	}

	return items.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

export function parseModels(html: string, brandSlug: string): ModelItem[] {
	const root = parseHtml(html);
	const seen = new Set<string>();
	const items: ModelItem[] = [];
	const brandEsc = brandSlug.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`^/cars/${brandEsc}/([^/]+)/(m\\d+)/?$`, "i");

	for (const a of findAll(root, (e) => e.tag === "a" && Boolean(e.attrs.href))) {
		const m = a.attrs.href!.match(re);
		if (!m) continue;
		const slug = m[1]!.toLowerCase();
		const id = m[2]!.toLowerCase();
		if (seen.has(id)) continue;
		const name = cleanText(a);
		if (!name) continue;
		seen.add(id);
		items.push({
			id,
			slug,
			name,
			url: resolveDrive2Url(`/cars/${brandSlug.toLowerCase()}/${slug}/${id}/`),
		});
	}

	return items;
}

export function parseGenerations(html: string): GenerationItem[] {
	const root = parseHtml(html);
	const seen = new Set<string>();
	const items: GenerationItem[] = [];

	for (const a of findAll(root, (e) => e.tag === "a" && Boolean(e.attrs.href))) {
		const href = a.attrs.href!;
		const m = href.match(/^\/cars\/[^/]+\/[^/]+\/(g\d+)\/?$/i);
		if (!m) continue;
		const id = m[1]!.toLowerCase();
		if (seen.has(id)) continue;
		const raw = cleanText(a);
		if (!raw) continue;
		seen.add(id);

		const yearMatch = raw.match(/\b((?:19|20)\d{2}(?:\s*[–-]\s*(?:(?:19|20)\d{2}|н\.в\.))?)\s*$/);
		let name = raw;
		let year: string | undefined;
		if (yearMatch) {
			year = yearMatch[1]!.trim();
			name = raw.slice(0, yearMatch.index).trim() || raw;
		}
		items.push({
			id,
			name,
			year,
			url: resolveDrive2Url(href),
		});
	}

	return items;
}

export function parseCatalogCars(html: string): CatalogCarItem[] {
	const root = parseHtml(html);
	const cards = findAll(root, (e) => hasClass(e, "c-car-card-sa"));
	const items: CatalogCarItem[] = [];
	const seen = new Set<string>();

	for (const card of cards) {
		const link = findFirst(card, (e) => e.tag === "a" && Boolean(e.attrs.href?.startsWith("/r/")));
		if (!link?.attrs.href) continue;
		const url = resolveDrive2Url(link.attrs.href);
		const id = extractNumericId(url);
		if (!id || seen.has(id)) continue;
		seen.add(id);

		const titleEl = findFirst(card, (e) => hasClass(e, "c-car-title"));
		const ownerEl = findFirst(
			card,
			(e) => hasClass(e, "c-car-card-sa__owner") || hasClass(e, "c-username"),
		);
		const ownerLink = ownerEl
			? ownerEl.tag === "a"
				? ownerEl
				: findFirst(ownerEl, (e) => e.tag === "a")
			: null;
		const locEl = findFirst(card, (e) => hasClass(e, "c-car-card-sa__location"));
		const imgEl = findFirst(card, (e) => e.tag === "img" && Boolean(e.attrs.src));

		items.push({
			id,
			title: cleanText(titleEl) || `Car #${id}`,
			url,
			owner: ownerLink ? cleanText(ownerLink) : cleanText(ownerEl) || undefined,
			ownerUrl: ownerLink?.attrs.href ? resolveDrive2Url(ownerLink.attrs.href) : undefined,
			location: cleanText(locEl) || undefined,
			image: imgEl?.attrs.src ? resolveDrive2Url(imgEl.attrs.src) : undefined,
		});
	}

	return items;
}

function parseSingleFeedCard(container: HtmlElement): FeedPost | null {
	const preview = hasClass(container, "c-post-preview")
		? container
		: findFirst(container, (e) => hasClass(e, "c-post-preview"));
	if (!preview) return null;

	const titleWrap = findFirst(preview, (e) => hasClass(e, "c-post-preview__title"));
	const titleLink =
		(titleWrap && findFirst(titleWrap, (e) => e.tag === "a" && Boolean(e.attrs.href))) ||
		findFirst(
			preview,
			(e) => e.tag === "a" && Boolean(e.attrs.href && /^\/[lbc]\/\d+/.test(e.attrs.href)),
		);
	if (!titleLink?.attrs.href) return null;

	const href = titleLink.attrs.href;
	const url = resolveDrive2Url(href);
	const id = extractNumericId(href);
	if (!id) return null;

	const title = cleanText(titleLink);

	const leadEl = findFirst(preview, (e) => hasClass(e, "c-post-preview__lead"));
	let snippet = cleanText(leadEl);
	snippet = snippet.replace(/\s*Читать дальше\s*$/i, "").trim();

	const likeEl = findFirst(preview, (e) => e.tag === "like-button");
	const likes = parseIntLoose(likeEl?.attrs.count);

	const commentsEl = findFirst(preview, (e) => hasClass(e, "js-commentscounter"));
	const comments = parseIntLoose(cleanText(commentsEl));

	const photosEl = findFirst(preview, (e) => hasClass(e, "c-corner-counter"));
	const photosCount = photosEl ? parseIntLoose(cleanText(photosEl)) || undefined : undefined;

	const picEl = findFirst(preview, (e) => hasClass(e, "c-preview-pic"));
	const imgEl = picEl ? findFirst(picEl, (e) => e.tag === "img" && Boolean(e.attrs.src)) : null;
	const thumbnail = imgEl?.attrs.src ? resolveDrive2Url(imgEl.attrs.src) : undefined;

	const dateEl =
		findFirst(container, (e) => hasClass(e, "c-author__date")) ||
		findFirst(container, (e) => hasClass(e, "c-post-meta__item"));
	const date = cleanText(dateEl) || undefined;

	const carLink = findFirst(
		container,
		(e) => e.tag === "a" && hasClass(e, "c-car-title") && Boolean(e.attrs.href),
	);
	const car = carLink?.attrs.href
		? { title: cleanText(carLink), url: resolveDrive2Url(carLink.attrs.href) }
		: undefined;

	const authorLink = findFirst(
		container,
		(e) => e.tag === "a" && hasClass(e, "c-username") && Boolean(e.attrs.href),
	);
	const author = authorLink?.attrs.href
		? { name: cleanText(authorLink), url: resolveDrive2Url(authorLink.attrs.href) }
		: undefined;

	return {
		id,
		kind: detectPostKind(href),
		url,
		title: title || `(без заголовка #${id})`,
		snippet,
		date,
		likes,
		comments,
		photosCount,
		car,
		author,
		thumbnail,
	};
}

export function parseFeed(html: string): FeedPage {
	const root = parseHtml(html);
	const title = getPageTitle(root);

	let containers = findAll(
		root,
		(e) =>
			hasClass(e, "c-block-card") &&
			findFirst(e, (c) => hasClass(c, "c-post-preview")) !== null,
	);
	if (containers.length === 0) {
		containers = findAll(root, (e) => hasClass(e, "c-post-preview"));
	}

	const items: FeedPost[] = [];
	const seen = new Set<string>();
	for (const c of containers) {
		const item = parseSingleFeedCard(c);
		if (!item || seen.has(item.id)) continue;
		seen.add(item.id);
		items.push(item);
	}

	const pager = findFirst(root, (e) => hasClass(e, "c-pager"));
	let nextUrl: string | undefined;
	let prevUrl: string | undefined;
	if (pager) {
		const nextLink = findFirst(
			pager,
			(e) => e.tag === "a" && (hasClass(e, "next") || e.attrs.rel === "next"),
		);
		const prevLink = findFirst(
			pager,
			(e) => e.tag === "a" && (hasClass(e, "prev") || e.attrs.rel === "prev"),
		);
		if (nextLink?.attrs.href) nextUrl = resolveDrive2Url(nextLink.attrs.href);
		if (prevLink?.attrs.href) prevUrl = resolveDrive2Url(prevLink.attrs.href);
	}

	return {
		title,
		items,
		nextUrl,
		prevUrl,
		requiresLogin: items.length === 0 && hasLoginGate(root),
	};
}

export function parsePost(html: string, url: string): PostDetail {
	const root = parseHtml(html);
	const canonical = resolveDrive2Url(url);
	const id = extractNumericId(canonical);
	const kind = detectPostKind(canonical);

	const h1 = findFirst(root, (e) => e.tag === "h1");
	const title = cleanText(h1) || getPageTitle(root);

	// Post author (first itemprop="author" outside comments)
	const commentsSection = findFirst(root, (e) => hasClass(e, "c-comments"));
	const postBox = findFirst(root, (e) => hasClass(e, "l-page-main")) ?? root;

	let author: PostDetail["author"];
	let date: string | undefined;
	for (const card of findAll(postBox, (e) => hasClass(e, "c-user-mcard"))) {
		// Skip comment author cards
		let p: HtmlElement | null = card.parent;
		let insideComment = false;
		while (p) {
			if (p.attrs["data-role"] === "comment" || hasClass(p, "c-comments")) {
				insideComment = true;
				break;
			}
			p = p.parent;
		}
		if (insideComment) continue;

		const a = findFirst(card, (e) => e.tag === "a" && hasClass(e, "c-username"));
		const nameEl = findFirst(card, (e) => e.attrs.itemprop === "name");
		const metaEl = findFirst(card, (e) => hasClass(e, "c-user-mcard__meta"));
		if (a?.attrs.href) {
			author = {
				name: cleanText(nameEl) || cleanText(a),
				url: resolveDrive2Url(a.attrs.href),
			};
			date = cleanText(metaEl) || undefined;
			break;
		}
	}

	if (!date) {
		const metaDate = findFirst(postBox, (e) => hasClass(e, "c-post-meta__item"));
		date = cleanText(metaDate) || undefined;
	}

	// Car card & specs
	let car: PostDetail["car"];
	const carTitleLink = findFirst(
		root,
		(e) => e.tag === "a" && hasClass(e, "c-car-title") && Boolean(e.attrs.href?.startsWith("/r/")),
	);
	if (carTitleLink?.attrs.href) {
		const carUrl = resolveDrive2Url(carTitleLink.attrs.href);
		const carContainer = findFirst(root, (e) => hasClass(e, "c-container-card"));
		let specs: string | undefined;
		if (carContainer) {
			const specLinks = findAll(
				carContainer,
				(e) => e.tag === "a" && e.attrs.href === carTitleLink.attrs.href,
			);
			for (const sl of specLinks) {
				const t = cleanText(sl);
				if (t && t !== cleanText(carTitleLink)) {
					specs = t;
					break;
				}
			}
		}
		car = {
			title: cleanText(carTitleLink),
			specs,
			url: carUrl,
		};
	}

	const costEl = findFirst(root, (e) => hasClass(e, "c-post__cost"));
	const mileageEl = findFirst(root, (e) => hasClass(e, "c-post__mileage"));
	const cost = cleanText(costEl) || undefined;
	const mileage = cleanText(mileageEl) || undefined;

	const postLike = findFirst(
		postBox,
		(e) => e.tag === "like-button" && e.attrs.kind !== "cmnt",
	);
	const likes = parseIntLoose(postLike?.attrs.count);

	const postCommentsCounter = findFirst(postBox, (e) => hasClass(e, "js-commentscounter"));
	let commentsCount = parseIntLoose(cleanText(postCommentsCounter));

	const bodyEl =
		findFirst(root, (e) => e.attrs.itemprop?.toLowerCase() === "articlebody") ||
		findFirst(root, (e) => hasClass(e, "c-post__body"));

	const bodyMarkdown = bodyEl ? htmlToMarkdown(bodyEl) : "";

	// Images
	const images: PostImage[] = [];
	const seenImg = new Set<string>();
	if (bodyEl) {
		for (const fig of findAll(bodyEl, (e) => e.tag === "figure" && hasClass(e, "c-post__pic"))) {
			const a = findFirst(fig, (e) => e.tag === "a" && Boolean(e.attrs.href));
			const img = findFirst(fig, (e) => e.tag === "img" && Boolean(e.attrs.src));
			const cap = findFirst(fig, (e) => e.tag === "figcaption");
			const fullUrl = resolveDrive2Url(a?.attrs.href ?? img?.attrs.src);
			if (!fullUrl || seenImg.has(fullUrl)) continue;
			seenImg.add(fullUrl);
			const thumbUrl = img?.attrs.src ? resolveDrive2Url(img.attrs.src) : undefined;
			const caption = cleanText(cap) || normalizeSpace(img?.attrs.alt ?? "") || undefined;
			images.push({ url: fullUrl, thumbUrl, caption });
		}
	}

	// Parts / OBD codes referenced in post & comments
	const parts: PostPartRef[] = [];
	const seenParts = new Set<string>();
	for (const a of findAll(postBox, (e) => e.tag === "a" && Boolean(e.attrs.href?.startsWith("/parts/")))) {
		const partUrl = resolveDrive2Url(a.attrs.href!);
		const partName = cleanText(a);
		if (!partName || seenParts.has(partUrl)) continue;
		seenParts.add(partUrl);
		parts.push({ name: partName, url: partUrl });
	}

	// Comments
	const comments: PostComment[] = [];
	const commentEls = findAll(
		commentsSection ?? root,
		(e) => e.attrs["data-role"] === "comment",
	);
	for (const cEl of commentEls) {
		const cId =
			cEl.attrs["data-id"] ||
			(cEl.attrs.id ? cEl.attrs.id.replace(/^a/, "") : "") ||
			String(comments.length + 1);
		const isReply = hasClass(cEl, "c-comment--reply");
		const authorCard = findFirst(cEl, (e) => hasClass(e, "c-user-mcard"));
		const authorLink = authorCard
			? findFirst(authorCard, (e) => e.tag === "a" && hasClass(e, "c-username"))
			: null;
		const authorNameEl = authorCard
			? findFirst(authorCard, (e) => e.attrs.itemprop === "name")
			: null;
		const authorCarEl = authorCard
			? findFirst(authorCard, (e) => hasClass(e, "c-user-mcard__meta"))
			: null;

		const textSlot =
			findFirst(cEl, (e) => e.attrs["data-slot"] === "comment.text") ||
			findFirst(cEl, (e) => e.attrs.itemprop === "text");
		const text = textSlot ? htmlToMarkdown(textSlot) : "";

		const dateEl = findFirst(cEl, (e) => e.attrs.itemprop?.toLowerCase() === "datepublished");
		const dateText = dateEl?.attrs["data-tt"]
			? normalizeSpace(dateEl.attrs["data-tt"])
			: cleanText(dateEl) || undefined;
		const dateIso = dateEl?.attrs.content || undefined;

		const cLike = findFirst(cEl, (e) => e.tag === "like-button");
		const cLikes = parseIntLoose(cLike?.attrs.count);

		comments.push({
			id: cId,
			author: cleanText(authorNameEl) || cleanText(authorLink) || "unknown",
			authorUrl: authorLink?.attrs.href ? resolveDrive2Url(authorLink.attrs.href) : undefined,
			authorCar: cleanText(authorCarEl) || undefined,
			date: dateText,
			dateIso,
			isReply,
			likes: cLikes,
			text,
		});
	}

	if (comments.length > commentsCount) {
		commentsCount = comments.length;
	}

	return {
		id,
		kind,
		url: canonical,
		title,
		date,
		author,
		car,
		mileage,
		cost,
		likes,
		commentsCount,
		parts,
		bodyMarkdown,
		images,
		comments,
		requiresLogin: !bodyMarkdown && hasLoginGate(root),
	};
}

export function parseCarProfile(html: string, url: string): CarProfile {
	const root = parseHtml(html);
	const canonical = resolveDrive2Url(url).replace(/\/logbook\/?.*$/, "/").replace(/\/?$/, "/");
	const id = extractNumericId(canonical);

	const h1 = findFirst(root, (e) => e.tag === "h1");
	const rawTitle = cleanText(h1) || getPageTitle(root);
	const isFormer = /^Бывшая\s*[—-]/i.test(rawTitle);
	const title = rawTitle.replace(/^Бывшая\s*[—-]\s*/i, "").trim();

	const descEl = findFirst(root, (e) => hasClass(e, "c-car-desc"));
	const metaVal = (prop: string): string | undefined => {
		const target = prop.toLowerCase();
		const m = descEl
			? findFirst(descEl, (e) => e.tag === "meta" && e.attrs.itemprop?.toLowerCase() === target)
			: null;
		return m?.attrs.content?.trim() || undefined;
	};

	const specs: CarSpecs = {
		brand: metaVal("brand"),
		model: metaVal("model"),
		prodYear: metaVal("prodyear"),
		generationYear: metaVal("vehicleModelDate"),
		datePurchased: metaVal("datePurchased"),
		displacement: metaVal("displacement"),
		horsePower: metaVal("horsePower"),
		engineType: metaVal("engineType"),
		gearType: metaVal("gearType"),
		transmission: metaVal("transmission"),
		owningTime: metaVal("owningTime"),
	};

	const genLink = descEl
		? findFirst(descEl, (e) => e.tag === "a" && e.attrs.itemprop?.toLowerCase() === "reviewsurl")
		: null;
	const generationUrl = genLink?.attrs.href ? resolveDrive2Url(genLink.attrs.href) : undefined;

	const reviewBody = descEl
		? findFirst(descEl, (e) => e.attrs.itemprop?.toLowerCase() === "reviewbody")
		: null;
	const descriptionMarkdown = reviewBody ? htmlToMarkdown(reviewBody) : "";

	const ownerLink = findFirst(
		root,
		(e) => e.tag === "a" && hasClass(e, "c-username") && Boolean(e.attrs.href?.startsWith("/users/")),
	);
	const owner = ownerLink?.attrs.href
		? { name: cleanText(ownerLink), url: resolveDrive2Url(ownerLink.attrs.href) }
		: undefined;

	return {
		id,
		url: canonical,
		logbookUrl: `${canonical}logbook/`,
		generationUrl,
		title,
		isFormer,
		owner,
		specs,
		descriptionMarkdown,
	};
}

function decodeYahooRedirectUrl(href: string): string {
	const m = href.match(/\/RU=([^/]+)\/RK=/);
	if (m) {
		try {
			return decodeURIComponent(m[1]!);
		} catch {
			return m[1]!;
		}
	}
	return href;
}

/**
 * Parse Yahoo Web Search HTML for `site:drive2.ru ...` queries.
 */
export function parseYahooSearch(html: string): SearchPage {
	const root = parseHtml(html);
	const cards = findAll(root, (e) => e.tag === "div" && hasClass(e, "algo"));
	const items: SearchHit[] = [];
	const seen = new Set<string>();

	for (const card of cards) {
		const link =
			findFirst(card, (e) => e.tag === "a" && e.attrs["data-matarget"] === "algo") ||
			findFirst(card, (e) => e.tag === "a" && Boolean(e.attrs.href));
		if (!link?.attrs.href) continue;

		const decodedUrl = decodeYahooRedirectUrl(link.attrs.href);
		if (!/^https?:\/\/(?:www\.|m\.)?drive2\.(?:ru|com)\//i.test(decodedUrl)) continue;
		const cleanUrl = decodedUrl.replace(/^http:\/\//i, "https://").replace(/^https:\/\/m\./i, "https://www.");
		if (seen.has(cleanUrl)) continue;
		seen.add(cleanUrl);

		const h3 = findFirst(card, (e) => e.tag === "h3");
		const title = cleanText(h3) || cleanText(link);

		const compText = findFirst(card, (e) => hasClass(e, "compText"));
		let date: string | undefined;
		let snippet = "";
		if (compText) {
			const dateSpan = findFirst(compText, (e) => e.tag === "span" && hasClass(e, "fc-smoke"));
			const rawDate = cleanText(dateSpan);
			if (rawDate) {
				date = rawDate.replace(/\s*[·•-]\s*$/, "").trim();
			}
			snippet = cleanText(compText);
			if (rawDate && snippet.startsWith(rawDate)) {
				snippet = snippet.slice(rawDate.length).replace(/^\s*[·•-]\s*/, "").trim();
			}
		}

		items.push({
			id: extractNumericId(cleanUrl),
			kind: detectSearchKind(cleanUrl),
			url: cleanUrl,
			title: title || cleanUrl,
			snippet,
			date,
		});
	}

	const nextLink = findFirst(root, (e) => e.tag === "a" && hasClass(e, "next") && Boolean(e.attrs.href));
	const nextUrl = nextLink?.attrs.href;

	return { items, nextUrl };
}

export function parsePartsSearch(html: string): PartSearchHit[] {
	const root = parseHtml(html);
	const links = findAll(
		root,
		(e) => e.tag === "a" && hasClass(e, "c-search-item") && Boolean(e.attrs.href?.startsWith("/parts/")),
	);
	const items: PartSearchHit[] = [];
	const seen = new Set<string>();

	for (const a of links) {
		const url = resolveDrive2Url(a.attrs.href!);
		if (seen.has(url)) continue;
		seen.add(url);
		const h3 = findFirst(a, (e) => e.tag === "h3");
		const sub = findFirst(a, (e) => hasClass(e, "c-search-item__subtitle"));
		const body = findFirst(a, (e) => hasClass(e, "c-search-item__body"));
		items.push({
			title: cleanText(h3) || cleanText(a),
			subtitle: cleanText(sub) || undefined,
			brand: cleanText(body) || undefined,
			url,
		});
	}

	return items;
}

export function parsePartDetail(html: string, url: string): PartDetail {
	const root = parseHtml(html);
	const title = getPageTitle(root);
	const cards = findAll(root, (e) => hasClass(e, "c-post-card"));
	const mentions: PartMention[] = [];
	const seen = new Set<string>();

	for (const card of cards) {
		const cap = findFirst(card, (e) => hasClass(e, "c-post-card__caption"));
		const link =
			(cap && findFirst(cap, (e) => e.tag === "a" && Boolean(e.attrs.href))) ||
			findFirst(card, (e) => e.tag === "a" && Boolean(e.attrs.href && /^\/[lbc]\/\d+/.test(e.attrs.href)));
		if (!link?.attrs.href) continue;

		const postUrl = resolveDrive2Url(link.attrs.href);
		const id = extractNumericId(postUrl);
		if (!id || seen.has(id)) continue;
		seen.add(id);

		const catEl = findFirst(card, (e) => hasClass(e, "c-post-card__category"));
		const dateEl = findFirst(card, (e) => hasClass(e, "c-post-card__date"));
		const likeEl = findFirst(card, (e) => e.tag === "like-button");
		const commentsEl = findFirst(
			card,
			(e) => e.tag === "a" && Boolean(e.attrs.href?.includes("#comments")),
		);

		mentions.push({
			id,
			kind: detectPostKind(postUrl),
			url: postUrl,
			title: cleanText(link) || `Post #${id}`,
			category: cleanText(catEl) || undefined,
			date: dateEl?.attrs["data-tt"]
				? normalizeSpace(dateEl.attrs["data-tt"])
				: cleanText(dateEl) || undefined,
			likes: parseIntLoose(likeEl?.attrs.count),
			comments: parseIntLoose(cleanText(commentsEl)),
		});
	}

	return {
		title,
		url: resolveDrive2Url(url),
		mentions,
	};
}

/**
 * Client-side keyword filter supporting comma-separated AND groups and `|` OR within a group.
 * Example: `"dsg|робот,масло|замена"` matches text containing (dsg OR робот) AND (масло OR замена).
 */
export function matchesGrep(haystack: string, pattern: string): boolean {
	const text = foldText(haystack);
	const groups = pattern
		.split(",")
		.map((g) => g.trim())
		.filter(Boolean);
	if (groups.length === 0) return true;
	for (const group of groups) {
		const alts = group
			.split("|")
			.map((a) => foldText(a))
			.filter(Boolean);
		if (alts.length === 0) continue;
		if (!alts.some((alt) => text.includes(alt))) return false;
	}
	return true;
}

export function matchCatalogItem<T extends { name: string; slug?: string; id?: string }>(
	items: T[],
	query: string,
): T | null {
	const q = foldText(query);
	if (!q) return null;

	// Exact id or slug or name
	const exact = items.find(
		(it) =>
			(it.id && foldText(it.id) === q) ||
			(it.slug && foldText(it.slug) === q) ||
			foldText(it.name) === q,
	);
	if (exact) return exact;

	// Normalized alphanumeric match (e.g. "a7" in "Octavia A7 Mk3", "octavia a7" vs "Octavia A7 Mk3")
	const qTokens = q.split(/[\s/_-]+/).filter(Boolean);
	const prefix = items.find(
		(it) => foldText(it.name).startsWith(q) || (it.slug && foldText(it.slug).startsWith(q)),
	);
	if (prefix) return prefix;

	// All tokens present in name/slug
	if (qTokens.length > 0) {
		const tokenMatch = items.find((it) => {
			const hay = `${foldText(it.name)} ${it.slug ? foldText(it.slug) : ""}`;
			return qTokens.every((tok) => hay.includes(tok));
		});
		if (tokenMatch) return tokenMatch;
	}

	return null;
}

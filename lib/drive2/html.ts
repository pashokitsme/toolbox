/**
 * Minimal zero-dependency HTML DOM parser, entity decoder, and HTML-to-Markdown converter.
 * Designed for DRIVE2's clean SSR/rendered HTML without pulling external packages.
 */

export interface HtmlElement {
	type: "element";
	tag: string;
	attrs: Record<string, string>;
	children: HtmlNode[];
	parent: HtmlElement | null;
}

export interface HtmlText {
	type: "text";
	value: string;
	parent: HtmlElement | null;
}

export type HtmlNode = HtmlElement | HtmlText;

const VOID_TAGS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

const RAW_TEXT_TAGS = new Set(["script", "style", "noscript", "template"]);

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	laquo: "«",
	raquo: "»",
	hellip: "…",
	copy: "©",
	reg: "®",
	trade: "™",
	deg: "°",
	plusmn: "±",
	times: "×",
	middot: "·",
	bull: "•",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	thinsp: " ",
	ensp: " ",
	emsp: " ",
	zwj: "\u200d",
	zwnj: "\u200c",
	shy: "",
	// HTML5 Cyrillic named character references (used by Yahoo SERP titles)
	Acy: "А",
	Bcy: "Б",
	Vcy: "В",
	Gcy: "Г",
	Dcy: "Д",
	IEcy: "Е",
	IOcy: "Ё",
	ZHcy: "Ж",
	Zcy: "З",
	Icy: "И",
	Jcy: "Й",
	Kcy: "К",
	Lcy: "Л",
	Mcy: "М",
	Ncy: "Н",
	Ocy: "О",
	Pcy: "П",
	Rcy: "Р",
	Scy: "С",
	Tcy: "Т",
	Ucy: "У",
	Fcy: "Ф",
	KHcy: "Х",
	TScy: "Ц",
	CHcy: "Ч",
	SHcy: "Ш",
	SHCHcy: "Щ",
	HARDcy: "Ъ",
	Ycy: "Ы",
	SOFTcy: "Ь",
	Ecy: "Э",
	YUcy: "Ю",
	YAcy: "Я",
	acy: "а",
	bcy: "б",
	vcy: "в",
	gcy: "г",
	dcy: "д",
	iecy: "е",
	iocy: "ё",
	zhcy: "ж",
	zcy: "з",
	icy: "и",
	jcy: "й",
	kcy: "к",
	lcy: "л",
	mcy: "м",
	ncy: "н",
	ocy: "о",
	pcy: "п",
	rcy: "р",
	scy: "с",
	tcy: "т",
	ucy: "у",
	fcy: "ф",
	khcy: "х",
	tscy: "ц",
	chcy: "ч",
	shcy: "ш",
	shchcy: "щ",
	hardcy: "ъ",
	ycy: "ы",
	softcy: "ь",
	ecy: "э",
	yucy: "ю",
	yacy: "я",
};

export function decodeEntities(input: string): string {
	if (!input.includes("&")) return input;
	return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, body: string) => {
		if (body[0] === "#") {
			const code =
				body[1] === "x" || body[1] === "X"
					? Number.parseInt(body.slice(2), 16)
					: Number.parseInt(body.slice(1), 10);
			if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
			if (code === 0xa0) return " ";
			try {
				return String.fromCodePoint(code);
			} catch {
				return full;
			}
		}
		const mapped = NAMED_ENTITIES[body];
		return mapped !== undefined ? mapped : full;
	});
}

export function normalizeSpace(text: string): string {
	return text.replace(/[\u00a0\s]+/g, " ").trim();
}

export function parseHtml(html: string): HtmlElement {
	const root: HtmlElement = {
		type: "element",
		tag: "#document",
		attrs: {},
		children: [],
		parent: null,
	};
	const stack: HtmlElement[] = [root];
	const len = html.length;
	let pos = 0;

	const current = (): HtmlElement => stack[stack.length - 1]!;

	const pushText = (raw: string): void => {
		if (!raw) return;
		current().children.push({
			type: "text",
			value: decodeEntities(raw),
			parent: current(),
		});
	};

	while (pos < len) {
		const lt = html.indexOf("<", pos);
		if (lt === -1) {
			pushText(html.slice(pos));
			break;
		}
		if (lt > pos) {
			pushText(html.slice(pos, lt));
		}

		// Comment
		if (html.startsWith("<!--", lt)) {
			const end = html.indexOf("-->", lt + 4);
			pos = end === -1 ? len : end + 3;
			continue;
		}

		// Doctype or processing instruction
		if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
			const end = html.indexOf(">", lt + 2);
			pos = end === -1 ? len : end + 1;
			continue;
		}

		// Closing tag
		if (html[lt + 1] === "/") {
			const end = html.indexOf(">", lt + 2);
			if (end === -1) break;
			const tagName = html.slice(lt + 2, end).trim().toLowerCase();
			for (let i = stack.length - 1; i >= 1; i--) {
				if (stack[i]!.tag === tagName) {
					stack.length = i;
					break;
				}
			}
			pos = end + 1;
			continue;
		}

		// Opening tag
		let i = lt + 1;
		while (i < len && !/[\s/>]/.test(html[i]!)) i++;
		const tag = html.slice(lt + 1, i).toLowerCase();
		if (!tag || !/^[a-z][a-z0-9:-]*$/.test(tag)) {
			pushText("<");
			pos = lt + 1;
			continue;
		}

		const attrs: Record<string, string> = {};
		let selfClosing = false;

		while (i < len) {
			while (i < len && /\s/.test(html[i]!)) i++;
			if (i >= len) break;
			if (html[i] === ">") {
				i++;
				break;
			}
			if (html[i] === "/" && html[i + 1] === ">") {
				selfClosing = true;
				i += 2;
				break;
			}

			const nameStart = i;
			while (i < len && !/[\s=/>]/.test(html[i]!)) i++;
			const attrName = html.slice(nameStart, i).toLowerCase();
			while (i < len && /\s/.test(html[i]!)) i++;

			let attrValue = "";
			if (html[i] === "=") {
				i++;
				while (i < len && /\s/.test(html[i]!)) i++;
				const q = html[i];
				if (q === '"' || q === "'") {
					i++;
					const valStart = i;
					const closeQ = html.indexOf(q, i);
					if (closeQ === -1) {
						attrValue = html.slice(valStart);
						i = len;
					} else {
						attrValue = html.slice(valStart, closeQ);
						i = closeQ + 1;
					}
				} else {
					const valStart = i;
					while (i < len && !/[\s>]/.test(html[i]!)) i++;
					attrValue = html.slice(valStart, i);
				}
			}
			if (attrName) {
				attrs[attrName] = decodeEntities(attrValue);
			}
		}

		const el: HtmlElement = {
			type: "element",
			tag,
			attrs,
			children: [],
			parent: current(),
		};
		current().children.push(el);
		pos = i;

		if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
			const closePattern = new RegExp(`</${tag}\\s*>`, "i");
			const rest = html.slice(pos);
			const match = closePattern.exec(rest);
			if (match) {
				if (match.index > 0) {
					el.children.push({
						type: "text",
						value: rest.slice(0, match.index),
						parent: el,
					});
				}
				pos += match.index + match[0].length;
			} else {
				pos = len;
			}
			continue;
		}

		if (!selfClosing && !VOID_TAGS.has(tag)) {
			stack.push(el);
		}
	}

	return root;
}

export function hasClass(el: HtmlElement, className: string): boolean {
	const raw = el.attrs.class;
	if (!raw) return false;
	return raw.split(/\s+/).includes(className);
}

export function findAll(
	node: HtmlElement,
	predicate: (el: HtmlElement) => boolean,
	out: HtmlElement[] = [],
): HtmlElement[] {
	for (const child of node.children) {
		if (child.type !== "element") continue;
		if (predicate(child)) out.push(child);
		findAll(child, predicate, out);
	}
	return out;
}

export function findFirst(
	node: HtmlElement,
	predicate: (el: HtmlElement) => boolean,
): HtmlElement | null {
	for (const child of node.children) {
		if (child.type !== "element") continue;
		if (predicate(child)) return child;
		const nested = findFirst(child, predicate);
		if (nested) return nested;
	}
	return null;
}

export function textContent(node: HtmlNode): string {
	if (node.type === "text") return node.value;
	if (RAW_TEXT_TAGS.has(node.tag)) return "";
	let out = "";
	for (const child of node.children) {
		if (child.type === "element" && child.tag === "br") {
			out += "\n";
		} else {
			out += textContent(child);
		}
	}
	return out;
}

export function cleanText(node: HtmlNode | null | undefined): string {
	if (!node) return "";
	return normalizeSpace(textContent(node));
}

export function resolveDrive2Url(href: string | undefined, base = "https://www.drive2.ru"): string {
	if (!href) return "";
	const trimmed = href.trim();
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	if (trimmed.startsWith("//")) return `https:${trimmed}`;
	if (trimmed.startsWith("/")) return `${base}${trimmed}`;
	return `${base}/${trimmed}`;
}

/**
 * Convert an HTML subtree (such as a DRIVE2 post body or car description) into clean Markdown.
 */
export function htmlToMarkdown(root: HtmlElement, baseUrl = "https://www.drive2.ru"): string {
	const renderChildren = (el: HtmlElement): string =>
		el.children.map((c) => renderNode(c)).join("");

	const renderNode = (node: HtmlNode): string => {
		if (node.type === "text") {
			return node.value.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ");
		}
		const tag = node.tag;
		if (RAW_TEXT_TAGS.has(tag)) return "";

		if (tag === "br") return "\n";
		if (tag === "hr") return "\n\n---\n\n";

		if (tag === "figure" && hasClass(node, "c-post__pic")) {
			const a = findFirst(node, (e) => e.tag === "a" && Boolean(e.attrs.href));
			const img = findFirst(node, (e) => e.tag === "img");
			const captionEl = findFirst(node, (e) => e.tag === "figcaption");
			const imgUrl = resolveDrive2Url(a?.attrs.href ?? img?.attrs.src, baseUrl);
			const caption = captionEl ? cleanText(captionEl) : normalizeSpace(img?.attrs.alt ?? "");
			if (!imgUrl) return caption ? `\n\n_${caption}_\n\n` : "";
			return caption ? `\n\n![${caption}](${imgUrl})\n*${caption}*\n\n` : `\n\n![](${imgUrl})\n\n`;
		}

		if (tag === "img") {
			const src = resolveDrive2Url(node.attrs.src, baseUrl);
			if (!src) return "";
			const alt = normalizeSpace(node.attrs.alt ?? "");
			return `![${alt}](${src})`;
		}

		if (tag === "a") {
			const inner = normalizeSpace(renderChildren(node));
			const href = node.attrs.href ? resolveDrive2Url(node.attrs.href, baseUrl) : "";
			if (!inner) return "";
			if (!href || href.startsWith("javascript:")) return inner;
			if (inner === href) return href;
			return `[${inner}](${href})`;
		}

		if (tag === "b" || tag === "strong") {
			const inner = renderChildren(node).trim();
			return inner ? `**${inner}**` : "";
		}

		if (tag === "i" || tag === "em") {
			const inner = renderChildren(node).trim();
			return inner ? `*${inner}*` : "";
		}

		if (tag === "code") {
			const inner = textContent(node).trim();
			return inner ? `\`${inner}\`` : "";
		}

		if (tag === "pre") {
			const inner = textContent(node).trim();
			return inner ? `\n\n\`\`\`\n${inner}\n\`\`\`\n\n` : "";
		}

		if (tag === "blockquote") {
			const inner = renderChildren(node)
				.trim()
				.split("\n")
				.map((l) => `> ${l.trim()}`)
				.join("\n");
			return inner ? `\n\n${inner}\n\n` : "";
		}

		if (/^h[1-6]$/.test(tag)) {
			const level = Math.min(6, Number(tag[1]) + 1);
			const inner = normalizeSpace(renderChildren(node));
			return inner ? `\n\n${"#".repeat(level)} ${inner}\n\n` : "";
		}

		if (tag === "ul" || tag === "ol") {
			const items = node.children.filter(
				(c): c is HtmlElement => c.type === "element" && c.tag === "li",
			);
			const lines = items
				.map((li, idx) => {
					const text = normalizeSpace(renderChildren(li));
					if (!text) return "";
					return tag === "ol" ? `${idx + 1}. ${text}` : `- ${text}`;
				})
				.filter(Boolean);
			return lines.length > 0 ? `\n\n${lines.join("\n")}\n\n` : "";
		}

		if (tag === "p" || tag === "div" || tag === "section" || tag === "article") {
			const inner = renderChildren(node)
				.replace(/[ \t]+\n/g, "\n")
				.replace(/\n[ \t]+/g, "\n")
				.trim();
			return inner ? `\n\n${inner}\n\n` : "";
		}

		return renderChildren(node);
	};

	return renderChildren(root)
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

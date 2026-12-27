/**
 * Zero-dependency, linear-time, depth-safe HTML Readability cleaner and Markdown converter.
 *
 * Designed to process large or malformed HTML documents without catastrophic regex
 * backtracking or call-stack overflow, while stripping navigation/boilerplate chrome
 * to maximize LLM context efficiency.
 *
 * @module @local/dsh-web-smart/core/html-cleaner
 */

import {
	ALWAYS_STRIP_ELEMENTS,
	BLOCK_ELEMENTS,
	MAX_TREE_DEPTH,
	decodeHtmlEntities,
	findNextScriptOpen,
	findRawTextClose,
	findTagCloseGt,
	parseHtmlTree,
	stripTruncationFooter,
	truncateSafe
} from "./html-tokenizer.js";

export { decodeHtmlEntities, stripTruncationFooter, truncateSafe };

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

const BOILERPLATE_ATTR_RE =
	/(?:^|[\s_-])(cookie|cookies|consent|gdpr|onetrust|cookiebot|cmp-banner|cookie-banner|consent-banner|promo-banner|ad-banner|top-banner|site-banner|hero-banner|announcement-banner|sidebar|side-bar|sidenav|widget|breadcrumb|breadcrumbs|share-buttons|social-share|social-links|newsletter|subscribe-box|advertisement|ad-slot|adsense|popup-overlay|modal-backdrop|skip-link|skip-to-content|sr-only|visually-hidden|table-of-contents|toc-sidebar)(?:$|[\s_-])/i;

const ASIDE_BOILERPLATE_RE =
	/(?:^|[\s_-])(sidebar|side-bar|sidenav|related|related-posts|related-articles|promo|sponsor|sponsored|advert|advertisement|ad-slot|adsense|newsletter|subscribe|share|social|toc|on-this-page|table-of-contents|widget|breadcrumb|breadcrumbs)(?:$|[\s_-])/i;

const CHROME_BUTTON_ATTR_RE =
	/(?:^|[\s_-])(copy-btn|copy-button|copy-code|close-btn|close-button|modal-close|menu-toggle|nav-toggle|theme-toggle|dark-mode|search-btn|search-button|dismiss|share-btn|edit-page|feedback-btn)(?:$|[\s_-])/i;

const CHROME_BUTTON_LABEL_RE =
	/^(?:copy|copy code|copy link|copied|copied!|close|dismiss|menu|open menu|close menu|search|toggle|toggle menu|toggle theme|toggle navigation|dark mode|light mode|share|submit|skip|skip to content|sign in|log in|login|sign up|signup|register|accept|accept all|reject|reject all|save preferences|edit this page|feedback|was this helpful\??|yes|no|back to top|scroll to top|previous|next|expand all|collapse all|\u00d7|x)$/i;

const ARXIV_HTML_BOILERPLATE_RE =
	/(?:^|[\s_-])(ltx_page_navbar|ltx_page_footer|ltx_page_logo|ltx_dates|ar5iv-footer|package-alerts|ltx_TOC)(?:$|[\s_-])/i;

const CONTENT_SAFE_ATTR_RE =
	/(?:^|[\s_-])(main|article|content|post|entry|story|prose|markdown|documentation|doc-body)(?:$|[\s_-])/i;

const STRONG_CHALLENGE_PATTERNS = [
	{ re: /attention required!\s*\|\s*cloudflare/i, reason: "cloudflare-challenge" },
	{ re: /cf-browser-verification/i, reason: "cloudflare-challenge" },
	{ re: /__cf_chl_/i, reason: "cloudflare-challenge" },
	{ re: /cdn-cgi\/challenge-platform/i, reason: "cloudflare-challenge" },
	{ re: /checking your browser/i, reason: "bot-challenge" },
	{ re: /enable javascript and cookies to continue/i, reason: "bot-challenge" },
	{ re: /verify you are human/i, reason: "bot-challenge" },
	{ re: /please verify you are a human/i, reason: "bot-challenge" },
	{ re: /_incapsula_resource|incapsula incident id/i, reason: "imperva-waf" },
	{ re: /aws-waf-captcha|awswaf\.com\/.*challenge/i, reason: "aws-waf" },
	{ re: /errors\.edgesuite\.net/i, reason: "akamai-waf" }
];

const SPA_ROOT_RE =
	/<(?:div|main|section)\b[^>]*\bid\s*=\s*["']?(?:root|app|__next|__nuxt|svelte|mount|application)["']?[^>]*>|<app-root\b/i;

const EMBEDDED_SPA_MARKER_RE =
	/__NEXT_DATA__|self\.__next_f\.push|__NUXT_DATA__|window\.__NUXT__\s*=|window\.__remixContext\s*=|window\.__staticRouterHydrationData\s*=|application\/ld\+json/i;

const MODERN_SPA_SHELL_RE =
	/self\.__next_f\.push|__NUXT_DATA__|window\.__NUXT__\s*=|window\.__remixContext\s*=|window\.__staticRouterHydrationData\s*=/i;


export function hasEmbeddedSpaMarkers(html) {
	return typeof html === "string" && html.length > 0 && EMBEDDED_SPA_MARKER_RE.test(html);
}

/**
 * Detect Cloudflare/WAF/bot challenges, login walls, anti-bot status blocks, or empty JS-only SPA shells.
 *
 * @param {string} html
 * @param {string} cleanedText
 * @param {number} [statusCode=200]
 * @returns {{ blocked: boolean, reason: string | null }}
 */
export function detectSpaOrChallenge(html, cleanedText, statusCode = 200) {
	const raw = typeof html === "string" ? html : "";
	const cleaned = typeof cleanedText === "string" ? cleanedText : "";
	const trimmedLen = cleaned.trim().length;

	for (const { re, reason } of STRONG_CHALLENGE_PATTERNS) {
		if (re.test(raw) || re.test(cleaned)) {
			// Guard against an article *discussing* Cloudflare/WAF when substantial prose is present.
			if (trimmedLen < 1200 || statusCode === 403 || statusCode === 429 || statusCode === 503) {
				return { blocked: true, reason };
			}
		}
	}

	if (/just a moment\.\.\./i.test(raw) && (trimmedLen < 600 || /cloudflare|cf-|turnstile|challenge/i.test(raw))) {
		return { blocked: true, reason: "cloudflare-challenge" };
	}

	if (/(?:cf-turnstile|challenges\.cloudflare\.com)/i.test(raw) && (trimmedLen < 800 || statusCode === 403 || statusCode === 429 || statusCode === 503)) {
		return { blocked: true, reason: "cloudflare-turnstile" };
	}

	if (/(?:gokuprops|awswaf)/i.test(raw) && /(?:captcha|challenge|human verification)/i.test(raw) && trimmedLen < 900) {
		return { blocked: true, reason: "aws-waf" };
	}

	if (/access denied/i.test(raw) && /reference\s*#\s*[0-9a-f.]+/i.test(raw) && trimmedLen < 800) {
		return { blocked: true, reason: "akamai-waf" };
	}

	if (/(?:px-captcha|perimeterx|datadome|ddos-guard|visid_incap)/i.test(raw) && trimmedLen < 800) {
		return { blocked: true, reason: "bot-challenge" };
	}

	// HTML-only 401 login wall check (never mask JSON/API 401 responses)
	const hasHtmlMarkup = /<(?:!doctype|html|head|body|div|main|form|script)\b/i.test(raw);
	if (statusCode === 401 && hasHtmlMarkup) {
		return { blocked: true, reason: "login-wall" };
	}

	if (statusCode === 403 || statusCode === 429 || statusCode === 503) {
		const hasChallengeHint =
			/cloudflare|captcha|turnstile|bot|rate limit|too many requests|access denied|forbidden|security check|service unavailable|blocked|akamai|incapsula|awswaf/i.test(
				raw
			) ||
			/access denied|forbidden|too many requests|rate limit|blocked/i.test(cleaned);
		if (hasChallengeHint || trimmedLen < 350) {
			return { blocked: true, reason: `http-${statusCode}-blocked` };
		}
	}

	if (
		hasHtmlMarkup &&
		trimmedLen < 600 &&
		/<form\b/i.test(raw) &&
		/(?:sign in to continue|log in to view|please sign in|you must be logged in|create an account to read|member-only story)/i.test(
			raw
		)
	) {
		return { blocked: true, reason: "login-wall" };
	}

	const hasScript = /<script\b/i.test(raw);
	if (hasScript && trimmedLen < 120) {
		if (SPA_ROOT_RE.test(raw) || MODERN_SPA_SHELL_RE.test(raw)) {
			return { blocked: true, reason: "empty-spa-shell" };
		}
		if (/you need to enable javascript|please enable javascript|javascript is required/i.test(raw)) {
			return { blocked: true, reason: "js-required" };
		}
		if (trimmedLen < 30 && raw.length > 250) {
			return { blocked: true, reason: "empty-spa-shell" };
		}
	}

	return { blocked: false, reason: null };
}


function isHiddenElement(node) {
	if (node.type !== "element") return false;
	const { attrs, tag } = node;
	if (Object.prototype.hasOwnProperty.call(attrs, "hidden")) return true;
	if (typeof attrs["aria-hidden"] === "string" && attrs["aria-hidden"].trim().toLowerCase() === "true") {
		return true;
	}
	if (tag === "input" && typeof attrs.type === "string" && attrs.type.trim().toLowerCase() === "hidden") {
		return true;
	}
	if (typeof attrs.style === "string" && attrs.style.length > 0) {
		const declarations = attrs.style.split(";");
		for (const decl of declarations) {
			const colon = decl.indexOf(":");
			if (colon === -1) continue;
			const prop = decl.slice(0, colon).trim().toLowerCase();
			const val = decl
				.slice(colon + 1)
				.trim()
				.toLowerCase()
				.replace(/\s*!important\s*$/, "");
			if (prop === "display" && val === "none") return true;
			if (prop === "visibility" && (val === "hidden" || val === "collapse")) return true;
		}
	}
	return false;
}

/**
 * Compute rough decoded text length of a subtree (ignoring always-stripped/hidden nodes).
 */
function measureTextLength(node, limit = Infinity) {
	let total = 0;
	const stack = [node];
	while (stack.length > 0 && total < limit) {
		const cur = stack.pop();
		if (cur.type === "text") {
			const t = cur.text.replace(/\s+/g, " ").trim();
			total += t.length;
			continue;
		}
		if (ALWAYS_STRIP_ELEMENTS.has(cur.tag) || isHiddenElement(cur)) continue;
		for (let i = cur.children.length - 1; i >= 0; i--) {
			stack.push(cur.children[i]);
		}
	}
	return total;
}

/**
 * Check if a subtree contains any heading tag (`h1` or `h2`).
 */
function containsPrimaryHeading(node) {
	const stack = [node];
	while (stack.length > 0) {
		const cur = stack.pop();
		if (cur.type !== "element") continue;
		if (cur.tag === "h1" || cur.tag === "h2") return true;
		for (let i = cur.children.length - 1; i >= 0; i--) {
			stack.push(cur.children[i]);
		}
	}
	return false;
}

/**
 * Measure total text length, link text length, and link count within a subtree.
 */
function measureLinkDensity(node, limit = 4000) {
	let totalLen = 0;
	let linkLen = 0;
	let linkCount = 0;
	const stack = [{ n: node, inLink: false }];
	while (stack.length > 0 && totalLen < limit) {
		const { n, inLink } = stack.pop();
		if (n.type === "text") {
			const len = n.text.replace(/\s+/g, " ").trim().length;
			totalLen += len;
			if (inLink) linkLen += len;
			continue;
		}
		if (ALWAYS_STRIP_ELEMENTS.has(n.tag) || isHiddenElement(n)) continue;
		const nextInLink = inLink || n.tag === "a";
		if (n.tag === "a" && !inLink) linkCount += 1;
		for (let i = n.children.length - 1; i >= 0; i--) {
			stack.push({ n: n.children[i], inLink: nextInLink });
		}
	}
	return {
		totalLen,
		linkCount,
		linkRatio: totalLen > 0 ? linkLen / totalLen : 0
	};
}

function getInlinePlainText(node, limit = 300) {
	let out = "";
	const stack = [node];
	while (stack.length > 0 && out.length < limit) {
		const cur = stack.pop();
		if (cur.type === "text") {
			out += decodeHtmlEntities(cur.text);
			continue;
		}
		if (ALWAYS_STRIP_ELEMENTS.has(cur.tag) || isHiddenElement(cur)) continue;
		for (let i = cur.children.length - 1; i >= 0; i--) {
			stack.push(cur.children[i]);
		}
	}
	return out.replace(/\s+/g, " ").trim();
}

function isBoilerplateAside(node, insideMainOrArticle) {
	if (!insideMainOrArticle) return true;
	const { attrs } = node;
	const hint = `${attrs.id ?? ""} ${attrs.class ?? ""} ${attrs["aria-label"] ?? ""}`.trim();
	if (hint.length > 0 && ASIDE_BOILERPLATE_RE.test(hint)) {
		return true;
	}
	const { totalLen, linkCount, linkRatio } = measureLinkDensity(node);
	if (totalLen === 0) return true;
	if ((linkCount >= 3 && linkRatio > 0.6) || (totalLen >= 100 && linkRatio > 0.7)) {
		return true;
	}
	return false;
}

function isBoilerplateButton(node, insideMainOrArticle, { insideForm = false, insidePre = false, insideHeadingOrDisclosure = false } = {}) {
	if (insideForm || insidePre) return true;
	if (!insideMainOrArticle && !insideHeadingOrDisclosure) return true;

	const { attrs } = node;
	const role = (attrs.role ?? "").trim().toLowerCase();
	const isSemanticControl =
		role === "tab" ||
		Object.prototype.hasOwnProperty.call(attrs, "aria-expanded") ||
		Object.prototype.hasOwnProperty.call(attrs, "aria-controls") ||
		insideHeadingOrDisclosure;

	const label = getInlinePlainText(node, 200);
	if (label.length === 0) return true;

	const attrHint = `${attrs.id ?? ""} ${attrs.class ?? ""} ${attrs["aria-label"] ?? ""}`.trim();
	if (!isSemanticControl && attrHint.length > 0 && CHROME_BUTTON_ATTR_RE.test(attrHint)) {
		return true;
	}
	if (CHROME_BUTTON_LABEL_RE.test(label)) {
		return true;
	}
	if (!isSemanticControl && label.length < 3) {
		return true;
	}
	return false;
}

/**
 * Determine whether an element should be removed as Readability boilerplate.
 */
function isBoilerplateElement(node, insideMainOrArticle, totalBodyChars, opts = {}) {
	if (node.type !== "element") return false;
	const { arxivHtml = false } = opts;
	const { tag, attrs } = node;

	if (tag === "nav" || tag === "footer") {
		return true;
	}

	if (tag === "aside") {
		return isBoilerplateAside(node, insideMainOrArticle);
	}

	if (tag === "button") {
		return isBoilerplateButton(node, insideMainOrArticle, opts);
	}

	if (tag === "header") {
		if (!insideMainOrArticle) return true;
		// Keep an article's own <header> if it contains the article's title (h1/h2)
		return !containsPrimaryHeading(node);
	}

	if (tag === "form") {
		if (!insideMainOrArticle) return true;
		const len = measureTextLength(node, 400);
		if (len === 0 || len > 300) return true;
		const hint = `${attrs.id ?? ""} ${attrs.class ?? ""} ${attrs.role ?? ""}`;
		if (/search|newsletter|subscribe|login|signup|comment/i.test(hint)) return true;
		return false;
	}

	const role = (attrs.role ?? "").trim().toLowerCase();
	if (role === "navigation" || role === "banner" || role === "contentinfo" || role === "search") {
		return true;
	}
	if (role === "complementary") {
		return isBoilerplateAside(node, insideMainOrArticle);
	}

	// Never strip structural roots by class/id heuristics
	if (tag === "html" || tag === "body" || tag === "main" || tag === "article" || tag === "#root") {
		return false;
	}

	const idAndClass = `${attrs.id ?? ""} ${attrs.class ?? ""} ${attrs["aria-label"] ?? ""}`.trim();
	if (idAndClass.length > 0 && (BOILERPLATE_ATTR_RE.test(idAndClass) || (arxivHtml && ARXIV_HTML_BOILERPLATE_RE.test(idAndClass)))) {
		if (CONTENT_SAFE_ATTR_RE.test(idAndClass)) {
			const subLen = measureTextLength(node, Math.max(1000, totalBodyChars));
			if (totalBodyChars > 0 && subLen >= totalBodyChars * 0.45) {
				return false;
			}
		}
		// Safety guard: never strip a container holding > 65% of a substantial page
		if (totalBodyChars >= 400) {
			const subLen = measureTextLength(node, totalBodyChars);
			if (subLen > totalBodyChars * 0.65) {
				return false;
			}
		}
		return true;
	}

	return false;
}

/**
 * Prune non-visible elements and (when enabled) Readability boilerplate from the tree.
 * Returns a fresh pruned subtree.
 */
function pruneTree(node, enableReadability, insideMainOrArticle, totalBodyChars, opts = {}) {
	if (node.type === "text") {
		return { type: "text", text: node.text };
	}
	if (ALWAYS_STRIP_ELEMENTS.has(node.tag) || isHiddenElement(node)) {
		return null;
	}
	if (node.tag === "button" && !enableReadability) {
		// Even with Readability disabled, drop empty icon-only buttons and copy buttons inside <pre>.
		if (opts.insidePre || getInlinePlainText(node, 80).length === 0) {
			return null;
		}
	}
	if (enableReadability && isBoilerplateElement(node, insideMainOrArticle, totalBodyChars, opts)) {
		return null;
	}
	const role = (node.attrs.role ?? "").trim().toLowerCase();
	const isMainBoundary =
		insideMainOrArticle ||
		node.tag === "main" ||
		node.tag === "article" ||
		role === "main";
	const nextOpts = {
		...opts,
		insideForm: Boolean(opts.insideForm || node.tag === "form"),
		insidePre: Boolean(opts.insidePre || node.tag === "pre"),
		insideHeadingOrDisclosure: Boolean(
			opts.insideHeadingOrDisclosure ||
			HEADING_TAGS.has(node.tag) ||
			node.tag === "summary" ||
			node.tag === "dt" ||
			role === "tablist"
		)
	};

	const children = [];
	for (const child of node.children) {
		const pruned = pruneTree(child, enableReadability, isMainBoundary, totalBodyChars, nextOpts);
		if (pruned !== null) children.push(pruned);
	}
	return {
		type: "element",
		tag: node.tag,
		attrs: node.attrs,
		children
	};
}

/**
 * Find elements matching a predicate in document order.
 */
function findElements(root, predicate) {
	const results = [];
	const stack = [root];
	while (stack.length > 0) {
		const cur = stack.pop();
		if (cur.type !== "element") continue;
		if (predicate(cur)) {
			results.push(cur);
			continue; // Don't descend into matched containers to avoid nested duplicates
		}
		for (let i = cur.children.length - 1; i >= 0; i--) {
			stack.push(cur.children[i]);
		}
	}
	return results;
}

/**
 * Select the best readable root (`<main>`, `[role="main"]`, `<article>`, or `<body>`).
 */
function selectReadableRoot(rawRoot, enableReadability, opts = {}) {
	const bodies = findElements(rawRoot, (n) => n.tag === "body");
	const bodyNode = bodies[0] ?? rawRoot;
	const rawBodyChars = measureTextLength(bodyNode);

	if (!enableReadability) {
		return pruneTree(bodyNode, false, false, rawBodyChars, opts) ?? bodyNode;
	}

	const cleanedBody = pruneTree(bodyNode, true, false, rawBodyChars, opts);
	if (!cleanedBody) {
		return { type: "element", tag: "#empty", attrs: Object.create(null), children: [] };
	}

	const cleanedBodyChars = measureTextLength(cleanedBody);
	const isMeaningful = (len) => len > 0 && (len >= 200 || (cleanedBodyChars > 0 && len >= cleanedBodyChars * 0.3));

	// 1. Prefer <main> or [role="main"]
	const mains = findElements(
		cleanedBody,
		(n) => n.tag === "main" || (n.attrs.role ?? "").trim().toLowerCase() === "main"
	);
	if (mains.length > 0) {
		const combinedLen = mains.reduce((sum, n) => sum + measureTextLength(n), 0);
		if (isMeaningful(combinedLen)) {
			return mains.length === 1
				? mains[0]
				: { type: "element", tag: "#container", attrs: Object.create(null), children: mains };
		}
	}

	// 2. Next prefer <article>
	const articles = findElements(cleanedBody, (n) => n.tag === "article");
	if (articles.length > 0) {
		const combinedLen = articles.reduce((sum, n) => sum + measureTextLength(n), 0);
		if (isMeaningful(combinedLen)) {
			return articles.length === 1
				? articles[0]
				: { type: "element", tag: "#container", attrs: Object.create(null), children: articles };
		}
	}

	return cleanedBody;
}

/**
 * Extract raw text from a subtree (for `<pre>` / `<code>`), preserving exact whitespace.
 */
function collectPreText(node) {
	const parts = [];
	const stack = [node];
	while (stack.length > 0) {
		const cur = stack.pop();
		if (cur.type === "text") {
			parts.push(decodeHtmlEntities(cur.text));
			continue;
		}
		if (cur.tag === "br") {
			parts.push("\n");
			continue;
		}
		for (let i = cur.children.length - 1; i >= 0; i--) {
			stack.push(cur.children[i]);
		}
	}
	return parts.join("");
}

/**
 * Detect programming language from `class` attribute on `<code>` or `<pre>`.
 */
function detectCodeLanguage(preNode, codeNode) {
	const classes = `${codeNode?.attrs?.class ?? ""} ${preNode?.attrs?.class ?? ""}`;
	const match = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+#.-]+)/i.exec(classes);
	return match ? match[1].toLowerCase() : "";
}

/**
 * Resolve a link href against `baseUrl`, filtering unsafe or empty anchors.
 */
function resolveSafeLink(href, baseUrl) {
	if (typeof href !== "string") return null;
	const trimmed = href.trim();
	if (trimmed.length === 0 || trimmed === "#") return null;
	if (/^(?:javascript|vbscript|data):/i.test(trimmed)) return null;

	if (baseUrl) {
		try {
			const resolved = new URL(trimmed, baseUrl);
			if (resolved.protocol === "http:" || resolved.protocol === "https:" || resolved.protocol === "mailto:") {
				return resolved.toString();
			}
			return null;
		} catch {
			return null;
		}
	}

	if (/^(?:https?:|mailto:)/i.test(trimmed)) {
		return trimmed;
	}
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
		return null;
	}
	return trimmed.startsWith("#") ? null : trimmed;
}

/**
 * Wrap inline emphasis/bold while moving leading/trailing spaces outside markers.
 */
function wrapInline(text, marker) {
	if (!text || text.trim().length === 0) return "";
	const leading = text.match(/^\s*/)?.[0] ?? "";
	const trailing = text.match(/\s*$/)?.[0] ?? "";
	const inner = text.trim();
	if (!inner) return "";
	return `${leading}${marker}${inner}${marker}${trailing}`;
}

/**
 * Render an inline `<code>` span, expanding backtick delimiter if needed.
 */
function renderInlineCode(raw) {
	const text = raw.replace(/\r?\n/g, " ").trim();
	if (!text) return "";
	let fence = "`";
	while (text.includes(fence)) fence += "`";
	const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
	return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Render a `<table>` node as a GFM Markdown table.
 */
function renderTable(tableNode, ctx) {
	const rows = [];

	const collectRows = (node) => {
		for (const child of node.children) {
			if (child.type !== "element") continue;
			if (child.tag === "tr") {
				const cells = [];
				for (const cell of child.children) {
					if (cell.type === "element" && (cell.tag === "th" || cell.tag === "td")) {
						const cellText = renderChildren(cell, { ...ctx, inTableCell: true })
							.replace(/\s*\n+\s*/g, " ")
							.replace(/\s+/g, " ")
							.trim()
							.replace(/\|/g, "\\|");
						const alignRaw = (cell.attrs.align ?? "").trim().toLowerCase();
						cells.push({
							text: cellText,
							isHeader: cell.tag === "th",
							align: alignRaw
						});
					}
				}
				if (cells.length > 0) {
					rows.push({ cells, inThead: node.tag === "thead" });
				}
			} else if (child.tag === "thead" || child.tag === "tbody" || child.tag === "tfoot") {
				collectRows(child);
			}
		}
	};

	collectRows(tableNode);
	if (rows.length === 0) return "";

	const colCount = rows.reduce((max, r) => Math.max(max, r.cells.length), 0);
	if (colCount === 0) return "";

	// Skip tables where every single cell is blank
	const hasAnyContent = rows.some((r) => r.cells.some((c) => c.text.length > 0));
	if (!hasAnyContent) return "";

	const formatRow = (cells) => {
		const cols = [];
		for (let i = 0; i < colCount; i++) {
			cols.push(cells[i]?.text ?? "");
		}
		return `| ${cols.join(" | ")} |`;
	};

	const alignMarker = (align) => {
		if (align === "left") return ":---";
		if (align === "right") return "---:";
		if (align === "center") return ":---:";
		return "---";
	};

	const headerRow = rows[0];
	const separatorCells = [];
	for (let i = 0; i < colCount; i++) {
		separatorCells.push(alignMarker(headerRow.cells[i]?.align ?? ""));
	}

	const lines = [formatRow(headerRow.cells), `| ${separatorCells.join(" | ")} |`];
	for (let r = 1; r < rows.length; r++) {
		lines.push(formatRow(rows[r].cells));
	}

	return `\n\n${lines.join("\n")}\n\n`;
}

/**
 * Render children of a node into Markdown.
 */
function renderChildren(node, ctx) {
	let out = "";
	for (const child of node.children) {
		out += renderNode(child, ctx);
	}
	return out;
}

/**
 * Render a single AST node into Markdown.
 * Safe against deep recursion because tree depth is bounded by MAX_TREE_DEPTH (96).
 */
function renderNode(node, ctx) {
	if (node.type === "text") {
		const decoded = decodeHtmlEntities(node.text).replace(/\u00A0/g, " ");
		return decoded.replace(/[ \t\r\n]+/g, " ");
	}

	const { tag, attrs } = node;

	if (HEADING_TAGS.has(tag)) {
		const level = Number(tag[1]);
		const text = renderChildren(node, { ...ctx, inHeading: true }).replace(/\s+/g, " ").trim();
		if (!text) return "";
		return `\n\n${"#".repeat(level)} ${text}\n\n`;
	}

	if (tag === "pre") {
		const codeChild = node.children.find((c) => c.type === "element" && c.tag === "code");
		const lang = detectCodeLanguage(node, codeChild);
		const rawCode = collectPreText(codeChild ?? node)
			.replace(/\r\n/g, "\n")
			.replace(/^\n+|\n+$/g, "");
		if (!rawCode) return "";
		let fence = "```";
		while (rawCode.includes(fence)) fence += "`";
		return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
	}

	if (tag === "code") {
		return renderInlineCode(collectPreText(node));
	}

	if (tag === "table") {
		return renderTable(node, ctx);
	}

	if (tag === "ul" || tag === "ol") {
		const isOrdered = tag === "ol";
		let index = isOrdered ? Number.parseInt(attrs.start ?? "1", 10) : 1;
		if (!Number.isFinite(index)) index = 1;
		const indent = "  ".repeat(ctx.listDepth);
		const items = [];

		for (const child of node.children) {
			if (child.type === "element" && child.tag === "li") {
				const rawItem = renderChildren(child, { ...ctx, listDepth: ctx.listDepth + 1 });
				const cleanedItem = rawItem
					.replace(/^\n+|\n+$/g, "")
					.replace(/\n{3,}/g, "\n\n")
					.trim();
				if (!cleanedItem) continue;

				const prefix = isOrdered ? `${index++}. ` : "- ";
				const lines = cleanedItem.split("\n");
				const formatted = lines
					.map((line, i) => {
						if (i === 0) return `${indent}${prefix}${line}`;
						// Nested list lines already carry their own indentation
						if (/^\s*(?:- |\d+\. )/.test(line)) return line;
						return line.length > 0 ? `${indent}  ${line}` : "";
					})
					.join("\n");
				items.push(formatted);
			}
		}

		if (items.length === 0) return "";
		return ctx.listDepth === 0 ? `\n\n${items.join("\n")}\n\n` : `\n${items.join("\n")}`;
	}

	if (tag === "blockquote" || tag === "aside") {
		const inner = renderChildren(node, ctx)
			.replace(/^\n+|\n+$/g, "")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
		if (!inner) return "";
		let body = inner;
		if (tag === "aside") {
			const ariaLabel = (attrs["aria-label"] ?? "").replace(/\s+/g, " ").trim();
			if (
				ariaLabel.length >= 2 &&
				ariaLabel.length <= 40 &&
				!body.toLowerCase().startsWith(ariaLabel.toLowerCase()) &&
				!body.toLowerCase().startsWith(`**${ariaLabel.toLowerCase()}`)
			) {
				body = `**${ariaLabel}:** ${body}`;
			}
		}
		const quoted = body
			.split("\n")
			.map((line) => (line.trim().length > 0 ? `> ${line.trim()}` : ">"))
			.join("\n");
		return `\n\n${quoted}\n\n`;
	}

	if (tag === "button") {
		const text = renderChildren(node, ctx).replace(/\s+/g, " ").trim();
		if (!text) return "";
		const role = (attrs.role ?? "").trim().toLowerCase();
		if (role === "tab") {
			return ` [${text}] `;
		}
		if (
			Object.prototype.hasOwnProperty.call(attrs, "aria-expanded") ||
			Object.prototype.hasOwnProperty.call(attrs, "aria-controls")
		) {
			return ctx.inHeading ? text : `\n\n**${text}**\n\n`;
		}
		return ` ${text} `;
	}

	if (tag === "a") {
		const text = renderChildren(node, ctx).replace(/\s+/g, " ").trim();
		const safeHref = resolveSafeLink(attrs.href, ctx.baseUrl);
		if (!text) return "";
		if (!safeHref) return text;
		const escapedText = text.replace(/\[/g, "\\[").replace(/\]/g, "\\]");
		return `[${escapedText}](${safeHref})`;
	}

	if (tag === "strong" || tag === "b") {
		return wrapInline(renderChildren(node, ctx), "**");
	}

	if (tag === "em" || tag === "i") {
		return wrapInline(renderChildren(node, ctx), "*");
	}

	if (tag === "del" || tag === "s") {
		return wrapInline(renderChildren(node, ctx), "~~");
	}

	if (tag === "br") {
		return ctx.inTableCell ? " " : "\n";
	}

	if (tag === "hr") {
		return "\n\n---\n\n";
	}

	if (tag === "img") {
		const alt = (attrs.alt ?? "").replace(/\s+/g, " ").trim();
		return alt.length > 0 ? alt : "";
	}

	if (tag === "p") {
		const inner = renderChildren(node, ctx).trim();
		if (!inner) return "";
		return `\n\n${inner}\n\n`;
	}

	if (tag === "dt") {
		const inner = renderChildren(node, ctx).trim();
		return inner ? `\n\n**${inner}**\n` : "";
	}

	if (tag === "dd") {
		const inner = renderChildren(node, ctx).trim();
		return inner ? `${inner}\n\n` : "";
	}

	if (BLOCK_ELEMENTS.has(tag)) {
		const inner = renderChildren(node, ctx);
		if (!inner.trim()) return "";
		return `\n\n${inner.trim()}\n\n`;
	}

	return renderChildren(node, ctx);
}

/**
 * Normalize whitespace outside fenced code blocks while keeping code blocks verbatim.
 */
function normalizeMarkdown(raw) {
	const lines = raw.split("\n");
	const out = [];
	let inFence = false;
	let fenceMarker = "";
	let blankCount = 0;

	for (const line of lines) {
		const trimmed = line.trim();
		const openFenceMatch = !inFence ? /^(`{3,})/.exec(trimmed) : null;
		if (openFenceMatch) {
			inFence = true;
			fenceMarker = openFenceMatch[1];
			blankCount = 0;
			out.push(line.trimEnd());
			continue;
		}
		if (inFence) {
			const closeFenceMatch = /^(`{3,})$/.exec(trimmed);
			if (closeFenceMatch && closeFenceMatch[1].length >= fenceMarker.length) {
				inFence = false;
				fenceMarker = "";
				blankCount = 0;
				out.push(trimmed);
				continue;
			}
			out.push(line);
			continue;
		}

		// Trim trailing whitespace; trim leading spaces unless part of nested list indentation
		let cleaned = /^\s*(?:- |\d+\. )/.test(line) ? line.trimEnd() : line.trim();
		// Collapse repeated internal inline spaces outside code fences and GFM tables (e.g., adjacent tab buttons)
		if (cleaned.length > 0 && !cleaned.startsWith("|")) {
			cleaned = cleaned.replace(/^(\s*)(.*)$/, (_, indent, rest) => indent + rest.replace(/ {2,}/g, " "));
		}
		if (cleaned.length === 0) {
			blankCount++;
			if (blankCount <= 1 && out.length > 0) {
				out.push("");
			}
		} else {
			blankCount = 0;
			out.push(cleaned);
		}
	}

	while (out.length > 0 && out[out.length - 1] === "") {
		out.pop();
	}

	return out.join("\n").trim();
}

/**
 * Clean HTML and convert it into compact, LLM-friendly Markdown.
 *
 * @param {string} html
 * @param {{ baseUrl?: string, maxChars?: number, enableReadability?: boolean }} [options]
 * @returns {{ markdown: string, title: string, rawChars: number, cleanedChars: number, truncated: boolean }}
 */
export function cleanHtmlToMarkdown(html, options = {}) {
	const rawHtml = typeof html === "string" ? html : "";
	const { baseUrl, maxChars = 80000, enableReadability = true, arxivHtml = false } = options;

	const { root, title } = parseHtmlTree(rawHtml);
	const targetRoot = selectReadableRoot(root, enableReadability, { arxivHtml });
	const rendered = renderNode(targetRoot, {
		baseUrl,
		listDepth: 0,
		inTableCell: false
	});

	const normalized = normalizeMarkdown(rendered);
	const { text: markdown, truncated } = truncateSafe(normalized, maxChars);

	return {
		markdown,
		title,
		rawChars: rawHtml.length,
		cleanedChars: markdown.length,
		truncated
	};
}

const MAX_EMBEDDED_SCRIPT_BYTES = 2 * 1024 * 1024;
const SKIP_NEXT_KEYS = new Set([
	"buildId",
	"assetPrefix",
	"runtimeConfig",
	"scriptLoader",
	"__N_SSP",
	"__N_SSG",
	"__N_RSC",
	"nonce",
	"csrfToken",
	"token",
	"hash",
	"sha",
	"svg",
	"icon",
	"image",
	"avatar",
	"src",
	"href",
	"url",
	"uri",
	"slug",
	"id",
	"uuid",
	"locale",
	"locales",
	"defaultLocale"
]);

function looksLikeProseString(str) {
	if (typeof str !== "string") return false;
	const trimmed = str.trim();
	if (trimmed.length < 30) return false;
	if (/^https?:\/\/\S+$/i.test(trimmed)) return false;
	if (/^[a-zA-Z0-9_./+=-]{24,}$/.test(trimmed)) return false;
	if (!/\s/.test(trimmed)) return false;
	return true;
}

function collectJsonLdPieces(node, out, depth = 0) {
	if (!node || depth > 8) return;
	if (Array.isArray(node)) {
		for (const item of node) collectJsonLdPieces(item, out, depth + 1);
		return;
	}
	if (typeof node !== "object") return;

	if (typeof node.headline === "string" && node.headline.trim() && !out.title) {
		out.title = node.headline.trim();
	} else if (typeof node.name === "string" && node.name.trim() && !out.title) {
		out.title = node.name.trim();
	}

	for (const field of ["articleBody", "text", "description"]) {
		if (typeof node[field] === "string" && node[field].trim().length >= 25) {
			const clean = decodeHtmlEntities(node[field].trim());
			if (!out.seen.has(clean)) {
				out.seen.add(clean);
				out.parts.push(clean);
			}
		}
	}

	if (Array.isArray(node["@graph"])) {
		collectJsonLdPieces(node["@graph"], out, depth + 1);
	}
	if (Array.isArray(node.mainEntity)) {
		collectJsonLdPieces(node.mainEntity, out, depth + 1);
	} else if (node.mainEntity && typeof node.mainEntity === "object") {
		collectJsonLdPieces(node.mainEntity, out, depth + 1);
	}
}

function collectNextPageProps(root) {
	const parts = [];
	const seen = new Set();
	let title = "";
	let visited = 0;

	const stack = [{ value: root, depth: 0, key: "" }];
	while (stack.length > 0 && visited < 5000) {
		const { value, depth, key } = stack.pop();
		visited += 1;
		if (value === null || value === undefined || depth > 12) continue;

		if (typeof value === "string") {
			const trimmed = value.trim();
			if (!title && (key === "title" || key === "headline" || key === "heading") && trimmed.length >= 4 && trimmed.length <= 200) {
				title = trimmed;
				continue;
			}
			if (looksLikeProseString(trimmed)) {
				const text = trimmed.includes("<") && /<\/?(?:p|div|h[1-6]|li|table|article|section)\b/i.test(trimmed)
					? cleanHtmlToMarkdown(trimmed, { enableReadability: false, maxChars: 60000 }).markdown
					: trimmed;
				if (text.length >= 25 && !seen.has(text)) {
					seen.add(text);
					parts.push(text);
				}
			}
			continue;
		}

		if (Array.isArray(value)) {
			for (let i = value.length - 1; i >= 0; i -= 1) {
				stack.push({ value: value[i], depth: depth + 1, key });
			}
			continue;
		}

		if (typeof value === "object") {
			const entries = Object.entries(value);
			for (let i = entries.length - 1; i >= 0; i -= 1) {
				const [k, v] = entries[i];
				if (SKIP_NEXT_KEYS.has(k)) continue;
				stack.push({ value: v, depth: depth + 1, key: k });
			}
		}
	}

	return { title, parts };
}

/**
 * Extract a balanced JSON object/array literal starting at `startIdx` (`{` or `[`)
 * inside a script assignment (strictly parsed via `JSON.parse`, never `eval`).
 */
function extractBalancedJsonLiteral(text, startIdx, maxScan = 512 * 1024) {
	if (startIdx < 0 || startIdx >= text.length) return null;
	const open = text[startIdx];
	if (open !== "{" && open !== "[") return null;
	const endLimit = Math.min(text.length, startIdx + maxScan);
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let i = startIdx; i < endLimit; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "{" || ch === "[") {
			depth += 1;
		} else if (ch === "}" || ch === "]") {
			depth -= 1;
			if (depth === 0) {
				return text.slice(startIdx, i + 1);
			}
		}
	}
	return null;
}

/**
 * Extract a JSON-quoted string literal starting at `quoteIdx` (`"`), strictly decoded via `JSON.parse`.
 */
function extractJsonStringLiteral(text, quoteIdx, maxScan = 512 * 1024) {
	if (quoteIdx < 0 || text[quoteIdx] !== '"') return null;
	const endLimit = Math.min(text.length, quoteIdx + maxScan);
	let escaped = false;
	for (let i = quoteIdx + 1; i < endLimit; i++) {
		const ch = text[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === '"') {
			try {
				return { value: JSON.parse(text.slice(quoteIdx, i + 1)), endIndex: i + 1 };
			} catch {
				return null;
			}
		}
	}
	return null;
}

const RSC_NOISE_RE = /^(?:\$[A-Za-z0-9_@/-]*|__next_error__|NEXT_NOT_FOUND|static\/chunks\/|_next\/|webpack|function\s*\()/;
const CSS_CLASS_LIST_RE = /^(?:[a-z0-9_:/\[\].-]+\s+){2,}[a-z0-9_:/\[\].-]+$/;

function isUsefulRscString(str) {
	if (typeof str !== "string") return false;
	const trimmed = str.trim();
	if (trimmed.length < 24) return false;
	if (RSC_NOISE_RE.test(trimmed)) return false;
	if (/^https?:\/\/\S+$/i.test(trimmed)) return false;
	if (/^[a-zA-Z0-9_./+=-]{24,}$/.test(trimmed)) return false;
	if (!/\s/.test(trimmed)) return false;
	// Filter Tailwind/CSS utility class strings (e.g. "flex items-center gap-4 px-6 py-3 bg-white text-sm")
	if (CSS_CLASS_LIST_RE.test(trimmed) && !/[.?!,:;]/.test(trimmed)) {
		const tokens = trimmed.split(/\s+/);
		const cssLikeCount = tokens.filter((t) => /[-:[\]/]/.test(t) || /^(?:flex|grid|block|inline|hidden|relative|absolute|fixed|sticky|container|prose)$/.test(t)).length;
		if (cssLikeCount >= tokens.length * 0.6) return false;
	}
	return true;
}

/**
 * Parse decoded Next.js App Router RSC flight chunks (`self.__next_f.push([1, "..."])`)
 * into clean Markdown prose/headings.
 */
function parseNextRscPayloads(rawChunks) {
	if (!Array.isArray(rawChunks) || rawChunks.length === 0) return null;
	const combinedStream = rawChunks.join("");
	const lines = combinedStream.split("\n");
	const parts = [];
	const seen = new Set();
	let title = "";
	let visited = 0;

	const pushPart = (rawText) => {
		const text = String(rawText ?? "").replace(/\s+/g, " ").trim();
		if (text.length < 24 || seen.has(text)) return;
		if (!isUsefulRscString(text)) return;
		seen.add(text);
		parts.push(text);
	};

	const walkRscNode = (node, depth = 0, key = "") => {
		if (node === null || node === undefined || depth > 14 || visited > 8000) return;
		visited += 1;

		if (typeof node === "string") {
			const trimmed = node.trim();
			if (!title && (key === "title" || key === "headline" || key === "h1") && trimmed.length >= 4 && trimmed.length <= 180 && !RSC_NOISE_RE.test(trimmed)) {
				title = trimmed;
				return;
			}
			pushPart(trimmed);
			return;
		}

		if (Array.isArray(node)) {
			// React element tuple in RSC flight format: ["$", "h1"|"p"|..., key, props]
			if (node.length >= 4 && node[0] === "$" && typeof node[1] === "string" && node[3] && typeof node[3] === "object") {
				const tag = node[1].toLowerCase();
				const props = node[3];
				if (tag === "h1" || tag === "h2" || tag === "h3") {
					const headingText = typeof props.children === "string" ? props.children.trim() : "";
					if (headingText.length >= 3 && headingText.length <= 180 && !RSC_NOISE_RE.test(headingText)) {
						if (!title && tag === "h1") title = headingText;
						const prefix = tag === "h1" ? "# " : tag === "h2" ? "## " : "### ";
						const formatted = `${prefix}${headingText}`;
						if (!seen.has(formatted) && !seen.has(headingText)) {
							seen.add(formatted);
							seen.add(headingText);
							parts.push(formatted);
						}
						return;
					}
				}
				if (props.children !== undefined) {
					walkRscNode(props.children, depth + 1, tag);
					return;
				}
			}
			for (const item of node) {
				walkRscNode(item, depth + 1, key);
			}
			return;
		}

		if (typeof node === "object") {
			for (const [k, v] of Object.entries(node)) {
				if (SKIP_NEXT_KEYS.has(k) || k === "className" || k === "style" || k === "dangerouslySetInnerHTML") {
					if (k === "dangerouslySetInnerHTML" && typeof v?.__html === "string" && v.__html.length >= 30) {
						const md = cleanHtmlToMarkdown(v.__html, { enableReadability: false, maxChars: 60000 }).markdown;
						if (md.length >= 24 && !seen.has(md)) {
							seen.add(md);
							parts.push(md);
						}
					}
					continue;
				}
				walkRscNode(v, depth + 1, k);
			}
		}
	};

	for (const line of lines) {
		const colon = line.indexOf(":");
		if (colon <= 0 || colon > 8) {
			pushPart(line);
			continue;
		}
		const payload = line.slice(colon + 1);
		if (!payload) continue;

		// Text chunk header: <id>:T<hexLen>,<text>
		const textMatch = /^T[0-9a-f]+,([\s\S]*)$/i.exec(payload);
		if (textMatch) {
			pushPart(textMatch[1]);
			continue;
		}
		// Skip module reference / hint chunks (I[...], HL[...], E{...})
		if (/^(?:I\[|HL\[|E\{|D\{|N\d)/.test(payload)) continue;

		const firstCh = payload[0];
		if (firstCh === "[" || firstCh === "{") {
			try {
				const parsed = JSON.parse(payload);
				walkRscNode(parsed, 0, "");
			} catch {
				// Partial/split JSON chunk across lines; ignore safely.
			}
		} else if (firstCh === '"') {
			try {
				const parsed = JSON.parse(payload);
				if (typeof parsed === "string") pushPart(parsed);
			} catch {
				// Ignore malformed string chunk.
			}
		}
	}

	const combined = [title && !parts.some((p) => p === `# ${title}`) ? `# ${title}` : "", ...parts]
		.filter(Boolean)
		.join("\n\n")
		.trim();
	return combined.length >= 120 ? { markdown: combined, title } : null;
}

/**
 * Single-pass embedded SPA data extractor supporting:
 * - Next.js Pages Router (`<script id="__NEXT_DATA__">`)
 * - Next.js App Router RSC (`self.__next_f.push([1, "..."])`)
 * - Nuxt (`<script id="__NUXT_DATA__">` / pure-JSON `window.__NUXT__=`)
 * - Remix / React Router (`window.__remixContext = {...}` / `window.__staticRouterHydrationData`)
 * - JSON-LD (`<script type="application/ld+json">`)
 *
 * Uses zero full-HTML `toLowerCase()` allocation and strictly `JSON.parse` (never `eval`).
 *
 * @param {string} html
 * @param {{ maxChars?: number }} [options]
 * @returns {{ markdown: string, title: string, source: 'next-data' | 'next-rsc' | 'nuxt-data' | 'remix-data' | 'json-ld' } | null}
 */
export function extractEmbeddedSpaData(html, { maxChars = 150000 } = {}) {
	if (typeof html !== "string" || html.length === 0) return null;

	let nextDataResult = null;
	let nuxtResult = null;
	let remixResult = null;
	const rscChunks = [];
	const ldOut = { title: "", parts: [], seen: new Set() };

	let pos = 0;
	while ((pos = findNextScriptOpen(html, pos)) !== -1) {
		const gt = findTagCloseGt(html, pos + 7);
		if (gt === -1) break;
		const openTag = html.slice(pos, gt + 1);
		const closeInfo = findRawTextClose(html, "script", gt + 1);
		const bodyStart = gt + 1;
		const bodyEnd = closeInfo ? closeInfo.start : html.length;
		pos = closeInfo ? closeInfo.end : html.length;

		const bodyLen = bodyEnd - bodyStart;
		if (bodyLen <= 2 || bodyLen > MAX_EMBEDDED_SCRIPT_BYTES) continue;

		// 1. Next.js Pages Router (<script id="__NEXT_DATA__">)
		if (!nextDataResult && /\bid\s*=\s*["']?__next_data__["']?/i.test(openTag)) {
			try {
				const parsed = JSON.parse(html.slice(bodyStart, bodyEnd));
				const pageProps = parsed?.props?.pageProps ?? parsed?.pageProps;
				if (pageProps && typeof pageProps === "object") {
					const { title, parts } = collectNextPageProps(pageProps);
					const combined = [title ? `# ${title}` : "", ...parts].filter(Boolean).join("\n\n").trim();
					if (combined.length >= 120) {
						nextDataResult = { markdown: combined, title, source: "next-data" };
					}
				}
			} catch {
				// Ignore malformed JSON script.
			}
			continue;
		}

		// 2. Nuxt 3 (<script id="__NUXT_DATA__" type="application/json">)
		if (!nuxtResult && /\bid\s*=\s*["']?__nuxt_data__["']?/i.test(openTag)) {
			try {
				const parsed = JSON.parse(html.slice(bodyStart, bodyEnd));
				if (parsed && typeof parsed === "object") {
					const { title, parts } = collectNextPageProps(parsed);
					const combined = [title ? `# ${title}` : "", ...parts].filter(Boolean).join("\n\n").trim();
					if (combined.length >= 120) {
						nuxtResult = { markdown: combined, title, source: "nuxt-data" };
					}
				}
			} catch {
				// Ignore malformed Nuxt payload.
			}
			continue;
		}

		// 3. JSON-LD (<script type="application/ld+json">)
		if (/\btype\s*=\s*["']?application\/ld\+json["']?/i.test(openTag)) {
			try {
				const parsed = JSON.parse(html.slice(bodyStart, bodyEnd));
				collectJsonLdPieces(parsed, ldOut);
			} catch {
				// Ignore malformed JSON-LD.
			}
			continue;
		}

		// Inline JS script checks (bounded slice)
		const scriptBody = html.slice(bodyStart, bodyEnd);

		// 4. Next.js App Router RSC: self.__next_f.push([1, "..."])
		if (scriptBody.includes("__next_f.push")) {
			const pushRe = /__next_f\.push\s*\(\s*\[\s*\d+\s*,\s*/g;
			let match;
			while ((match = pushRe.exec(scriptBody)) !== null) {
				const strInfo = extractJsonStringLiteral(scriptBody, match.index + match[0].length);
				if (strInfo && typeof strInfo.value === "string" && strInfo.value.length > 0) {
					rscChunks.push(strInfo.value);
					pushRe.lastIndex = strInfo.endIndex;
				}
			}
			continue;
		}

		// 5. Remix / React Router hydration data
		if (!remixResult && (scriptBody.includes("__remixContext") || scriptBody.includes("__staticRouterHydrationData"))) {
			const remixMatch = /window\.__remixContext\s*=\s*/.exec(scriptBody);
			if (remixMatch) {
				const literal = extractBalancedJsonLiteral(scriptBody, remixMatch.index + remixMatch[0].length);
				if (literal) {
					try {
						const parsed = JSON.parse(literal);
						const target = parsed?.state?.loaderData ?? parsed?.loaderData ?? parsed;
						const { title, parts } = collectNextPageProps(target);
						const combined = [title ? `# ${title}` : "", ...parts].filter(Boolean).join("\n\n").trim();
						if (combined.length >= 120) {
							remixResult = { markdown: combined, title, source: "remix-data" };
						}
					} catch {
						// Ignore non-JSON JS object expression.
					}
				}
			}
			if (!remixResult) {
				const rrMatch = /window\.__staticRouterHydrationData\s*=\s*JSON\.parse\s*\(\s*/.exec(scriptBody);
				if (rrMatch) {
					const strInfo = extractJsonStringLiteral(scriptBody, rrMatch.index + rrMatch[0].length);
					if (strInfo && typeof strInfo.value === "string") {
						try {
							const parsed = JSON.parse(strInfo.value);
							const target = parsed?.loaderData ?? parsed;
							const { title, parts } = collectNextPageProps(target);
							const combined = [title ? `# ${title}` : "", ...parts].filter(Boolean).join("\n\n").trim();
							if (combined.length >= 120) {
								remixResult = { markdown: combined, title, source: "remix-data" };
							}
						} catch {
							// Ignore malformed hydration JSON.
						}
					}
				}
			}
		}

		// 6. Nuxt 2 pure JSON assignment: window.__NUXT__ = {...}
		if (!nuxtResult && scriptBody.includes("window.__NUXT__")) {
			const nuxtMatch = /window\.__NUXT__\s*=\s*/.exec(scriptBody);
			if (nuxtMatch) {
				const literal = extractBalancedJsonLiteral(scriptBody, nuxtMatch.index + nuxtMatch[0].length);
				if (literal) {
					try {
						const parsed = JSON.parse(literal);
						const target = parsed?.data ?? parsed?.state ?? parsed;
						const { title, parts } = collectNextPageProps(target);
						const combined = [title ? `# ${title}` : "", ...parts].filter(Boolean).join("\n\n").trim();
						if (combined.length >= 120) {
							nuxtResult = { markdown: combined, title, source: "nuxt-data" };
						}
					} catch {
						// Ignore non-JSON IIFE Nuxt payloads safely.
					}
				}
			}
		}
	}

	if (nextDataResult) {
		return {
			markdown: truncateSafe(nextDataResult.markdown, maxChars).text,
			title: nextDataResult.title,
			source: "next-data"
		};
	}

	if (rscChunks.length > 0) {
		const rscResult = parseNextRscPayloads(rscChunks);
		if (rscResult) {
			return {
				markdown: truncateSafe(rscResult.markdown, maxChars).text,
				title: rscResult.title,
				source: "next-rsc"
			};
		}
	}

	if (nuxtResult) {
		return {
			markdown: truncateSafe(nuxtResult.markdown, maxChars).text,
			title: nuxtResult.title,
			source: "nuxt-data"
		};
	}

	if (remixResult) {
		return {
			markdown: truncateSafe(remixResult.markdown, maxChars).text,
			title: remixResult.title,
			source: "remix-data"
		};
	}

	if (ldOut.parts.length > 0) {
		const combined = [ldOut.title ? `# ${ldOut.title}` : "", ...ldOut.parts].filter(Boolean).join("\n\n").trim();
		if (combined.length >= 120) {
			const { text: markdown } = truncateSafe(combined, maxChars);
			return { markdown, title: ldOut.title, source: "json-ld" };
		}
	}

	return null;
}

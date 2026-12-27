/**
 * Zero-dependency HTML tokenizer, depth-bounded DOM tree builder, HTML entity
 * decoder, and UTF-16-safe text truncation helpers.
 *
 * @module @local/dsh-web-smart/core/html-tokenizer
 */

export const MAX_TREE_DEPTH = 96;
const MAX_CLOSE_SEARCH = 16;

const VOID_ELEMENTS = new Set([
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
	"wbr"
]);

const RAW_TEXT_ELEMENTS = new Set([
	"script",
	"style",
	"noscript",
	"template",
	"svg",
	"title",
	"textarea"
]);

export const ALWAYS_STRIP_ELEMENTS = new Set([
	"script",
	"style",
	"noscript",
	"template",
	"svg",
	"iframe",
	"object",
	"embed",
	"canvas",
	"head",
	"meta",
	"link",
	"audio",
	"video",
	"source",
	"track",
	"map",
	"area",
	"select",
	"option",
	"optgroup"
]);

export const BLOCK_ELEMENTS = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"dd",
	"details",
	"dialog",
	"div",
	"dl",
	"dt",
	"fieldset",
	"figcaption",
	"figure",
	"footer",
	"form",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hgroup",
	"hr",
	"li",
	"main",
	"nav",
	"ol",
	"p",
	"pre",
	"section",
	"summary",
	"table",
	"tbody",
	"td",
	"tfoot",
	"th",
	"thead",
	"tr",
	"ul"
]);

const NAMED_ENTITIES = Object.freeze({
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00A0",
	ensp: " ",
	emsp: " ",
	thinsp: " ",
	shy: "",
	zwnj: "",
	zwj: "",
	mdash: "\u2014",
	ndash: "\u2013",
	hellip: "\u2026",
	copy: "\u00A9",
	reg: "\u00AE",
	trade: "\u2122",
	laquo: "\u00AB",
	raquo: "\u00BB",
	lsquo: "\u2018",
	rsquo: "\u2019",
	ldquo: "\u201C",
	rdquo: "\u201D",
	sbquo: "\u201A",
	bdquo: "\u201E",
	lsaquo: "\u2039",
	rsaquo: "\u203A",
	bull: "\u2022",
	middot: "\u00B7",
	rarr: "\u2192",
	larr: "\u2190",
	uarr: "\u2191",
	darr: "\u2193",
	harr: "\u2194",
	rArr: "\u21D2",
	lArr: "\u21D0",
	times: "\u00D7",
	divide: "\u00F7",
	plusmn: "\u00B1",
	minus: "\u2212",
	deg: "\u00B0",
	euro: "\u20AC",
	pound: "\u00A3",
	yen: "\u00A5",
	cent: "\u00A2",
	sect: "\u00A7",
	para: "\u00B6",
	ne: "\u2260",
	le: "\u2264",
	ge: "\u2265",
	approx: "\u2248",
	infin: "\u221E",
	check: "\u2713",
	cross: "\u2717",
	frac12: "\u00BD",
	frac14: "\u00BC",
	frac34: "\u00BE",
	sup1: "\u00B9",
	sup2: "\u00B2",
	sup3: "\u00B3",
	dagger: "\u2020",
	Dagger: "\u2021",
	permil: "\u2030",
	iexcl: "\u00A1",
	iquest: "\u00BF",
	alpha: "\u03B1",
	beta: "\u03B2",
	gamma: "\u03B3",
	delta: "\u03B4",
	lambda: "\u03BB",
	mu: "\u03BC",
	pi: "\u03C0",
	sigma: "\u03C3",
	omega: "\u03C9"
});

const WIN1252_MAP = Object.freeze({
	0x80: 0x20AC,
	0x82: 0x201A,
	0x83: 0x0192,
	0x84: 0x201E,
	0x85: 0x2026,
	0x86: 0x2020,
	0x87: 0x2021,
	0x88: 0x02C6,
	0x89: 0x2030,
	0x8A: 0x0160,
	0x8B: 0x2039,
	0x8C: 0x0152,
	0x8E: 0x017D,
	0x91: 0x2018,
	0x92: 0x2019,
	0x93: 0x201C,
	0x94: 0x201D,
	0x95: 0x2022,
	0x96: 0x2013,
	0x97: 0x2014,
	0x98: 0x02DC,
	0x99: 0x2122,
	0x9A: 0x0161,
	0x9B: 0x203A,
	0x9C: 0x0153,
	0x9E: 0x017E,
	0x9F: 0x0178
});


const TRUNCATION_FOOTER_RE = /\n{1,2}\[Truncated at \d+\/\d+ chars\.[^\]]*\]\s*$/;

const SCRIPT_STRING_FALLBACK_WINDOW = 65536;

/**
 * Decode named, decimal, and hexadecimal HTML entities in a single pass.
 *
 * @param {string} text
 * @returns {string}
 */
export function decodeHtmlEntities(text) {
	if (typeof text !== "string" || text.length === 0) return "";
	if (!text.includes("&")) return text;

	return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, body) => {
		if (body.charCodeAt(0) === 35 /* '#' */) {
			const isHex = body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88;
			const rawNum = isHex ? body.slice(2) : body.slice(1);
			let codePoint = Number.parseInt(rawNum, isHex ? 16 : 10);
			if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
				return match;
			}
			if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
				return "\uFFFD";
			}
			if (codePoint >= 0x80 && codePoint <= 0x9f && WIN1252_MAP[codePoint] !== undefined) {
				codePoint = WIN1252_MAP[codePoint];
			}
			try {
				return String.fromCodePoint(codePoint);
			} catch {
				return match;
			}
		}

		if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) {
			return NAMED_ENTITIES[body];
		}
		const lower = body.toLowerCase();
		if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
			return NAMED_ENTITIES[lower];
		}
		return match;
	});
}

/**
 * Truncate text to `maxChars` without splitting a UTF-16 surrogate pair.
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {{ text: string, truncated: boolean }}
 */
export function truncateSafe(text, maxChars) {
	if (!Number.isFinite(maxChars) || maxChars <= 0) {
		return { text: "", truncated: text.length > 0 };
	}
	if (text.length <= maxChars) {
		return { text, truncated: false };
	}
	let cut = Math.floor(maxChars);
	const lastCode = text.charCodeAt(cut - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		cut -= 1;
	}
	return { text: text.slice(0, cut), truncated: true };
}

/**
 * Strip an injected trailing `[Truncated at X/Y chars. ...]` notice added by
 * `SmartFetchProvider` or `mcp-server` so callers never double-truncate or feed
 * synthetic notices into LLM/local extraction.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripTruncationFooter(text) {
	if (typeof text !== "string" || text.length === 0) return "";
	return text.replace(TRUNCATION_FOOTER_RE, "");
}

/**
 * Cheap check for embedded SPA hydration or structured JSON-LD scripts inside HTML.
 *
 * @param {string} html
 * @returns {boolean}

 * Zero-allocation ASCII case-insensitive comparison of `html` starting at `offset`
 * against a lowercase ASCII literal `lowerNeedle`.
 */
function matchesAsciiCI(html, offset, lowerNeedle) {
	const needleLen = lowerNeedle.length;
	if (offset + needleLen > html.length) return false;
	for (let i = 0; i < needleLen; i++) {
		let c = html.charCodeAt(offset + i);
		if (c >= 65 && c <= 90) c += 32;
		if (c !== lowerNeedle.charCodeAt(i)) return false;
	}
	return true;
}

function isTagNameBoundary(html, index) {
	if (index >= html.length) return true;
	const c = html.charCodeAt(index);
	return c === 62 /* '>' */ || c === 47 /* '/' */ || c <= 32;
}

/**
 * Find the closing `>` of an opening tag starting at `tagStart`, respecting quoted attributes.
 */
export function findTagCloseGt(html, fromIndex) {
	const len = html.length;
	let quote = 0;
	for (let i = fromIndex; i < len; i++) {
		const c = html.charCodeAt(i);
		if (quote) {
			if (c === quote) quote = 0;
		} else if (c === 34 /* '"' */ || c === 39 /* "'" */) {
			quote = c;
		} else if (c === 62 /* '>' */) {
			return i;
		}
	}
	return -1;
}

/**
 * Find the first plain ASCII case-insensitive `</tagName...>` closing tag from `fromIndex`.
 */
function findPlainRawTextClose(html, tagName, fromIndex) {
	const len = html.length;
	const nameLen = tagName.length;
	let pos = fromIndex;
	while (pos < len) {
		const lt = html.indexOf("<", pos);
		if (lt === -1) return null;
		if (
			html.charCodeAt(lt + 1) === 47 /* '/' */ &&
			matchesAsciiCI(html, lt + 2, tagName) &&
			isTagNameBoundary(html, lt + 2 + nameLen)
		) {
			const endGt = html.indexOf(">", lt + 2 + nameLen);
			return { start: lt, end: endGt === -1 ? len : endGt + 1 };
		}
		pos = lt + 1;
	}
	return null;
}

/**
 * Nested `<svg>` close finder: tracks `<svg>` depth (ignoring self-closing `<svg .../>`)
 * and falls back safely to the first `</svg>` if malformed unclosed nesting hits EOF.
 */
function findNestedSvgClose(html, fromIndex) {
	const len = html.length;
	let depth = 1;
	let pos = fromIndex;
	let firstClose = null;

	while (pos < len) {
		const lt = html.indexOf("<", pos);
		if (lt === -1) break;
		const nextCode = html.charCodeAt(lt + 1);

		// Closing </svg>
		if (nextCode === 47 /* '/' */ && matchesAsciiCI(html, lt + 2, "svg") && isTagNameBoundary(html, lt + 5)) {
			const endGt = html.indexOf(">", lt + 5);
			const closeInfo = { start: lt, end: endGt === -1 ? len : endGt + 1 };
			if (!firstClose) firstClose = closeInfo;
			depth -= 1;
			if (depth === 0) return closeInfo;
			pos = closeInfo.end;
			continue;
		}

		// Opening <svg ...>
		if (matchesAsciiCI(html, lt + 1, "svg") && isTagNameBoundary(html, lt + 4)) {
			const gt = findTagCloseGt(html, lt + 4);
			if (gt === -1) break;
			let back = gt - 1;
			while (back >= lt + 4 && html.charCodeAt(back) <= 32) back--;
			const selfClosing = back >= lt + 4 && html.charCodeAt(back) === 47 /* '/' */;
			if (!selfClosing) {
				depth += 1;
			}
			pos = gt + 1;
			continue;
		}

		pos = lt + 1;
	}

	return firstClose;
}

/**
 * Bounded JS-comment & string-aware `</script>` finder.
 * Handles `</script>` embedded inside JS string literals while guaranteeing that
 * single-line minified JS regexes like `/'/` can NEVER swallow subsequent HTML `<main>`
 * into a later `<script>` tag.
 */
function findScriptClose(html, fromIndex) {
	const len = html.length;
	let i = fromIndex;
	let quote = 0; // 0 | 34 '"' | 39 "'" | 96 '`'
	let inLineComment = false;
	let inBlockComment = false;
	let firstClose = null;

	while (i < len) {
		if (firstClose !== null && i - firstClose.start > SCRIPT_STRING_FALLBACK_WINDOW) {
			return firstClose;
		}

		const c = html.charCodeAt(i);

		if (inLineComment) {
			if (c === 10 /* '\n' */ || c === 13 /* '\r' */) {
				inLineComment = false;
			}
			i++;
			continue;
		}

		if (inBlockComment) {
			if (c === 42 /* '*' */ && html.charCodeAt(i + 1) === 47 /* '/' */) {
				inBlockComment = false;
				i += 2;
				continue;
			}
			i++;
			continue;
		}

		if (quote !== 0) {
			if (c === 92 /* '\\' */) {
				i += 2;
				continue;
			}
			if (c === quote) {
				quote = 0;
				i++;
				continue;
			}
			// JS single/double-quoted strings cannot span raw newlines
			if ((quote === 34 || quote === 39) && (c === 10 || c === 13)) {
				quote = 0;
				i++;
				continue;
			}
			// Check for </script> or structural HTML landmarks while inside a supposed string
			if (c === 60 /* '<' */) {
				if (
					html.charCodeAt(i + 1) === 47 /* '/' */ &&
					matchesAsciiCI(html, i + 2, "script") &&
					isTagNameBoundary(html, i + 8)
				) {
					const endGt = html.indexOf(">", i + 8);
					const closeInfo = { start: i, end: endGt === -1 ? len : endGt + 1 };
					if (firstClose === null) {
						firstClose = closeInfo;
					} else {
						// A second </script> while still supposedly inside a string means the quote was a false positive (e.g. regex /'/).
						return firstClose;
					}
					i = closeInfo.end;
					continue;
				}
				if (
					firstClose !== null &&
					((matchesAsciiCI(html, i + 1, "script") && isTagNameBoundary(html, i + 7)) ||
						(html.charCodeAt(i + 1) === 47 && matchesAsciiCI(html, i + 2, "head") && isTagNameBoundary(html, i + 6)) ||
						(matchesAsciiCI(html, i + 1, "body") && isTagNameBoundary(html, i + 5)) ||
						(matchesAsciiCI(html, i + 1, "main") && isTagNameBoundary(html, i + 5)))
				) {
					return firstClose;
				}
			}
			i++;
			continue;
		}

		// Outside strings and comments
		if (c === 60 /* '<' */) {
			if (
				html.charCodeAt(i + 1) === 47 /* '/' */ &&
				matchesAsciiCI(html, i + 2, "script") &&
				isTagNameBoundary(html, i + 8)
			) {
				const endGt = html.indexOf(">", i + 8);
				return { start: i, end: endGt === -1 ? len : endGt + 1 };
			}
			if (
				firstClose !== null &&
				((matchesAsciiCI(html, i + 1, "script") && isTagNameBoundary(html, i + 7)) ||
					(html.charCodeAt(i + 1) === 47 && matchesAsciiCI(html, i + 2, "head") && isTagNameBoundary(html, i + 6)) ||
					(matchesAsciiCI(html, i + 1, "body") && isTagNameBoundary(html, i + 5)) ||
					(matchesAsciiCI(html, i + 1, "main") && isTagNameBoundary(html, i + 5)))
			) {
				return firstClose;
			}
			i++;
			continue;
		}

		if (c === 47 /* '/' */) {
			const next = html.charCodeAt(i + 1);
			if (next === 47) {
				inLineComment = true;
				i += 2;
				continue;
			}
			if (next === 42) {
				inBlockComment = true;
				i += 2;
				continue;
			}
		} else if (c === 34 /* '"' */ || c === 39 /* "'" */ || c === 96 /* '`' */) {
			quote = c;
		}

		i++;
	}

	return firstClose;
}

/**
 * Find the matching closing tag for a raw-text element in O(n) with zero full-HTML
 * string duplication, handling nested `<svg>` and JS-string `</script>` safely.
 */
export function findRawTextClose(html, tagName, fromIndex) {
	if (tagName === "svg") return findNestedSvgClose(html, fromIndex);
	if (tagName === "script") return findScriptClose(html, fromIndex);
	return findPlainRawTextClose(html, tagName, fromIndex);
}

/**
 * Parse tag attributes from a slice of HTML in linear time.
 */
function parseAttributes(attrSlice) {
	const attrs = Object.create(null);
	const len = attrSlice.length;
	let i = 0;

	while (i < len) {
		// Skip whitespace and stray slashes
		while (i < len && (attrSlice.charCodeAt(i) <= 32 || attrSlice[i] === "/")) i++;
		if (i >= len) break;

		const nameStart = i;
		while (i < len) {
			const ch = attrSlice[i];
			if (ch === "=" || ch === "/" || ch === ">" || ch.charCodeAt(0) <= 32) break;
			i++;
		}
		if (i === nameStart) {
			i++;
			continue;
		}
		const name = attrSlice.slice(nameStart, i).toLowerCase();

		while (i < len && attrSlice.charCodeAt(i) <= 32) i++;

		if (i < len && attrSlice[i] === "=") {
			i++;
			while (i < len && attrSlice.charCodeAt(i) <= 32) i++;
			let value = "";
			if (i < len && (attrSlice[i] === '"' || attrSlice[i] === "'")) {
				const quote = attrSlice[i++];
				const valStart = i;
				const closeQuote = attrSlice.indexOf(quote, valStart);
				if (closeQuote === -1) {
					value = attrSlice.slice(valStart);
					i = len;
				} else {
					value = attrSlice.slice(valStart, closeQuote);
					i = closeQuote + 1;
				}
			} else {
				const valStart = i;
				while (i < len && attrSlice.charCodeAt(i) > 32 && attrSlice[i] !== ">") i++;
				value = attrSlice.slice(valStart, i);
			}
			attrs[name] = decodeHtmlEntities(value);
		} else {
			attrs[name] = "";
		}
	}

	return attrs;
}

/**
 * Linear-time, depth-bounded HTML parser.
 * Produces a lightweight tree whose depth is guaranteed <= MAX_TREE_DEPTH.
 */
export function parseHtmlTree(html) {
	const len = html.length;
	const root = { type: "element", tag: "#root", attrs: Object.create(null), children: [], parent: null };
	const stack = [root];
	let title = "";
	let pos = 0;

	const appendText = (raw) => {
		if (!raw) return;
		const parent = stack[stack.length - 1];
		parent.children.push({ type: "text", text: raw, parent });
	};

	const closeTag = (tagName) => {
		const minIdx = Math.max(1, stack.length - MAX_CLOSE_SEARCH);
		for (let i = stack.length - 1; i >= minIdx; i--) {
			if (stack[i].tag === tagName) {
				stack.length = i;
				return;
			}
		}
	};

	while (pos < len) {
		const lt = html.indexOf("<", pos);
		if (lt === -1) {
			appendText(html.slice(pos));
			break;
		}
		if (lt > pos) {
			appendText(html.slice(pos, lt));
		}

		// Comment: <!-- ... -->
		if (html.startsWith("<!--", lt)) {
			const endComment = html.indexOf("-->", lt + 4);
			pos = endComment === -1 ? len : endComment + 3;
			continue;
		}

		// CDATA: <![CDATA[ ... ]]>
		if (html.startsWith("<![CDATA[", lt)) {
			const endCdata = html.indexOf("]]>", lt + 9);
			if (endCdata === -1) {
				appendText(html.slice(lt + 9));
				pos = len;
			} else {
				appendText(html.slice(lt + 9, endCdata));
				pos = endCdata + 3;
			}
			continue;
		}

		// Declaration or processing instruction: <!DOCTYPE ...> or <?xml ...?>
		const nextCh = html[lt + 1];
		if (nextCh === "!" || nextCh === "?") {
			const endDecl = html.indexOf(">", lt + 2);
			pos = endDecl === -1 ? len : endDecl + 1;
			continue;
		}

		// Closing or opening tag
		const isClosing = nextCh === "/";
		let cursor = isClosing ? lt + 2 : lt + 1;
		const nameStart = cursor;
		while (cursor < len) {
			const c = html.charCodeAt(cursor);
			const isTagChar =
				(c >= 97 && c <= 122) ||
				(c >= 65 && c <= 90) ||
				(c >= 48 && c <= 57) ||
				c === 45 ||
				c === 58 ||
				c === 95;
			if (!isTagChar) break;
			cursor++;
		}

		if (cursor === nameStart) {
			// Literal '<' in text
			appendText("<");
			pos = lt + 1;
			continue;
		}

		const firstCode = html.charCodeAt(nameStart);
		const startsWithAlpha = (firstCode >= 97 && firstCode <= 122) || (firstCode >= 65 && firstCode <= 90);
		if (!startsWithAlpha) {
			appendText("<");
			pos = lt + 1;
			continue;
		}

		const tagName = html.slice(nameStart, cursor).toLowerCase();

		// Find end of tag '>' respecting quoted attribute values
		const attrStart = cursor;
		let quote = "";
		while (cursor < len) {
			const ch = html[cursor];
			if (quote) {
				if (ch === quote) quote = "";
			} else if (ch === '"' || ch === "'") {
				quote = ch;
			} else if (ch === ">") {
				break;
			}
			cursor++;
		}

		if (cursor >= len) {
			// Unterminated tag at EOF
			pos = len;
			break;
		}

		const tagEnd = cursor; // index of '>'
		pos = tagEnd + 1;

		if (isClosing) {
			closeTag(tagName);
			continue;
		}

		// Check self-closing '/>'
		let back = tagEnd - 1;
		while (back >= attrStart && html.charCodeAt(back) <= 32) back--;
		const hasExplicitSlash = back >= attrStart && html[back] === "/";
		const selfClosing = hasExplicitSlash || VOID_ELEMENTS.has(tagName);

		// Handle raw-text elements immediately (script, style, noscript, template, svg, title, textarea)
		if (RAW_TEXT_ELEMENTS.has(tagName) && !selfClosing) {
			const closeInfo = findRawTextClose(html, tagName, pos);
			const innerText = closeInfo ? html.slice(pos, closeInfo.start) : html.slice(pos);
			pos = closeInfo ? closeInfo.end : len;

			if (tagName === "title" && !title) {
				title = decodeHtmlEntities(innerText).replace(/\s+/g, " ").trim();
			}
			// script, style, noscript, template, svg, textarea content is omitted from readable output
			continue;
		}

		// Implicit closing rules for cleaner trees on malformed HTML
		const topTag = stack[stack.length - 1].tag;
		if (tagName === "li" && topTag === "li") {
			stack.pop();
		} else if ((tagName === "td" || tagName === "th") && (topTag === "td" || topTag === "th")) {
			stack.pop();
		} else if (tagName === "tr" && (topTag === "td" || topTag === "th" || topTag === "tr")) {
			closeTag("tr");
		} else if (tagName === "p" && topTag === "p") {
			stack.pop();
		} else if (BLOCK_ELEMENTS.has(tagName) && topTag === "p") {
			stack.pop();
		}

		const attrs = tagEnd > attrStart ? parseAttributes(html.slice(attrStart, hasExplicitSlash ? back : tagEnd)) : Object.create(null);

		const parent = stack[stack.length - 1];
		const node = {
			type: "element",
			tag: tagName,
			attrs,
			children: [],
			parent
		};
		parent.children.push(node);

		if (!selfClosing && stack.length < MAX_TREE_DEPTH) {
			stack.push(node);
		}
	}

	return { root, title };
}

/**
 * Find the next `<script` opening tag in `html` without allocating `html.toLowerCase()`.
 */
export function findNextScriptOpen(html, fromIndex) {
	const len = html.length;
	let pos = fromIndex;
	while (pos < len) {
		const lt = html.indexOf("<", pos);
		if (lt === -1) return -1;
		if (matchesAsciiCI(html, lt + 1, "script") && isTagNameBoundary(html, lt + 7)) {
			return lt;
		}
		pos = lt + 1;
	}
	return -1;
}


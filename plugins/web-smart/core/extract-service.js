/**
 * Focused page extraction service (`WebExtractService`) and zero-dependency
 * structured JSON, XML, heading, table, and dense-text local relevance ranker
 * (`extractRelevantSectionsLocal`).
 *
 * Keeps huge web pages out of the primary agent context by returning either:
 * - `passthrough` for genuinely compact pages (zero extra LLM calls)
 * - `llm` via Gemini Flash-Lite focused extraction when configured & not in cooldown
 * - `local` / `local-fallback` via deterministic JSON/XML/Markdown-aware ranking
 *
 * @module @local/dsh-web-smart/core/extract-service
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { isBlockedHostname, validateUrl } from "./adapters.js";
import { SmartWebCache } from "./cache.js";
import { normalizeConfig } from "./config.js";
import { SmartWebError, getSafeLogger, toWebError } from "./errors.js";
import { decodeHtmlEntities, stripTruncationFooter, truncateSafe } from "./html-cleaner.js";

const DEGRADED_CACHE_MAX_TTL_MS = 30_000;
const PASSTHROUGH_MAX_PROSE_CHARS = 3000;
const PASSTHROUGH_MAX_STRUCTURED_CHARS = 1200;
const MAX_JSON_DEPTH = 10;
const MAX_JSON_UNITS = 1500;

/**
 * Strip YAML frontmatter from a saved snapshot markdown file asynchronously to recover full cleaned text.
 */
async function readSnapshotBodyBestEffortAsync(snapshotPath) {
	if (typeof snapshotPath !== "string" || snapshotPath.trim().length === 0) return null;
	try {
		const raw = await fs.promises.readFile(snapshotPath, "utf8");
		if (raw.startsWith("---\n")) {
			const endIdx = raw.indexOf("\n---\n", 4);
			if (endIdx !== -1) {
				return raw.slice(endIdx + 5).replace(/^\n+/, "");
			}
		}
		return raw;
	} catch {
		return null;
	}
}

async function loadFullPageTextAsync(meta) {
	if (typeof meta?.fullContent === "string" && meta.fullContent.length > 0) {
		return meta.fullContent;
	}
	const bodyContent = String(meta?.result?.body?.content ?? "");
	if (meta?.snapshotPath && meta?.result?.truncated) {
		const snapText = await readSnapshotBodyBestEffortAsync(meta.snapshotPath);
		if (typeof snapText === "string" && snapText.length > bodyContent.length) {
			return snapText;
		}
	}
	return stripTruncationFooter(bodyContent);
}

const STOPWORDS = new Set([
	// English
	"the",
	"and",
	"for",
	"with",
	"that",
	"this",
	"from",
	"into",
	"about",
	"what",
	"which",
	"when",
	"where",
	"how",
	"who",
	"why",
	"are",
	"was",
	"were",
	"been",
	"being",
	"have",
	"has",
	"had",
	"does",
	"did",
	"will",
	"would",
	"could",
	"should",
	"can",
	"may",
	"might",
	"not",
	"but",
	"all",
	"any",
	"its",
	"our",
	"your",
	"their",
	"they",
	"them",
	"these",
	"those",
	"than",
	"then",
	"only",
	"also",
	"more",
	"most",
	"very",
	"just",
	"some",
	"such",
	"each",
	"other",
	"get",
	"find",
	"extract",
	"show",
	"list",
	"page",
	// Russian
	"или",
	"для",
	"что",
	"как",
	"это",
	"все",
	"всё",
	"при",
	"про",
	"без",
	"под",
	"над",
	"между",
	"через",
	"после",
	"перед",
	"его",
	"её",
	"их",
	"они",
	"она",
	"оно",
	"мы",
	"вы",
	"ты",
	"он",
	"на",
	"по",
	"из",
	"от",
	"до",
	"за",
	"об",
	"не",
	"но",
	"да",
	"же",
	"ли",
	"бы",
	"то",
	"тут",
	"там",
	"где",
	"куда",
	"когда",
	"почему",
	"какой",
	"какая",
	"какие",
	"нужно",
	"найти",
	"покажи",
	"извлечь",
	"вывести"
]);

const TABLE_NUMERIC_INTENT_RE =
	/(?:^|[^\p{L}])(price|prices|pricing|cost|costs|plan|plans|tier|tiers|limit|limits|quota|rate|rates|table|compare|comparison|spec|specs|version|versions|release|benchmark|latency|fee|fees|billing|subscription|цен[аыуе]?|тариф[а-яё]*|стоимост[а-яё]*|лимит[а-яё]*|квот[а-яё]*|таблиц[а-яё]*|сравнен[а-яё]*|верси[а-яё]*|релиз[а-яё]*|характеристик[а-яё]*|параметр[а-яё]*|прайс[а-яё]*)/iu;

const CODE_INTENT_RE =
	/(?:^|[^\p{L}])(code|example|examples|snippet|install|installation|usage|api|sdk|cli|command|config|configuration|syntax|function|method|код|пример[а-яё]*|установк[а-яё]*|использован[а-яё]*|команд[а-яё]*|конфиг[а-яё]*|синтаксис)/iu;

const REFERENCE_INTENT_RE = /\b(?:reference|references|citation|citations|bibliography|cited|ссылк|цитир)/iu;

const JSON_FIELD_SYNONYMS = Object.freeze({
	journal: ["container-title", "short-container-title", "journal", "venue", "booktitle", "publisher", "publication"],
	venue: ["container-title", "short-container-title", "venue", "event", "journal", "booktitle", "publisher"],
	year: ["published", "issued", "published-print", "published-online", "created", "date", "year", "date-parts"],
	date: ["published", "issued", "created", "updated", "date", "year", "date-parts"],
	authors: ["author", "authors", "creators", "contributors", "given", "family"],
	author: ["author", "authors", "creators", "given", "family"],
	title: ["title", "headline", "name", "subject"],
	pages: ["page", "pages", "volume", "issue", "article-number"],
	page: ["page", "pages", "volume", "issue"],
	volume: ["volume", "issue", "page", "pages"],
	abstract: ["abstract", "summary", "description"],
	summary: ["summary", "abstract", "description"],
	doi: ["doi", "url", "id", "identifier", "link"],
	price: ["price", "pricing", "cost", "amount", "plan", "tier", "currency"],
	pricing: ["pricing", "price", "cost", "amount", "plan", "tier"]
});

const XML_EXPLICIT_ROOT_RE =
	/^(?:<\?xml\b|<(?:feed|rss|urlset|sitemapindex|pubmedarticleset|entry|rdf:rdf|project|records|response|result|oai-pmh|crossref_result|article)\b)/i;

function clamp(value, min, max) {
	if (typeof value !== "number" || !Number.isFinite(value)) return min;
	return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * Tokenize text into lowercase Unicode terms (supporting English, Russian, digits, identifiers).
 */
function tokenize(text, { dropStopwords = false } = {}) {
	if (typeof text !== "string" || text.length === 0) return [];
	const matches = text.toLowerCase().match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu);
	if (!matches) return [];
	const tokens = [];
	for (const raw of matches) {
		if (raw.length < 2) continue;
		if (dropStopwords && STOPWORDS.has(raw)) continue;
		tokens.push(raw);
		// Also split compound identifiers (e.g. `max_tokens` or `api-key`) into sub-tokens
		if (/[._-]/.test(raw)) {
			for (const part of raw.split(/[._-]+/)) {
				if (part.length >= 2 && (!dropStopwords || !STOPWORDS.has(part))) {
					tokens.push(part);
				}
			}
		}
	}
	return tokens;
}

/**
 * Derive a lightweight stem prefix for matching inflected Russian/English forms.
 */
function stemPrefix(token) {
	if (token.length >= 7) return token.slice(0, token.length - 2);
	if (token.length >= 5) return token.slice(0, token.length - 1);
	return token;
}

function tryParseJsonDocument(text) {
	const trimmed = text.trim();
	if (trimmed.length < 2) return null;
	const first = trimmed[0];
	const last = trimmed[trimmed.length - 1];
	if ((first !== "{" || last !== "}") && (first !== "[" || last !== "]")) return null;
	try {
		const parsed = JSON.parse(trimmed);
		return parsed !== null && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function looksLikeXmlDocument(text) {
	const trimmed = text.trim();
	if (trimmed.length < 10 || trimmed[0] !== "<") return false;
	if (/^<!doctype\s+html\b|^<html\b|^<body\b/i.test(trimmed)) return false;
	if (/^#{1,6}\s/m.test(trimmed)) return false;
	if (XML_EXPLICIT_ROOT_RE.test(trimmed)) return true;
	// Generic strict XML check: matching root open & close tags and multiple nested tags, no HTML boilerplate
	const openMatch = /^<([A-Za-z_][\w:.-]*)(?:\s[^>]*)?>/.exec(trimmed);
	if (!openMatch) return false;
	const rootTag = openMatch[1];
	if (/^(?:html|head|body|div|p|span|details|summary|table|ul|ol|blockquote|pre|code|br|hr|img|a)$/i.test(rootTag)) {
		return false;
	}
	return trimmed.endsWith(`</${rootTag}>`);
}

function looksLikeStructuredJsonOrXml(text) {
	return tryParseJsonDocument(text) !== null || looksLikeXmlDocument(text);
}

function isPrimitiveValue(val) {
	return val === null || typeof val === "string" || typeof val === "number" || typeof val === "boolean";
}

function isCompactLeafObject(val) {
	if (!val || typeof val !== "object" || Array.isArray(val)) return false;
	const entries = Object.entries(val);
	if (entries.length === 0 || entries.length > 8) return false;
	for (const [, v] of entries) {
		if (isPrimitiveValue(v)) continue;
		if (Array.isArray(v) && v.length <= 4 && v.every((x) => isPrimitiveValue(x) || (Array.isArray(x) && x.length <= 4 && x.every(isPrimitiveValue)))) {
			continue;
		}
		return false;
	}
	return JSON.stringify(val).length <= 360;
}

function isCompactLeafArray(arr) {
	if (!Array.isArray(arr) || arr.length === 0 || arr.length > 16) return false;
	if (arr.every(isPrimitiveValue)) {
		return JSON.stringify(arr).length <= 600;
	}
	if (arr.every(isCompactLeafObject)) {
		return JSON.stringify(arr).length <= 1200;
	}
	return false;
}

function formatCompactJsonValue(val) {
	if (typeof val === "string") return val;
	if (isPrimitiveValue(val)) return String(val);
	if (Array.isArray(val)) {
		if (val.every((item) => typeof item === "string")) {
			return val.join("; ");
		}
		// Pretty compact formatting for author-like objects ({ given, family })
		if (val.every((item) => item && typeof item === "object" && !Array.isArray(item) && (item.given || item.family || item.name))) {
			return val
				.map((item) => {
					if (item.name) return String(item.name);
					return [item.given, item.family].filter(Boolean).join(" ").trim() || JSON.stringify(item);
				})
				.join(", ");
		}
	}
	return JSON.stringify(val);
}

/**
 * Flatten a parsed JSON document into bounded, scoreable semantic units with JSON path breadcrumbs.
 */
function flattenJsonToUnits(parsed) {
	const units = [];

	const pushUnit = (pathStr, key, depth, value, isReferenceTree) => {
		if (units.length >= MAX_JSON_UNITS) return;
		const formattedVal = formatCompactJsonValue(value);
		if (!formattedVal || formattedVal === "{}" || formattedVal === "[]") return;
		const line = pathStr ? `${pathStr}: ${formattedVal}` : formattedVal;
		units.push({
			index: units.length,
			path: pathStr,
			key: String(key || "").toLowerCase(),
			depth,
			isReferenceTree,
			text: line
		});
	};

	const walk = (node, pathStr, key, depth, isReferenceTree) => {
		if (units.length >= MAX_JSON_UNITS || node === null || node === undefined) return;

		if (depth >= MAX_JSON_DEPTH || isPrimitiveValue(node) || isCompactLeafObject(node) || isCompactLeafArray(node)) {
			pushUnit(pathStr, key, depth, node, isReferenceTree);
			return;
		}

		if (Array.isArray(node)) {
			for (let i = 0; i < node.length && units.length < MAX_JSON_UNITS; i++) {
				const itemPath = pathStr ? `${pathStr}[${i}]` : `[${i}]`;
				const item = node[i];
				if (isPrimitiveValue(item) || isCompactLeafObject(item)) {
					pushUnit(itemPath, key, depth + 1, item, isReferenceTree);
				} else {
					walk(item, itemPath, key, depth + 1, isReferenceTree);
				}
			}
			return;
		}

		if (typeof node === "object") {
			for (const [k, v] of Object.entries(node)) {
				if (units.length >= MAX_JSON_UNITS) break;
				const nextPath = pathStr ? `${pathStr}.${k}` : k;
				const nextIsRef = isReferenceTree || /^(?:reference|references|citations|funder|link|assertion|license)$/i.test(k);
				walk(v, nextPath, k, depth + 1, nextIsRef);
			}
		}
	};

	walk(parsed, "", "", 0, false);
	return units;
}

/**
 * JSON-aware local extractor that scores flattened JSON fields/entries against `focus`
 * with domain synonym expansion, shallow-path preference, and unrequested reference-array penalties.
 */
function extractRelevantJsonLocal(parsed, focus, budget) {
	const units = flattenJsonToUnits(parsed);
	if (units.length === 0) {
		const raw = truncateSafe(JSON.stringify(parsed, null, 2), budget);
		return { text: raw.text, matchedSections: 0, totalSections: 0, truncated: raw.truncated };
	}

	const rawFocusTokens = tokenize(String(focus ?? ""), { dropStopwords: true });
	const focusTerms = [...new Set(rawFocusTokens.length > 0 ? rawFocusTokens : tokenize(String(focus ?? "")))];
	const focusStems = focusTerms.map(stemPrefix);
	const wantsReferences = REFERENCE_INTENT_RE.test(String(focus ?? ""));

	// Build expanded synonym set mapped back to focus terms so matched synonyms count toward coverage
	const synonymMap = new Map();
	for (const term of focusTerms) {
		const syns = Object.prototype.hasOwnProperty.call(JSON_FIELD_SYNONYMS, term)
			? JSON_FIELD_SYNONYMS[term]
			: undefined;
		if (syns) {
			for (const syn of syns) {
				if (!synonymMap.has(syn)) synonymMap.set(syn, new Set());
				synonymMap.get(syn).add(term);
			}
		}
	}

	const scored = units.map((unit) => {
		const pathTokens = tokenize(unit.path);
		const valueTokens = tokenize(unit.text);
		const pathSet = new Set(pathTokens);
		const valueFreq = new Map();
		for (const t of valueTokens) valueFreq.set(t, (valueFreq.get(t) ?? 0) + 1);

		const matchedTerms = new Set();
		let score = 0;

		// Direct key/path synonym matches (high precision for Crossref/SemanticScholar/REST schemas)
		const leafKeyLower = unit.key.toLowerCase();
		if (synonymMap.has(leafKeyLower)) {
			for (const srcTerm of synonymMap.get(leafKeyLower)) {
				matchedTerms.add(srcTerm);
			}
			score += 7.0;
		}
		for (const pTok of pathSet) {
			if (synonymMap.has(pTok)) {
				for (const srcTerm of synonymMap.get(pTok)) {
					matchedTerms.add(srcTerm);
				}
				score += 4.5;
			}
		}

		for (let i = 0; i < focusTerms.length; i++) {
			const term = focusTerms[i];
			const stem = focusStems[i];

			let kMatch = pathSet.has(term) ? 1 : 0;
			let vCount = valueFreq.get(term) ?? 0;

			if (kMatch === 0 && stem.length >= 4) {
				for (const pt of pathSet) {
					if (pt.startsWith(stem) || (pt.length >= 4 && term.startsWith(pt))) {
						kMatch = 0.75;
						break;
					}
				}
			}
			if (vCount === 0 && stem.length >= 4) {
				for (const [vt, cnt] of valueFreq.entries()) {
					if (vt.startsWith(stem) || (vt.length >= 4 && term.startsWith(vt))) {
						vCount += cnt * 0.75;
					}
				}
			}

			if (kMatch > 0 || vCount > 0) matchedTerms.add(term);
			if (kMatch > 0) score += 5.5 * kMatch;
			if (vCount > 0) score += (1 + Math.log(1 + vCount)) * 2.2;
		}

		if (score <= 0) return { unit, score: 0 };

		const coverage = focusTerms.length > 0 ? matchedTerms.size / focusTerms.length : 0;
		score *= 1 + coverage * 1.4;

		// Shallow-path preference: top-level work metadata strongly outranks deep citation/reference objects
		if (unit.depth <= 2) {
			score *= 1.6;
		} else if (unit.depth === 3) {
			score *= 1.15;
		} else {
			score *= 0.75;
		}

		// Penalize massive reference/funder/assertion arrays unless specifically requested
		if (unit.isReferenceTree && !wantsReferences) {
			score *= 0.18;
		}

		// Mild boost for crisp metadata fields vs huge nested blobs
		if (unit.text.length > 1500) {
			score *= 0.7;
		}

		return { unit, score };
	});

	const matching = scored.filter((item) => item.score > 0);
	matching.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.unit.index - b.unit.index));

	if (matching.length === 0) {
		const fallbackLines = [];
		let used = 0;
		for (const u of units) {
			if (u.isReferenceTree) continue;
			const cost = u.text.length + (fallbackLines.length > 0 ? 1 : 0);
			if (used + cost > budget) break;
			fallbackLines.push(u.text);
			used += cost;
		}
		const fallbackText = fallbackLines.length > 0 ? fallbackLines.join("\n") : JSON.stringify(parsed, null, 2);
		const capped = truncateSafe(fallbackText, budget);
		return { text: capped.text, matchedSections: 0, totalSections: units.length, truncated: capped.truncated };
	}

	const selected = [];
	let usedChars = 0;
	for (const item of matching) {
		const line = item.unit.text;
		const sep = selected.length > 0 ? 1 : 0;
		if (usedChars + sep + line.length <= budget) {
			selected.push(item.unit);
			usedChars += sep + line.length;
		} else if (selected.length === 0) {
			selected.push({ ...item.unit, text: truncateSafe(line, budget).text, wasClipped: true });
			usedChars = budget;
			break;
		} else if (budget - usedChars - sep >= 160) {
			const clipped = truncateSafe(line, budget - usedChars - sep);
			selected.push({ ...item.unit, text: clipped.text, wasClipped: clipped.truncated });
			usedChars = budget;
			break;
		}
	}

	selected.sort((a, b) => a.index - b.index);
	const joined = selected.map((u) => u.text).join("\n");
	const finalCapped = truncateSafe(joined, budget);
	return {
		text: finalCapped.text,
		matchedSections: selected.length,
		totalSections: units.length,
		truncated: finalCapped.truncated || selected.length < units.length || selected.some((s) => Boolean(s.wasClipped))
	};
}

/**
 * Format an XML element block into concise readable `tag: text` lines.
 */
function formatXmlBlockReadable(xmlBlock) {
	const leafRe = /<([A-Za-z_][\w:.-]*)(?:\s[^>]*)?>([^<]+)<\/\1>/g;
	const lines = [];
	let match;
	while ((match = leafRe.exec(xmlBlock)) !== null) {
		const tag = match[1].replace(/^[a-z0-9_-]+:/i, "");
		const val = decodeHtmlEntities(match[2]).replace(/\s+/g, " ").trim();
		if (val.length > 0) {
			lines.push(`${tag}: ${val}`);
		}
	}
	if (lines.length > 0) {
		return lines.join("\n");
	}
	return decodeHtmlEntities(xmlBlock.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

/**
 * XML-aware local extractor splitting Atom/RSS/PubMed/ArXiv/generic XML into semantic record blocks.
 */
function extractRelevantXmlLocal(xmlText, focus, budget) {
	const blocks = [];
	const recordTagRe = /<(entry|item|article|record|url|PubmedArticle|work)\b[^>]*>/gi;
	const lowerXml = xmlText.toLowerCase();
	const unclosedTags = new Set();
	let match;
	let scans = 0;
	while ((match = recordTagRe.exec(xmlText)) !== null && blocks.length < 400 && scans < 10000) {
		scans += 1;
		const tagName = match[1];
		const tagLower = tagName.toLowerCase();
		if (unclosedTags.has(tagLower)) continue;
		const closeIdx = lowerXml.indexOf(`</${tagLower}>`, recordTagRe.lastIndex);
		if (closeIdx === -1) {
			unclosedTags.add(tagLower);
			continue;
		}
		const blockEnd = closeIdx + tagLower.length + 3;
		const block = xmlText.slice(match.index, blockEnd);
		recordTagRe.lastIndex = blockEnd;
		const readable = formatXmlBlockReadable(block);
		if (readable.length > 0) {
			blocks.push({
				index: blocks.length,
				heading: `<${tagName}>`,
				headingLevel: 2,
				headingPath: tagName,
				parentHeadings: [],
				body: readable,
				content: readable
			});
		}
	}

	if (blocks.length === 0) {
		// Generic XML fallback: split into compact readable leaf chunks
		const readableAll = formatXmlBlockReadable(xmlText);
		const atomic = splitIntoAtomicBlocks(readableAll);
		if (atomic.length === 0) {
			const fallback = truncateSafe(xmlText, budget);
			return { text: fallback.text, matchedSections: 0, totalSections: 0, truncated: fallback.truncated };
		}
		blocks.push(...atomic);
	}

	const rawFocusTokens = tokenize(String(focus ?? ""), { dropStopwords: true });
	const focusTerms = [...new Set(rawFocusTokens.length > 0 ? rawFocusTokens : tokenize(String(focus ?? "")))];
	const focusStems = focusTerms.map(stemPrefix);
	const wantsTableOrNumbers = TABLE_NUMERIC_INTENT_RE.test(String(focus ?? ""));
	const wantsCode = CODE_INTENT_RE.test(String(focus ?? ""));

	const scored = blocks.map((section) => ({
		section,
		score: scoreSection(section, focusTerms, focusStems, { wantsTableOrNumbers, wantsCode })
	}));
	const matching = scored.filter((item) => item.score > 0);
	matching.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.section.index - b.section.index));

	if (matching.length === 0) {
		const fallback = truncateSafe(blocks.map((b) => b.content).join("\n\n"), budget);
		return { text: fallback.text, matchedSections: 0, totalSections: blocks.length, truncated: fallback.truncated };
	}

	const selected = [];
	let usedChars = 0;
	for (const item of matching) {
		const piece = item.section.content;
		const sep = selected.length > 0 ? 2 : 0;
		if (usedChars + sep + piece.length <= budget) {
			selected.push(item.section);
			usedChars += sep + piece.length;
		} else if (selected.length === 0) {
			const clipped = truncateSafe(piece, budget);
			selected.push({ ...item.section, content: clipped.text, wasClipped: clipped.truncated });
			usedChars = budget;
			break;
		} else if (budget - usedChars - sep >= 200) {
			const clipped = truncateSafe(piece, budget - usedChars - sep);
			selected.push({ ...item.section, content: clipped.text, wasClipped: clipped.truncated });
			usedChars = budget;
			break;
		}
	}

	selected.sort((a, b) => a.index - b.index);
	const joined = selected.map((s) => s.content).join("\n\n").trim();
	const finalCapped = truncateSafe(joined, budget);
	return {
		text: finalCapped.text,
		matchedSections: selected.length,
		totalSections: blocks.length,
		truncated: finalCapped.truncated || selected.length < blocks.length || selected.some((s) => Boolean(s.wasClipped))
	};
}

/**
 * Split Markdown into heading-aware sections without breaking fenced code blocks or GFM tables.
 */
function splitMarkdownSections(markdown) {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const sections = [];
	const headingStack = []; // [{ level, line, text }]

	let currentHeading = "";
	let currentHeadingLevel = 0;
	let currentBreadcrumb = [];
	let buffer = [];
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;

	const flush = () => {
		const rawText = buffer.join("\n").trim();
		if (rawText.length === 0 && !currentHeading) return;
		const content = currentHeading
			? rawText.length > 0
				? `${currentHeading}\n\n${rawText}`
				: currentHeading
			: rawText;
		sections.push({
			index: sections.length,
			heading: currentHeading,
			headingLevel: currentHeadingLevel,
			headingPath: currentBreadcrumb.map((h) => h.text).join(" > "),
			parentHeadings: currentBreadcrumb.slice(0, -1).map((h) => h.line),
			body: rawText,
			content
		});
		buffer = [];
	};

	for (const line of lines) {
		const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (!inFence) {
				inFence = true;
				fenceChar = marker[0];
				fenceLen = marker.length;
			} else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim().length === marker.length) {
				inFence = false;
				fenceChar = "";
				fenceLen = 0;
			}
			buffer.push(line);
			continue;
		}

		if (!inFence) {
			const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
			if (headingMatch) {
				flush();
				const level = headingMatch[1].length;
				const text = headingMatch[2].trim();
				while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
					headingStack.pop();
				}
				const entry = { level, line: `${headingMatch[1]} ${text}`, text };
				headingStack.push(entry);
				currentHeading = entry.line;
				currentHeadingLevel = level;
				currentBreadcrumb = [...headingStack];
				continue;
			}
		}

		buffer.push(line);
	}

	flush();

	// If a huge document had no headings at all, split into atomic / line-window blocks
	if (sections.length === 1 && sections[0].content.length > 1600 && !sections[0].heading) {
		return splitIntoAtomicBlocks(sections[0].content);
	}

	return sections;
}

/**
 * Split single giant lines (e.g., minified/truncated JSON or single-line text > 2000 chars)
 * into overlapping ~1000-char windows without splitting UTF-16 surrogate pairs.
 */
function splitLongSingleLine(line, windowSize = 1000, overlap = 100) {
	const chunks = [];
	let start = 0;
	while (start < line.length) {
		let end = Math.min(line.length, start + windowSize);
		if (end < line.length) {
			// Prefer a whitespace or punctuation boundary near end
			const searchStart = Math.max(start + Math.floor(windowSize * 0.7), end - 180);
			let splitAt = -1;
			for (let i = end; i >= searchStart; i--) {
				const ch = line[i];
				if (ch === " " || ch === "," || ch === ";" || ch === "}" || ch === "]" || ch === ".") {
					splitAt = i + 1;
					break;
				}
			}
			if (splitAt > start) end = splitAt;
			const lastCode = line.charCodeAt(end - 1);
			if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
		}
		const slice = line.slice(start, end).trim();
		if (slice.length > 0) chunks.push(slice);
		if (end >= line.length) break;
		start = Math.max(end - overlap, start + 1);
	}
	return chunks;
}

/**
 * Split heading-less or dense long Markdown/text into block chunks without ever splitting
 * inside a table or code fence, adding line-window and single-line window fallbacks for
 * dense text with zero blank lines.
 */
function splitIntoAtomicBlocks(text, inheritedMeta = null) {
	const lines = text.split("\n");
	const blocks = [];
	let current = [];
	let currentChars = 0;
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let inTable = false;

	const baseHeading = inheritedMeta?.heading ?? "";
	const baseHeadingLevel = inheritedMeta?.headingLevel ?? 0;
	const baseHeadingPath = inheritedMeta?.headingPath ?? "";
	const baseParentHeadings = inheritedMeta?.parentHeadings ?? [];

	const pushRawChunk = (chunk) => {
		const trimmed = chunk.trim();
		if (trimmed.length === 0) return;
		blocks.push({
			index: blocks.length,
			heading: baseHeading,
			headingLevel: baseHeadingLevel,
			headingPath: baseHeadingPath,
			parentHeadings: baseHeading ? [...baseParentHeadings, baseHeading] : [...baseParentHeadings],
			body: trimmed,
			content: trimmed,
			isSubBlock: Boolean(inheritedMeta)
		});
	};

	const pushBlock = () => {
		if (current.length === 0) return;
		pushRawChunk(current.join("\n"));
		current = [];
		currentChars = 0;
	};

	for (const line of lines) {
		const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (!inFence) {
				if (currentChars >= 600) pushBlock();
				inFence = true;
				fenceChar = marker[0];
				fenceLen = marker.length;
			} else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim().length === marker.length) {
				inFence = false;
				fenceChar = "";
				fenceLen = 0;
			}
			current.push(line);
			currentChars += line.length + 1;
			continue;
		}

		const isTableLine = !inFence && /^\s*\|.*\|\s*$/.test(line);
		if (isTableLine) {
			if (!inTable && currentChars >= 400) pushBlock();
			inTable = true;
			current.push(line);
			currentChars += line.length + 1;
			continue;
		}

		if (inTable && !isTableLine) {
			inTable = false;
			if (line.trim().length === 0) {
				pushBlock();
				continue;
			}
			pushBlock();
		}

		if (!inFence && !inTable && line.trim().length === 0) {
			if (currentChars >= 450) {
				pushBlock();
				continue;
			}
		}

		// Handle single giant lines (e.g. minified JSON / single-line logs)
		if (!inFence && !inTable && line.length > 2000) {
			pushBlock();
			for (const win of splitLongSingleLine(line)) {
				pushRawChunk(win);
			}
			continue;
		}

		current.push(line);
		currentChars += line.length + 1;

		// Dense-text line-window fallback (0 blank lines): flush at soft size/line boundary
		if (!inFence && !inTable && (currentChars >= 1200 || current.length >= 25)) {
			pushBlock();
		}
	}

	pushBlock();
	return blocks;
}

/**
 * Truncate text cleanly near a newline/paragraph/word boundary without leaving broken word stubs.
 */
function truncateAtCleanBoundary(text, maxChars) {
	if (typeof text !== "string" || text.length <= maxChars) {
		return { text: String(text ?? ""), truncated: false };
	}
	const floor = Math.max(0, Math.floor(maxChars * 0.7));
	let cut = -1;
	const paraBreak = text.lastIndexOf("\n\n", maxChars);
	if (paraBreak >= floor) {
		cut = paraBreak;
	} else {
		const lineBreak = text.lastIndexOf("\n", maxChars);
		if (lineBreak >= floor) {
			cut = lineBreak;
		} else {
			for (let i = maxChars; i >= floor; i--) {
				if (/\s/.test(text[i])) {
					cut = i;
					break;
				}
			}
		}
	}
	if (cut > 0) {
		return { text: text.slice(0, cut).trimEnd(), truncated: true };
	}
	return truncateSafe(text, maxChars);
}

/**
 * Score a section against tokenized focus terms and structural signals.
 */
function scoreSection(section, focusTerms, focusStems, { wantsTableOrNumbers, wantsCode, outMeta = null }) {
	if (focusTerms.length === 0) return 0;

	const headingTokens = tokenize(section.headingPath);
	const bodyTokens = tokenize(section.body);

	const headingFreq = new Map();
	for (const t of headingTokens) {
		headingFreq.set(t, (headingFreq.get(t) ?? 0) + 1);
	}

	const bodyFreq = new Map();
	for (const t of bodyTokens) {
		bodyFreq.set(t, (bodyFreq.get(t) ?? 0) + 1);
	}

	const uniqueMatched = new Set();
	const bodyMatched = new Set();
	let headingScore = 0;
	let bodyScore = 0;

	for (let i = 0; i < focusTerms.length; i++) {
		const term = focusTerms[i];
		const stem = focusStems[i];

		let hCount = headingFreq.get(term) ?? 0;
		let bCount = bodyFreq.get(term) ?? 0;

		// Prefix / inflection match for words >= 5 chars (crucial for Russian & English plurals)
		if (hCount === 0 && stem.length >= 4) {
			for (const [tok, cnt] of headingFreq.entries()) {
				if (tok.startsWith(stem) || (tok.length >= 4 && term.startsWith(tok))) {
					hCount += cnt * 0.75;
				}
			}
		}
		if (bCount === 0 && stem.length >= 4) {
			for (const [tok, cnt] of bodyFreq.entries()) {
				if (tok.startsWith(stem) || (tok.length >= 4 && term.startsWith(tok))) {
					bCount += cnt * 0.75;
				}
			}
		}

		if (hCount > 0 || bCount > 0) {
			uniqueMatched.add(term);
		}
		if (bCount > 0) {
			bodyMatched.add(term);
		}
		if (hCount > 0) {
			headingScore += (1 + Math.log(1 + hCount)) * 4.0;
		}
		if (bCount > 0) {
			bodyScore += (1 + Math.log(1 + bCount)) * 1.5;
		}
	}

	if (outMeta) {
		outMeta.bodyMatchedCount = bodyMatched.size;
	}

	if (uniqueMatched.size === 0) {
		return 0;
	}

	// Sub-blocks split from one oversized heading all share the exact same inherited headingPath.
	// Prevent boilerplate sub-blocks with zero body matches from crowding out or clipping
	// sub-blocks that actually contain the focus terms in their body.
	if (section.isSubBlock && bodyMatched.size === 0) {
		return headingScore * 0.05;
	}

	let score = section.isSubBlock ? bodyScore + headingScore * 0.4 : headingScore + bodyScore;

	// Coverage boost: strongly prefer sections matching a larger fraction of distinct focus terms
	const coverage = uniqueMatched.size / focusTerms.length;
	score *= 1 + coverage * 1.5;

	// Structural boosts when focus indicates pricing/tables/numbers or code examples
	const hasGfmTable = /\|[^\n]+\|\n\|\s*:?-{3,}:?\s*\|/.test(section.content);
	const hasNumericData = /(?:[$€£₽]\s*\d|\d+(?:\.\d+)?\s*(?:%|ms|mb|gb|tb|rpm|tpm|usd|eur|rub|руб|\/mo|\/month|\/year|k\b|m\b))/i.test(
		section.content
	);
	const hasCodeFence = /```|~~~/.test(section.content);

	if (wantsTableOrNumbers) {
		if (hasGfmTable) score += 6.0;
		if (hasNumericData) score += 3.0;
	}

	if (wantsCode && hasCodeFence) {
		score += 4.5;
	}

	// Mild length normalization so an enormous noisy section doesn't crowd out crisp matching sections
	if (section.content.length > 4000) {
		score *= 0.9;
	}

	return score;
}

/**
 * Extract the most relevant structured JSON/XML or Markdown sections for `focus` purely locally
 * (zero network/LLM calls).
 *
 * @param {string} markdown
 * @param {string} focus
 * @param {{ maxChars?: number }} [options={}]
 * @returns {{ text: string, matchedSections: number, totalSections: number, truncated: boolean }}
 */
export function extractRelevantSectionsLocal(markdown, focus, { maxChars = 6000 } = {}) {
	const raw = typeof markdown === "string" ? markdown.trim() : "";
	const budget = clamp(maxChars, 200, 200000);
	if (raw.length === 0) {
		return { text: "", matchedSections: 0, totalSections: 0, truncated: false };
	}

	// 1. Structured JSON extraction (Crossref, Semantic Scholar, REST APIs)
	const parsedJson = tryParseJsonDocument(raw);
	if (parsedJson !== null) {
		return extractRelevantJsonLocal(parsedJson, focus, budget);
	}

	// 2. Structured XML extraction (ArXiv Atom, RSS, PubMed, Sitemaps)
	if (looksLikeXmlDocument(raw)) {
		return extractRelevantXmlLocal(raw, focus, budget);
	}

	// 3. Heading-aware Markdown extraction with oversized-section sub-splitting
	const rawSections = splitMarkdownSections(raw);
	const sections = [];
	for (const sec of rawSections) {
		if (sec.content.length > budget && sec.body.length > 600) {
			const subBlocks = splitIntoAtomicBlocks(sec.body, {
				heading: sec.heading,
				headingLevel: sec.headingLevel,
				headingPath: sec.headingPath,
				parentHeadings: sec.parentHeadings
			});
			if (subBlocks.length > 1) {
				for (const sub of subBlocks) {
					sections.push({ ...sub, index: sections.length });
				}
				continue;
			}
		}
		sections.push({ ...sec, index: sections.length });
	}
	const totalSections = sections.length;

	const rawFocusTokens = tokenize(String(focus ?? ""), { dropStopwords: true });
	const focusTerms = [...new Set(rawFocusTokens.length > 0 ? rawFocusTokens : tokenize(String(focus ?? "")))];
	const focusStems = focusTerms.map(stemPrefix);

	const wantsTableOrNumbers = TABLE_NUMERIC_INTENT_RE.test(String(focus ?? ""));
	const wantsCode = CODE_INTENT_RE.test(String(focus ?? ""));

	const subBlockHasBodyMatchByPath = new Set();
	const scored = sections.map((section) => {
		const outMeta = { bodyMatchedCount: 0 };
		const score = scoreSection(section, focusTerms, focusStems, { wantsTableOrNumbers, wantsCode, outMeta });
		if (section.isSubBlock && outMeta.bodyMatchedCount > 0 && section.headingPath) {
			subBlockHasBodyMatchByPath.add(section.headingPath);
		}
		return { section, score, hasBodyMatch: outMeta.bodyMatchedCount > 0 };
	});

	const matching = scored.filter(
		(item) =>
			item.score > 0 &&
			!(item.section.isSubBlock && !item.hasBodyMatch && subBlockHasBodyMatchByPath.has(item.section.headingPath))
	);
	matching.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.section.index - b.section.index));

	if (matching.length === 0) {
		// No lexical match: return leading content up to budget
		const fallback = truncateSafe(raw, budget);
		return {
			text: fallback.text,
			matchedSections: 0,
			totalSections,
			truncated: fallback.truncated
		};
	}

	const selected = [];
	const plannedHeadings = new Set();
	let usedChars = 0;

	for (const item of matching) {
		const piece = item.section.content;
		const separatorCost = selected.length > 0 ? 2 : 0;
		const newParents = item.section.parentHeadings.filter((h) => !plannedHeadings.has(h));
		// Upper-bound cost for prepending any newly required parent headings (including "\n\n")
		const parentCost = newParents.reduce((sum, h) => sum + h.length + 2, 0);

		const commitHeadings = () => {
			if (!item.section.isSubBlock && item.section.heading) {
				plannedHeadings.add(item.section.heading);
			}
			for (const h of newParents) plannedHeadings.add(h);
		};

		if (usedChars + separatorCost + parentCost + piece.length <= budget) {
			commitHeadings();
			selected.push(item.section);
			usedChars += separatorCost + parentCost + piece.length;
		} else if (selected.length === 0) {
			// Ensure at least the highest-scoring section is returned (cleanly truncated within budget - parentCost)
			commitHeadings();
			const avail = Math.max(120, budget - parentCost);
			const clipped = truncateAtCleanBoundary(piece, avail);
			selected.push({ ...item.section, content: clipped.text, wasClipped: clipped.truncated });
			usedChars = budget;
			break;
		} else if (budget - usedChars - separatorCost - parentCost >= 300) {
			// Room left for a partial high-scoring section at a clean word/line boundary
			commitHeadings();
			const remaining = budget - usedChars - separatorCost - parentCost;
			const clipped = truncateAtCleanBoundary(piece, remaining);
			selected.push({ ...item.section, content: clipped.text, wasClipped: clipped.truncated });
			usedChars = budget;
			break;
		}
	}

	// Restore original document order for coherent reading
	selected.sort((a, b) => a.index - b.index);

	const includedHeadings = new Set(
		selected.filter((s) => !s.isSubBlock && s.heading).map((s) => s.heading)
	);
	const parts = [];

	for (const sec of selected) {
		// Add missing parent heading context when helpful (including parent section heading for sub-blocks)
		const missingParents = sec.parentHeadings.filter((h) => !includedHeadings.has(h));
		if (missingParents.length > 0) {
			for (const parentHeading of missingParents) {
				includedHeadings.add(parentHeading);
			}
			parts.push(`${missingParents.join("\n")}\n\n${sec.content}`);
		} else {
			parts.push(sec.content);
		}
	}

	const joined = parts.join("\n\n").trim();
	const finalCapped = truncateSafe(joined, budget);
	const truncated =
		finalCapped.truncated ||
		selected.length < totalSections ||
		selected.some((s) => Boolean(s.wasClipped));

	return {
		text: finalCapped.text,
		matchedSections: selected.length,
		totalSections,
		truncated
	};
}

/**
 * Context-saving web page extraction service.
 */
export class WebExtractService {
	/**
	 * @param {{
	 *   config?: Record<string, unknown>,
	 *   fetchProvider: import('./fetch-provider.js').SmartFetchProvider,
	 *   geminiClient?: { isConfigured?: () => boolean, isCapabilityInCooldown?: Function, getQuotaStatus?: Function, extractFocused?: Function } | null,
	 *   cache?: import('./cache.js').SmartWebCache | null,
	 *   telemetry?: import('./telemetry.js').TelemetryStore | null,
	 *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function } | null,
	 * }} deps
	 */
	constructor({
		ctx = null,
		config,
		fetchProvider,
		geminiClient = null,
		cache = null,
		telemetry = null,
		logger = null
	} = {}) {
		this.config = normalizeConfig(config);
		this.fetchProvider = fetchProvider;
		this.geminiClient = geminiClient;
		this.cache = cache;
		this.telemetry = telemetry;
		this.logger = getSafeLogger(ctx, logger);
	}

	updateConfig(nextConfig) {
		this.config = normalizeConfig(nextConfig);
	}

	_getExtractLlmStatus() {
		const configured = Boolean(
			typeof this.geminiClient?.isConfigured === "function" &&
				this.geminiClient.isConfigured() &&
				typeof this.geminiClient?.extractFocused === "function"
		);
		if (!configured) {
			return { configured: false, inCooldown: false };
		}
		let inCooldown = false;
		if (typeof this.geminiClient.isCapabilityInCooldown === "function") {
			inCooldown = Boolean(this.geminiClient.isCapabilityInCooldown("extract"));
		} else if (typeof this.geminiClient.getQuotaStatus === "function") {
			const status = this.geminiClient.getQuotaStatus();
			inCooldown =
				typeof status?.extractInCooldown === "boolean"
					? status.extractInCooldown
					: Boolean(status?.inCooldown);
		}
		return { configured: true, inCooldown };
	}

	/**
	 * Fetch a URL (reusing fetch cache) and extract only the content relevant to `focus`.
	 *
	 * @param {{ url: string, focus: string, mode?: 'auto' | 'llm' | 'local', maxChars?: number }} params
	 * @param {AbortSignal} [signal]
	 */
	async extract({ url, focus, mode = "auto", maxChars } = {}, signal) {
		const startedAt = Date.now();
		if (signal?.aborted) {
			throw new SmartWebError("Web extract aborted", "WEB_ABORTED", { cause: signal.reason });
		}
		if (this.config?.extract?.enabled === false) {
			throw new SmartWebError("web_extract is disabled in configuration", "WEB_PROVIDER_UNAVAILABLE");
		}

		if (typeof url !== "string" || url.trim().length === 0) {
			throw new SmartWebError("url must be a non-empty string", "WEB_INVALID_URL");
		}
		if (typeof focus !== "string" || focus.trim().length === 0) {
			throw new SmartWebError("focus must be a non-empty string", "WEB_INVALID_REQUEST");
		}
		if (focus.trim().length > 4000) {
			throw new SmartWebError("focus exceeds maximum length of 4000 characters", "WEB_INVALID_REQUEST");
		}
		if (!this.fetchProvider || typeof this.fetchProvider.fetchWithMeta !== "function") {
			throw new SmartWebError("Fetch provider is not configured for WebExtractService", "WEB_PROVIDER_UNAVAILABLE");
		}

		const trimmedUrl = url.trim();
		const trimmedFocus = focus.trim();
		const validatedUrl = validateUrl(trimmedUrl);
		if (isBlockedHostname(validatedUrl.hostname, { allowLocalhost: this.config.fetch.allowLocalhost === true })) {
			throw new SmartWebError(
				`Blocked private or local host "${validatedUrl.hostname}"`,
				"WEB_BLOCKED_URL"
			);
		}
		const extractCfg = this.config.extract;
		const effectiveMaxChars = clamp(maxChars ?? extractCfg.maxOutputChars, 500, 30000);
		const normalizedMode = mode === "llm" || mode === "local" ? mode : "auto";
		const wantedLlm = normalizedMode === "llm" || (normalizedMode === "auto" && extractCfg.useLlmWhenAvailable);
		const normalizedUrl = SmartWebCache.normalizeUrlKey(trimmedUrl) || trimmedUrl;
		const llmPolicySuffix =
			normalizedMode === "auto" && !wantedLlm ? "|no-llm" : "";
		// Hash the exact case-sensitive URL/mode/limits/focus material: URLs with
		// case-distinct paths or query values must never collide in cache.
		const extractCacheKey = `x:${crypto
			.createHash("sha256")
			.update(JSON.stringify([
				normalizedUrl,
				normalizedMode,
				effectiveMaxChars,
				trimmedFocus,
				llmPolicySuffix
			]))
			.digest("hex")}`;

		const tryConsumeCachedExtract = (cachedExtract) => {
			if (!cachedExtract?.hit || !cachedExtract.value || typeof cachedExtract.value.content !== "string") {
				return null;
			}
			const cachedVal = cachedExtract.value;
			const isCachedDegraded = cachedVal.degraded === true || cachedVal.modeUsed === "local-fallback";
			const llmStatusNow = wantedLlm ? this._getExtractLlmStatus() : { configured: false, inCooldown: false };
			const shouldBypassDegraded = isCachedDegraded && wantedLlm && llmStatusNow.configured && !llmStatusNow.inCooldown;
			if (shouldBypassDegraded) return null;
			return { cachedVal, isCachedDegraded };
		};

		// 0. Check L1 memory synchronously first so concurrent identical extracts coalesce deterministically!
		const memExtract =
			typeof this.cache?.getMemory === "function"
				? this.cache.getMemory("extract", extractCacheKey)
				: (typeof this.cache?.getAsync !== "function" ? this.cache?.get?.("extract", extractCacheKey) : { hit: false });
		const memHit = tryConsumeCachedExtract(memExtract);
		if (memHit) {
			const { cachedVal, isCachedDegraded } = memHit;
			const latencyMs = Date.now() - startedAt;
			this.telemetry?.recordExtract?.({
				url: cachedVal.url ?? trimmedUrl,
				mode: cachedVal.modeUsed ?? normalizedMode,
				inputChars: cachedVal.originalChars ?? 0,
				outputChars: cachedVal.extractedChars ?? cachedVal.content.length,
				latencyMs,
				cacheHit: true,
				coalesced: false,
				ok: true,
				errorCode: null
			});
			return {
				...cachedVal,
				degraded: isCachedDegraded,
				fallbackReason: cachedVal.fallbackReason ?? (isCachedDegraded ? "cached-fallback" : null),
				cacheHit: true,
				coalesced: false,
				latencyMs
			};
		}

		const runExtract = async (sharedSignal) => {
			// Check L2 disk cache ONCE inside the coalesced leader before fetching/extracting
			if (typeof this.cache?.getAsync === "function") {
				const diskHit = tryConsumeCachedExtract(await this.cache.getAsync("extract", extractCacheKey));
				if (diskHit) {
					return {
						...diskHit.cachedVal,
						degraded: diskHit.isCachedDegraded,
						fallbackReason: diskHit.cachedVal.fallbackReason ?? (diskHit.isCachedDegraded ? "cached-fallback" : null),
						_fromDiskCache: true
					};
				}
			}

			const meta = await this.fetchProvider.fetchWithMeta({ url: trimmedUrl }, sharedSignal);
			const pageText = await loadFullPageTextAsync(meta);

			let modeUsed = "local";
			let content = "";
			let truncated = false;
			let degraded = false;
			let fallbackReason = null;

			const isStructured = looksLikeStructuredJsonOrXml(pageText);
			const passthroughCap = Math.min(
				effectiveMaxChars,
				isStructured ? PASSTHROUGH_MAX_STRUCTURED_CHARS : PASSTHROUGH_MAX_PROSE_CHARS
			);

			// 1. Passthrough ONLY for genuinely compact pages when mode === 'auto'
			if (pageText.length <= passthroughCap && normalizedMode === "auto") {
				modeUsed = "passthrough";
				content = pageText;
				truncated = Boolean(meta.result.truncated);
			} else {
				const llmStatus = wantedLlm ? this._getExtractLlmStatus() : { configured: false, inCooldown: false };
				let llmSucceeded = false;

				if (wantedLlm) {
					if (!llmStatus.configured) {
						if (normalizedMode === "llm") {
							degraded = true;
							fallbackReason = "not-configured";
						}
					} else if (llmStatus.inCooldown) {
						// Skip expensive 60k pre-filter AND guaranteed-to-fail LLM call while extract is in cooldown!
						degraded = true;
						fallbackReason = "cooldown";
					} else {
						try {
							// Two-stage pre-filter: when page exceeds maxInputChars, select the most relevant
							// sections across the ENTIRE document before sending to LLM so late tables/sections aren't cut off.
							let inputSlice = pageText;
							if (pageText.length > extractCfg.maxInputChars) {
								const preFiltered = extractRelevantSectionsLocal(pageText, trimmedFocus, {
									maxChars: extractCfg.maxInputChars
								});
								inputSlice = preFiltered.text.length > 0 ? preFiltered.text : pageText.slice(0, extractCfg.maxInputChars);
							}

							const llmRes = await this.geminiClient.extractFocused(
								{
									url: meta.result.url,
									pageText: inputSlice,
									focus: trimmedFocus,
									maxOutputChars: effectiveMaxChars,
									timeoutMs: extractCfg.timeoutMs
								},
								sharedSignal
							);

							const extractedText = String(llmRes?.summary ?? llmRes?.content ?? llmRes?.text ?? "").trim();
							if (extractedText.length > 0) {
								const capped = truncateSafe(extractedText, effectiveMaxChars);
								content = capped.text;
								truncated = capped.truncated || pageText.length > extractCfg.maxInputChars;
								modeUsed = "llm";
								llmSucceeded = true;
							} else {
								degraded = true;
								fallbackReason = "empty-response";
							}
						} catch (err) {
							if (sharedSignal?.aborted || err?.code === "WEB_ABORTED") {
								throw toWebError(err, "WEB_ABORTED");
							}
							degraded = true;
							fallbackReason =
								err?.code === "WEB_RATE_LIMITED"
									? "rate-limited"
									: err?.code === "WEB_TIMEOUT" || err?.code === "WEB_FETCH_TIMEOUT"
										? "timeout"
										: "provider-error";
							this.logger?.warn?.(
								`WebExtractService LLM extraction failed (${fallbackReason}), falling back to local ranker: ${err?.message ?? err}`
							);
						}
					}
				}

				if (!llmSucceeded) {
					const localRes = extractRelevantSectionsLocal(pageText, trimmedFocus, {
						maxChars: effectiveMaxChars
					});
					content = localRes.text;
					truncated = localRes.truncated || Boolean(meta.result.truncated);
					modeUsed = degraded ? "local-fallback" : "local";
				}
			}

			const originalChars = pageText.length;
			const extractedChars = content.length;
			const savedChars = Math.max(0, originalChars - extractedChars);

			const payload = {
				url: meta.result.url,
				statusCode: meta.result.statusCode,
				title: meta.title ?? null,
				focus: trimmedFocus,
				modeUsed,
				degraded,
				fallbackReason,
				cacheHit: Boolean(meta.cacheHit),
				coalesced: false,
				content,
				originalChars,
				extractedChars,
				savedChars,
				snapshotPath: meta.snapshotPath ?? null,
				truncated
			};

			const cacheTtlMs = extractCfg.cacheTtlMs ?? 1800000;
			if (payload.statusCode >= 200 && payload.statusCode < 400 && cacheTtlMs > 0 && this.cache) {
				if (degraded) {
					// NEVER poison persistent disk cache with degraded `local-fallback` outputs!
					// Keep only a short 30s in-memory entry (which auto-bypasses the instant Gemini recovers).
					const shortTtl = Math.min(cacheTtlMs, DEGRADED_CACHE_MAX_TTL_MS);
					this.cache.set?.("extract", extractCacheKey, payload, shortTtl, { memoryOnly: true });
				} else if (typeof this.cache.setAsync === "function") {
					await this.cache.setAsync("extract", extractCacheKey, payload, cacheTtlMs);
				} else {
					this.cache.set?.("extract", extractCacheKey, payload, cacheTtlMs);
				}
			}

			return payload;
		};

		try {
			const outcome = this.cache?.coalesce
				? await this.cache.coalesce("extract", extractCacheKey, runExtract, signal)
				: { value: await runExtract(signal), coalesced: false };

			const latencyMs = Date.now() - startedAt;
			const { _fromDiskCache, ...rawOutcome } = outcome.value;
			const isDiskHit = Boolean(_fromDiskCache);
			const finalPayload = {
				...rawOutcome,
				cacheHit: isDiskHit ? true : Boolean(rawOutcome.cacheHit),
				coalesced: isDiskHit ? false : Boolean(outcome.coalesced),
				latencyMs
			};

			this.telemetry?.recordExtract?.({
				url: finalPayload.url,
				mode: finalPayload.modeUsed,
				inputChars: finalPayload.originalChars,
				outputChars: finalPayload.extractedChars,
				latencyMs,
				cacheHit: isDiskHit,
				coalesced: finalPayload.coalesced,
				ok: true,
				errorCode: null
			});

			return finalPayload;
		} catch (error) {
			const webErr = toWebError(error, "WEB_PROVIDER_ERROR");
			this.telemetry?.recordExtract?.({
				url: trimmedUrl,
				mode: normalizedMode,
				inputChars: 0,
				outputChars: 0,
				latencyMs: Date.now() - startedAt,
				cacheHit: false,
				coalesced: false,
				ok: false,
				errorCode: webErr.code
			});
			throw webErr;
		}
	}
}

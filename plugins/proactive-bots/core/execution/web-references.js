// An address can be present in a search result, in a completed fetch, or
// in the answer alone. These are provenance signals, never a fact check.
// An internal weak key carries only opaque fingerprints while composing
// the reply. Never save a search query, URL or unquoted source in metadata.
import { createHash } from 'node:crypto';
import { exclusiveWebTool } from './web-intent.js';

const provenance = new WeakMap();
const fingerprint = key => createHash('sha256').update(key).digest('hex');
const MAX_SOURCES = 256;
const MAX_VISIBLE_LINKS = 24;

function normalized(value) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value)
      || /[\s\u0000-\u001f\u007f<>\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    // The browser anchor identifies part of the same network resource.
    url.hash = '';
    return fingerprint(url.href);
  } catch { return null; }
}

export function* webReferences(text) {
  const pattern = /https?:\/\/[^\s<>"\u0060«»“”\\]+/giu;
  const value = String(text || '');
  let match;
  while ((match = pattern.exec(value))) {
    const raw = match[0];
    if (raw.length > 8200) continue;
    // Keep balanced parentheses in paths, excluding Markdown's own delimiter.
    let parens = 0, brackets = 0, length = 0;
    for (; length < raw.length; length++) {
      const c = raw[length];
      if (c === '(') parens++;
      if (c === '[') brackets++;
      if ((c === ')' && --parens < 0) || (c === ']' && --brackets < 0)) break;
    }
    if (length < raw.length) pattern.lastIndex = match.index + length + 1;
    const autoLink = value[match.index - 1] === '<' && value[match.index + length] === '>';
    if (!autoLink && value.slice(Math.max(0, match.index - 2), match.index) !== '](') {
      while (length && /[.,!?:;…。，*]/u.test(raw[length - 1])) length--;
    }
    const href = raw.slice(0, length);
    const key = normalized(href);
    if (key) yield { href, key, start: match.index, end: match.index + href.length };
  }
}

function requirement(input) {
  if (typeof input !== 'string' || input.length > 2400) return {};
  const request = input.trim().replace(/^(?:пожалуйста|please)[ ,]+/iu, '');
  const needsSearch = /(?<!\p{L})(?:через|using|via|use)\s+web_search\b(?!\s*(?:и|или|,|and|or)\s+web_)/iu.test(request);
  const needsRead = /(?<!\p{L})(?:через|using|via|use)\s+web_fetch\b(?!\s*(?:и|или|,|and|or)\s+web_)/iu.test(request);
  // Don't treat a URL mentioned as an example or in a search as a fetch instruction.
  const links = [...webReferences(request)];
  const target = links.length === 1 && (needsRead || /^(?:открой|прочитай|open|read|fetch)(?!\p{L})/iu.test(request)
      && !/[.!?\n]/.test(request.slice(0, links[0].start))) ? links[0].key : null;
  const sole = exclusiveWebTool(request);
  return { needsSearch: needsSearch || sole === 'web_search', needsRead: needsRead || sole === 'web_fetch', target, sole };
}

export function researchSources(ownerRequest) {
  const { needsRead, needsSearch, target, sole } = requirement(ownerRequest);
  const opened = new Map(), found = new Set(), pages = new Set();
  function addPage(key, partial) {
    if (key && opened.size < MAX_SOURCES * 2) opened.set(key, partial && opened.get(key) !== false);
  }
  return {
    permits(name) { return !sole || name === sole; },
    add(name, value, requestedUrl) {
      if (sole && name !== sole) return false;
      const meta = value?.meta;
      if (value?.isError !== false || typeof meta?.truncated !== 'boolean') return false;
      if (name === 'web_search' && Array.isArray(meta.sources)) {
        let any = false;
        for (const item of meta.sources.slice(0, MAX_SOURCES)) {
          const key = normalized(item?.url);
          if (!key) continue;
          any = true;
          if (found.size < MAX_SOURCES) found.add(key);
        }
        return any;
      }
      if (name !== 'web_fetch' || !Number.isInteger(meta.statusCode) || meta.statusCode < 200 || meta.statusCode >= 300) return false;
      const key = normalized(meta.url);
      if (!key) return false;
      if (pages.size < MAX_SOURCES) pages.add(key);
      addPage(key, meta.truncated);
      // A redirect can have two valid spellings: the admitted argument and the actual final address.
      addPage(normalized(requestedUrl), meta.truncated);
      return true;
    },
    fulfilled() {
      return !!(pages.size || found.size) && (!needsSearch || found.size > 0) &&
        (!needsRead || pages.size > 0) && (!target || opened.has(target));
    },
    retain(result) {
      if (this.fulfilled()) provenance.set(result, { opened, found, pages });
    },
  };
}

export function inheritResearch(lane, result) {
  const sources = provenance.get(result);
  if (sources) provenance.set(lane, sources);
  else provenance.delete(lane);
}

// Don't promote URLs invented by a worker into sources for the summarizer.
// Keep the original result intact for audit and preserve destination text
// only for addresses actually opened or returned in this lane.
export function sourcedFinding(lane) {
  const sources = provenance.get(lane);
  if (!sources || typeof lane.bodyMarkdown !== 'string') return lane;
  let start = 0, text = '';
  for (const ref of webReferences(lane.bodyMarkdown)) {
    if (sources.opened.has(ref.key) || sources.found.has(ref.key)) continue;
    text += lane.bodyMarkdown.slice(start, ref.start) + '(unverified address omitted)';
    start = ref.end;
  }
  return start ? { ...lane, bodyMarkdown: text + lane.bodyMarkdown.slice(start) } : lane;
}

export function researchMetadata(answer, results) {
  const sources = results.map(row => provenance.get(row)).filter(Boolean);
  if (!sources.length) return {};
  const pages = new Set(), found = new Set(), emitted = new Set(), references = [];
  for (const source of sources) {
    for (const key of source.pages) pages.add(key);
    for (const key of source.found) found.add(key);
  }
  let more = false;
  for (const { key, start, end } of webReferences(answer)) {
    if (emitted.has(key)) continue;
    if (references.length === MAX_VISIBLE_LINKS) { more = true; break; }
    emitted.add(key);
    const opened = sources.filter(s => s.opened.has(key));
    references.push({ start, end, via: opened.length ? 'read' : found.has(key) ? 'search' : 'unseen',
      ...(opened.length && opened.every(s => s.opened.get(key)) ? { partial: true } : {}) });
  }
  return { webSources: { pages: pages.size, found: found.size, references, ...(more ? { more } : {}) } };
}

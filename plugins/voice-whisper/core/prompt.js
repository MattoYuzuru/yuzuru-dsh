/**
 * Whisper's initial prompt reads as text that "was said just before" the audio. whisper.cpp keeps
 * only the LAST ~224 tokens of it, so the most important part goes last: recognition context,
 * then dictionary terms, then the tail of the previous fragment of the same dictation.
 */
export const PROMPT_LIMITS = Object.freeze({ maxChars: 640, contextChars: 260, tailChars: 160, maxTerms: 48 });

const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/gu, ' ').trim();

function head(text, max) {
  const value = clean(text);
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trim();
}

function tail(text, max) {
  const value = clean(text);
  if (value.length <= max) return value;
  const cut = value.slice(-max);
  const space = cut.indexOf(' ');
  return (space > 0 && space < max / 3 ? cut.slice(space + 1) : cut).trim();
}

/** Builds a bounded plain-text prompt; returns '' when there is nothing useful to say. */
export function buildWhisperPrompt({ contexts = [], terms = [], previousText = '', limits = PROMPT_LIMITS } = {}) {
  const context = head(contexts.filter(Boolean).map(clean).join(' '), limits.contextChars);
  const previous = tail(previousText, limits.tailChars);
  const contextFolded = context.toLocaleLowerCase('und');
  let budget = limits.maxChars - context.length - previous.length - 4;
  const chosen = [];
  const seen = new Set();
  for (const raw of terms) {
    const term = clean(raw);
    const key = term.toLocaleLowerCase('und');
    if (!term || chosen.length >= limits.maxTerms || seen.has(key) || contextFolded.includes(key)) continue;
    if (term.length + 2 > budget) continue;
    seen.add(key);
    chosen.push(term); budget -= term.length + 2;
  }
  const glossary = chosen.length ? `${chosen.join(', ')}.` : '';
  const sentence = context && !/[.!?…]$/u.test(context) ? `${context}.` : context;
  return [sentence, glossary, previous].filter(Boolean).join(' ').slice(-limits.maxChars).trim();
}

const fold = value => String(value ?? '').toLocaleLowerCase('und');
const isPresetOnly = entry => Array.isArray(entry.sourceRefs) && entry.sourceRefs.length > 0 && entry.sourceRefs.every(ref => ref.startsWith('preset:'));

function tokenMatchScore(entry, haystackFolded, wordSet) {
  if (!haystackFolded) return 0;
  let score = 0;
  const canon = fold(entry.canonical);
  if (canon.length >= 3 && haystackFolded.includes(canon)) score += 60;
  else {
    const parts = canon.split(/[\s/_-]+/).filter(p => p.length >= 4);
    for (const part of parts) {
      if (haystackFolded.includes(part)) { score += 25; break; }
    }
  }
  for (const alias of entry.aliases ?? []) {
    const a = fold(alias);
    if (a.length >= 3 && haystackFolded.includes(a)) { score += 90; break; }
    if (a.length >= 5) {
      const stem = a.slice(0, Math.min(a.length - 1, 6));
      if (stem.length >= 4 && haystackFolded.includes(stem)) { score += 35; break; }
    }
  }
  // Fuzzy 4-char prefix match on Latin tokens for partial transliterations / typos
  if (score === 0 && wordSet && wordSet.size) {
    const prefix = canon.replace(/[^a-zа-яё0-9]/giu, '').slice(0, 4);
    if (prefix.length === 4 && wordSet.has(prefix)) score += 20;
  }
  return score;
}

function buildPrefixSet(foldedText) {
  if (!foldedText) return null;
  const set = new Set();
  for (const match of foldedText.matchAll(/[\p{L}\p{N}]{4,}/gu)) set.add(match[0].slice(0, 4));
  return set;
}

const PACK_PRIORITY = Object.freeze({
  'ai-ml': 12,
  'devops-cloud': 9,
  'backend-data': 8,
  'frontend-product': 7,
  'companies': 5,
  'everyday-apps': 4,
  'business-product': 3,
  'content-media': 2,
  'finance-crypto': 1
});

function presetPackPriority(entry) {
  if (!Array.isArray(entry.sourceRefs)) return 0;
  let best = 0;
  for (const ref of entry.sourceRefs) {
    if (!ref.startsWith('preset:')) continue;
    const p = PACK_PRIORITY[ref.slice(7)] ?? 0;
    if (p > best) best = p;
  }
  return best;
}

/** Deterministic FNV-1a mix so tied preset terms spread evenly across A-Z instead of starving E-Z. */
function spreadTieKey(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

/**
 * Ranks confirmed dictionary terms so large vocabularies (200–2500 entries) never starve
 * high-value terms alphabetically inside Whisper's ~224-token prompt or Parakeet's boost window.
 */
export function rankTermsForPrompt(entries = [], {
  projectId = null,
  recentText = '',
  contextText = '',
  chatContext = '',
  hitCounts = null,
  maxTerms = 64
} = {}) {
  const visible = entries.filter(entry => entry.status === 'confirmed' && (entry.scope?.global || (projectId && entry.scope?.projectId === projectId)));
  const combinedText = [recentText, chatContext, contextText].filter(Boolean).join('\n');
  const foldedCombined = fold(combinedText);
  const prefixes = buildPrefixSet(foldedCombined);
  const scored = visible.map(entry => {
    const presetOnly = isPresetOnly(entry);
    let score = 0;
    if (projectId && entry.scope?.projectId === projectId) score += 50;
    if (!presetOnly) score += 40;
    if (entry.aliases?.length) score += 10;
    const hits = hitCounts ? (hitCounts instanceof Map ? hitCounts.get(entry.canonical) : hitCounts[entry.canonical]) ?? 0 : 0;
    if (hits > 0) score += Math.min(50, 15 + hits * 5);
    score += tokenMatchScore(entry, foldedCombined, prefixes);
    if (presetOnly) score += presetPackPriority(entry);
    return { entry, score, presetOnly, tie: spreadTieKey(fold(entry.canonical)) };
  });
  // Sort by score descending, then non-preset recency, then pack-diversified hash spread (never raw A-Z starvation!).
  scored.sort((a, b) => b.score - a.score
    || (!a.presetOnly && !b.presetOnly ? String(b.entry.updatedAt ?? '').localeCompare(String(a.entry.updatedAt ?? '')) : 0)
    || (a.tie - b.tie)
    || a.entry.canonical.localeCompare(b.entry.canonical));
  const out = [];
  const seen = new Set();
  for (const { entry } of scored) {
    const key = fold(entry.canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry.canonical);
    if (out.length >= maxTerms) break;
  }
  return out;
}

/**
 * Dynamically selects the most relevant dictionary terms for a specific raw transcript + chat context,
 * keeping Smart Cleanup LLM prompts compact and fast even when the dictionary has 1,000+ entries.
 */
export function rankTermsForTranscript(entries = [], { projectId = null, transcript = '', chatContext = '', contextText = '', hitCounts = null, maxTerms = 48 } = {}) {
  return rankTermsForPrompt(entries, { projectId, recentText: transcript, chatContext, contextText, hitCounts, maxTerms });
}

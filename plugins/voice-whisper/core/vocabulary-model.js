import { createHash } from 'node:crypto';
import { fail, plainObject } from './errors.js';

export const VOCABULARY_KINDS = Object.freeze(['term', 'proper_name', 'acronym', 'code_symbol', 'correction', 'uncertain']);
export const EVIDENCE_STRENGTHS = Object.freeze(['user_edit', 'repeated_user', 'single_user', 'assistant_only', 'audit']);
export const REVIEW_STATUSES = Object.freeze(['pending', 'confirmed', 'rejected']);
export const VOCABULARY_LIMITS = Object.freeze({ maxEntries: 2500, maxAliases: 12, maxTermChars: 120, maxSources: 32, maxJournal: 50, maxJournalBytes: 48000, maxRequests: 200, maxContextChars: 400 });
/** Case-insensitive identity for merging terms; the stored spelling stays exact. */
export const termKey = value => value.normalize('NFC').toLocaleLowerCase('und');

export function validateScope(scope) {
  if (!plainObject(scope) || Object.keys(scope).length !== 1) fail('INVALID_SCOPE', 'Use an explicit projectId or global scope');
  if (scope.global === true) return { global: true };
  if (typeof scope.projectId !== 'string' || !/^[\p{L}\p{N}_:./@-]{1,256}$/u.test(scope.projectId)) fail('INVALID_SCOPE', 'Invalid project scope');
  return { projectId: scope.projectId };
}

export function scopeKey(scope) {
  return scope.global ? 'global' : `project:${scope.projectId}`;
}

export function canonicalTerm(value, maxChars = 120) {
  if (typeof value !== 'string' || value !== value.trim() || !value.length || value.length > maxChars
    || /[\x00-\x1f\x7f]/.test(value)) fail('INVALID_TERM', 'Term must be bounded, trimmed plain text');
  return value.normalize('NFC');
}

export function computeRisk(candidate) {
  if (candidate.kind === 'uncertain' || candidate.kind === 'correction' || candidate.kind === 'code_symbol'
    || candidate.evidenceStrength === 'assistant_only' || candidate.canonical.length < 3
    || [candidate.canonical, ...candidate.aliases].some(term => term.length < 3 || /\d|[\\/`$=<>]|^--/u.test(term))) return 'high';
  return ['user_edit', 'repeated_user'].includes(candidate.evidenceStrength) ? 'low' : 'medium';
}

/** Deduplicates sourceRefs: keeps latest quote:/why:, at most 8 session: refs, and preserves all preset/manual/audit tags. */
export function compactSourceRefs(sourceRefs = [], maxSources = VOCABULARY_LIMITS.maxSources) {
  const unique = [...new Set(sourceRefs)];
  let lastQuote = null;
  let lastWhy = null;
  const sessions = [];
  const other = [];
  for (const ref of unique) {
    if (ref.startsWith('quote:')) lastQuote = ref;
    else if (ref.startsWith('why:')) lastWhy = ref;
    else if (ref.startsWith('session:')) sessions.push(ref);
    else other.push(ref);
  }
  const combined = [
    ...other,
    ...sessions.slice(-8),
    ...(lastQuote ? [lastQuote] : []),
    ...(lastWhy ? [lastWhy] : [])
  ];
  return combined.slice(-maxSources);
}

export function validateCandidate(candidate, limits = VOCABULARY_LIMITS) {
  if (!plainObject(candidate)) fail('INVALID_CANDIDATE', 'Candidate must be an object');
  const canonical = canonicalTerm(candidate.canonical, limits.maxTermChars);
  const aliases = candidate.aliases ?? [];
  if (!Array.isArray(aliases) || aliases.length > limits.maxAliases) fail('INVALID_CANDIDATE', 'Too many aliases');
  const normalizedAliases = [...new Set(aliases.map(alias => canonicalTerm(alias, limits.maxTermChars)))].filter(alias => alias !== canonical);
  const kind = candidate.kind ?? 'uncertain';
  const evidenceStrength = candidate.evidenceStrength ?? 'single_user';
  if (!VOCABULARY_KINDS.includes(kind) || !EVIDENCE_STRENGTHS.includes(evidenceStrength)) fail('INVALID_CANDIDATE', 'Invalid candidate classification');
  const sourceRefs = candidate.sourceRefs ?? [];
  if (!Array.isArray(sourceRefs) || sourceRefs.length > limits.maxSources
    || sourceRefs.some(ref => typeof ref !== 'string' || !ref.length || ref.length > 256 || /[\x00-\x1f\x7f]/.test(ref))) {
    fail('INVALID_CANDIDATE', 'Invalid source references');
  }
  // Aliases match case-insensitively, so keep one spelling per alias. A pure case variant of the
  // canonical ("cordis" for "Cordis") stays: it means "always write it this way".
  const unique = [];
  for (const alias of normalizedAliases) if (!unique.some(other => termKey(other) === termKey(alias))) unique.push(alias);
  const result = { canonical, aliases: unique, kind, evidenceStrength, sourceRefs: compactSourceRefs(sourceRefs, limits.maxSources) };
  return { ...result, risk: computeRisk(result) };
}

export function fingerprint(value) {
  const stable = (item) => Array.isArray(item) ? item.map(stable)
    : plainObject(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, stable(item[key])])) : item;
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

export function initialVocabularyState() {
  return { schemaVersion: 1, revision: 0, entries: [], journal: [], requests: [], contexts: {} };
}

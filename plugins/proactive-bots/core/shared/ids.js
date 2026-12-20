/**
 * Deterministic ULID & typed ID generators for `@local/dsh-proactive-bots`.
 */

import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIME_LEN = 10;
const RAND_LEN = 16;

let lastTime = -1;
let lastRandom = new Uint8Array(RAND_LEN);

function encodeTime(ms, len = TIME_LEN) {
  let t = Math.max(0, Math.floor(ms));
  let out = '';
  for (let i = len - 1; i >= 0; i--) {
    out = CROCKFORD[t % 32] + out;
    t = Math.floor(t / 32);
  }
  return out;
}

function incrementRandom(bytes) {
  const next = Uint8Array.from(bytes);
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i] < 31) {
      next[i] += 1;
      return next;
    }
    next[i] = 0;
  }
  return next;
}

function encodeRandom(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += CROCKFORD[bytes[i] & 31];
  }
  return out;
}

/**
 * Generate a monotonic Crockford Base32 ULID (26 chars).
 * Supports an optional deterministic `nowMs` and `rng` for reproducible tests.
 */
export function createUlid({ nowMs = Date.now(), rng = null } = {}) {
  const ts = Math.max(0, Math.floor(nowMs));
  let randDigits;
  if (typeof rng === 'function') {
    randDigits = new Uint8Array(RAND_LEN);
    for (let i = 0; i < RAND_LEN; i++) {
      randDigits[i] = Math.floor(Math.abs(Number(rng(i))) * 32) & 31;
    }
  } else if (ts === lastTime) {
    randDigits = incrementRandom(lastRandom);
    lastRandom = randDigits;
  } else {
    lastTime = ts;
    const raw = randomBytes(RAND_LEN);
    randDigits = new Uint8Array(RAND_LEN);
    for (let i = 0; i < RAND_LEN; i++) {
      randDigits[i] = raw[i] & 31;
    }
    lastRandom = randDigits;
  }
  return `${encodeTime(ts)}${encodeRandom(randDigits)}`;
}

export function createPrefixedId(prefix, options = {}) {
  return `${prefix}_${createUlid(options).toLowerCase()}`;
}

export const createBotId = (opts) => createPrefixedId('bot', opts);
export const createTriggerId = (opts) => createPrefixedId('trg', opts);
export const createProspectiveTriggerId = (opts) => createPrefixedId('ptrg', opts);
export const createMissionId = (opts) => createPrefixedId('msn', opts);
export const createRunId = (opts) => createPrefixedId('run', opts);
export const createApprovalId = (opts) => createPrefixedId('apr', opts);
export const createEnvelopeId = (opts) => createPrefixedId('env', opts);
export const createEntityId = (opts) => createPrefixedId('ent', opts);
export const createEdgeId = (opts) => createPrefixedId('edge', opts);
export const createGrantId = (opts) => createPrefixedId('grt', opts);
export const createMemoryId = (opts) => createPrefixedId('mem', opts);
export const createSnapshotId = (opts) => createPrefixedId('snap', opts);
export const createHandoffId = (opts) => createPrefixedId('hof', opts);
export const createEventId = (opts) => createPrefixedId('evt', opts);

/**
 * Normalize a human slug to URL / slash-command safe lowercase ASCII `[a-z0-9-]`.
 */
export function sanitizeSlug(raw, fallback = 'bot') {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/_+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

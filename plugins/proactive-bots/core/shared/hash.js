/**
 * Canonical JSON serialization, SHA-256 hashing, keyed domain-separated
 * fingerprinting, state hashing, token estimation, and vector cosine similarity.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Recursively canonicalize a JSON-compatible value with deterministically sorted object keys.
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'boolean' || t === 'number') {
    return Number.isFinite(value) || t === 'boolean' ? JSON.stringify(value) : 'null';
  }
  if (t === 'string') return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map(v => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  }
  if (t === 'object') {
    const keys = Object.keys(value)
      .filter(k => value[k] !== undefined && typeof value[k] !== 'function' && typeof value[k] !== 'symbol')
      .sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return 'null';
}

export function sha256Hex(input) {
  const buf = typeof input === 'string' || Buffer.isBuffer(input)
    ? input
    : canonicalJson(input);
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Keyed, domain-separated cryptographic fingerprint (HMAC-SHA256 / BLAKE-style EDM).
 * Never retains plaintext input after hashing.
 */
export function keyedFingerprint(key, input, domain = 'dsh-proactive-bots:v1') {
  const keyBuf = Buffer.isBuffer(key) ? key : Buffer.from(String(key ?? ''), 'utf8');
  const data = typeof input === 'string' || Buffer.isBuffer(input)
    ? input
    : canonicalJson(input);
  return createHmac('sha256', keyBuf)
    .update(`${domain}\0`)
    .update(data)
    .digest('hex');
}

export function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

export function computeStateHash(state) {
  return sha256Hex(canonicalJson(state));
}

/**
 * Matches DSH's `dsh-token-meter` estimation (`Math.ceil(len / 4)`).
 */
export function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  const text = typeof value === 'string' ? value : canonicalJson(value);
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Cosine similarity between two numeric arrays / Float32Arrays. Returns [0..1] or [-1..1].
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 0) return 0;
  return dot / denom;
}

/**
 * Deterministic lightweight lexical bag-of-trigrams/tokens embedding (`dims` floats, L2-normalized)
 * so SQLite warm-vector scoring & semantic similarity work deterministically with zero external deps.
 */
export function computeDeterministicEmbedding(text, dims = 64) {
  const vec = new Float32Array(dims);
  const normalized = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim();
  if (!normalized) return vec;

  const tokens = normalized.split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    // Hash both full token and character trigrams for RU/EN morphology robustness
    const features = [tok];
    if (tok.length >= 4) {
      for (let i = 0; i <= tok.length - 3; i++) {
        features.push(tok.slice(i, i + 3));
      }
    }
    for (const feat of features) {
      let h = 2166136261;
      for (let i = 0; i < feat.length; i++) {
        h ^= feat.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      const idx = (h >>> 0) % dims;
      const sign = (h & 1) === 0 ? 1 : -1;
      vec[idx] += sign * (feat === tok ? 2.0 : 0.6);
    }
  }

  let norm = 0;
  for (let i = 0; i < dims; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dims; i++) vec[i] /= norm;
  }
  return vec;
}

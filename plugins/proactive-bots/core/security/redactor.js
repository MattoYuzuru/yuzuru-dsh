/**
 * Multi-Layer Redaction Engine for `@local/dsh-proactive-bots`.
 *
 * Scrubs:
 *  - Every registered active secret value in raw, URL-encoded, Base64, and Base64url encodings
 *  - High-entropy token patterns (`sk-`, `ghp_`, `gho_`, `glpat-`, `Bearer `, JWTs, Slack, Telegram bot tokens)
 *  - Works recursively across strings, plain objects, arrays, and Error instances.
 */

const HIGH_ENTROPY_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED_TOKEN]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[REDACTED_GH_TOKEN]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_GL_TOKEN]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, '[REDACTED_SLACK_TOKEN]'],
  [/\b\d{8,11}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_TG_BOT_TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED_GOOGLE_KEY]'],
];

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSecretVariants(rawSecret) {
  const s = String(rawSecret ?? '');
  if (s.length < 4) return [];
  const variants = new Set([s, JSON.stringify(s).slice(1, -1)]);
  try {
    const urlEncoded = encodeURIComponent(s);
    if (urlEncoded.length >= 4) {
      variants.add(urlEncoded);
      variants.add(urlEncoded.replace(/%[A-F0-9]{2}/g, match => match.toLowerCase()));
      variants.add(new URLSearchParams([['q', s]]).toString().slice(2));
    }
  } catch {
    // ignore invalid surrogate sequences
  }
  const b64 = Buffer.from(s, 'utf8').toString('base64');
  if (b64.length >= 4) {
    variants.add(b64);
    variants.add(b64.replace(/=+$/, ''));
  }
  const b64Url = Buffer.from(s, 'utf8').toString('base64url');
  if (b64Url.length >= 4) {
    variants.add(b64Url);
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

export class RedactionEngine {
  constructor() {
    this._registered = new Map(); // handle -> Set<string> variants
    this._compiled = [];
  }

  registerSecret(handle, rawValue) {
    const key = String(handle ?? 'secret');
    const variants = buildSecretVariants(rawValue);
    if (variants.length === 0) return;
    this._registered.set(key, variants);
    this._rebuildRegexes();
  }

  unregisterSecret(handle) {
    if (!this._registered.delete(String(handle ?? 'secret'))) return;
    this._rebuildRegexes();
  }

  clearSecrets() {
    this._registered.clear();
    this._compiled = [];
  }

  _rebuildRegexes() {
    const entries = [];
    for (const [handle, variants] of this._registered.entries()) {
      for (const v of variants) {
        entries.push({ handle, variant: v });
      }
    }
    // Longest first prevents partial match leaks
    entries.sort((a, b) => b.variant.length - a.variant.length);
    this._compiled = entries.map(e => ({
      re: new RegExp(escapeRegExp(e.variant), 'g'),
      replacement: `[REDACTED:${e.handle}]`,
    }));
  }

  scrubString(input) {
    let out = String(input ?? '');
    if (!out) return out;
    for (const { re, replacement } of this._compiled) {
      out = out.replace(re, () => replacement);
    }
    for (const [re, replacement] of HIGH_ENTROPY_PATTERNS) {
      out = out.replace(re, replacement);
    }
    return out;
  }

  scrub(value, seen = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return this.scrubString(value);
    if (typeof value !== 'object') return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);

    if (value instanceof Error) {
      return {
        name: this.scrubString(value.name),
        message: this.scrubString(value.message),
        ...(value.code ? { code: this.scrub(value.code, seen) } : {}),
      };
    }
    if (Array.isArray(value)) {
      return value.map(item => this.scrub(item, seen));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, this.scrubString(k), {
        value: this.scrub(v, seen), enumerable: true, configurable: true, writable: true,
      });
    }
    return out;
  }
}

/**
 * Conservative secret redaction for diagnostics, check output tails, failover checkpoints,
 * and persisted errors. Keeps messages useful while preventing common credential formats
 * from being copied into prompts, run history, or UI logs.
 */

const SENSITIVE_KEY_SUFFIX_RE = /(?:token|secret|key|password|passwd|pwd|credential|credentials|cookie|authorization|auth)$/i;

export function isSensitiveKeyName(name) {
  const norm = String(name ?? '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  if (!norm) return false;
  return SENSITIVE_KEY_SUFFIX_RE.test(norm);
}

const SECRET_PATTERNS = Object.freeze([
  [/(Authorization\s*[:=]\s*)(?:(?:Basic|Bearer|Digest|Token)\s+)?[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|ghs_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@\/]+:)([^\s@\/]+)(@)/gi, '$1[REDACTED]$3'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
]);

const QUOTED_KEY_ASSIGNMENT_RE = /((?:"[^"\n]{1,160}"|'[^'\n]{1,160}')\s*[:=]\s*)(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s,;{}\[\n]+)/g;
const UNQUOTED_KEY_ASSIGNMENT_RE = /(^|[^A-Za-z0-9_$-])(--?[A-Za-z_][A-Za-z0-9_.-]*|[A-Za-z_$][A-Za-z0-9_.$-]*)(\s*[:=]\s*)(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"'`,;{}\[\)]+)/g;

function redactAssignments(input) {
  let out = input.replace(QUOTED_KEY_ASSIGNMENT_RE, (match, prefix) => {
    const keyMatch = /^["']([^"']+)["']/.exec(prefix);
    if (!keyMatch || !isSensitiveKeyName(keyMatch[1])) return match;
    if (/\[REDACTED\]\s*$/.test(match)) return match;
    return `${prefix}"[REDACTED]"`;
  });
  out = out.replace(UNQUOTED_KEY_ASSIGNMENT_RE, (match, lead, key, sep, value) => {
    if (!isSensitiveKeyName(key)) return match;
    if (String(value).startsWith('[REDACTED]')) return match;
    return `${lead}${key}${sep}[REDACTED]`;
  });
  return out;
}

export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return redactAssignments(out);
}

/** Recursively redact string values in JSON-like checkpoint payloads. */
export function redactSecretsDeep(value, depth = 0) {
  if (depth > 8) return '[REDACTED DEEP VALUE]';
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(item => redactSecretsDeep(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (isSensitiveKeyName(key) && (typeof item === 'string' || typeof item === 'number' || typeof item === 'bigint')) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactSecretsDeep(item, depth + 1);
      }
    }
    return out;
  }
  return value;
}

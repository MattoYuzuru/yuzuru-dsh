/**
 * Conservative secret redaction for diagnostics, check output tails, failover checkpoints,
 * and persisted errors. Keeps messages useful while preventing common credential formats
 * from being copied into prompts, run history, or UI logs.
 */

const SECRET_PATTERNS = Object.freeze([
  [/(Authorization\s*[:=]\s*)(?:Bearer\s+)?[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/(Bearers?\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|ghs_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
  [/((?:[A-Za-z0-9_.-]*[_-])?(?:token|secret|key|password|passwd|pwd|credential|cookie|authorization)(?:[_-][A-Za-z0-9_.-]+)*\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`,;]+)/gi, '$1[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
]);

export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Recursively redact string values in JSON-like checkpoint payloads. */
export function redactSecretsDeep(value, depth = 0) {
  if (depth > 8) return '[REDACTED DEEP VALUE]';
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(item => redactSecretsDeep(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = redactSecretsDeep(item, depth + 1);
    }
    return out;
  }
  return value;
}

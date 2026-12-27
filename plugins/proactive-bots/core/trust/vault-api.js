/** The sole API consumer. No URL, headers or parsing instructions come from the caller at use time. */
import { get as httpsGet } from 'node:https';
import { browserUrl } from '../security/browser-boundary.js';
import { ValidationError } from '../shared/errors.js';

const MAX_BYTES = 256 * 1024;
const invalid = () => { throw new ValidationError('VAULT_INVALID_SCOPE'); };

export function apiScope({ kind, endpoint }, redactor) {
  if (!['bearer', 'api_key', 'basic'].includes(kind) || typeof endpoint !== 'string'
      || endpoint.length > 500 || !/^https:\/\/[a-z0-9.-]+(?:\/[a-z0-9_.~/-]*)?$/i.test(endpoint)
      || /\/(?:\.{1,2})(?:\/|$)/.test(endpoint) || endpoint.slice(8).includes('//')
      || redactor.scrubString(endpoint) !== endpoint) invalid();
  let url;
  try { url = browserUrl(endpoint); } catch { invalid(); }
  if (url.hostname.split('.').some(segment => segment.startsWith('xn--'))) invalid();
  return { kind, endpoint: url.href };
}

export function apiProjection({ output = 'status', field = '' }, redactor) {
  if (!['status', 'count', 'boolean', 'number'].includes(output) || typeof field !== 'string'
      || field.length > 96 || (output === 'status' && field)
      || (field && !/^[a-z][a-z0-9_]{0,23}(?:\.[a-z][a-z0-9_]{0,23}){0,3}$/i.test(field))
      || /passw|secret|token|key|auth|cookie|credential|session|signature|otp|(?:^|\.)pin(?:\.|$)|constructor|prototype/i.test(field)
      || redactor.scrubString(field) !== field) invalid();
  return { output, field };
}

export function apiCredential({ value, username = '' }, { kind, endpoint, field }) {
  // Avoid rejecting punctuation in a Basic password. Header-only tokens must be visible ASCII.
  if (typeof value !== 'string' || value.length < 4 || value.length > 4096 || !value.trim()
      || /[\u0000-\u001f\u007f]/.test(value) || typeof username !== 'string'
      || (kind === 'basic'
        ? (!username.trim() || username.length > 320 || /[:\u0000-\u001f\u007f]/.test(username))
        : (username !== '' || !/^[!-~]+$/.test(value)))
      || [endpoint, field].some(s => s.includes(value) || (username.length >= 4 && s.includes(username)))) {
    throw new ValidationError('VAULT_INVALID_CREDENTIAL');
  }
  return { value, username };
}

function credentialHeader(kind, { value, username }) {
  if (kind === 'api_key') return { 'X-API-Key': value };
  if (kind === 'bearer') return { Authorization: 'Bearer ' + value };
  if (kind === 'basic') return { Authorization: 'Basic ' + Buffer.from(username + ':' + value).toString('base64') };
  invalid();
}

// The owner chooses exactly one bounded result. Even JSON strings that look like numbers are refused.
function project(text, { field, output }, redactor) {
  let item = JSON.parse(text);
  for (const key of field ? field.split('.') : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !Object.hasOwn(item, key)) return;
    item = item[key];
  }
  if (output === 'count' && Array.isArray(item)) item = item.length;
  else if (output === 'boolean' && typeof item === 'boolean') return item;
  else if (output !== 'number' || typeof item !== 'number' || !Number.isFinite(item) || Math.abs(item) > 1e12) return;
  if (redactor.scrubString(String(item)) === String(item)) return item;
}

export async function performVaultGet({ entry, credential, pinned, signal, redactor, get = httpsGet }) {
  const url = new URL(entry.endpoint);
  const lookup = (host, opts, cb) => {
    if (host !== url.hostname) return cb(new Error('VAULT_HOST_MISMATCH'));
    const matches = pinned.filter(p => !opts.family || opts.family === p.family);
    if (!matches.length) return cb(new Error('VAULT_DNS_FAILED'));
    if (opts.all) return cb(null, matches);
    cb(null, matches[0].address, matches[0].family);
  };
  signal.throwIfAborted();
  const res = await new Promise((resolve, reject) => {
    const req = get(url, {
      signal, lookup, agent: false, rejectUnauthorized: true,
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', ...credentialHeader(entry.kind, credential) },
    }, resolve);
    req.once('error', reject);
  });
  const status = res.statusCode;
  try {
    if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error('VAULT_INVALID_RESPONSE');
    if (status >= 300) {
      const code = status < 400 ? 'redirect' : [401, 403].includes(status) ? 'denied' : 'http_error';
      return { ok: false, status, code };
    }
    if (entry.output === 'status') return { ok: true, status, code: 'success' };
    const mismatch = { ok: false, status, code: 'unexpected_data' };
    if (!/^application\/(?:[a-z0-9.-]+\+)?json(?:\s*;|$)/i.test(res.headers['content-type'] ?? '')
        || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) return mismatch;
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      signal.throwIfAborted();
      if ((size += chunk.length) > MAX_BYTES) return mismatch;
      chunks.push(chunk);
    }
    try {
      const value = project(Buffer.concat(chunks).toString('utf8'), entry, redactor);
      return value === undefined ? mismatch : { ok: true, status, code: 'success', value };
    } catch { return mismatch; }
  } finally { res.destroy(); }
}

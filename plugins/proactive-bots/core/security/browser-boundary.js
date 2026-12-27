/** Validation shared by the desktop tool, owner routes and the approval executor. */
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { PolicyDeniedError, ValidationError } from '../shared/errors.js';

const blocked = new BlockList();
for (const subnet of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]) {
  const [addr, bits] = subnet.split('/');
  blocked.addSubnet(addr, Number(bits), isIP(addr) === 6 ? 'ipv6' : 'ipv4');
}
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');

export async function assertPublicAnswers(host, resolve = lookup, signal) {
  let records, abort;
  signal?.throwIfAborted();
  try {
    const lookupResult = resolve(host, { all: true, verbatim: true });
    records = signal ? await Promise.race([lookupResult, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    })]) : await lookupResult;
  } catch {} finally { if (abort) signal.removeEventListener('abort', abort); }
  signal?.throwIfAborted();
  if (!Array.isArray(records) || !records.length || records.length > 128 || records.some(row => {
    const address = row?.address;
    const family = isIP(address);
    return !family || address.includes('%') || (family === 6 && !publicV6.check(address, 'ipv6'))
      || blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
  })) throw new PolicyDeniedError('BROWSER_PUBLIC_DNS_REQUIRED');
  return records.map(({ address }) => ({ address, family: isIP(address) }));
}

const publicKey = /^(q|query|search|page|lang|limit|offset|sort|order|category|id|filter|view)$/i;
const protectedText = /(?:https?:\/\/|(?:password|passwd|authorization|cookie|secret|session|bearer|token|api[_-]?key)\b\s*[:= ]|[A-Za-z0-9_-]{32,}|[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069])/i;

export function browserUrl(raw, { login = false } = {}) {
  const fail = () => { throw new ValidationError('Use a public HTTPS URL with no credentials, tokens, custom port or fragment'); };
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\//i.test(raw)
      || /[\u0000-\u0020\\#]/.test(raw) || raw.split('/')[2].includes('@')) fail();
  let u;
  let path, decoded;
  try { u = new URL(raw); path = decodeURIComponent(u.pathname); decoded = decodeURIComponent(u.href); } catch { fail(); }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.href.length > (login ? 500 : 2048)
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(u.hostname)
      || /(?:\.internal|\.local|\.localhost|\.localdomain|\.home\.arpa|\.onion)$/.test(u.hostname)
      || isIP(u.hostname) || protectedText.test(path) || /%[0-9a-f]{2}/i.test(decoded)
      || (!login && /(?:^|[\/;])(?:auth|session|token|password|credential|secret|api[_-]?key|oauth|login)(?:[\/=;]|$)/i.test(path))
      || (login && u.search) || u.searchParams.size > 8) fail();
  const keys = new Set();
  for (const [k, v] of u.searchParams) {
    if (!publicKey.test(k) || keys.has(k.toLowerCase()) || v.length > 180 || protectedText.test(v)) fail();
    keys.add(k.toLowerCase());
  }
  return u;
}

export function exactSite(raw) {
  if (typeof raw !== 'string' || /[:/?#\\@]/.test(raw)) throw new ValidationError('Expected exact site hostname');
  return browserUrl('https://' + raw).hostname;
}

export function assertBrowserScope(bot, host, channel) {
  const cap = bot?.capabilities?.browser;
  if (bot?.status !== 'active') throw new PolicyDeniedError('BROWSER_DOT_NOT_ACTIVE');
  if (channel === 'cloud' && !['CloudAutonomous', 'HybridPreferLocal'].includes(bot.locality)) {
    throw new PolicyDeniedError('BROWSER_CLOUD_LOCALITY_DENIED');
  }
  if (![channel === 'cloud' ? 'cloud_browser' : 'local_agent_chrome', 'hybrid'].includes(cap?.mode)) {
    throw new PolicyDeniedError('BROWSER_MODE_NOT_GRANTED');
  }
  if ((channel === 'cloud' || cap.allowedDomains?.length) && !cap.allowedDomains?.includes(host)) {
    throw new PolicyDeniedError('BROWSER_DOMAIN_NOT_GRANTED');
  }
}

export function browserSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 5) throw new ValidationError('Expected 1–5 steps');
  const sensitive = /password|passcode|passwd|secret|token|session|bearer|cookie|authorization|signature|api[-_ ]?key|private[-_ ]?key|\botp\b|\bcvv\b|парол|токен|секрет|код подтверждения|одноразовый код|(?:\d[ -]?){13,19}/i;
  return steps.map(s => {
    if (!s || !['click', 'fill'].includes(s.action) || Object.keys(s).some(k => !['action', 'label', 'value'].includes(k))
      || typeof s.label !== 'string' || !s.label.trim() || s.label.length > 120 || protectedText.test(s.label) || sensitive.test(s.label)
      || (s.action === 'click' ? s.value !== undefined :
        typeof s.value !== 'string' || s.value.length > 500 || protectedText.test(s.value) || sensitive.test(s.value))) {
      throw new ValidationError('Expected a non-sensitive click or fill with the exact visible label');
    }
    return { action: s.action, label: s.label.trim(), ...(s.action === 'fill' ? { value: s.value } : {}) };
  });
}

// Never pass through provider metadata, HTTP errors, document markup or unknown properties.
export function pageResult(raw, u, redactor, steps = []) {
  if (raw?.ok !== true) {
    const safeCodes = ['AUTH_REQUIRED', 'CAPTCHA_REQUIRED', 'SENSITIVE_PAGE', 'SENSITIVE_CONTROL', 'UNTRUSTED_REDIRECT',
      'CONTROL_NOT_FOUND', 'AMBIGUOUS_CONTROL', 'CDP_NOT_CONFIGURED', 'CDP_UNAVAILABLE', 'BROWSER_RESOURCE_LIMIT', 'SESSION_CHANGED', 'ABORTED', 'CLOUD_DENIED',
      'UNSUPPORTED_PAGE', 'READ_ONLY', 'NAVIGATION_TIMEOUT', 'NAVIGATION_FAILED', 'RENDERER_REQUIRED'];
    return { ok: false, code: safeCodes.includes(raw?.code) ? raw.code : 'BROWSER_UNAVAILABLE' };
  }
  if (raw.origin !== u.origin || (steps.length && raw.actionsTaken !== steps.length)) {
    return { ok: false, code: 'UNVERIFIED_BROWSER_RESULT' };
  }
  const clean = (input, n) => redactor.scrubString(typeof input === 'string' ? input : '')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .replace(/(?:\d[ -]?){13,19}/g, '[redacted]')
    .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*/gi, '[redacted]')
    .replace(/[<>]/g, c => c === '<' ? '&lt;' : '&gt;')
    .replace(/(?:authorization|cookie|session|password|token|secret|api[_-]?key)\s*[:=]\s*[^\r\n]*/gi, '[redacted]')
    .replace(/[A-Za-z0-9+_/=-]{40,}/g, '[redacted]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .slice(0, n);
  return {
    ok: true, trustTier: 'T3_EXTERNAL_UNTRUSTED', origin: u.origin, actionsTaken: steps.length,
    ...(raw.mode === 'static' ? { mode: 'static' } : {}),
    title: clean(raw.title, 180), text: clean(raw.text, 12000),
    truncated: Boolean(raw.truncated || raw.text?.length > 12000 || raw.controls?.length > 40),
    controls: Array.isArray(raw.controls) ? raw.controls.slice(0, 40).map(c => ({
      role: clean(c?.role, 30), label: clean(c?.label, 120),
    })).filter(c => c.label) : [],
  };
}

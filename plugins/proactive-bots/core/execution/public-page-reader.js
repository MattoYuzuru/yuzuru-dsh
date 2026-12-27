/** No CDP configured: bounded, anonymous HTTPS text reads only. Never executes scripts. */
import { get as httpsGet } from 'node:https';
import { assertPublicAnswers, browserUrl } from '../security/browser-boundary.js';

const MAX_BYTES = 2 * 1024 * 1024;
const invisible = new Set(['script', 'style', 'noscript', 'template', 'textarea', 'select', 'svg', 'iframe']);
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };

function plainText(html) {
  // Extract text only. Never forward attribute values, raw tags or nested executable content.
  let hidden = null;
  let quote = '';
  let start = 0;
  let text = '';
  let tag = false;
  let login = false;
  for (let i = 0; i < html.length; i++) {
    const c = html[i];
    if (!tag) {
      if (c !== '<' || (hidden && html[i + 1] !== '/')) continue;
      if (!hidden) text += html.slice(start, i) + ' ';
      if (html.startsWith('<!--', i)) {
        const end = html.indexOf('-->', i + 4);
        if (end < 0) break;
        i = end + 2;
        start = i + 1;
        continue;
      }
      tag = true;
      start = i + 1;
    } else if (quote) {
      if (quote === c) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      const raw = html.slice(start, i);
      const name = /^\/?[a-zA-Z0-9:-]+/.exec(raw)?.[0].toLowerCase();
      if (hidden) {
        if (name === '/' + hidden) hidden = null;
      } else if (invisible.has(name)) {
        hidden = name;
      } else if (name === 'input' && /password|one-time-code/i.test(raw)) {
        login = true;
      } else if (/^\/?(p|li|h\d|br|div|tr|section|article)$/.test(name)) {
        text += '\n';
      }
      tag = false;
      start = i + 1;
    }
  }
  if (!tag && !hidden) text += html.slice(start);
  const decoded = text.replace(/&(#x[a-f\d]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (whole, code) => {
    if (code[0] !== '#') return entities[code] ?? whole;
    const value = /^#x/i.test(code) ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
    return value <= 0x10ffff ? String.fromCodePoint(value) : '';
  });
  return { login, text: decoded.replace(/[ \t]+/g, ' ').replace(/(?: *\n)+ */g, '\n').trim() };
}

function requestPage(get, u, pinned, signal) {
  const lookup = (host, opts, cb) => {
    if (host !== u.hostname) return cb(new Error('Unexpected origin'));
    if (opts.all) return cb(null, pinned);
    const record = pinned.find(a => !opts.family || opts.family === a.family);
    if (!record) return cb(new Error('No matching address'));
    cb(null, record.address, record.family);
  };
  return new Promise((resolve, reject) => {
    const req = get(u, {
      signal, agent: false, lookup,
      headers: { accept: 'text/html, text/plain', 'accept-encoding': 'identity' },
    }, resolve);
    req.once('error', reject);
  });
}

export async function readPublicPage({ url, signal, resolve, redactor, get = httpsGet }) {
  const target = browserUrl(url);
  const origin = target.origin;
  let u = target;
  for (let hop = 0; hop <= 5; hop++) {
    signal.throwIfAborted();
    if (u.origin !== origin || [u.href, decodeURIComponent(u.href), ...u.searchParams.values()].some(s => redactor.scrubString(s) !== s)) {
      return { ok: false, code: 'UNTRUSTED_REDIRECT' };
    }
    const pinned = await assertPublicAnswers(u.hostname, resolve, signal);
    signal.throwIfAborted();
    const res = await requestPage(get, u, pinned, signal);
    try {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        if (!res.headers.location) return { ok: false, code: 'UNTRUSTED_REDIRECT' };
        const next = new URL(res.headers.location, u);
        u = browserUrl(next.href);
        continue;
      }
      if ([401, 403].includes(res.statusCode)) return { ok: false, code: 'AUTH_REQUIRED' };
      const mime = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (res.statusCode !== 200 || !['text/html', 'text/plain'].includes(mime)
        || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')
        || /attachment/i.test(res.headers['content-disposition'])) return { ok: false, code: 'UNSUPPORTED_PAGE' };
      const parts = [];
      let size = 0;
      for await (const chunk of res) {
        if ((size += chunk.length) > MAX_BYTES) return { ok: false, code: 'UNSUPPORTED_PAGE' };
        parts.push(chunk);
      }
      const raw = Buffer.concat(parts).toString('utf8');
      const { text, login } = mime === 'text/html' ? plainText(raw) : { text: raw };
      if (login) return { ok: false, code: 'AUTH_REQUIRED' };
      if (/captcha|turnstile|verify you are human|я не робот|проверка безопасности/i.test(text)) {
        return { ok: false, code: 'CAPTCHA_REQUIRED' };
      }
      if (!text || /enable javascript to (?:run|view|continue)/i.test(text)) return { ok: false, code: 'RENDERER_REQUIRED' };
      return { ok: true, mode: 'static', origin, text: text.slice(0, 65536), truncated: text.length > 65536 };
    } finally { res.destroy(); }
  }
  return { ok: false, code: 'UNTRUSTED_REDIRECT' };
}

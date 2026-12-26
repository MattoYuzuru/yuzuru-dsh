/**
 * A Dots visit owns exactly one target. No target discovery, scripts, selectors or
 * browser context IDs are accepted from the caller. Treat all output as page data.
 */
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { RedactionEngine } from '../security/redactor.js';

const fallbackRedactor = new RedactionEngine();
const SECRET = /(?:password|passwd|passcode|secret|token|session|bearer|cookie|authorization|signature|api[-_ ]?key|private[-_ ]?key|otp|парол|токен|секрет|код подтверждения)/i;
const SENSITIVE_QUERY = /(?:^|[-_])(?:key|auth|code|sig|sid|jwt|ticket|credential|samlresponse|access|refresh|state)(?:$|[-_])/i;
const OPAQUE = /[a-zA-Z0-9_+/=-]{28,}/;
const PAGE_ERRORS = new Set(['AUTH_REQUIRED', 'CAPTCHA_REQUIRED', 'SENSITIVE_PAGE', 'SENSITIVE_CONTROL',
  'UNTRUSTED_REDIRECT', 'UNSUPPORTED_PAGE', 'CONTROL_NOT_FOUND', 'AMBIGUOUS_CONTROL']);

export function hasSensitiveUrlData(parsed) {
  return Boolean(parsed.username || parsed.password || parsed.hash
    || [...parsed.searchParams].some(([key, value]) => SECRET.test(key) || SENSITIVE_QUERY.test(key) || OPAQUE.test(value)));
}

export function validSiteUrl(raw, origin) {
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\//i.test(raw) || /[\s\\#]/.test(raw)) return false;
  const u = URL.parse(raw);
  if (!u || u.port || hasSensitiveUrlData(u) || (origin && u.origin !== origin)) return false;
  const host = u.hostname;
  return host.includes('.') && /^[a-z0-9.-]+$/.test(host) && !isIP(host) && !/(?:^|\.)(?:localhost|local|internal|home|lan|arpa)\.?$/i.test(host)
    && !host.endsWith('.') && !host.includes('..') && !host.startsWith('.');
}

function redact(value, redactor) {
  if (typeof value !== 'string') return '';
  // Scrub before truncation to avoid returning a prefix of a recognized secret.
  return redactor.scrubString(value)
    .replace(/(?:\d[ -]?){13,19}/g, '[REDACTED]')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .replace(/\S{28,}/g, word => OPAQUE.test(word) ? '[REDACTED]' : word)
    .split(/[\r\n]/).map(line => SECRET.test(line) || /[<>]/.test(line) ? '[REDACTED]' : line)
    .join('\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
}

function validStep(step, redactor) {
  if (!step || !['click', 'fill'].includes(step.action)) return false;
  if (Object.keys(step).some(k => !['action', 'label', 'value'].includes(k))) return false;
  const safe = (s, n) => typeof s === 'string' && s.length <= n && !/[\r\n\t]/.test(s) && redact(s, redactor) === s;
  return safe(step.label, 120) && step.label.trim().length > 0
    && (step.action === 'fill' ? safe(step.value, 500) : step.value === undefined);
}

// Runs only in the main frame's isolated world. Arguments are CDP values, never
// concatenated into executable code. Resolve and use the exact control atomically.
function inspectPage(origin, step, limit) {
  if (location.origin !== origin || location.protocol !== 'https:' || window.top !== window) return { code: 'UNTRUSTED_REDIRECT' };
  if (document.readyState === 'loading' || !document.body) return { pending: true };
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const shown = el => !el.closest('[hidden],[inert],[aria-hidden=true]') && el.getClientRects().length > 0
    && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const challenge = /captcha|turnstile|verify (?:that )?you are human|я не робот|проверка безопасности|подтвердите, что вы человек/i;
  const login = /(?:password|passcode|one-time-code|verification code|two.factor|2fa|парол|код подтверждения|одноразовый код)/i;
  const sensitive = /(?:password|passcode|username|user.name|e-?mail|login|sign.?in|log.?in|auth|token|secret|cookie|credential|key|captcha|one.?time|pass.?word|security.?code|verification|pin.?code|\botp\b|\bpin\b|\bpan\b|cvv|cvc|card.number|cc-|payment|checkout|consent|agree|accept|authorize|allow|grant|sign.?up|парол|токен|секрет|войти|логин|почт|одноразов|код подтверждения|номер карт|оплат|соглас|принять|разрешить)/i;
  const body = document.body.innerText.slice(0, 65536);
  if (challenge.test(body + ' ' + document.title)
    || document.querySelector('[id*="captcha" i],[class*="captcha" i],iframe[src*="captcha" i],iframe[src*="challenges.cloudflare" i],.cf-turnstile')) {
    return { code: 'CAPTCHA_REQUIRED' };
  }
  if (document.querySelector('input[type=password],input[autocomplete=one-time-code]')
    || login.test(body) || /\/(?:login|signin|sign-in|oauth|sso|auth)(?:\/|$)/i.test(location.pathname)) return { code: 'AUTH_REQUIRED' };
  if (document.querySelector('input[autocomplete^="cc-"],input[name*="cvv" i],input[name*="otp" i]')
    || /(?:private key|recovery (?:codes|phrase)|seed phrase|api keys?|backup codes?|секретный ключ|резервные коды)/i.test(body)) return { code: 'SENSITIVE_PAGE' };

  const controls = [];
  const matches = [];
  const candidates = document.querySelectorAll('button,a[href],input,textarea,[role=button],[role=link]');
  if (candidates.length > 2000) return { code: 'UNSUPPORTED_PAGE' };
  for (const el of candidates) {
    if (!(el instanceof HTMLElement) || !shown(el) || el.matches(':disabled,[aria-disabled=true]')) continue;
    const field = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && ['text', 'search'].includes(el.type));
    const link = el instanceof HTMLAnchorElement;
    if (!field && !link && !(el instanceof HTMLButtonElement)
      && !(el instanceof HTMLInputElement && ['button', 'submit'].includes(el.type))) continue;
    const refs = clean(el.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
    const label = clean(refs.length ? refs.map(id => document.getElementById(id)?.innerText).join(' ')
      : el.getAttribute('aria-label') || (field ? [...el.labels].map(l => l.innerText).join(' ') || el.placeholder
        : el instanceof HTMLInputElement ? el.value : el.innerText));
    if (!label || label.length > 120) continue;
    const isMatch = step && label === step.label && field === (step.action === 'fill');
    const risk = [label, el.id, el.name, el.autocomplete, el.placeholder, el.title, el.getAttribute('aria-label'),
      field ? [...(el.labels ?? [])].map(l => l.innerText).join(' ') : el.innerText].join(' ');
    const form = el.form;
    const destinations = [link && el.href, form && form.action, el.hasAttribute('formaction') && el.formAction].filter(Boolean);
    const unsafe = sensitive.test(risk) || el.readOnly || el.hasAttribute('download')
      || (field && (el.inputMode === 'numeric' || el.inputMode === 'decimal'))
      || (form && form.querySelector('input[type=email],input[type=tel],input[type=file],input[autocomplete=username]'))
      || [el.target, el.formTarget, form?.target, document.querySelector('base[target]')?.target].some(t => t && t !== '_self')
      || destinations.some(raw => {
        const u = URL.parse(raw);
        return !u || u.protocol !== 'https:' || u.origin !== origin || u.username || u.password || sensitive.test(u.pathname);
      });
    if (unsafe) {
      if (isMatch) return { code: 'SENSITIVE_CONTROL' };
      continue;
    }
    if (isMatch) matches.push(el);
    if (controls.length < 40) controls.push({ role: field ? 'textbox' : link ? 'link' : 'button', label });
  }
  if (step) {
    if (matches.length !== 1) return { code: matches.length ? 'AMBIGUOUS_CONTROL' : 'CONTROL_NOT_FOUND' };
    const el = matches[0];
    if (step.action === 'click') el.click();
    else {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, step.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { acted: true };
  }

  // Never read form values, raw markup, URL attributes, cookies or storage.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let text = '';
  for (let node, i = 0; i < 20000 && text.length < limit + 1024 && (node = walker.nextNode()); i++) {
    const parent = node.parentElement;
    if (!parent || parent.closest('input,textarea,select,script,style,noscript,template,[contenteditable]') || !shown(parent)) continue;
    const part = clean(node.nodeValue);
    if (part) text += (text ? '\n' : '') + part.slice(0, limit + 1024);
  }
  return { text, title: document.title.slice(0, 1024), controls };
}

function snapshot(result, origin, limit, redactor, actionsTaken) {
  if (typeof result?.text !== 'string' || typeof result.title !== 'string' || !Array.isArray(result.controls)) {
    return { ok: false, code: 'UNSUPPORTED_PAGE' };
  }
  const controls = [];
  for (const c of result.controls.slice(0, 40)) {
    if (!['button', 'textbox', 'link'].includes(c?.role) || typeof c.label !== 'string' || !c.label || c.label.length > 120) continue;
    if (redact(c.label, redactor) === c.label) controls.push({ role: c.role, label: c.label });
  }
  const text = redact(result.text, redactor);
  return { ok: true, origin, title: redact(result.title, redactor).slice(0, 200), text: text.slice(0, limit),
    controls, actionsTaken, ...(text.length > limit ? { truncated: true } : {}) };
}

// Fetch guards redirects and requests. The extra CSP covers channels that don't
// reliably pass through Fetch (workers, WebSockets, popups and nested frames).
const POLICY = [
  "sandbox allow-forms allow-scripts allow-same-origin", "default-src 'self'",
  "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
  "frame-src 'none'", "object-src 'none'", "worker-src 'none'", "base-uri 'self'", "form-action 'self'",
];

function guardRequests(browser, sessionId, origin, readOnly, signal, send) {
  const state = { failure: '', secured: false, loading: false };
  let requests = 0, bytes = 0;
  const maxBytes = 16 * 1024 * 1024;
  const heavyAssets = new Set(['Image', 'Media', 'Font', 'Ping', 'Prefetch', 'EventSource', 'WebSocket', 'WebTransport']);
  const fail = code => { state.failure ||= code; };
  browser.onEvent = message => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Network.loadingFinished') {
      bytes += Math.max(0, Number(message.params?.encodedDataLength) || 0);
      if (bytes > maxBytes) fail('BROWSER_RESOURCE_LIMIT');
      return;
    }
    if (message.method === 'Fetch.authRequired') {
      fail('AUTH_REQUIRED');
      send('Fetch.continueWithAuth', {
        requestId: message.params.requestId, authChallengeResponse: { response: 'CancelAuth' },
      }).catch(() => {});
      return;
    }
    if (message.method === 'Page.javascriptDialogOpening') {
      fail('UNSUPPORTED_PAGE');
      send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      return;
    }
    if (message.method !== 'Fetch.requestPaused') return;
    const { request, requestId, resourceType, responseStatusCode, responseHeaders, responseErrorReason } = message.params;
    const document = resourceType === 'Document';
    const deny = code => {
      if (code) fail(code);
      return send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    };
    const decide = async () => {
      if (signal.aborted || state.failure) return deny();
      if (++requests > 192) return deny('BROWSER_RESOURCE_LIMIT');
      if (readOnly && heavyAssets.has(resourceType)) return deny();
      if (!validSiteUrl(request?.url, origin)) return deny(document ? 'UNTRUSTED_REDIRECT' : '');
      if (readOnly && !['GET', 'HEAD'].includes(request.method)) return deny(document ? 'READ_ONLY' : '');
      if (responseErrorReason) return deny(document ? 'NAVIGATION_FAILED' : '');
      if (!responseStatusCode) {
        if (document) state.loading = true;
        return send('Fetch.continueRequest', { requestId, interceptResponse: document });
      }
      if (!document) return send('Fetch.continueResponse', { requestId });
      if ([401, 403].includes(responseStatusCode)) {
        state.expired = responseStatusCode === 401;
        return deny('AUTH_REQUIRED');
      }
      const header = name => responseHeaders?.find(h => h.name.toLowerCase() === name)?.value;
      if ([301, 302, 303, 307, 308].includes(responseStatusCode)) {
        const to = header('location') && URL.parse(header('location'), request.url);
        if (!to || !validSiteUrl(to.href, origin)) return deny('UNTRUSTED_REDIRECT');
        return send('Fetch.continueResponse', { requestId });
      }
      if (Number(header('content-length')) > maxBytes) return deny('BROWSER_RESOURCE_LIMIT');
      if (responseStatusCode < 200 || responseStatusCode >= 300 || !/^text\/html\b/i.test(header('content-type'))
        || /attachment/i.test(header('content-disposition'))) return deny('UNSUPPORTED_PAGE');
      const headers = responseHeaders.filter(h => !/^(?:link|refresh|report-to|reporting-endpoints|nel|alt-svc)$/i.test(h.name));
      const light = readOnly ? ["img-src 'none'", "media-src 'none'", "font-src 'none'"] : [];
      headers.push({ name: 'Content-Security-Policy', value: [...POLICY, ...light, 'connect-src ' + origin].join('; ') });
      state.secured = true;
      state.loading = false;
      return send('Fetch.continueResponse', { requestId, responseCode: responseStatusCode, responseHeaders: headers });
    };
    decide().catch(() => {
      fail('NETWORK_GUARD_FAILED');
      void deny().catch(() => {});
    });
  };
  return state;
}

export async function visitSite(manager, {
  url, authenticated = false, steps = [], signal, maxChars = 4000, verifySessionIdentity,
} = {}) {
  const redactor = manager.redactor ?? fallbackRedactor;
  if (!validSiteUrl(url)) return { ok: false, code: 'INVALID_URL' };
  if (typeof authenticated !== 'boolean' || !Array.isArray(steps) || steps.length > 5
    || !steps.every(step => validStep(step, redactor))) return { ok: false, code: 'INVALID_STEPS' };
  if (authenticated && typeof verifySessionIdentity !== 'function') return { ok: false, code: 'AUTH_REQUIRED' };
  const { origin, hostname } = new URL(url);
  // Copy caller data before the first await. No other step properties cross into the page.
  const plan = steps.map(({ action, label, value }) => ({ action, label, value }));
  const limit = Number.isInteger(maxChars) ? Math.min(12000, Math.max(1, maxChars)) : 4000;
  let browser, targetId, browserContextId, sessionId, guard, cleanup;
  const close = () => {
    if (!targetId) return;
    cleanup ??= browser.send('Target.closeTarget', { targetId }).catch(() => {});
    return cleanup;
  };
  const check = () => {
    signal.throwIfAborted();
    if (guard?.failure) throw new Error('Blocked request');
  };
  const send = (method, params) => browser.send(method, params, sessionId);
  const tab = (method, params) => { check(); return send(method, params); };
  let failure = 'CDP_ERROR';
  const verify = async (target = url) => {
    if (authenticated) {
      failure = 'SESSION_CHANGED';
      if (await manager._consumeIdentity({ send: tab }, hostname, verifySessionIdentity, undefined, target) !== true) throw new Error('Session changed');
      failure = 'CDP_ERROR';
    }
    check();
  };
  try {
    check();
    browser = await manager._openBrowser(signal);
    check();
    if (!authenticated) {
      ({ browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true }));
      if (!browserContextId) throw new Error('Missing isolated context');
    }
    check();
    ({ targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId, background: true }));
    if (!targetId) throw new Error('Missing target');
    signal.addEventListener('abort', close, { once: true });
    check();
    ({ sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true }));
    if (!sessionId) throw new Error('Missing session');
    guard = guardRequests(browser, sessionId, origin, !plan.length, signal, send);
    await tab('Page.enable');
    await tab('Network.enable');
    await tab('Network.setBypassServiceWorker', { bypass: true });
    await tab('Network.setCacheDisabled', { cacheDisabled: true });
    await tab('Fetch.enable', { handleAuthRequests: true, patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await verify();
    const nav = await tab('Page.navigate', { url });
    if (nav.errorText || !nav.frameId || nav.isDownload) return { ok: false, code: guard.failure || 'NAVIGATION_FAILED', ...(guard.expired ? { expired: true } : {}) };
    for (let i = 0; i <= plan.length; i++) {
      let result;
      for (let attempt = 0; attempt < 50; attempt++) {
        check();
        if (attempt || i) await delay(attempt ? 100 : 250, null, { signal });
        if (guard.loading || !guard.secured) continue;
        const { frameTree } = await tab('Page.getFrameTree');
        const frame = frameTree?.frame;
        if (frame?.url === 'about:blank') continue;
        if (frame?.id !== nav.frameId || !validSiteUrl(frame.url, origin)
          || (frame.securityOrigin && frame.securityOrigin !== origin)) return { ok: false, code: 'UNTRUSTED_REDIRECT' };
        const { executionContextId } = await tab('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'dots-site' });
        if (!Number.isInteger(executionContextId) || executionContextId <= 0) return { ok: false, code: 'UNSUPPORTED_PAGE' };
        await verify(frame.url);
        if (guard.loading) continue;
        const reply = await tab('Runtime.callFunctionOn', {
          executionContextId, functionDeclaration: inspectPage.toString(),
          arguments: [origin, plan[i] ?? null, limit].map(value => ({ value })), returnByValue: true,
        });
        check();
        result = reply.result?.value;
        if (reply.exceptionDetails || !result) return { ok: false, code: 'UNSUPPORTED_PAGE' };
        if (!result.pending) break;
      }
      if (!result || result.pending) return { ok: false, code: 'NAVIGATION_TIMEOUT' };
      if (result.code) return { ok: false, code: PAGE_ERRORS.has(result.code) ? result.code : 'UNSUPPORTED_PAGE' };
      if (i === plan.length) return snapshot(result, origin, limit, redactor, i);
      if (result.acted !== true) return { ok: false, code: 'ACTION_FAILED' };
    }
  } catch {
    return { ok: false, code: signal.aborted ? 'ABORTED' : guard?.failure || failure, ...(guard?.expired ? { expired: true } : {}) };
  } finally {
    signal.removeEventListener('abort', close);
    await close();
    if (browserContextId) await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    browser?.close();
  }
}

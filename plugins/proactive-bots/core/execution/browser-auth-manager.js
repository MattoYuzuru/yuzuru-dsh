/**
 * CDP Browser Authentication Manager (`BrowserAuthManager`).
 *
 * Talks to a browser automation CDP endpoint when explicitly configured (`browser.cdpUrl`);
 * disabled by default (no endpoint contacted, no binary launched).
 *  - Strict tab isolation: creates its own temporary `about:blank` tab and ALWAYS closes it in `finally`.
 *  - HTTPS enforcement for remote hosts (`http://127.0.0.1` / `http://localhost` allowed ONLY for loopback E2E).
 *  - Origin/SSO redirect pinning BEFORE injecting any vaulted password.
 *  - Immediate stop (never bypass!) if a CAPTCHA / anti-bot challenge is detected, routing to HITL login.
 *  - Zero secret return / zero secret logging.
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeDomain } from '../security/sealed-site-vault.js';

const defaultExecFile = promisify(nodeExecFile);
const DEFAULT_CDP_URL = '';

/** Resolve a command name via PATH (or validate an explicit executable path). */
export function resolveExecutablePath(command, { env = process.env } = {}) {
  const raw = String(command ?? '').trim();
  if (!raw) return null;
  const isExplicitPath = raw.includes('/') || raw.includes('\\');
  const candidates = isExplicitPath
    ? [raw]
    : String(env?.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, raw));
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Not executable; keep searching.
    }
  }
  return null;
}

const CAPTCHA_PATTERN_RE = /smartcaptcha|recaptcha|hcaptcha|turnstile|verify you are human|я не робот|проверка безопасности/i;
const LOGIN_ERROR_RE = /invalid password|wrong password|incorrect password|неверный пароль|неправильный пароль|invalid credentials|authentication failed|ошибка входа|неверный логин/i;
const ANALYTICS_COOKIE_RE = /^(?:__cf_bm|cf_clearance|_ga|_gid|_gat|_ym_|_dd_|_fbp|_tt_|ym_|metrika|csrf|xsrf|consent|cookie_?consent|theme|locale|lang|tz|timezone|viewport|anon)/i;
const AUTH_COOKIE_NAME_RE = /(?:sess|auth|token|sid|jwt|user|login|identity|keycloak|sso|refresh|access|id_token)/i;
const LOGIN_PATH_RE = /\/(?:login|signin|sign-in|auth|sso|oauth)(?:\/|$)/i;
const SAFE_SELECTOR_RE = /^[a-zA-Z0-9\s._#[\]="'*:(),\-^$|~+]{1,200}$/;

function isLoopbackDomain(domain) {
  return domain === '127.0.0.1' || domain === 'localhost';
}

function normalizeSsoAllowlist(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [domain, hosts] of Object.entries(raw)) {
    const target = normalizeDomain(domain);
    if (!target) continue;
    const list = Array.isArray(hosts) ? hosts : [hosts];
    out[target] = [...new Set(list.map(h => normalizeDomain(h)).filter(Boolean))];
  }
  return out;
}

function canonicalCdpHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return ['127.0.0.1', 'localhost', '::1'].includes(h) ? 'loopback' : h;
}

function isRealAuthCookie(cookie) {
  if (!cookie || !cookie.name) return false;
  if (ANALYTICS_COOKIE_RE.test(cookie.name)) return false;
  return AUTH_COOKIE_NAME_RE.test(cookie.name);
}

function sanitizeSelector(selector, fallback) {
  const s = String(selector ?? '').trim();
  if (!s || !SAFE_SELECTOR_RE.test(s)) return fallback;
  return s;
}

function cookieMatchesDomain(cookieDomain, targetDomain) {
  const c = normalizeDomain(cookieDomain);
  const t = normalizeDomain(targetDomain);
  if (!c || !t) return false;
  if (c === t) return true;
  if (t.endsWith(`.${c}`)) return true;
  return false;
}

class MinimalCdpSession {
  constructor(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 15_000 } = {}) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
    this._ws = null;
    this._nextId = 1;
    this._pending = new Map();
  }

  async connect() {
    if (typeof this.WebSocketImpl !== 'function') {
      throw new Error('Global WebSocket implementation is unavailable in this Node runtime');
    }
    await new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this._ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP WebSocket connection timed out'));
      }, this.timeoutMs);

      const onOpen = () => {
        clearTimeout(timer);
        resolve();
      };
      const onError = (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error('CDP WebSocket error'));
      };
      const onMessage = (evt) => {
        try {
          const msg = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
          if (msg.id && this._pending.has(msg.id)) {
            const p = this._pending.get(msg.id);
            this._pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP command error'));
            else p.resolve(msg.result ?? {});
          }
        } catch {
          // ignore malformed event frames
        }
      };
      const onClose = () => {
        for (const [id, p] of this._pending.entries()) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP WebSocket closed'));
          this._pending.delete(id);
        }
      };

      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen, { once: true });
        ws.addEventListener('error', onError, { once: true });
        ws.addEventListener('message', onMessage);
        ws.addEventListener('close', onClose, { once: true });
      } else {
        ws.on?.('open', onOpen);
        ws.on?.('error', onError);
        ws.on?.('message', (data) => onMessage({ data }));
        ws.on?.('close', onClose);
      }
    });
  }

  send(method, params = {}) {
    if (!this._ws) return Promise.reject(new Error('CDP session not connected'));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, this.timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    if (!this._ws) return;
    try { this._ws.close(); } catch {}
    this._ws = null;
  }
}

export class BrowserAuthManager {
  /**
   * @param {object} [options]
   * @param {import('../security/sealed-site-vault.js').SealedSiteVault} [options.sealedVault]
   * @param {import('../security/redactor.js').RedactionEngine | null} [options.redactor]
   * @param {string} [options.cdpUrl]
   * @param {typeof globalThis.fetch} [options.fetchImpl]
   * @param {typeof globalThis.WebSocket} [options.WebSocketImpl]
   * @param {Function} [options.execFileImpl]
   * @param {object | null} [options.cdpDriver] - Optional test override driver
   * @param {string} [options.agentChromeBin] - explicit binary name/path; empty disables HITL launch
   * @param {Record<string, string[]>} [options.ssoAllowlist] - optional domain -> SSO host allowlist
   * @param {NodeJS.ProcessEnv} [options.env]
   */
  constructor({
    sealedVault = null,
    redactor = null,
    cdpUrl = DEFAULT_CDP_URL,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    execFileImpl = defaultExecFile,
    cdpDriver = null,
    agentChromeBin = '',
    ssoAllowlist = {},
    env = process.env,
    verifySessionFn = null,
  } = {}) {
    this.sealedVault = sealedVault;
    this.redactor = redactor;
    this.cdpUrl = String(cdpUrl ?? DEFAULT_CDP_URL).trim().replace(/\/+$/, '');
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.WebSocketImpl = WebSocketImpl || globalThis.WebSocket;
    this.execFileImpl = execFileImpl;
    this.cdpDriver = cdpDriver;
    this.agentChromeBin = String(agentChromeBin ?? '').trim();
    this.ssoAllowlist = normalizeSsoAllowlist(ssoAllowlist);
    this.env = env;
    this.verifySessionFn = verifySessionFn;
  }

  /** Apply updated browser automation integration settings at runtime. */
  configure({ cdpUrl, agentChromeBin, ssoAllowlist, env } = {}) {
    if (cdpUrl !== undefined) this.cdpUrl = String(cdpUrl ?? DEFAULT_CDP_URL).trim().replace(/\/+$/, '');
    if (agentChromeBin !== undefined) this.agentChromeBin = String(agentChromeBin ?? '').trim();
    if (ssoAllowlist !== undefined) this.ssoAllowlist = normalizeSsoAllowlist(ssoAllowlist);
    if (env !== undefined) this.env = env;
  }

  _getAllowedHostsForDomain(targetDomain) {
    const target = normalizeDomain(targetDomain);
    if (!target) return [];
    return [target, ...(this.ssoAllowlist[target] ?? [])];
  }

  _isAllowedOriginForDomain(urlObjOrHost, targetDomain) {
    const target = normalizeDomain(targetDomain);
    if (!target) return false;
    const allowedHosts = this._getAllowedHostsForDomain(target);
    if (urlObjOrHost && typeof urlObjOrHost === 'object' && 'hostname' in urlObjOrHost) {
      const host = normalizeDomain(urlObjOrHost.hostname);
      if (!allowedHosts.includes(host)) return false;
      const isLocal = isLoopbackDomain(target) && isLoopbackDomain(host);
      if (isLocal) {
        return urlObjOrHost.protocol === 'http:' || urlObjOrHost.protocol === 'https:';
      }
      if (urlObjOrHost.protocol !== 'https:') return false;
      const port = urlObjOrHost.port || '443';
      return port === '443';
    }
    const host = normalizeDomain(urlObjOrHost);
    return allowedHosts.includes(host);
  }

  _scrubError(err) {
    const msg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
    return this.redactor ? this.redactor.scrubString(msg) : msg;
  }

  _validateLoginUrl(rawUrl, domain) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, error: `Invalid loginUrl: ${rawUrl}` };
    }
    if (!this._isAllowedOriginForDomain(parsed, domain)) {
      return { ok: false, error: `Refused untrusted login origin "${parsed.origin}" for domain "${domain}"` };
    }
    return { ok: true, url: parsed.toString(), parsed };
  }

  _validateCdpWebSocketUrl(wsUrl) {
    if (!this.cdpUrl) throw new Error('cdp_not_configured: set Integrations -> Browser Automation -> CDP endpoint URL in Dots Settings');
    let base;
    let target;
    try {
      base = new URL(this.cdpUrl);
      target = new URL(String(wsUrl));
    } catch {
      throw new Error('Invalid CDP WebSocket URL returned by browser endpoint');
    }
    if (target.protocol !== 'ws:' && target.protocol !== 'wss:') {
      throw new Error(`Refused non-WebSocket CDP target protocol "${target.protocol}"`);
    }
    if (canonicalCdpHost(target.hostname) !== canonicalCdpHost(base.hostname)
      || String(target.port || '') !== String(base.port || '')) {
      throw new Error(`Refused CDP WebSocket target on unexpected origin "${target.host}" (expected ${base.host})`);
    }
    return target.toString();
  }

  async _withOwnedTab(fn) {
    if (this.cdpDriver && typeof this.cdpDriver.withOwnedTab === 'function') {
      return this.cdpDriver.withOwnedTab(fn);
    }
    if (!this.cdpUrl) {
      throw new Error('cdp_not_configured: set Integrations -> Browser Automation -> CDP endpoint URL in Dots Settings');
    }

    let target = null;
    let createRes = await this.fetchImpl(`${this.cdpUrl}/json/new?about:blank`, { method: 'PUT' });
    if (createRes.status === 405 || createRes.status === 404) {
      createRes = await this.fetchImpl(`${this.cdpUrl}/json/new`, { method: 'GET' });
    }
    if (!createRes.ok) {
      throw new Error(`Failed to open isolated browser tab (HTTP ${createRes.status})`);
    }
    target = await createRes.json();
    const targetId = target?.id;
    const rawWsUrl = target?.webSocketDebuggerUrl;
    if (!targetId || !rawWsUrl) {
      throw new Error('Browser CDP endpoint returned target without id/webSocketDebuggerUrl');
    }
    const wsUrl = this._validateCdpWebSocketUrl(rawWsUrl);

    const session = new MinimalCdpSession(wsUrl, { WebSocketImpl: this.WebSocketImpl });
    try {
      await session.connect();
      await session.send('Page.enable');
      await session.send('Network.enable');
      return await fn(session);
    } finally {
      session.close();
      try {
        await this.fetchImpl(`${this.cdpUrl}/json/close/${encodeURIComponent(targetId)}`, { method: 'GET' });
      } catch {
        // best-effort tab cleanup
      }
    }
  }

  async _evaluate(session, expression, { contextId = undefined } = {}) {
    const res = await session.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(contextId !== undefined ? { contextId } : {}),
    });
    if (res?.exceptionDetails) {
      throw new Error('CDP evaluation failed: ' + String(res.exceptionDetails.text ?? 'exception'));
    }
    return res?.result?.value;
  }

  async _getMainFrame(session) {
    try {
      const tree = await session.send('Page.getFrameTree');
      const frame = tree?.frameTree?.frame;
      if (frame?.id && frame?.url) return { id: frame.id, url: String(frame.url) };
    } catch {
      // Older/partial CDP implementations: fall through to Runtime.evaluate frame URL check.
    }
    const href = await this._evaluate(session, 'String(location.href)');
    return href ? { id: null, url: String(href) } : null;
  }

  _assertFrameOriginAllowed(frameUrl, allowedOrigins, normDomain) {
    let parsed;
    try {
      parsed = new URL(String(frameUrl));
    } catch {
      return { ok: false, reason: 'invalid_frame_url' };
    }
    if (!allowedOrigins.includes(parsed.origin)) {
      return { ok: false, reason: `origin_mismatch:${parsed.origin}` };
    }
    const isLocal = isLoopbackDomain(normDomain) && isLoopbackDomain(parsed.hostname);
    if (!isLocal) {
      if (parsed.protocol !== 'https:') return { ok: false, reason: 'insecure_frame_protocol' };
      if ((parsed.port || '443') !== '443') return { ok: false, reason: 'nonstandard_frame_port' };
    }
    return { ok: true };
  }

  /**
   * Attempt automatic host-side form login using AES-256-GCM sealed credentials.
   * Rejects untrusted cross-origin redirects and stops immediately on CAPTCHA/2FA.
   */
  async autoLoginWithSealedSecret({
    domain,
    loginUrl = '',
    usernameSelector = '',
    passwordSelector = '',
    submitSelector = '',
    settleMs = 2000,
    _trustedSelectors = false,
  } = {}) {
    const normDomain = normalizeDomain(domain);
    if (!normDomain) {
      return { ok: false, code: 'INVALID_DOMAIN', error: 'Missing domain' };
    }
    if (!this.sealedVault) {
      return { ok: false, code: 'VAULT_UNAVAILABLE', domain: normDomain };
    }

    const creds = this.sealedVault.resolveDecryptedForHostOnly(normDomain);
    if (!creds || !creds.password) {
      return { ok: false, code: 'NO_SAVED_SECRET', domain: normDomain };
    }

    // Always anchor to the vault's stored loginUrl (or default https://<domain>);
    // reject caller-supplied loginUrl pointing outside the pinned origin.
    const siteLoginUrl = creds.loginUrl || `https://${normDomain}`;
    if (loginUrl) {
      const callerCheck = this._validateLoginUrl(loginUrl, normDomain);
      if (!callerCheck.ok) {
        this.sealedVault.recordSessionStatus(normDomain, {
          authenticated: false,
          method: 'form_fill_blocked',
          error: callerCheck.error,
        });
        return { ok: false, code: 'UNTRUSTED_LOGIN_URL', domain: normDomain, error: callerCheck.error };
      }
    }
    const urlCheck = this._validateLoginUrl(siteLoginUrl, normDomain);
    if (!urlCheck.ok) {
      this.sealedVault.recordSessionStatus(normDomain, {
        authenticated: false,
        method: 'form_fill_blocked',
        error: urlCheck.error,
      });
      return { ok: false, code: 'UNTRUSTED_LOGIN_URL', domain: normDomain, error: urlCheck.error };
    }

    const expectedOrigin = urlCheck.parsed.origin;
    const extraSsoOrigins = Array.isArray(creds.allowedSsoOrigins)
      ? creds.allowedSsoOrigins.map(o => { try { return new URL(o).origin; } catch { return ''; } }).filter(Boolean)
      : [];
    const allowedOrigins = [...new Set([
      expectedOrigin,
      `https://${normDomain}`,
      ...(this.ssoAllowlist[normDomain] ?? []).map(h => `https://${h}`),
      ...extraSsoOrigins,
    ])];

    const defaultUserSel = 'input[type="email"], input[name*="email" i], input[name*="user" i], input[name*="login" i], input[type="text"]';
    const defaultPassSel = 'input[type="password"]';
    const defaultSubSel = 'button[type="submit"], input[type="submit"], button[data-testid*="submit" i]';
    // H2: Ignore external caller selector overrides unless _trustedSelectors === true
    const safeUserSel = _trustedSelectors ? sanitizeSelector(usernameSelector, defaultUserSel) : defaultUserSel;
    const safePassSel = _trustedSelectors ? sanitizeSelector(passwordSelector, defaultPassSel) : defaultPassSel;
    const safeSubSel = _trustedSelectors ? sanitizeSelector(submitSelector, defaultSubSel) : defaultSubSel;

    try {
      const result = await this._withOwnedTab(async (session) => {
        await session.send('Page.navigate', { url: urlCheck.url });

        // Wait briefly for load
        for (let i = 0; i < 15; i++) {
          const ready = await this._evaluate(session, 'document.readyState');
          if (ready === 'complete' || ready === 'interactive') break;
          await new Promise(r => setTimeout(r, 250));
        }

        // Host-side origin verification from CDP frame tree BEFORE injecting any credential:
        // protects against redirects/open-redirects and page-world JS spoofing of location/URL.
        const mainFrame = await this._getMainFrame(session);
        if (!mainFrame) {
          return { ok: false, code: 'UNTRUSTED_REDIRECT', domain: normDomain, error: 'Unable to verify browser frame URL' };
        }
        const hostOriginCheck = this._assertFrameOriginAllowed(mainFrame.url, allowedOrigins, normDomain);
        if (!hostOriginCheck.ok) {
          return {
            ok: false,
            code: 'UNTRUSTED_REDIRECT',
            domain: normDomain,
            error: `Refused credential fill on untrusted frame origin (${hostOriginCheck.reason})`,
          };
        }

        // H2 ATOMIC single Runtime.evaluate in an isolated world: exact origin check + CAPTCHA check
        // + visible password input + <form action> origin check + fill + submit.
        let isolatedContextId;
        if (mainFrame.id && typeof session.send === 'function') {
          try {
            const world = await session.send('Page.createIsolatedWorld', {
              frameId: mainFrame.id,
              worldName: 'dsh-vault-fill',
              grantUniveralAccess: false,
            });
            if (Number.isInteger(world?.executionContextId)) isolatedContextId = world.executionContextId;
          } catch {
            // Fall back to host-side frame verification + main-world checks.
          }
        }
        const atomicExpr = `(() => {
          const expectedOrigin = ${JSON.stringify(expectedOrigin)};
          const allowedOrigins = ${JSON.stringify(allowedOrigins)};
          let loc;
          try { loc = new URL(String(document.URL || location.href)); } catch { return { ok: false, filled: false, code: 'UNTRUSTED_REDIRECT', reason: 'invalid_location' }; }
          if (loc.origin !== expectedOrigin && !allowedOrigins.includes(loc.origin)) {
            return { ok: false, filled: false, code: 'UNTRUSTED_REDIRECT', reason: 'origin_mismatch:' + loc.origin };
          }

          const snippet = (document.body?.innerText || '').slice(0, 4000) + ' ' + (document.documentElement?.innerHTML || '').slice(0, 2000);
          if (/smartcaptcha|recaptcha|hcaptcha|turnstile|verify you are human|я не робот|проверка безопасности/i.test(snippet)) {
            return { ok: false, filled: false, code: 'CAPTCHA_REQUIRED', reason: 'captcha_detected' };
          }

          const isVisible = (el) => {
            if (!el) return false;
            if (el.hidden) return false;
            const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
            if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
            return true;
          };

          const userCandidates = [...document.querySelectorAll(${JSON.stringify(safeUserSel)})];
          const passCandidates = [...document.querySelectorAll(${JSON.stringify(safePassSel)})];
          const userEl = userCandidates.find(isVisible) || userCandidates[0] || null;
          const passEl = passCandidates.find(isVisible) || null;
          if (!passEl) return { ok: false, filled: false, code: 'LOGIN_FORM_NOT_FOUND', reason: 'password_input_not_found' };

          const form = passEl.form || passEl.closest?.('form') || null;
          if (form) {
            const rawAction = form.getAttribute('action') || String(document.URL || location.href);
            let actionUrl;
            try { actionUrl = new URL(rawAction, String(document.URL || location.href)); } catch { return { ok: false, filled: false, code: 'UNTRUSTED_FORM_ACTION', reason: 'form_action_origin_mismatch' }; }
            if (!allowedOrigins.includes(actionUrl.origin)) {
              return { ok: false, filled: false, code: 'UNTRUSTED_FORM_ACTION', reason: 'form_action_origin_mismatch' };
            }
          }

          const setVal = (el, val) => {
            if (!el) return false;
            const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          };

          if (userEl && ${JSON.stringify(Boolean(creds.username))}) setVal(userEl, ${JSON.stringify(creds.username)});
          setVal(passEl, ${JSON.stringify(creds.password)});
          const subScope = form || document;
          const subEl = subScope.querySelector(${JSON.stringify(safeSubSel)});
          if (subEl) {
            subEl.click();
          } else if (form) {
            if (typeof form.requestSubmit === 'function') form.requestSubmit();
            else form.submit();
          } else {
            passEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          }
          return { ok: true, filled: true, origin: loc.origin };
        })()`;

        const atomicRes = await this._evaluate(session, atomicExpr, isolatedContextId !== undefined ? { contextId: isolatedContextId } : {});
        if (!atomicRes?.filled) {
          const code = atomicRes?.code || 'LOGIN_FORM_NOT_FOUND';
          if (code === 'CAPTCHA_REQUIRED') {
            return {
              ok: false,
              code: 'CAPTCHA_REQUIRED',
              domain: normDomain,
              loginUrl: urlCheck.url,
              error: 'CAPTCHA or anti-bot verification detected; complete login directly via HITL browser.',
              visualSpec: this.buildAuthPromptVisualSpec({
                domain: normDomain,
                loginUrl: urlCheck.url,
              reason: 'A security challenge (CAPTCHA/SSO) was detected. Complete sign-in manually in the browser window.',
              }),
            };
          }
          return {
            ok: false,
            code,
            domain: normDomain,
            error: atomicRes?.reason || 'Could not locate or verify login form',
          };
        }

        // Wait for post-login navigation/network settle
        const steps = Math.max(1, Math.min(12, Math.ceil(settleMs / 250)));
        for (let i = 0; i < steps; i++) {
          await new Promise(r => setTimeout(r, 250));
        }

        const postInfo = await this._evaluate(session, `({
          href: String(location.href || ''),
          text: (document.body?.innerText || '').slice(0, 3000),
          hasPasswordInput: Boolean(document.querySelector('input[type="password"]')),
        })`) ?? {};
        const postText = String(postInfo.text ?? '');
        const postHref = String(postInfo.href ?? '');
        let postPath = '';
        try { postPath = new URL(postHref).pathname; } catch {}

        if (CAPTCHA_PATTERN_RE.test(postText)) {
          return {
            ok: false,
            code: 'CAPTCHA_REQUIRED',
            domain: normDomain,
            loginUrl: urlCheck.url,
            error: 'Post-submit verification challenge detected; please complete in HITL browser.',
            visualSpec: this.buildAuthPromptVisualSpec({
              domain: normDomain,
              loginUrl: urlCheck.url,
              reason: 'Confirmation (CAPTCHA/2FA) is required in the visible browser window.',
            }),
          };
        }

        const cookieRes = await session.send('Network.getCookies', {
          urls: [urlCheck.url, `https://${normDomain}`],
        });
        const nowSec = Math.floor(Date.now() / 1000);
        const authCookies = (cookieRes?.cookies ?? []).filter(c =>
          cookieMatchesDomain(c.domain, normDomain)
          && (!c.expires || c.expires <= 0 || c.expires > nowSec)
          && isRealAuthCookie(c),
        );

        const hasErrorBanner = LOGIN_ERROR_RE.test(postText);
        if (hasErrorBanner) {
          return {
            ok: false,
            code: 'INVALID_CREDENTIALS',
            domain: normDomain,
            cookieCount: authCookies.length,
            error: 'Login page displayed an invalid credentials error',
          };
        }

        const stillOnLogin = LOGIN_PATH_RE.test(postPath) && Boolean(postInfo.hasPasswordInput);
        if (stillOnLogin) {
          return {
            ok: false,
            code: 'STILL_ON_LOGIN_PAGE',
            domain: normDomain,
            cookieCount: authCookies.length,
            error: 'Still on login page with active password input after submit',
          };
        }

        return {
          ok: authCookies.length > 0,
          code: authCookies.length > 0 ? 'AUTHENTICATED' : 'SESSION_COOKIE_MISSING',
          domain: normDomain,
          cookieCount: authCookies.length,
        };
      });

      this.sealedVault.recordSessionStatus(normDomain, {
        authenticated: Boolean(result.ok),
        method: result.ok ? 'form_fill' : (result.code?.toLowerCase() ?? 'form_fill_failed'),
        cookieCount: result.cookieCount ?? 0,
        error: result.ok ? null : (result.error ?? result.code),
      });

      return result;
    } catch (err) {
      const safeMsg = this._scrubError(err);
      this.sealedVault.recordSessionStatus(normDomain, {
        authenticated: false,
        method: 'form_fill_error',
        error: safeMsg,
      });
      return { ok: false, code: 'CDP_ERROR', domain: normDomain, error: safeMsg };
    }
  }

  /**
   * Launch visible GUI `browser CLI login <url>` for HITL SSO/2FA/CAPTCHA completion.
   */
  async launchHitlLogin({ domain, loginUrl = '' } = {}) {
    const normDomain = normalizeDomain(domain);
    const effectiveUrl = loginUrl || `https://${normDomain}`;
    const urlCheck = this._validateLoginUrl(effectiveUrl, normDomain);
    if (!urlCheck.ok) {
      return { launched: false, code: 'UNTRUSTED_LOGIN_URL', domain: normDomain, error: urlCheck.error };
    }

    const bin = this.agentChromeBin;
    if (!bin) {
      return {
        launched: false,
        code: 'AGENT_CHROME_NOT_CONFIGURED',
        domain: normDomain,
        loginUrl: urlCheck.url,
        error: 'Browser automation binary is not configured. Set Integrations -> Browser Automation -> browser CLI binary in Dots Settings.',
      };
    }
    const resolvedBin = this.execFileImpl === defaultExecFile ? resolveExecutablePath(bin, { env: this.env }) : bin;
    if (this.execFileImpl === defaultExecFile && !resolvedBin) {
      return {
        launched: false,
        code: 'AGENT_CHROME_NOT_FOUND',
        domain: normDomain,
        loginUrl: urlCheck.url,
        error: `Browser automation binary "${bin}" was not found. Set Integrations -> Browser Automation -> browser CLI binary in Dots Settings or install it.`,
      };
    }

    try {
      // Launch detached / non-blocking so HTTP request returns immediately
      const p = this.execFileImpl(resolvedBin || bin, ['login', urlCheck.url], { timeout: 300_000 });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (err) {
      return {
        launched: false,
        code: 'LAUNCH_FAILED',
        domain: normDomain,
        loginUrl: urlCheck.url,
        error: this._scrubError(err),
      };
    }

    this.sealedVault?.recordSessionStatus(normDomain, {
      authenticated: false,
      method: 'hitl_pending',
      cookieCount: 0,
      error: null,
    });

    return { launched: true, domain: normDomain, loginUrl: urlCheck.url };
  }

  /**
   * Inspect non-expired cookies for `domain` in `browser CLI` after HITL login.
   */
  async syncHitlSession({ domain, urls = [], verifySessionFn = this.verifySessionFn } = {}) {
    const normDomain = normalizeDomain(domain);
    if (!normDomain) {
      return { authenticated: false, cookieCount: 0, domain: '', error: 'Missing domain' };
    }
    const targetUrls = [...new Set([`https://${normDomain}`, ...urls.filter(Boolean)])];
    try {
      const cookies = await this._withOwnedTab(async (session) => {
        const res = await session.send('Network.getCookies', { urls: targetUrls });
        const nowSec = Math.floor(Date.now() / 1000);
        return (res?.cookies ?? []).filter(c =>
          cookieMatchesDomain(c.domain, normDomain)
          && (!c.expires || c.expires <= 0 || c.expires > nowSec)
          && isRealAuthCookie(c),
        );
      });
      let authenticated = cookies.length > 0;
      let verifyError = null;
      if (authenticated && typeof verifySessionFn === 'function') {
        try {
          const check = await verifySessionFn({ domain: normDomain, cookieCount: cookies.length });
          authenticated = Boolean(check === true || check?.ok === true || check?.authenticated === true);
          if (!authenticated) verifyError = check?.error || 'session_verifier_rejected';
        } catch (err) {
          authenticated = false;
          verifyError = this._scrubError(err);
        }
      }
      this.sealedVault?.recordSessionStatus(normDomain, {
        authenticated,
        method: authenticated ? 'hitl_browser' : (verifyError ? 'hitl_verify_failed' : 'hitl_missing_cookies'),
        cookieCount: cookies.length,
        error: verifyError,
      });
      return { authenticated, cookieCount: cookies.length, domain: normDomain, ...(verifyError ? { error: verifyError } : {}) };
    } catch (err) {
      const safeMsg = this._scrubError(err);
      return { authenticated: false, cookieCount: 0, domain: normDomain, error: safeMsg };
    }
  }

  /**
   * Clear browser cookies for `domain` (and parent `.domain`) and optionally delete the sealed secret.
   * Honestly reports `ok: false` when CDP is offline or cookies cannot be cleared (unless `vaultOnly: true`).
   */
  async clearSiteSessionAndSecret({ domain, keepSecret = false, vaultOnly = false } = {}) {
    const normDomain = normalizeDomain(domain);
    if (!normDomain) {
      return {
        ok: false,
        domain: '',
        vaultCleared: false,
        browserCookiesCleared: false,
        cookiesCleared: false,
        clearedCookies: 0,
        deletedSecret: false,
        error: 'Missing domain',
      };
    }

    const MULTI_TENANT_SUFFIXES = new Set([
      'github.io', 'gitlab.io', 'herokuapp.com', 'appspot.com', 'vercel.app', 'netlify.app',
      'cloudfront.net', 'pages.dev', 'workers.dev', 'fly.dev', 'onrender.com', 'azurewebsites.net',
      'co.uk', 'org.uk', 'ac.uk', 'com.au', 'co.jp', 'com.br', 'co.in',
    ]);
    const parts = normDomain.split('.');
    const isIpOrLocal = /^\d+\.\d+\.\d+\.\d+$/.test(normDomain) || normDomain.includes(':') || normDomain === 'localhost';
    const candidateParent = parts.length >= 3 ? parts.slice(1).join('.') : normDomain;
    const parentDomain = !isIpOrLocal && !MULTI_TENANT_SUFFIXES.has(candidateParent) ? candidateParent : normDomain;
    const matchDomains = [...new Set([normDomain, parentDomain])];
    let clearedCookies = 0;
    let cookiesCleared = false;
    let cdpError = null;

    if (!vaultOnly) {
      try {
        clearedCookies = await this._withOwnedTab(async (session) => {
          const urls = [`https://${normDomain}`, `https://${parentDomain}`];
          const res = await session.send('Network.getCookies', { urls });
          let deleted = 0;
          for (const c of (res?.cookies ?? [])) {
            const matches = matchDomains.some(d => cookieMatchesDomain(c.domain, d));
            if (!matches) continue;
            await session.send('Network.deleteCookies', {
              name: c.name,
              domain: c.domain,
              path: c.path || '/',
            });
            deleted += 1;
          }
          return deleted;
        });
        cookiesCleared = true;
      } catch (err) {
        const msg = this._scrubError(err);
        cdpError = /ECONNREFUSED|fetch failed|Failed to open isolated browser tab/i.test(msg)
          ? 'cdp_unreachable_cookies_not_cleared'
          : msg;
      }
    }

    let deletedSecret = false;
    let vaultCleared = true;
    let vaultError = null;
    if (this.sealedVault) {
      try {
        if (keepSecret) {
          this.sealedVault.recordSessionStatus(normDomain, {
            authenticated: false,
            method: 'cleared',
            cookieCount: 0,
            error: cdpError,
          });
        } else {
          deletedSecret = this.sealedVault.deleteSite(normDomain);
        }
      } catch (err) {
        vaultCleared = false;
        vaultError = this._scrubError(err);
      }
    }

    const ok = vaultCleared && (vaultOnly || cookiesCleared);
    return {
      ok,
      domain: normDomain,
      vaultCleared,
      browserCookiesCleared: cookiesCleared,
      cookiesCleared,
      clearedCookies,
      deletedSecret,
      error: vaultError || (ok ? null : (cdpError || 'cdp_unreachable_cookies_not_cleared')),
    };
  }

  /**
   * Build structured `dsh-visual` auth prompt spec for inline chat rendering.
   */
  buildAuthPromptVisualSpec({ domain, label = '', loginUrl = '', reason = '' } = {}) {
    const normDomain = normalizeDomain(domain);
    const displayLabel = String(label || normDomain || 'Site Auth').trim();
    const effectiveLoginUrl = loginUrl || `https://${normDomain}`;
    return {
      title: label || `Sign in: ${normDomain}`,
      subtitle: reason || 'Choose a sign-in method — the password is stored locally in an encrypted vault (never shown to the AI), or sign in once in the browser window.',
      blocks: [
        {
          type: 'auth_prompt',
          domain: normDomain,
          label: displayLabel,
          loginUrl: effectiveLoginUrl,
          modes: ['secret_vault', 'hitl_browser'],
        },
      ],
    };
  }
}

/**
 * CDP Browser Authentication Manager (`BrowserAuthManager`).
 *
 * Talks to an owner-opened Chrome pipe or configured browser endpoint (`browser.cdpUrl`);
 * disabled by default (no endpoint contacted, no binary launched).
 *  - Temporary visits and credential operations close only their own targets.
 *  - Dedicated manual login keeps a visible target until sync, cancellation or expiry.
 *  - HTTPS enforcement for remote hosts (`http://127.0.0.1` / `http://localhost` allowed ONLY for loopback E2E).
 *  - Origin/SSO redirect pinning BEFORE injecting any vaulted password.
 *  - Immediate stop (never bypass!) if a CAPTCHA / anti-bot challenge is detected, routing to HITL login.
 *  - Zero secret return / zero secret logging.
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { hasSensitiveUrlData, validSiteUrl, visitSite } from './site-driver.js';
import { BrowserProfile } from '../trust/browser-profile.js';
import { ManagedChrome } from './managed-chrome.js';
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

const CAPTCHA_PATTERN_RE = /captcha|turnstile|verify you are human|я не робот|проверка безопасности|одноразовый код|verification code|two.factor|2fa|код подтверждения/i;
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

function activeCookies(cookies, domain, nowDate = new Date()) {
  const now = (nowDate instanceof Date ? nowDate.getTime() : Number(nowDate)) / 1000;
  return cookies.filter(c => cookieMatchesDomain(c.domain, domain)
    && (!c.expires || c.expires <= 0 || c.expires > now) && isRealAuthCookie(c) && c.value);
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
          if (!msg.id && msg.method) this.onEvent?.(msg);
          if (msg.id && this._pending.has(msg.id)) {
            const p = this._pending.get(msg.id);
            this._pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error || p.sessionId !== msg.sessionId) p.reject(new Error('CDP command failed'));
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

  send(method, params = {}, sessionId) {
    if (!this._ws) return Promise.reject(new Error('CDP session not connected'));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, this.timeoutMs);
      this._pending.set(id, { resolve, reject, timer, sessionId });
      try {
        this._ws.send(JSON.stringify({ id, method, params, sessionId }));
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
    managedChrome = new ManagedChrome(),
    idleMs = 90_000,
    clock = () => new Date(),
  } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => new Date();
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
    this.managed = managedChrome;
    this.profile = new BrowserProfile(sealedVault);
    this.idleMs = idleMs;
    this._users = 0;
    this._forgetting = false;
    this._visits = new Map();
    this._logins = new Map();
  }

  // Pipe IDs change on each launch. Persistent grants bind to a signed,
  // vault-owned profile and a session fingerprint, never to a user path.
  get activeEndpoint() { return this.managed.current ? this.managed.endpoint : this.cdpUrl; }
  get activeProfile() { return this.managed.endpoint ? this.managed.current.profile?.id : null; }
  get bindingEndpoint() { return this.activeProfile ? 'profile:' + this.activeProfile : this.activeEndpoint; }

  managedStatus() {
    const status = { available: !this.cdpUrl && this.managed.available(), running: Boolean(this.managed.endpoint) };
    if (this.profile.supported) {
      status.canPersist = !this.cdpUrl;
      status.background = Boolean(this.managed.current?.background);
      if (this.managed.budget) status.resources = this.managed.budget.status();
      status.idleSeconds = Math.ceil(this.idleMs / 1000);
      try { status.persistent = Boolean(this.profile.read()); }
      catch { status.profileUnavailable = true; }
    }
    return status;
  }

  _idle() {
    clearTimeout(this._idleTimer);
    if (!this.activeProfile || this._users || this._logins.size || this._visits.size) return;
    const proc = this.managed.current;
    this.managed.budget?.stop(proc);
    const ms = proc.background || proc.automatic ? this.idleMs : 600_000;
    this._idleTimer = setTimeout(() => {
      if (this.managed.current === proc && !this._users && !this._logins.size && !this._visits.size) {
        void this.managed.stop(proc);
      }
    }, ms);
    this._idleTimer.unref();
  }

  async useProfile(id, fn, signal, onStopped, route) {
    if (!id || this.cdpUrl || this._forgetting || this.profile.read()?.id !== id) throw new Error('Profile changed');
    this._users++;
    clearTimeout(this._idleTimer);
    try {
      signal?.throwIfAborted();
      const matches = proc => !route || !proc?.background ||
        (proc.pin?.host === route.host && route.addresses.some(r => r.address === proc.pin.address));
      if (this.managed.endpoint && !matches(this.managed.current)) {
        // Never retarget a browser serving another request, or restart an owner's window.
        if (this._users !== 1 || this._visits.size || this._logins.size || !await this.closeManagedChrome()) throw new Error('Browser busy');
        signal?.throwIfAborted();
      }
      if (!this.managed.endpoint) {
        const first = route?.addresses.find(r => r.family === 4) || route?.addresses[0];
        const pin = route ? { host: route.host, address: first?.address } : undefined;
        this._opening ??= this.openManagedChrome(onStopped, { automatic: true, background: true, id, pin })
          .finally(() => { this._opening = null; });
        if (!await this._opening) throw new Error('Profile unavailable');
      }
      signal?.throwIfAborted();
      if (id !== this.activeProfile || this._forgetting || !matches(this.managed.current)) throw new Error('Profile changed');
      this.managed.monitor?.();
      return await fn();
    } finally {
      this._users--;
      this._idle();
    }
  }

  // Existing sessions stay headless. Upgrade only for an explicitly permitted
  // credential submission, and never close another operation's browser.
  async visibleForRenewal(id, signal, onStopped) {
    signal.throwIfAborted();
    if (this.activeProfile !== id || this._forgetting || this.cdpUrl) return false;
    if (!this.managed.current.background) return true;
    if (this._users !== 1 || this._visits.size || this._logins.size) return false;
    if (!await this.closeManagedChrome()) return false;
    signal.throwIfAborted();
    return this.openManagedChrome(onStopped, { automatic: true, id });
  }

  async forgetProfile() {
    const profile = this.profile.read();
    if (!profile || this._forgetting) return false;
    this._forgetting = true;
    try {
      if (this.managed.current && !await this.closeManagedChrome()) return false;
      for (const site of this.sealedVault.listSites()) {
        if (site.sessionStatus?.method?.startsWith('persistent_') ||
            this.sealedVault.siteAccess(site.domain).some(g => g.profile === profile.id)) {
          this.sealedVault.recordSessionStatus(site.domain, { authenticated: false, method: 'profile_removed' });
        }
      }
      await this.profile.remove(profile.id);
      return true;
    } finally { this._forgetting = false; }
  }

  expireTemporarySessions() {
    if (this.managed.endpoint) return;
    for (const site of this.sealedVault?.listSites?.() ?? []) {
      if (['temporary_manual', 'temporary_form', 'temporary_pending'].includes(site.sessionStatus?.method)) {
        this.sealedVault.recordSessionStatus(site.domain, { authenticated: false, method: 'temporary_closed' });
      }
    }
  }

  async openManagedChrome(onStopped, { automatic = false, background = false, id, pin } = {}) {
    if (this.cdpUrl || this.managed.current || this._forgetting || this.mayStart?.() === false) return false;
    let profile;
    try { profile = this.profile.read(); } catch { return false; }
    if (automatic && (!id || profile?.id !== id)) return false;
    this.expireTemporarySessions();
    const opened = await this.managed.open(() => {
      clearTimeout(this._idleTimer);
      void this._stopOperations();
      this.expireTemporarySessions();
      onStopped?.();
    }, { profile, background, pin });
    if (opened && this.managed.current) {
      this.managed.current.automatic = automatic;
      this._idle();
    }
    return opened;
  }

  async closeManagedChrome() {
    if (!this.managed.current) return false;
    return this.managed.stop();
  }

  /** Apply updated browser automation integration settings at runtime. */
  configure({ cdpUrl, agentChromeBin, ssoAllowlist, env } = {}) {
    if (cdpUrl !== undefined) {
      const next = String(cdpUrl ?? DEFAULT_CDP_URL).trim().replace(/\/+$/, '');
      if (next !== this.cdpUrl) void this.release();
      this.cdpUrl = next;
    }
    if (agentChromeBin !== undefined) this.agentChromeBin = String(agentChromeBin ?? '').trim();
    if (ssoAllowlist !== undefined) this.ssoAllowlist = normalizeSsoAllowlist(ssoAllowlist);
    if (env !== undefined) this.env = env;
  }

  formPolicy(domain) {
    return this.sealedVault.formPolicy(domain, [...new Set(this._getAllowedHostsForDomain(domain).map(h => 'https://' + h))]);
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
      const host = urlObjOrHost.hostname;
      if (hasSensitiveUrlData(urlObjOrHost)) return false;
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
    if (/ECONNREFUSED|fetch failed|Failed to open isolated browser tab/i.test(err?.message)) return 'Browser endpoint unavailable';
    return 'Browser operation failed';
  }

  _validateLoginUrl(rawUrl, domain) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, error: 'Invalid loginUrl' };
    }
    if (!this._isAllowedOriginForDomain(parsed, domain)) {
      return { ok: false, error: 'Refused untrusted login origin' };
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
    if (target.username || target.password || target.hash || target.search
      || target.protocol !== (base.protocol === 'https:' ? 'wss:' : 'ws:')
      || !/^\/devtools\/(?:page|browser)\/[a-zA-Z0-9_-]+$/.test(target.pathname)) {
      throw new Error('Invalid CDP WebSocket target');
    }
    if (canonicalCdpHost(target.hostname) !== canonicalCdpHost(base.hostname)
      || String(target.port || '') !== String(base.port || '')) {
      throw new Error(`Refused CDP WebSocket target on unexpected origin "${target.host}" (expected ${base.host})`);
    }
    return target.toString();
  }

  _localEndpoint() {
    const base = URL.parse(this.cdpUrl);
    if (!base || !['https:', 'http:'].includes(base.protocol) || canonicalCdpHost(base.hostname) !== 'loopback'
      || base.username || base.password || base.pathname !== '/' || base.hash || base.search) {
      throw new Error('Dedicated local browser endpoint required');
    }
    return base.origin;
  }

  async _openBrowser(signal) {
    if (this.managed.current) return this.managed.connect();
    const endpoint = this._localEndpoint();
    const res = await this.fetchImpl(`${endpoint}/json/version`, { redirect: 'error', signal });
    if (!res.ok) throw new Error('Browser endpoint unavailable');
    const wsUrl = this._validateCdpWebSocketUrl((await res.json()).webSocketDebuggerUrl);
    if (!new URL(wsUrl).pathname.startsWith('/devtools/browser/')) throw new Error('Browser endpoint required');
    signal.throwIfAborted();
    const browser = new MinimalCdpSession(wsUrl, { WebSocketImpl: this.WebSocketImpl, timeoutMs: 5000 });
    try {
      await browser.connect();
      signal.throwIfAborted();
      return browser;
    } catch (err) {
      browser.close();
      throw err;
    }
  }

  async visit(options = {}) {
    if (!this.activeEndpoint) return { ok: false, code: 'CDP_NOT_CONFIGURED' };
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000), ...(options.signal ? [options.signal] : [])]);
    const { promise: done, resolve } = Promise.withResolvers();
    this._visits.set(controller, { host: URL.parse(options.url)?.hostname, done });
    try {
      const result = await visitSite(this, { ...options, signal });
      return signal.aborted ? { ok: false, code: 'ABORTED' } : result;
    } finally {
      this._visits.delete(controller);
      this._idle();
      resolve();
    }
  }

  async cancelHitlLogin({ domain } = {}) {
    const normDomain = normalizeDomain(domain);
    const login = this._logins.get(normDomain);
    if (!login) return { closed: false };
    this._logins.delete(normDomain);
    clearTimeout(login.timer);
    login.controller.abort();
    const closed = await login.done;
    this._idle();
    return { closed };
  }

  async _abortVisits(domain) {
    const pending = [];
    for (const [controller, visit] of this._visits) {
      if (!domain || domain === visit.host) {
        controller.abort();
        pending.push(visit.done);
      }
    }
    await Promise.all(pending);
  }

  async _stopOperations() {
    await Promise.all([this._abortVisits(), ...[...this._logins.keys()].map(domain => this.cancelHitlLogin({ domain }))]);
  }

  async release() {
    await Promise.all([this.managed.stop(), this._stopOperations()]);
  }

  async _consumeIdentity(session, domain, consume, ifMissing, destination) {
    const urls = [`https://${domain}`];
    if (destination && URL.parse(destination)?.origin === urls[0]) urls.push(destination);
    const { cookies } = await session.send('Network.getCookies', { urls });
    const rows = activeCookies(cookies ?? [], domain, this.clock()).map(c => [c.name, c.domain, c.path || '/', c.value]);
    if (!rows.length) {
      if (ifMissing) return ifMissing();
      throw new Error('Session unavailable');
    }
    rows.sort((a, b) => {
      for (const k of [1, 0, 2]) {
        if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
      }
      return 0;
    });
    return consume(JSON.stringify(rows));
  }

  async withSessionIdentity(domain, consume, ifMissing) {
    try {
      if (!this.managed.endpoint) this._localEndpoint();
      const host = normalizeDomain(domain);
      if (!host) throw new Error();
      return await this._withOwnedTab(session => this._consumeIdentity(session, host, consume, ifMissing));
    } catch {
      throw new Error('Session unavailable');
    }
  }

  async _withOwnedTab(fn) {
    this._users++;
    clearTimeout(this._idleTimer);
    try { return await this._runOwnedTab(fn); }
    finally { this._users--; this._idle(); }
  }

  async _runOwnedTab(fn) {
    if (this.managed.current) {
      const browser = this.managed.connect();
      let targetId;
      try {
        ({ targetId } = await browser.send('Target.createTarget', { url: 'about:blank', background: true }));
        if (!targetId) throw new Error('Missing target');
        const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
        if (!sessionId) throw new Error('Missing session');
        const session = { send: (method, params) => browser.send(method, params, sessionId) };
        browser.onEvent = message => session.onEvent?.(message);
        await session.send('Page.enable');
        await session.send('Network.enable');
        return await fn(session);
      } finally {
        if (targetId) await browser.send('Target.closeTarget', { targetId }).catch(() => {});
        browser.close();
      }
    }
    if (this.cdpDriver && typeof this.cdpDriver.withOwnedTab === 'function') {
      return this.cdpDriver.withOwnedTab(fn);
    }
    if (!this.cdpUrl) {
      throw new Error('cdp_not_configured: set Integrations -> Browser Automation -> CDP endpoint URL in Dots Settings');
    }

    const endpoint = this._localEndpoint();
    const opts = { redirect: 'error', signal: AbortSignal.timeout(10000) };
    let target = null;
    let createRes = await this.fetchImpl(`${endpoint}/json/new?about:blank`, { ...opts, method: 'PUT' });
    if (createRes.status === 405 || createRes.status === 404) {
      createRes = await this.fetchImpl(`${endpoint}/json/new`, { ...opts, method: 'GET' });
    }
    if (!createRes.ok) {
      throw new Error(`Failed to open isolated browser tab (HTTP ${createRes.status})`);
    }
    target = await createRes.json();
    const targetId = target?.id;
    const rawWsUrl = target?.webSocketDebuggerUrl;
    if (typeof targetId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(targetId)) {
      throw new Error('Browser CDP endpoint returned target without id/webSocketDebuggerUrl');
    }
    let session;
    try {
      if (endpoint !== this._localEndpoint()) throw new Error('CDP endpoint changed');
      const wsUrl = this._validateCdpWebSocketUrl(rawWsUrl);
      if (new URL(wsUrl).pathname !== `/devtools/page/${targetId}`) throw new Error('CDP target mismatch');
      session = new MinimalCdpSession(wsUrl, { WebSocketImpl: this.WebSocketImpl });
      await session.connect();
      await session.send('Page.enable');
      await session.send('Network.enable');
      return await fn(session);
    } finally {
      session?.close();
      try {
        await this.fetchImpl(`${endpoint}/json/close/${encodeURIComponent(targetId)}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000) });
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
      if (frame?.id && frame?.url && (!frame.securityOrigin || frame.securityOrigin === URL.parse(frame.url)?.origin)) {
        return { id: frame.id, url: String(frame.url) };
      }
    } catch {}
    return null;
  }

  _assertFrameOriginAllowed(frameUrl, allowedOrigins, normDomain) {
    let parsed;
    try {
      parsed = new URL(String(frameUrl));
    } catch {
      return { ok: false, reason: 'invalid_frame_url' };
    }
    if (parsed.username || parsed.password || !allowedOrigins.includes(parsed.origin)) {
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
    signal,
    renewal = null,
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

    const endpoint = this.activeEndpoint;
    const profile = this.activeProfile;
    const policy = profile && this.sealedVault.formPolicy(normDomain, allowedOrigins);
    const unchanged = () => !signal?.aborted && endpoint === this.activeEndpoint
      && (!profile || policy === this.formPolicy(normDomain))
      && (!renewal || (policy === renewal.renewal && profile === renewal.profile &&
          this.sealedVault.siteAccess(normDomain).some(g => g.id === renewal.id && g.identity === renewal.identity)));
    if (this.managed.current?.background || !unchanged()) return { ok: false, code: 'VISIBLE_BROWSER_REQUIRED' };
    let formBinding = null;
    try {
      const result = await this._withOwnedTab(async (session) => {
        // An HTTP 307/308 can otherwise resend a form body to a different
        // origin even when the form's action is relative and the DOM is trusted.
        let blocked = false;
        session.onEvent = ({ method, params }) => {
          if (method !== 'Fetch.requestPaused') return;
          const { requestId, request, resourceType } = params;
          const safe = unchanged() && this._assertFrameOriginAllowed(request?.url, allowedOrigins, normDomain).ok;
          if (!safe && (resourceType === 'Document' || request?.method !== 'GET')) blocked = true;
          const operation = safe ? session.send('Fetch.continueRequest', { requestId })
            : session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
          operation.catch(() => { blocked = true; });
        };
        await session.send('Network.setBypassServiceWorker', { bypass: true });
        await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
        const nav = await session.send('Page.navigate', { url: urlCheck.url });
        if (blocked || nav?.errorText) return { ok: false, code: 'UNTRUSTED_REDIRECT', domain: normDomain };

        // Wait briefly for load
        for (let i = 0; i < 15; i++) {
          const ready = await this._evaluate(session, 'document.readyState');
          if (ready === 'complete' || ready === 'interactive') break;
          await new Promise(r => setTimeout(r, 250));
        }

        // Host-side origin verification from CDP frame tree BEFORE injecting any credential:
        // protects against redirects/open-redirects and page-world JS spoofing of location/URL.
        const mainFrame = await this._getMainFrame(session);
        if (blocked || !mainFrame) {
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

        // One isolated function checks the exact origin and CAPTCHA state, verifies a
        // visible password input and same-origin POST form, then fills and submits.
        let isolatedContextId;
        if (mainFrame.id && typeof session.send === 'function') {
          try {
            const world = await session.send('Page.createIsolatedWorld', {
              frameId: mainFrame.id,
              worldName: 'dsh-vault-fill',
              grantUniveralAccess: false,
            });
            if (Number.isInteger(world?.executionContextId)) isolatedContextId = world.executionContextId;
          } catch {}
        }
        // A missing isolated context permits a challenge probe only. No secret
        // is ever embedded in the fallback expression, and filling is disabled.
        if (!unchanged()) throw new Error('Login cancelled');
        const isolated = isolatedContextId > 0 && !blocked;
        const atomicFill = `function (login, password) {
          const expectedOrigin = ${JSON.stringify(expectedOrigin)};
          const allowedOrigins = ${JSON.stringify(allowedOrigins)};
          let loc;
          try { loc = new URL(String(document.URL || location.href)); } catch { return { ok: false, filled: false, code: 'UNTRUSTED_REDIRECT', reason: 'invalid_location' }; }
          if (loc.origin !== expectedOrigin && !allowedOrigins.includes(loc.origin)) {
            return { ok: false, filled: false, code: 'UNTRUSTED_REDIRECT', reason: 'origin_mismatch:' + loc.origin };
          }

          const snippet = (document.body?.innerText || '').slice(0, 4000) + ' ' + (document.documentElement?.innerHTML || '').slice(0, 2000);
          if (/captcha|turnstile|verify you are human|я не робот|проверка безопасности|одноразовый код|verification code|two.factor|2fa|код подтверждения/i.test(snippet)
            || document.querySelector('input[autocomplete=one-time-code],iframe[src*="captcha" i],.cf-turnstile')) {
            return { ok: false, filled: false, code: 'CAPTCHA_REQUIRED', reason: 'captcha_detected' };
          }

          if (!${isolated}) return { ok: false, filled: false, code: 'ISOLATION_REQUIRED' };
          const isVisible = (el) => {
            if (!el) return false;
            if (el.hidden || el.disabled || el.readOnly || el.autocomplete === 'new-password') return false;
            if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
            const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
            if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
            return true;
          };

          const userCandidates = [...document.querySelectorAll(${JSON.stringify(safeUserSel)})]
            .filter(el => ['email', 'text', 'tel'].includes(el.type));
          const passCandidates = [...document.querySelectorAll(${JSON.stringify(safePassSel)})];
          const userEl = userCandidates.find(isVisible) || null;
          const passEl = passCandidates.find(isVisible) || null;
          if (!passEl) return { ok: false, filled: false, code: 'LOGIN_FORM_NOT_FOUND', reason: 'password_input_not_found' };

          const form = passEl.form;
          const subEl = form?.querySelector(${JSON.stringify(safeSubSel)});
          const safeForm = () => {
            if (!form || (userEl && userEl.form !== form) || passEl.form !== form || (subEl && subEl.form !== form)) return false;
            const action = subEl?.hasAttribute('formaction') ? subEl.formAction : form.action;
            const method = subEl?.hasAttribute('formmethod') ? subEl.formMethod : form.method;
            const target = subEl?.formTarget || form.target || document.querySelector('base[target]')?.target;
            const parsed = URL.parse(action);
            return parsed && parsed.origin === loc.origin && parsed.protocol === loc.protocol && !parsed.username && !parsed.password
              && method === 'post' && (!target || target === '_self');
          };
          const denied = { ok: false, filled: false, code: 'UNTRUSTED_FORM_ACTION', reason: 'unsafe_form_submission' };
          if (!safeForm()) return denied;
          if (${Boolean(profile)} && (!userEl || passCandidates.filter(isVisible).length !== 1
            || userCandidates.filter(el => isVisible(el) && el.form === form).length !== 1)) return denied;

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

          if (userEl && login) setVal(userEl, login);
          if (!safeForm() || (${Boolean(profile)} && userEl.value !== login)) return denied;
          setVal(passEl, password);
          if (!safeForm()) return denied;
          if (subEl) subEl.click();
          else form.requestSubmit();
          return { ok: true, filled: true, origin: loc.origin };
        }`;

        // Never put credentials into script source or exception diagnostics. Missing
        // isolation only permits the challenge check, with no supplied arguments.
        let atomicRes;
        if (isolated) {
          const reply = await session.send('Runtime.callFunctionOn', {
            executionContextId: isolatedContextId, functionDeclaration: atomicFill,
            arguments: [{ value: creds.username || '' }, { value: creds.password }],
            returnByValue: true, silent: true,
          }).catch(() => null);
          if (!reply || reply.exceptionDetails) throw new Error('Isolated browser input unavailable');
          atomicRes = reply.result?.value;
        } else {
          atomicRes = await this._evaluate(session, '(' + atomicFill + ')()');
        }
        if (!isolated || atomicRes?.filled !== true) {
          const code = ['CAPTCHA_REQUIRED', 'UNTRUSTED_REDIRECT', 'UNTRUSTED_FORM_ACTION', 'ISOLATION_REQUIRED']
            .includes(atomicRes?.code) ? atomicRes.code : 'LOGIN_FORM_NOT_FOUND';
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
            error: 'Could not locate or verify login form',
          };
        }

        // Wait for post-login navigation/network settle
        const steps = Math.max(1, Math.min(12, Math.ceil(settleMs / 250)));
        for (let i = 0; i < steps; i++) {
          if (!unchanged()) throw new Error('Login cancelled');
          await new Promise(r => setTimeout(r, 250));
        }

        const postFrame = await this._getMainFrame(session);
        if (blocked || !postFrame || !this._assertFrameOriginAllowed(postFrame.url, allowedOrigins, normDomain).ok) {
          return { ok: false, code: 'UNTRUSTED_REDIRECT', domain: normDomain };
        }
        const postInfo = await this._evaluate(session, `({
          href: String(location.href || ''),
          text: (document.body?.innerText || '').slice(0, 3000),
          hasPasswordInput: Boolean(document.querySelector('input[type="password"]')),
          challenge: Boolean(document.querySelector('input[autocomplete=one-time-code],iframe[src*="captcha" i],.cf-turnstile')),
        })`) ?? {};
        const postText = String(postInfo.text ?? '');
        const postHref = String(postInfo.href ?? '');
        let postPath = '';
        try { postPath = new URL(postHref).pathname; } catch {}

        if (postInfo.challenge || CAPTCHA_PATTERN_RE.test(postText)) {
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
        const authCookies = activeCookies(cookieRes.cookies ?? [], normDomain, this.clock());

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

        const stillOnLogin = LOGIN_PATH_RE.test(postPath) || Boolean(postInfo.hasPasswordInput)
          || (profile && (URL.parse(postFrame.url)?.origin !== expectedOrigin || URL.parse(postHref)?.origin !== expectedOrigin));
        if (stillOnLogin) {
          return {
            ok: false,
            code: 'STILL_ON_LOGIN_PAGE',
            domain: normDomain,
            cookieCount: authCookies.length,
            error: 'Still on login page with active password input after submit',
          };
        }

        if (profile && authCookies.length && !blocked && unchanged()) {
          formBinding = await this._consumeIdentity(session, normDomain, material =>
            this.sealedVault.browserIdentity(normDomain, policy,
              this.sealedVault.browserIdentity(normDomain, this.bindingEndpoint, material)));
        }
        return {
          ok: authCookies.length > 0 && !blocked,
          code: blocked ? 'UNTRUSTED_REDIRECT' : authCookies.length > 0 ? 'AUTHENTICATED' : 'SESSION_COOKIE_MISSING',
          domain: normDomain,
          cookieCount: authCookies.length,
        };
      });

      if (!unchanged()) return { ok: false, code: 'SESSION_CHANGED', domain: normDomain };
      this.sealedVault.recordSessionStatus(normDomain, {
        authenticated: Boolean(result.ok), formBinding,
        method: result.ok ? (this.activeProfile ? 'persistent_form' : this.managed.endpoint ? 'temporary_form' : 'form_fill') : (result.code?.toLowerCase() ?? 'form_fill_failed'),
        cookieCount: result.cookieCount ?? 0,
        error: result.ok ? null : (result.error ?? result.code),
      });

      return result;
    } catch (err) {
      if (!unchanged()) return { ok: false, code: 'SESSION_CHANGED', domain: normDomain };
      const safeMsg = this._scrubError(err);
      this.sealedVault.recordSessionStatus(normDomain, {
        authenticated: false,
        method: 'form_fill_error',
        error: safeMsg,
      });
      return { ok: false, code: 'CDP_ERROR', domain: normDomain, error: safeMsg };
    }
  }

  // Visible user-operated sign-in. Keep only the CDP handle for this one target.
  // Never attach to the login page, evaluate its contents or enumerate other tabs.
  async _launchDedicatedLogin(domain, url) {
    if (this._logins.has(domain)) return { launched: false, code: 'LOGIN_PENDING', domain };
    const controller = new AbortController();
    const { promise: done, resolve } = Promise.withResolvers();
    const login = { controller, done };
    this._logins.set(domain, login);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    try {
      login.browser = await this._openBrowser(signal);
      signal.throwIfAborted();
      ({ targetId: login.targetId } = await login.browser.send('Target.createTarget', { url, background: false }));
      if (!login.targetId) throw new Error();
      const close = async () => {
        let closed = false;
        try {
          const result = await login.browser.send('Target.closeTarget', { targetId: login.targetId });
          closed = result.success !== false;
        } catch {} finally {
          login.browser.close();
          resolve(closed);
        }
      };
      if (signal.aborted) {
        await close();
        throw new Error();
      }
      controller.signal.addEventListener('abort', close, { once: true });
      login.timer = setTimeout(() => {
        if (this._logins.get(domain) !== login) return;
        void this.cancelHitlLogin({ domain });
        const status = this.sealedVault?.getSitePublic?.(domain)?.sessionStatus;
        if (['temporary_pending', 'hitl_pending'].includes(status?.method)) {
          try { this.sealedVault.recordSessionStatus(domain, { authenticated: false, method: 'cancelled' }); } catch {}
        }
      }, 10 * 60 * 1000);
      login.timer.unref();
      this.sealedVault?.recordSessionStatus(domain, {
        authenticated: false, method: this.managed.endpoint ? 'temporary_pending' : 'hitl_pending', cookieCount: 0, error: null,
      });
      return { launched: true, domain, loginUrl: url };
    } catch {
      if (this._logins.get(domain) === login) this._logins.delete(domain);
      clearTimeout(login.timer);
      if (login.timer) controller.abort();
      else {
        login.browser?.close();
        resolve(false);
      }
      return { launched: false, code: 'CDP_ERROR', domain };
    }
  }

  /**
   * Launch visible GUI `browser CLI login <url>` for HITL SSO/2FA/CAPTCHA completion.
   */
  async launchHitlLogin({ domain, loginUrl = '', dedicated = false } = {}) {
    const normDomain = normalizeDomain(domain);
    const effectiveUrl = loginUrl || `https://${normDomain}`;
    const urlCheck = this._validateLoginUrl(effectiveUrl, normDomain);
    if (!urlCheck.ok) {
      return { launched: false, code: 'UNTRUSTED_LOGIN_URL', domain: normDomain, error: urlCheck.error };
    }

    if (this.managed.current?.background) return { launched: false, code: 'VISIBLE_BROWSER_REQUIRED', domain: normDomain };
    if (dedicated === true || this.managed.current) {
      if (!normDomain || !validSiteUrl(urlCheck.url, `https://${normDomain}`)) {
        return { launched: false, code: 'UNTRUSTED_LOGIN_URL', domain: normDomain };
      }
      if (!this.activeEndpoint) return { launched: false, code: 'CDP_NOT_CONFIGURED', domain: normDomain };
      return this._launchDedicatedLogin(normDomain, urlCheck.url);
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
    const targetUrls = [...new Set([`https://${normDomain}`, ...urls.filter(u => this._validateLoginUrl(u, normDomain).ok)])];
    const login = this._logins.get(normDomain);
    try {
      const endpoint = this.activeEndpoint;
      if (login) {
        if (!login.targetId) throw new Error();
        const { targetInfo } = await login.browser.send('Target.getTargetInfo', { targetId: login.targetId });
        const current = URL.parse(targetInfo?.url);
        if (!current || current.origin !== `https://${normDomain}` || LOGIN_PATH_RE.test(current.pathname)) {
          return { authenticated: false, cookieCount: 0, domain: normDomain, code: 'LOGIN_PENDING' };
        }
      }
      const cookies = await this._withOwnedTab(async session => {
        const res = await session.send('Network.getCookies', { urls: targetUrls });
        return activeCookies(res.cookies ?? [], normDomain, this.clock());
      });
      let authenticated = cookies.length > 0;
      let verifyError = null;
      if (authenticated && typeof verifySessionFn === 'function') {
        try {
          const check = await verifySessionFn({ domain: normDomain, cookieCount: cookies.length });
          authenticated = Boolean(check === true || check?.ok === true || check?.authenticated === true);
          if (!authenticated) verifyError = 'session_verifier_rejected';
        } catch (err) {
          authenticated = false;
          verifyError = this._scrubError(err);
        }
      }
      if (login) {
        login.controller.signal.throwIfAborted();
        if (authenticated) await this.cancelHitlLogin({ domain: normDomain });
      }
      if (endpoint !== this.activeEndpoint) throw new Error('Browser changed');
      this.sealedVault?.recordSessionStatus(normDomain, {
        authenticated,
        method: authenticated ? (this.activeProfile ? 'persistent_manual' : this.managed.endpoint ? 'temporary_manual' : 'hitl_browser') : (verifyError ? 'hitl_verify_failed' : 'hitl_missing_cookies'),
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

    await Promise.all([this._abortVisits(normDomain), !vaultOnly && this.cancelHitlLogin({ domain: normDomain })]);
    let clearedCookies = 0;
    let cookiesCleared = false;
    let cdpError = null;

    if (!vaultOnly) {
      try {
        const clear = () => this._withOwnedTab(async (session) => {
          const urls = [`https://${normDomain}`];
          const res = await session.send('Network.getCookies', { urls });
          let deleted = 0;
          for (const c of (res?.cookies ?? [])) {
            const matches = c.domain === normDomain || (c.domain.startsWith('.') && cookieMatchesDomain(c.domain, normDomain));
            if (!matches) continue;
            await session.send('Network.deleteCookies', {
              name: c.name,
              domain: c.domain,
              path: c.path || '/',
              ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
            });
            deleted += 1;
          }
          await session.send('Storage.clearDataForOrigin', { origin: urls[0], storageTypes: 'all' });
          return deleted;
        });
        const id = !this.cdpUrl && this.profile.read()?.id;
        clearedCookies = id ? await this.useProfile(id, clear) : await clear();
        cookiesCleared = true;
      } catch (err) {
        const msg = this._scrubError(err);
        cdpError = msg === 'Browser endpoint unavailable'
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

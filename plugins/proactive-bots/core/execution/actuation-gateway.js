/**
 * Unified Actuation Gateway (`ActuationGateway`) across:
 *  1. `local_agent_chrome` (configured CDP endpoint; disabled by default): strict owned-tab isolation (`ownedPageIds` per `runId`),
 *     forbids touching non-owned tabs, refuses headed mode while other agents have open tabs,
 *     closes all owned tabs in `finally` / Kill Switch.
 *  2. `cloud_browser` (Remote CDP / Steel): ephemeral isolated session + strict SSRF guard blocking
 *     loopback (`127.0.0.1`, `localhost`, `::1`, `0.0.0.0`), link-local/metadata (`169.254.169.254`),
 *     and RFC1918 private networks (`10/8`, `172.16/12`, `192.168/16`), plus domain allowlist & max session cap.
 *  3. `macos_computer_use`: global exclusive Input Mutex (1 bot at a time), Human-Priority Yield
 *     (mouse delta > 25px or keyboard press yields immediately!), mandatory App Denylist
 *     (`com.apple.keychainaccess`, 1Password, Bitwarden, System Settings), rate limit (30 actions/min),
 *     and Floating HUD state.
 */

import { DEFAULT_DENIED_BUNDLE_IDS } from '../domain/defaults.js';
import { PolicyDeniedError, SecurityInvariantError, ValidationError } from '../shared/errors.js';

function parseIpv6Groups(host) {
  let h = String(host ?? '').trim().toLowerCase();
  if (!h.includes(':')) return null;
  const lastColon = h.lastIndexOf(':');
  const last = h.slice(lastColon + 1);
  if (last.includes('.')) {
    const p = last.split('.').map(Number);
    if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    h = `${h.slice(0, lastColon + 1)}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = halves.length === 1 ? left : [...left, ...Array(missing).fill('0'), ...right];
  const nums = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : NaN));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 65535)) return null;
  return nums;
}

function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (h === 'localhost' || h === '0.0.0.0' || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (h.includes(':')) {
    const g = parseIpv6Groups(h);
    if (!g) return true;
    const zeroPrefix = g.slice(0, 5).every(x => x === 0);
    // :: unspecified and ::1 loopback
    if (zeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped ::ffff:0:0/96 (WHATWG normalizes e.g. ::ffff:127.0.0.1 -> ::ffff:7f00:1)
    if (zeroPrefix && g[5] === 0xffff) {
      const mapped = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
      return isPrivateOrLoopbackHost(mapped);
    }
    // IPv4-compatible ::a.b.c.d
    if (zeroPrefix && g[5] === 0 && g[6] === 0 && g[7] > 1) {
      const compat = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
      return isPrivateOrLoopbackHost(compat);
    }
    // IPv4-translated ::ffff:0:a.b.c.d
    if (g.slice(0, 4).every(x => x === 0) && g[4] === 0xffff && g[5] === 0) {
      const translated = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
      return isPrivateOrLoopbackHost(translated);
    }
    // 6to4 2002:a.b.c.d::/48 and NAT64 64:ff9b::/96 embed IPv4 destinations.
    if (g[0] === 0x2002) {
      const embedded = `${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`;
      return isPrivateOrLoopbackHost(embedded);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const nat64 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
      return isPrivateOrLoopbackHost(nat64);
    }
    // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
    if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  // IPv4 numeric check
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local!
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  return false;
}

export function assertCloudBrowserUrlSafe(rawUrl, allowedDomains = []) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ValidationError(`Invalid Cloud Browser URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SecurityInvariantError(`Cloud Browser blocked non-HTTP(S) protocol: ${parsed.protocol}`, { url: rawUrl });
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new SecurityInvariantError(
      `Cloud Browser SSRF guard blocked loopback/metadata/RFC1918 host: ${parsed.hostname}`,
      { host: parsed.hostname },
    );
  }
  if (Array.isArray(allowedDomains) && allowedDomains.length > 0) {
    const h = parsed.hostname.toLowerCase();
    const ok = allowedDomains.some((dom) => {
      const d = String(dom).toLowerCase().trim();
      return h === d || h.endsWith(`.${d}`);
    });
    if (!ok) {
      throw new PolicyDeniedError(`Cloud Browser domain "${parsed.hostname}" is not in bot allowedDomains`, {
        host: parsed.hostname,
        allowedDomains,
      });
    }
  }
  return parsed;
}

export class LocalAgentChromeAdapter {
  constructor({ cdpEndpoint = '', tabDriver = null } = {}) {
    this.cdpEndpoint = cdpEndpoint;
    this.tabDriver = tabDriver;
    this.mode = 'headless';
    this._ownedTabsByRun = new Map(); // runId -> Set<pageId>
    this._tabOwner = new Map(); // pageId -> runId
    this._externalActiveTabCount = 0;
    this._nextPageSeq = 1;
  }

  setExternalActiveTabCount(count) {
    this._externalActiveTabCount = Math.max(0, Number(count) || 0);
  }

  async openOwnedTab(runId, { url = 'about:blank', maxConcurrentTabs = 2 } = {}) {
    const owned = this._ownedTabsByRun.get(runId) ?? new Set();
    if (owned.size >= maxConcurrentTabs) {
      throw new PolicyDeniedError(`Run "${runId}" reached maxConcurrentTabs (${maxConcurrentTabs})`);
    }
    const pageId = this.tabDriver?.createTab
      ? await this.tabDriver.createTab({ url, cdpEndpoint: this.cdpEndpoint })
      : `page_${runId}_${this._nextPageSeq++}`;
    owned.add(pageId);
    this._ownedTabsByRun.set(runId, owned);
    this._tabOwner.set(pageId, runId);
    return { pageId, runId, url, mode: this.mode };
  }

  assertOwnsTab(runId, pageId) {
    const owner = this._tabOwner.get(pageId);
    if (!owner || owner !== runId) {
      throw new SecurityInvariantError(
        `Tab isolation violation: run "${runId}" attempted to touch non-owned pageId "${pageId}" (owner=${owner ?? 'external'})`,
        { runId, pageId, actualOwner: owner ?? 'external' },
      );
    }
  }

  async operateOnTab(runId, pageId, action) {
    this.assertOwnsTab(runId, pageId);
    if (this.tabDriver?.operate) {
      return await this.tabDriver.operate(pageId, action);
    }
    return { ok: true, pageId, action };
  }

  /**
   * Switch shared browser CLI to headed mode ONLY when no other agents have open tabs!
   */
  requestHeadedMode(runId) {
    const otherOwnedRuns = [...this._ownedTabsByRun.keys()].filter(r => r !== runId && this._ownedTabsByRun.get(r).size > 0);
    if (this._externalActiveTabCount > 0 || otherOwnedRuns.length > 0) {
      throw new PolicyDeniedError(
        'Cannot switch shared browser CLI to headed mode while other agents have open tabs',
        { externalTabs: this._externalActiveTabCount, otherRuns: otherOwnedRuns.length },
      );
    }
    this.mode = 'headed';
    return { mode: 'headed' };
  }

  restoreHeadlessMode() {
    this.mode = 'headless';
    return { mode: 'headless' };
  }

  async closeOwnedTab(runId, pageId) {
    this.assertOwnsTab(runId, pageId);
    this._ownedTabsByRun.get(runId)?.delete(pageId);
    this._tabOwner.delete(pageId);
    if (this.tabDriver?.closeTab) {
      await this.tabDriver.closeTab(pageId);
    }
    return { closed: true, pageId };
  }

  async releaseRun(runId) {
    const owned = [...(this._ownedTabsByRun.get(runId) ?? [])];
    this._ownedTabsByRun.delete(runId);
    for (const pageId of owned) {
      this._tabOwner.delete(pageId);
      try { await this.tabDriver?.closeTab?.(pageId); } catch {}
    }
    if (this._tabOwner.size === 0 && this.mode === 'headed') {
      this.mode = 'headless';
    }
    return { closedPageIds: owned };
  }

  async releaseAll() {
    const allRuns = [...this._ownedTabsByRun.keys()];
    const closed = [];
    for (const r of allRuns) {
      const res = await this.releaseRun(r);
      closed.push(...res.closedPageIds);
    }
    this.mode = 'headless';
    return { closedPageIds: closed };
  }
}

export class CloudBrowserAdapter {
  constructor({ maxConcurrentSessions = 2, sessionDriver = null } = {}) {
    this.maxConcurrentSessions = maxConcurrentSessions;
    this.sessionDriver = sessionDriver;
    this._sessions = new Map(); // sessionId -> { runId, botId, allowedDomains, createdAtMs }
    this._nextSeq = 1;
  }

  async openSession(runId, { botId = 'system', allowedDomains = [] } = {}) {
    if (this._sessions.size >= this.maxConcurrentSessions) {
      throw new PolicyDeniedError(`Cloud Browser maxConcurrentSessions (${this.maxConcurrentSessions}) reached`);
    }
    const sessionId = this.sessionDriver?.open
      ? await this.sessionDriver.open({ runId, botId })
      : `cloud_cdp_${this._nextSeq++}`;
    this._sessions.set(sessionId, { runId, botId, allowedDomains, createdAtMs: Date.now() });
    return { sessionId, runId };
  }

  async navigate(sessionId, url) {
    const sess = this._sessions.get(sessionId);
    if (!sess) throw new ValidationError(`Unknown Cloud Browser session: ${sessionId}`);
    const parsed = assertCloudBrowserUrlSafe(url, sess.allowedDomains);
    if (this.sessionDriver?.navigate) {
      return await this.sessionDriver.navigate(sessionId, parsed.toString());
    }
    return { ok: true, sessionId, url: parsed.toString() };
  }

  async closeSession(sessionId) {
    const existed = this._sessions.delete(sessionId);
    if (existed && this.sessionDriver?.close) {
      try { await this.sessionDriver.close(sessionId); } catch {}
    }
    return { closed: existed, sessionId };
  }

  async releaseRun(runId) {
    const closed = [];
    for (const [sid, sess] of [...this._sessions.entries()]) {
      if (sess.runId === runId) {
        await this.closeSession(sid);
        closed.push(sid);
      }
    }
    return { closedSessionIds: closed };
  }

  async releaseAll() {
    const ids = [...this._sessions.keys()];
    for (const sid of ids) await this.closeSession(sid);
    return { closedSessionIds: ids };
  }
}

export class ComputerUseGuard {
  constructor({ maxActionsPerMin = 30, clock = () => new Date(), escDoubleTapWindowMs = 500 } = {}) {
    this.maxActionsPerMin = maxActionsPerMin;
    this.clock = clock;
    this.escDoubleTapWindowMs = Math.max(50, Number(escDoubleTapWindowMs) || 500);
    this.activeHolder = null; // { runId, botId, botName, acquiredAtMs, yielded: boolean, yieldReason: string | null }
    this.hudVisible = false;
    this.hudText = '';
    this._actionTimestamps = []; // ms timestamps within last 60s
    this._lastEscapeAtMs = null;
  }

  acquireInputMutex({ runId, botId, botName = botId }) {
    if (this.activeHolder && this.activeHolder.runId !== runId && !this.activeHolder.yielded) {
      throw new PolicyDeniedError(
        `Computer Use Input Mutex is exclusively held by run "${this.activeHolder.runId}" (${this.activeHolder.botId})`,
        { holder: this.activeHolder },
      );
    }
    this.activeHolder = {
      runId,
      botId,
      botName,
      acquiredAtMs: this.clock().getTime(),
      yielded: false,
      yieldReason: null,
    };
    this._lastEscapeAtMs = null;
    this.hudVisible = true;
    this.hudText = `Dot ${botName} active — Esc×2 to Stop`;
    return { acquired: true, hudText: this.hudText };
  }

  /**
   * Human-Priority Yield: any physical mouse movement > 25px, keyboard press,
   * Esc×2 double-tap (<= 500 ms via clock), or Cmd+Opt+Esc IMMEDIATELY yields OS input control.
   */
  reportHumanInput({ mouseDeltaPx = 0, keyPressed = false, shortcut = null, keyCode = null, timestampMs = null } = {}) {
    const nowMs = Number.isFinite(timestampMs) ? timestampMs : this.clock().getTime();
    const isEscape = keyCode === 'Escape' || keyCode === 27 || keyCode === 53 || shortcut === 'Escape' || shortcut === 'Esc';
    let escDoubleTap = false;
    if (isEscape) {
      if (this._lastEscapeAtMs !== null && (nowMs - this._lastEscapeAtMs) >= 0 && (nowMs - this._lastEscapeAtMs) <= this.escDoubleTapWindowMs) {
        escDoubleTap = true;
        this._lastEscapeAtMs = null;
      } else {
        this._lastEscapeAtMs = nowMs;
      }
    }
    const triggered = mouseDeltaPx > 25 || keyPressed === true || shortcut === 'Cmd+Opt+Esc' || escDoubleTap;
    if (!triggered || !this.activeHolder) {
      return { yielded: false };
    }
    const reason = escDoubleTap
      ? 'Human emergency yield (Esc×2)'
      : (shortcut
          ? `Human emergency yield (${shortcut})`
          : (keyPressed ? 'Human keyboard input detected' : `Human mouse movement (${mouseDeltaPx}px > 25px)`));
    const prevRunId = this.activeHolder.runId;
    this.activeHolder.yielded = true;
    this.activeHolder.yieldReason = reason;
    this.hudVisible = false;
    this.hudText = '';
    return { yielded: true, runId: prevRunId, reason };
  }

  /**
   * Validate and execute a guarded Computer Use action.
   */
  executeAction({ runId, targetBundleId, actionKind = 'click', botDeniedBundleIds = [], botAllowedBundleIds = [] }) {
    if (!this.activeHolder || this.activeHolder.runId !== runId) {
      throw new PolicyDeniedError(`Run "${runId}" does not hold the Computer Use Input Mutex`);
    }
    if (this.activeHolder.yielded) {
      throw new PolicyDeniedError(`Computer Use yielded to human: ${this.activeHolder.yieldReason}`, {
        yieldReason: this.activeHolder.yieldReason,
      });
    }

    const bundle = String(targetBundleId ?? '').trim();
    const denied = new Set([...DEFAULT_DENIED_BUNDLE_IDS, ...(botDeniedBundleIds ?? [])].map(s => s.toLowerCase()));
    if (bundle && denied.has(bundle.toLowerCase())) {
      throw new SecurityInvariantError(
        `Computer Use app denylist blocked sensitive target "${bundle}"`,
        { targetBundleId: bundle },
      );
    }
    if (Array.isArray(botAllowedBundleIds) && botAllowedBundleIds.length > 0 && bundle) {
      const allowed = new Set(botAllowedBundleIds.map(s => s.toLowerCase()));
      if (!allowed.has(bundle.toLowerCase())) {
        throw new PolicyDeniedError(`Target app "${bundle}" is not in bot's allowedBundleIds`, {
          targetBundleId: bundle,
        });
      }
    }

    const nowMs = this.clock().getTime();
    this._actionTimestamps = this._actionTimestamps.filter(t => nowMs - t < 60_000);
    if (this._actionTimestamps.length >= this.maxActionsPerMin) {
      throw new PolicyDeniedError(`Computer Use rate limit reached (${this.maxActionsPerMin} actions/min)`);
    }
    this._actionTimestamps.push(nowMs);

    return {
      ok: true,
      runId,
      targetBundleId: bundle,
      actionKind,
      actionsLastMinute: this._actionTimestamps.length,
    };
  }

  releaseInputMutex(runId = null) {
    if (runId && this.activeHolder && this.activeHolder.runId !== runId) {
      return { released: false };
    }
    const prev = this.activeHolder;
    this.activeHolder = null;
    this._lastEscapeAtMs = null;
    this.hudVisible = false;
    this.hudText = '';
    return { released: Boolean(prev), previousRunId: prev?.runId ?? null };
  }
}

export { ComputerUseGuard as MacOsComputerUseGuard };

export class ActuationGateway {
  constructor({ localChrome = null, cloudBrowser = null, computerUse = null, killSwitch = null } = {}) {
    this.localChrome = localChrome ?? new LocalAgentChromeAdapter();
    this.cloudBrowser = cloudBrowser ?? new CloudBrowserAdapter();
    this.computerUse = computerUse ?? new ComputerUseGuard();
    this._killSwitchDispose = killSwitch?.registerActuatorRelease?.('actuation-gateway', () => this.releaseAll()) ?? null;
  }

  async releaseRun(runId) {
    const [chromeRes, cloudRes] = await Promise.all([
      this.localChrome.releaseRun(runId),
      this.cloudBrowser.releaseRun(runId),
    ]);
    const cuRes = this.computerUse.releaseInputMutex(runId);
    return { chromeRes, cloudRes, cuRes };
  }

  async releaseAll() {
    const [chromeRes, cloudRes] = await Promise.all([
      this.localChrome.releaseAll(),
      this.cloudBrowser.releaseAll(),
      this.siteAccess?.release(),
    ]);
    const cuRes = this.computerUse.releaseInputMutex();
    return { chromeRes, cloudRes, cuRes };
  }

  dispose() {
    this.siteAccess?.stopListening?.();
    try { this._killSwitchDispose?.(); } catch {}
    return this.releaseAll();
  }
}

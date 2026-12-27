/**
 * Configurable read-only LMS/portal Connector (`LmsConnector`).
 *
 * All deployment-specific details (domain, login URL, label, helper script path,
 * Python binary, storage-state path, CDP URL, allowed SSO hosts) are injected via
 * `integrations.lms` configuration (Dots Settings UI, cordis host config, or
 * `DSH_DOTS_LMS_*` environment variables). No personal paths or university
 * endpoints are baked in.
 *
 * On `reauth_required` / HTTP 401:
 *   Step A: `sync-session --cdp-url <cdpUrl>` (picks up an active browser session) + retry once
 *   Step B: if a saved sealed secret exists, host-side `autoLoginWithSealedSecret` + `sync-session` + retry once
 *           (stops cleanly on CAPTCHA/2FA — never bypasses!)
 *   Step C: returns structured `{ ok: false, code: 'AUTH_REQUIRED', visualSpec }`
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { promisify } from 'node:util';
import { normalizeDomain } from '../security/sealed-site-vault.js';
import { validateUrlField, validateDomainField } from '../domain/integrations-config.js';

const defaultExecFile = promisify(nodeExecFile);

export const ALLOWED_LMS_ACTIONS = Object.freeze([
  'session-check',
  'sync-session',
  'me',
  'performance',
  'deadlines',
  'my-tasks',
  'list-courses',
  'course-progress',
  'timetable',
  'attendance',
]);

function safeParseJson(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function isReauthRequired(parsed, stderrText = '', err = null) {
  if (parsed?.code === 'reauth_required' || parsed?.error?.code === 'reauth_required') return true;
  if (parsed?.status === 401 || parsed?.httpStatus === 401 || parsed?.error?.status === 401) return true;
  const blob = `${parsed?.error?.message ?? ''} ${parsed?.message ?? ''} ${stderrText ?? ''} ${err?.message ?? ''}`;
  return /reauth_required|\b401\b|unauthorized|not authenticated|session expired/i.test(blob);
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const ALLOWED_STATE_VALUES = Object.freeze([
  'published',
  'archived',
  'all',
  'backlog',
  'inProgress',
  'reworking',
  'review',
  'evaluated',
]);

function buildCliArgs(action, args = {}, { storageStatePath = null, cdpUrl = null } = {}) {
  const cli = [action];
  // Strictly ignore any caller-supplied storageState or cdpUrl!
  const safeArgs = args && typeof args === 'object' ? args : {};

  if (safeArgs.courseId !== undefined && safeArgs.courseId !== null && safeArgs.courseId !== '') {
    const cid = String(safeArgs.courseId).trim();
    if (!SAFE_ID_RE.test(cid)) {
      throw new Error('Invalid courseId format');
    }
    if (action === 'course-progress') cli.push(cid);
    else cli.push('--course-id', cid);
  }
  if (safeArgs.taskId !== undefined && safeArgs.taskId !== null && safeArgs.taskId !== '') {
    const tid = String(safeArgs.taskId).trim();
    if (!SAFE_ID_RE.test(tid)) {
      throw new Error('Invalid taskId format');
    }
    cli.push('--task-id', tid);
  }

  if (storageStatePath) cli.push('--storage-state', String(storageStatePath));
  if (action === 'sync-session' && cdpUrl) cli.push('--cdp-url', String(cdpUrl));

  if (safeArgs.limit !== undefined && safeArgs.limit !== null) {
    const num = Number(safeArgs.limit);
    if (Number.isFinite(num)) {
      cli.push('--limit', String(Math.max(1, Math.min(100, Math.round(num)))));
    }
  }
  if (safeArgs.state !== undefined && safeArgs.state !== null && safeArgs.state !== '') {
    const st = String(safeArgs.state).trim();
    if (ALLOWED_STATE_VALUES.includes(st)) {
      cli.push('--state', st);
    }
  }
  if (safeArgs.pending === true) cli.push('--pending');
  if (safeArgs.archived === true) cli.push('--archived');
  if (safeArgs.includePast === true) cli.push('--include-past');
  if (safeArgs.includeArchived === true) cli.push('--include-archived');
  if (safeArgs.tasks === true) cli.push('--tasks');
  return cli;
}

export class LmsConnector {
  /**
   * @param {object} [options]
   * @param {import('./browser-auth-manager.js').BrowserAuthManager | null} [options.browserAuth]
   * @param {boolean} [options.enabled]
   * @param {string} [options.domain]
   * @param {string} [options.label]
   * @param {string} [options.loginUrl]
   * @param {string} [options.scriptPath]
   * @param {string} [options.storageStatePath]
   * @param {string} [options.cdpUrl]
   * @param {string} [options.pythonBin]
   * @param {number} [options.timeoutMs]
   * @param {Function} [options.execFileImpl]
   */
  constructor({
    browserAuth = null,
    enabled = false,
    domain = '',
    label = '',
    loginUrl = '',
    scriptPath = '',
    storageStatePath = '',
    cdpUrl = '',
    pythonBin = 'python3',
    timeoutMs = 25_000,
    execFileImpl = defaultExecFile,
  } = {}) {
    this.browserAuth = browserAuth;
    this.enabled = enabled === true;
    this.domain = validateDomainField(domain, 'integrations.lms.domain', { allowEmpty: true });
    this.label = String(label ?? '').trim().slice(0, 100);
    this.loginUrl = loginUrl
      ? validateUrlField(loginUrl, 'integrations.lms.loginUrl')
      : (this.domain ? `https://${this.domain}/` : '');
    this.scriptPath = String(scriptPath ?? '').trim();
    this.storageStatePath = String(storageStatePath ?? '').trim();
    this.cdpUrl = String(cdpUrl ?? '').trim().replace(/\/+$/, '');
    this.pythonBin = String(pythonBin || 'python3').trim();
    this.timeoutMs = timeoutMs;
    this.execFileImpl = execFileImpl;
  }

  /** Apply updated `integrations.lms` settings at runtime (from Dots Settings UI). */
  configure({ enabled, domain, label, loginUrl, scriptPath, storageStatePath, cdpUrl, pythonBin } = {}) {
    const prevDomain = this.domain;
    if (enabled !== undefined) this.enabled = enabled === true;
    if (domain !== undefined) this.domain = validateDomainField(domain, 'integrations.lms.domain', { allowEmpty: true });
    if (label !== undefined) this.label = String(label ?? '').trim().slice(0, 100);
    if (loginUrl !== undefined || domain !== undefined) {
      const domainChanged = domain !== undefined && this.domain !== prevDomain;
      const nextLogin = loginUrl !== undefined ? loginUrl : (domainChanged ? '' : this.loginUrl);
      this.loginUrl = nextLogin
        ? validateUrlField(nextLogin, 'integrations.lms.loginUrl')
        : (this.domain ? `https://${this.domain}/` : '');
    }
    if (scriptPath !== undefined) this.scriptPath = String(scriptPath ?? '').trim();
    if (storageStatePath !== undefined) this.storageStatePath = String(storageStatePath ?? '').trim();
    if (cdpUrl !== undefined) this.cdpUrl = String(cdpUrl ?? '').trim().replace(/\/+$/, '');
    if (pythonBin !== undefined) this.pythonBin = String(pythonBin || 'python3').trim();
  }

  get displayLabel() {
    return this.label || this.domain || 'LMS Connector';
  }

  isConfigured() {
    return Boolean(this.enabled && this.domain && (this.scriptPath || this.browserAuth?.managed?.endpoint
      || this.browserAuth?.managedStatus?.().persistent));
  }

  matchesDomain(rawDomain) {
    if (!this.domain) return false;
    const target = normalizeDomain(rawDomain);
    return Boolean(target && target === this.domain);
  }

  /** Non-secret public status for UI and runtime self-awareness. */
  getPublicStatus() {
    return {
      enabled: this.enabled,
      configured: this.isConfigured(),
      domain: this.domain || null,
      label: this.label || null,
      loginUrl: this.loginUrl || null,
      scriptPath: this.scriptPath || null,
      storageStatePath: this.storageStatePath || null,
      pythonBin: this.pythonBin || null,
    };
  }

  async _runCli(action, args = {}, signal) {
    if (!this.scriptPath || !this.isConfigured()) {
      return {
        ok: false,
        reauth: false,
        notConfigured: true,
        parsed: null,
        stderr: '',
        err: new Error('LMS integration is not configured'),
      };
    }
    let cliArgs;
    try {
      cliArgs = [
        this.scriptPath,
        ...buildCliArgs(action, args, {
          storageStatePath: this.storageStatePath,
          cdpUrl: this.cdpUrl,
        }),
      ];
    } catch (err) {
      return { ok: false, reauth: false, parsed: null, stderr: '', err };
    }
    try {
      const res = await this.execFileImpl(this.pythonBin, cliArgs, {
        timeout: this.timeoutMs,
        ...(signal ? { signal } : {}),
        maxBuffer: 4 * 1024 * 1024,
      });
      const stdout = String(res?.stdout ?? '');
      const stderr = String(res?.stderr ?? '');
      const parsed = safeParseJson(stdout);
      if (isReauthRequired(parsed, stderr)) {
        return { ok: false, reauth: true, parsed, stderr };
      }
      if (parsed && parsed.ok === false) {
        return { ok: false, reauth: false, parsed, stderr };
      }
      return { ok: true, data: parsed ?? stdout.trim() };
    } catch (err) {
      const stdout = String(err?.stdout ?? '');
      const stderr = String(err?.stderr ?? '');
      const parsed = safeParseJson(stdout) ?? safeParseJson(stderr);
      if (isReauthRequired(parsed, stderr, err)) {
        return { ok: false, reauth: true, parsed, stderr, err };
      }
      return { ok: false, reauth: false, parsed, stderr, err };
    }
  }

  _buildAuthRequiredResult(reason = 'The LMS session is not active. Sign in once through the browser HITL flow (supports SSO / CAPTCHA) or save the login in the encrypted Secret Vault.') {
    if (this.domain) {
      this.browserAuth?.sealedVault?.recordSessionStatus(this.domain, {
        authenticated: false,
        method: 'reauth_required',
        error: 'AUTH_REQUIRED',
      });
    }
    const visualSpec = this.browserAuth?.buildAuthPromptVisualSpec
      ? this.browserAuth.buildAuthPromptVisualSpec({
          domain: this.domain,
          label: this.displayLabel,
          loginUrl: this.loginUrl,
          reason,
        })
      : {
          title: this.displayLabel,
          subtitle: reason,
          blocks: [{
            type: 'auth_prompt',
            domain: this.domain,
            label: this.displayLabel,
            loginUrl: this.loginUrl,
            modes: ['secret_vault', 'hitl_browser'],
          }],
        };
    return {
      ok: false,
      code: 'AUTH_REQUIRED',
      domain: this.domain,
      loginUrl: this.loginUrl,
      visualSpec,
    };
  }

  _buildNotConfiguredResult() {
    return {
      ok: false,
      code: 'INTEGRATION_NOT_CONFIGURED',
      error: 'LMS integration is not configured. Open Dots Settings -> Integrations -> LMS helper and set the helper script path, workspace domain, and enable it.',
      domain: this.domain || null,
    };
  }

  /**
   * Run a read-only LMS action with automatic CDP sync + sealed-vault login fallback.
   */
  async query(action = 'performance', args = {}, { signal, agent = false } = {}) {
    if (!this.scriptPath || !this.isConfigured()) {
      return this._buildNotConfiguredResult();
    }
    const normalizedAction = String(action || 'performance').trim();
    if (!ALLOWED_LMS_ACTIONS.includes(normalizedAction)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_ACTION',
        error: `Unsupported read-only LMS action: ${normalizedAction}`,
        allowedActions: [...ALLOWED_LMS_ACTIONS],
      };
    }

    signal?.throwIfAborted();
    const first = await this._runCli(normalizedAction, args, signal);
    signal?.throwIfAborted();
    // Agent reads cannot mutate the website vault, resync another browser or
    // trigger a separate credentials flow through the legacy helper.
    if (agent) return first.ok ? { ok: true, action: normalizedAction, data: first.data }
      : { ok: false, code: first.reauth ? 'AUTH_REQUIRED' : 'LMS_QUERY_FAILED' };
    if (first.ok) {
      this.browserAuth?.sealedVault?.recordSessionStatus(this.domain, {
        authenticated: true,
        method: 'lms_session',
        error: null,
      });
      return { ok: true, action: normalizedAction, data: first.data };
    }

    if (!first.reauth) {
      return {
        ok: false,
        code: first.notConfigured ? 'INTEGRATION_NOT_CONFIGURED' : 'LMS_QUERY_FAILED',
        action: normalizedAction,
        error: 'LMS CLI failed',
      };
    }

    // Step A: sync cookies from the configured browser automation session and retry once
    if (normalizedAction !== 'sync-session') {
      const syncA = await this._runCli('sync-session', {});
      if (syncA.ok) {
        const retryA = await this._runCli(normalizedAction, args);
        if (retryA.ok) {
          this.browserAuth?.sealedVault?.recordSessionStatus(this.domain, {
            authenticated: true,
            method: 'lms_session',
            error: null,
          });
          return { ok: true, action: normalizedAction, data: retryA.data, recoveredVia: 'cdp_sync' };
        }
      }
    }

    // Step B: try sealed vault auto-login if user saved credentials
    const hasSecret = Boolean(this.browserAuth?.sealedVault?.getSitePublic(this.domain)?.hasSecret);
    if (hasSecret && typeof this.browserAuth?.autoLoginWithSealedSecret === 'function') {
      const loginRes = await this.browserAuth.autoLoginWithSealedSecret({
        domain: this.domain,
      });
      if (loginRes?.code === 'CAPTCHA_REQUIRED') {
        return this._buildAuthRequiredResult(
          'The LMS requested a security confirmation (SSO / CAPTCHA). Sign in once in the visible HITL browser window.',
        );
      }
      if (loginRes?.ok) {
        await this._runCli('sync-session', {});
        const retryB = await this._runCli(normalizedAction, args);
        if (retryB.ok) {
          this.browserAuth?.sealedVault?.recordSessionStatus(this.domain, {
            authenticated: true,
            method: 'form_fill',
            error: null,
          });
          return { ok: true, action: normalizedAction, data: retryB.data, recoveredVia: 'sealed_vault' };
        }
      }
    }

    // Step C: request user authorization cleanly via inline dsh-visual auth prompt
    return this._buildAuthRequiredResult();
  }

  /**
   * Delete the configured local storage-state file AND clear browser cookies (+ optionally sealed secret).
   */
  async clearLmsSession({ keepSecret = false, vaultOnly = false } = {}) {
    let deletedStorageState = false;
    let storageCleared = true;
    let storageError = null;
    try {
      if (this.storageStatePath && existsSync(this.storageStatePath)) {
        unlinkSync(this.storageStatePath);
        deletedStorageState = true;
      }
    } catch (err) {
      storageCleared = false;
      storageError = 'LMS storage cleanup failed';
    }

    const browserCleared = this.domain && this.browserAuth?.clearSiteSessionAndSecret
      ? await this.browserAuth.clearSiteSessionAndSecret({ domain: this.domain, keepSecret, vaultOnly })
      : null;

    const browserOk = browserCleared
      ? Boolean(browserCleared.ok && (vaultOnly || browserCleared.browserCookiesCleared !== false))
      : Boolean(vaultOnly || !this.domain);
    const ok = Boolean(storageCleared && browserOk);

    return {
      ok,
      domain: this.domain || null,
      deletedStorageState,
      storageCleared,
      browserCookiesCleared: Boolean(browserCleared?.browserCookiesCleared),
      browserCleared,
      error: storageError || (ok ? null : (browserCleared?.error || 'cdp_unreachable_cookies_not_cleared')),
    };
  }
}

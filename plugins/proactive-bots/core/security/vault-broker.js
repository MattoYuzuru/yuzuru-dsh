/**
 * Zero-Leak Secret Vault Broker (`SecretVaultBroker`) backed by DSH `ctx.credentials`.
 *
 * Guarantees:
 *  - Bot prompts receive ONLY opaque handle metadata (`{{secret:<handle>}}`).
 *  - Strict `allowedHosts` exact/subdomain pinning (HTTPS-only, rejects redirects to non-allowlisted hosts!).
 *  - Enforces `maxUsesPerRun` and `requiresApprovalPerUse`.
 *  - `browserFillSecret` verifies page origin & input type and returns `{ filled: true }` with ZERO readback.
 *  - `buildSubprocessEnv` validates allowlisted command and injects via env map (never shell interpolation).
 *  - Registers resolved values into `RedactionEngine` so all responses/errors/audit logs are scrubbed.
 */

import { ApprovalRequiredError, SecretVaultError } from '../shared/errors.js';
import { getOptionalService } from '../shared/cordis-utils.js';

const ALLOWED_BROWSER_INPUT_TYPES = new Set(['password', 'text', 'email']);

export function isHostPinned(hostname, allowedHosts = []) {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!host || !Array.isArray(allowedHosts) || allowedHosts.length === 0) return false;
  for (const rawAllowed of allowedHosts) {
    const pattern = String(rawAllowed ?? '').trim().toLowerCase().replace(/\.$/, '');
    if (!pattern || pattern === '*') continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // '.example.com'
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

export class SecretVaultBroker {
  /**
   * @param {{ ctx?: object, credentials?: object, redactor: import('./redactor.js').RedactionEngine, auditLedger?: object }} options
   */
  constructor({ ctx = null, credentials = null, redactor, auditLedger = null } = {}) {
    this.ctx = ctx;
    this._credentials = credentials;
    this.redactor = redactor;
    this.auditLedger = auditLedger;
    this._runUsage = new Map(); // [runId, botId, handle] -> count
  }

  _getCredentialsService() {
    return this._credentials ?? getOptionalService(this.ctx, 'credentials') ?? null;
  }

  /**
   * Generate safe handle-only descriptions for bot prompts (ZERO secret values!).
   */
  describeHandlesForPrompt(bot) {
    const bindings = bot?.capabilities?.secretBindings ?? [];
    if (bindings.length === 0) return '';
    return bindings.map((b) => {
      const hosts = b.allowedHosts?.length ? `allowedHosts: ${b.allowedHosts.join(', ')}` : 'no-http';
      return `- {{secret:${b.handle}}} (mode: ${b.injectionMode}, ${hosts}, maxUsesPerRun: ${b.maxUsesPerRun})`;
    }).join('\n');
  }

  _findAndAuthorizeBinding(bot, runId, secretHandle, { expectedMode = null, approved = false } = {}) {
    const binding = (bot?.capabilities?.secretBindings ?? []).find(b => b.handle === secretHandle);
    if (!binding) {
      throw new SecretVaultError(`Secret handle "{{secret:${secretHandle}}}" is not bound to bot "${bot?.id}"`, {
        botId: bot?.id,
        secretHandle,
      });
    }
    if (expectedMode && binding.injectionMode !== expectedMode) {
      throw new SecretVaultError(
        `Secret handle "{{secret:${secretHandle}}}" does not permit mode "${expectedMode}" (bound mode: "${binding.injectionMode}")`,
        { secretHandle, expectedMode, boundMode: binding.injectionMode },
      );
    }
    if (binding.requiresApprovalPerUse && !approved) {
      throw new ApprovalRequiredError(
        `Secret handle "{{secret:${secretHandle}}}" requires explicit user approval per use`,
        { botId: bot?.id, secretHandle, riskTier: 'L4' },
      );
    }
    const usageKey = JSON.stringify([runId || 'anon', bot?.id, secretHandle]);
    const used = this._runUsage.get(usageKey) ?? 0;
    if (used >= (binding.maxUsesPerRun ?? 10)) {
      throw new SecretVaultError(
        `Secret handle "{{secret:${secretHandle}}}" exceeded maxUsesPerRun (${binding.maxUsesPerRun})`,
        { runId, secretHandle, used, maxUsesPerRun: binding.maxUsesPerRun },
      );
    }
    return { binding, usageKey };
  }

  async _consume(binding, usageKey) {
    // Reserve synchronously before credential resolution. Concurrent calls cannot share the final use.
    this._runUsage.set(usageKey, (this._runUsage.get(usageKey) ?? 0) + 1);
    try {
      return await this._resolveRawSecret(binding.credentialRecordId, binding.handle);
    } catch {
      throw new SecretVaultError('Credential could not be resolved');
    }
  }

  async _resolveRawSecret(credentialRecordId, handle) {
    const creds = this._getCredentialsService();
    if (!creds) {
      throw new SecretVaultError('DSH credentials vault service is unavailable', { credentialRecordId });
    }
    let resolved = null;
    if (typeof creds.resolve === 'function') {
      resolved = await creds.resolve(credentialRecordId);
    } else if (typeof creds.readRecord === 'function') {
      resolved = await creds.readRecord(credentialRecordId);
    } else if (typeof creds.get === 'function') {
      resolved = await creds.get(credentialRecordId);
    }
    const rawValue = typeof resolved === 'string'
      ? resolved
      : (resolved?.secret ?? resolved?.value ?? resolved?.token ?? null);
    if (!rawValue || typeof rawValue !== 'string') {
      throw new SecretVaultError(`Credential record "${credentialRecordId}" could not be resolved`, {
        credentialRecordId,
      });
    }
    this.redactor?.registerSecret(handle, rawValue);
    return rawValue;
  }

  /**
   * Execute an HTTP request injecting a vaulted header ONLY at the trusted host boundary.
   * Rejects non-HTTPS URLs, unpinned hosts, and ANY redirect to a non-allowlisted host!
   */
  async executeHttpWithSecret({
    bot,
    runId = 'run_default',
    secretHandle,
    url,
    method = 'GET',
    headers = {},
    body = undefined,
    approved = false,
    allowInsecureLocalhost = false,
    fetchImpl = globalThis.fetch,
  }) {
    const { binding, usageKey } = this._findAndAuthorizeBinding(bot, runId, secretHandle, {
      expectedMode: 'http_header',
      approved,
    });

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new SecretVaultError('Invalid URL for secret injection');
    }

    const isLocalAllowed = allowInsecureLocalhost && (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost');
    if (parsedUrl.username || parsedUrl.password || parsedUrl.hash || (!isLocalAllowed && parsedUrl.port)) {
      throw new SecretVaultError('Expected an HTTPS URL without user info, custom port or fragment');
    }
    if (parsedUrl.protocol !== 'https:' && !(isLocalAllowed && parsedUrl.protocol === 'http:')) {
      throw new SecretVaultError(
        `Secret injection requires HTTPS (rejected protocol "${parsedUrl.protocol}")`,
        { host: parsedUrl.hostname, protocol: parsedUrl.protocol },
      );
    }

    if (!isHostPinned(parsedUrl.hostname, binding.allowedHosts)) {
      throw new SecretVaultError(
        `Host "${parsedUrl.hostname}" is not in allowedHosts for {{secret:${secretHandle}}}`,
        { host: parsedUrl.hostname, allowedHosts: binding.allowedHosts },
      );
    }

    if (!this.redactor?.scrubString) throw new SecretVaultError('Response redaction unavailable');
    const rawSecret = await this._consume(binding, usageKey);

    const headerName = binding.headerName || 'Authorization';
    const headerPrefix = binding.headerPrefix ?? 'Bearer ';
    const outgoingHeaders = {
      ...headers,
      [headerName]: `${headerPrefix}${rawSecret}`,
    };

    try {
      const response = await fetchImpl(parsedUrl.toString(), {
        method,
        headers: outgoingHeaders,
        body,
        redirect: 'manual',
      });

      // Even an allowlisted host may expose a different service after a redirect.
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel?.();
        throw new SecretVaultError('Redirect to non-allowlisted host or another route rejected');
      }

      const rawText = typeof response.text === 'function' ? await response.text() : String(response.body ?? '');
      const redactedBody = this.redactor.scrubString(rawText);

      if (this.auditLedger) {
        await this.auditLedger.append({
          actor: 'bot_worker',
          botId: bot.id,
          runId,
          actionType: 'secret.inject',
          riskTier: binding.requiresApprovalPerUse ? 'L4' : 'L2',
          tainted: false,
          policyDecision: approved ? 'approved_by_user' : 'allowed',
          redactedSummary: `Injected {{secret:${secretHandle}}} into ${method} ${parsedUrl.origin} (status ${response.status})`,
        });
      }

      return {
        status: response.status,
        ok: response.ok ?? (response.status >= 200 && response.status < 300),
        body: redactedBody,
      };
    } catch (error) {
      if (error instanceof SecretVaultError || error instanceof ApprovalRequiredError) throw error;
      throw new SecretVaultError('Vaulted HTTP request failed');
    }
  }

  /**
   * Browser Vault-Fill (`browser_fill_secret`): verifies page origin against `allowedHosts`,
   * verifies input element type, dispatches fill at host boundary, and returns ZERO secret readback!
   */
  async browserFillSecret({
    bot,
    runId = 'run_default',
    secretHandle,
    pageUrl,
    selector,
    elementType = 'password',
    approved = false,
    fillCallback,
  }) {
    const { binding, usageKey } = this._findAndAuthorizeBinding(bot, runId, secretHandle, {
      expectedMode: 'browser_vault_fill',
      approved,
    });

    let parsedUrl;
    try {
      parsedUrl = new URL(pageUrl);
    } catch {
      throw new SecretVaultError('Invalid pageUrl for browser_fill_secret');
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.port || parsedUrl.username || parsedUrl.password) {
      throw new SecretVaultError(`browser_fill_secret requires HTTPS origin (got "${parsedUrl.protocol}")`);
    }
    if (!isHostPinned(parsedUrl.hostname, binding.allowedHosts)) {
      throw new SecretVaultError(
        `Browser page host "${parsedUrl.hostname}" is not pinned in allowedHosts for {{secret:${secretHandle}}}`,
        { host: parsedUrl.hostname, allowedHosts: binding.allowedHosts },
      );
    }
    const normalizedType = String(elementType ?? '').toLowerCase();
    if (!ALLOWED_BROWSER_INPUT_TYPES.has(normalizedType)) {
      throw new SecretVaultError(
        `browser_fill_secret refused unsafe elementType "${elementType}" (allowed: password, text, email)`,
        { elementType },
      );
    }

    if (typeof fillCallback !== 'function') throw new SecretVaultError('Browser fill unavailable');
    const rawSecret = await this._consume(binding, usageKey);
    try {
      await fillCallback({ selector, value: rawSecret, origin: parsedUrl.origin });
    } catch {
      throw new SecretVaultError('Browser fill failed');
    }

    if (this.auditLedger) {
      await this.auditLedger.append({
        actor: 'bot_worker',
        botId: bot.id,
        runId,
        actionType: 'secret.browser_fill',
        riskTier: binding.requiresApprovalPerUse ? 'L4' : 'L3',
        tainted: false,
        policyDecision: approved ? 'approved_by_user' : 'allowed',
        redactedSummary: `Filled {{secret:${secretHandle}}} on ${parsedUrl.origin}`,
      });
    }

    // Strict zero-readback response
    return {
      filled: true,
      handle: secretHandle,
      origin: parsedUrl.origin,
      selector,
    };
  }

  /**
   * Build isolated subprocess environment map injecting secret without shell interpolation.
   */
  async buildSubprocessEnv({
    bot,
    runId = 'run_default',
    secretHandle,
    command,
    baseEnv = {},
    approved = false,
  }) {
    const { binding, usageKey } = this._findAndAuthorizeBinding(bot, runId, secretHandle, {
      expectedMode: 'env_var',
      approved,
    });

    const cmdName = String(command ?? '').trim();
    if (!cmdName) {
      throw new SecretVaultError('Subprocess env injection requires an explicit command name');
    }
    if (!binding.allowedTools?.includes(cmdName)) {
      throw new SecretVaultError(
        `Command "${cmdName}" is not in allowedTools for {{secret:${secretHandle}}}`,
        { command: cmdName, allowedTools: binding.allowedTools },
      );
    }
    const envVarName = binding.envVarName || secretHandle.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    const rawSecret = await this._consume(binding, usageKey);

    return {
      envVarName,
      env: { ...baseEnv, [envVarName]: rawSecret },
    };
  }

  clearRunUsage(runId) {
    const prefix = JSON.stringify([runId || 'anon']).slice(0, -1) + ',';
    for (const key of this._runUsage.keys()) {
      if (key.startsWith(prefix)) this._runUsage.delete(key);
    }
  }
}

/** Owner-approved API credentials. Only the owner route can grant, renew, rotate or revoke. */
import { ConflictError, PolicyDeniedError, SecretVaultError, ValidationError } from '../shared/errors.js';
import { createPrefixedId } from '../shared/ids.js';
import { assertPublicAnswers } from '../security/browser-boundary.js';
import { apiCredential, apiProjection, apiScope, performVaultGet } from './vault-api.js';

const DAY = 86_400_000;
const deny = (code = 'VAULT_ACCESS_CHANGED') => { throw new PolicyDeniedError(code); };
const input = valid => { if (!valid) throw new ValidationError('VAULT_INVALID_REQUEST'); };
const only = (body, keys) => input(Object.keys(body).every(k => keys.includes(k)));
const sameBot = (row, bot) => bot && row.botId === bot.id && bot.createdAt === row.botCreatedAt;

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('VAULT_CANCELLED'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createTrustVault(services, overrides = {}) {
  const { sealedVault: sealed, repository, redactor, eventBus, killSwitch, auditLedger } = services;
  const now = () => (overrides.clock ?? sealed.clock ?? (() => new Date()))().getTime();
  const active = new Map();
  const botVersions = new Map();
  let epoch = 0;
  let disposed = false;
  const ready = () => Boolean(!disposed && sealed?.listApiEntries && repository?.getBot && redactor?.scrubString);
  const check = (version, signal) => {
    if (!ready() || epoch !== version || signal?.aborted) deny();
  };
  const cancel = id => active.get(id)?.controller.abort();
  function reset() {
    epoch++;
    for (const id of active.keys()) cancel(id);
  }
  const stopWipe = sealed?.onVaultWipe?.(reset);
  const stopEvents = eventBus?.subscribe?.(({ type, payload }) => {
    if (!['bot/updated', 'bot/archived'].includes(type)) return;
    const id = payload?.bot?.id || payload?.botId;
    for (const [key, job] of active) if (id === job.botId) cancel(key);
  });
  const runnable = bot => bot?.createdAt && bot.status === 'active' && bot.governance?.defaultMode !== 'dry_run'
    && bot.governance?.riskOverrides?.L4 !== 'dry_run'
    && !killSwitch?.isBotPaused?.(bot.id) && !killSwitch?.isGlobalPaused?.();
  function checkBot(bot) {
    if (!runnable(bot)) deny('VAULT_DOT_NOT_ACTIVE');
    killSwitch?.assertCanRun?.(bot.id);
  }
  function lookup(id) {
    const row = sealed.listApiEntries().find(r => r.id === id);
    if (!row) deny();
    return row;
  }
  function describe(row, bot, owner = false) {
    const { id, kind, endpoint, remaining, expiresAt, output, field, revision, botId, last } = row;
    const status = !sameBot(row, bot) ? 'unbound' : !runnable(bot) ? 'paused'
      : Date.parse(expiresAt) <= now() ? 'expired' : !row.hasCredential ? 'pending'
      : remaining === 0 ? 'exhausted' : 'ready';
    return {
      id, kind, endpoint, status, remaining, expiresAt, output, ...(field ? { field } : {}),
      ...(owner ? { revision, botId, last, hasCredential: row.hasCredential, busy: active.has(id) } : {}),
    };
  }
  async function snapshot() {
    const unavailable = { available: false, entries: [], bots: [] };
    if (!ready()) return unavailable;
    try {
      const bots = await repository.listBots();
      const entries = sealed.listApiEntries().map(r => describe(r, bots.find(b => b.id === r.botId), true));
      return {
        available: true, persistent: Boolean(sealed.vaultPath), entries,
        bots: bots.map(bot => ({ id: bot.id, name: bot.name, active: Boolean(runnable(bot)) })),
      };
    } catch { return unavailable; }
  }
  async function log(row, action, actor = 'user', code = '') {
    try { eventBus?.publish?.('vault/updated', { api: true }); } catch {}
    // Deliberately omit URL, fields, username, response and transport error details.
    try {
      await auditLedger?.append({
        actor, botId: row.botId, actionType: 'vault.' + action, riskTier: 'L4',
        policyDecision: actor === 'user' ? 'approved_by_user' : 'allowed',
        redactedSummary: [row.id, row.kind, action, code].filter(Boolean).join(' '),
      });
    } catch { /* Do not undo a revocation if the audit store is offline. */ }
  }

  async function request(bot, body, actor) {
    checkBot(bot);
    const scope = apiScope(body, redactor);
    const rows = sealed.listApiEntries();
    let row = rows.find(r => sameBot(r, bot) && scope.kind === r.kind && r.endpoint === scope.endpoint);
    if (!row || (!row.hasCredential && Date.parse(row.expiresAt) <= now())) {
      const pending = rows.filter(r => sameBot(r, bot) && !r.hasCredential && Date.parse(r.expiresAt) > now());
      if (pending.length >= 8 || (!row && rows.length >= 128)) deny('VAULT_REQUEST_LIMIT');
      row = {
        id: row?.id ?? createPrefixedId('vlt'), revision: createPrefixedId('rev'),
        botId: bot.id, botCreatedAt: bot.createdAt, ...scope, remaining: 0,
        expiresAt: new Date(now() + DAY).toISOString(), output: 'status', field: '', last: null,
      };
      sealed.saveApiEntry(row);
      await log(row, 'request', actor);
    }
    const entry = describe(row, bot);
    if (entry.status === 'ready') return { entry, ownerAction: null };
    const visualSpec = { blocks: [{ type: 'vault_request', requestId: entry.id }] };
    return { entry, ownerAction: 'open_vault', visualSpec,
      markdownFence: '\x60\x60\x60dsh-visual\n' + JSON.stringify(visualSpec) + '\n\x60\x60\x60' };
  }

  async function use(bot, id, callerSignal, actor) {
    checkBot(bot);
    const row = lookup(id);
    if (describe(row, bot).status !== 'ready') deny('VAULT_GRANT_REQUIRED');
    if (active.has(id)) throw new ConflictError('VAULT_BUSY');
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(overrides.timeoutMs ?? 12_000);
    const signal = AbortSignal.any([controller.signal, timeout, callerSignal].filter(Boolean));
    const version = epoch;
    active.set(id, { controller, botId: bot.id });
    const unregister = killSwitch?.registerRunController?.('api:' + id, bot.id, controller);
    const current = () => {
      check(version, callerSignal);
      if (controller.signal.aborted) deny();
      const fresh = lookup(id);
      if (fresh.revision !== row.revision || !sameBot(fresh, bot)) deny();
      checkBot(bot);
      return fresh;
    };
    try {
      const url = new URL(row.endpoint);
      let result;
      let pinned;
      try {
        pinned = await abortable(assertPublicAnswers(url.hostname, overrides.resolve), signal);
      } catch {
        result = { ok: false, code: timeout.aborted ? 'timeout' : 'dns_failed' };
      }
      if (pinned) {
        const updated = await repository.getBot(bot.id);
        const fresh = current();
        if (signal.aborted || describe(fresh, updated).status !== 'ready') deny();
        // Debit before handing anything to the network. A timeout may already have reached the server.
        fresh.remaining--;
        fresh.last = { at: new Date(now()).toISOString(), code: 'started' };
        sealed.saveApiEntry(fresh);
        try {
          result = await sealed.withApiCredentialForHostOnly(id, fresh.revision, credential =>
            performVaultGet({ entry: fresh, credential, pinned, signal, redactor, get: overrides.get }));
        } catch {
          result = { ok: false, code: timeout.aborted ? 'timeout' : 'network_error' };
        }
      }
      const latest = current();
      latest.last = { at: new Date(now()).toISOString(), code: result.code, status: result.status ?? null };
      sealed.saveApiEntry(latest);
      await log(latest, 'use', actor, result.code);
      return { result, entry: describe(current(), bot) };
    } finally {
      unregister?.();
      active.delete(id);
    }
  }

  async function agent(body) {
    const { botId, action, id, signal } = body;
    const version = epoch;
    check(version, signal);
    const keys = ['botId', 'action', 'signal'];
    only(body, keys.concat(action === 'request' ? ['kind', 'endpoint'] : ['id']));
    input(typeof botId === 'string' && botId);
    const botVersion = botVersions.get(botId);
    const bot = await repository.getBot(botId);
    check(version, signal);
    if (botVersions.get(botId) !== botVersion) deny();
    if (!bot?.createdAt || bot.id !== botId) deny();
    if (action === 'status') {
      return { entries: sealed.listApiEntries()
        .filter(row => sameBot(row, bot) && (id === undefined || row.id === id)).map(row => describe(row, bot)) };
    }
    if (action === 'request') return request(bot, body, 'bot_worker');
    if (action === 'use') return use(bot, id, signal, 'bot_worker');
    deny();
  }

  async function revokeBot(botId) {
    input(typeof botId === 'string' && botId);
    if (!ready()) return 0;
    botVersions.set(botId, (botVersions.get(botId) ?? 0) + 1);
    const rows = sealed.listApiEntries().filter(row => row.botId === botId);
    sealed.deleteApiEntries(new Set(rows.map(row => row.id)));
    for (const row of rows) cancel(row.id);
    for (const row of rows) await log(row, 'revoke');
    return rows.length;
  }

  async function handle(body, signal) {
    const version = epoch;
    check(version, signal);
    const { action, id, revision } = body;
    const keys = ['action', 'id', 'revision'];
    let response = {};
    if (action === 'vault.card') {
      only(body, ['action', 'id', 'botId']);
      const vault = await snapshot();
      check(version, signal);
      const entry = vault.entries.find(r => r.id === id && r.botId === body.botId && r.status !== 'unbound');
      return { vault: { ...vault, entries: entry ? [entry] : [], bots: vault.bots.filter(b => b.id === entry?.botId) } };
    }
    if (action === 'vault.request') {
      only(body, ['action', 'kind', 'endpoint', 'botId']);
      input(typeof body.botId === 'string' && body.botId);
      const botVersion = botVersions.get(body.botId);
      const bot = await repository.getBot(body.botId);
      check(version, signal);
      if (botVersions.get(body.botId) !== botVersion) deny();
      if (bot?.id !== body.botId) deny();
      const { entry } = await request(bot, body, 'user');
      response = { entry };
    } else {
      const existing = lookup(id);
      if (existing.revision !== revision) deny();
      if (action === 'vault.revoke') {
        only(body, keys);
        sealed.deleteApiEntries(new Set([id]));
        cancel(id);
        await log(existing, existing.hasCredential ? 'revoke' : 'decline');
      } else {
        const bot = await repository.getBot(existing.botId);
        check(version, signal);
        checkBot(bot);
        const row = lookup(id);
        if (!sameBot(row, bot) || row.revision !== revision) deny();
        if (action === 'vault.check') {
          only(body, keys);
          response = await use(bot, id, signal, 'user');
        } else {
          const renew = action === 'vault.renew';
          input(renew || action === 'vault.grant');
          only(body, keys.concat(['limit', 'ttlDays', 'output', 'field'], renew ? [] : ['username', 'value']));
          if ((renew && !row.hasCredential) || (!row.hasCredential && Date.parse(row.expiresAt) <= now())) deny();
          const { limit = 1, ttlDays = 1 } = body;
          input(Number.isInteger(limit) && limit >= 1 && limit <= 100 && [1, 7, 30, 90].includes(ttlDays));
          const projection = apiProjection(body, redactor);
          const credential = renew ? undefined : apiCredential(body, { ...row, ...projection });
          sealed.saveApiEntry({
            ...row, ...projection, revision: createPrefixedId('rev'), remaining: limit,
            expiresAt: new Date(now() + DAY * ttlDays).toISOString(), last: null,
          }, credential);
          cancel(id);
          await log(row, renew ? 'renew' : row.hasCredential ? 'rotate' : 'grant');
        }
      }
    }
    return { ...response, vault: await snapshot() };
  }

  // Never forward untrusted provider, parser or storage errors through the host boundary.
  const guarded = fn => async (...args) => {
    try { return await fn(...args); }
    catch (error) {
      if ((error instanceof PolicyDeniedError || error instanceof ValidationError || error instanceof ConflictError)
        && /^VAULT_[A-Z_]+$/.test(error.message)) throw error;
      throw new SecretVaultError('VAULT_UNAVAILABLE');
    }
  };
  return {
    snapshot, agent: guarded(agent), handle: guarded(handle), revokeBot: guarded(revokeBot), reset,
    dispose() { disposed = true; reset(); stopWipe?.(); stopEvents?.(); },
  };
}

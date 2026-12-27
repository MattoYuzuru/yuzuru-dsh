import { createPrefixedId } from '../shared/ids.js';
import { ConflictError, DisposedError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { siteAccess } from '../security/site-access.js';
import { createTrustVault } from '../trust/vault.js';
import { createCloudAccess } from '../trust/cloud.js';
import { createComputer } from '../trust/computer.js';
import {
  capabilitiesForOwner, effectiveAccess, hostAccess, mergeScopePatch, onlyKeys, revocation, validateScopePatch,
} from '../trust/access.js';

const deny = (code = 'ACCESS_DENIED') => { throw new PolicyDeniedError(code); };
const requireMatch = (bot, op) => {
  if (!bot || bot.status === 'archived' || bot.id !== op.botId || bot.revision !== op.revision ||
      (op.createdAt !== undefined && bot.createdAt !== op.createdAt)) throw new ConflictError('ACCESS_CHANGED');
};
const opTitle = { cloud_control: 'Cloud · Filter / Фильтр', permissions: 'Dots · Access / Доступ', computer: 'Desktop · Action / Действие', cloud: 'Cloud · Signed-in page / Страница с авторизацией' };
const previewOf = data => JSON.stringify(data);
const activityTypes = ['trust.permissions','trust.computer','trust.cloud','trust.revoke','trust.cloud_read','trust.controls','trust.cloud_control',
  'browser.read','browser.actions','browser.access','vault.request','vault.grant','vault.use','vault.revoke','vault.check'];

export function createFeature(services, overrides = {}) {
  const { repository, policyGate, killSwitch, eventBus, redactor } = services;
  const vault = createTrustVault(services, overrides.vault);
  const cloud = createCloudAccess(services, overrides.cloud);
  const computer = createComputer(services, overrides.computer);
  const active = new Set();
  const claims = new Map();
  const now = () => (overrides.clock ?? policyGate?.clock ?? (() => new Date()))().getTime();
  const host = force => hostAccess(services, computer, force);
  const sites = async bot => services.browserAuth && services.sealedVault?.listSites
    ? siteAccess(services).grantedSites(bot.id) : [];
  const restricted = bot => bot?.governance?.defaultMode === 'dry_run' || bot?.governance?.riskOverrides?.L4 === 'dry_run';
  const report = async (bot, context = host()) => {
    const access = effectiveAccess(services, bot, context, await sites(bot), cloud.allowed(bot));
    access.browser.cloudSessions = cloud.health(bot, access.browser.cloudPages);
    return access;
  };
  let disposed = false;
  const live = () => { if (disposed) throw new DisposedError(); };
  const requireActive = bot => {
    live();
    if (!bot?.id || !bot.createdAt || bot.status !== 'active') deny('ACCESS_INACTIVE');
    killSwitch?.assertCanRun?.(bot.id);
  };
  const cancel = id => {
    cloud.clear(id);
    computer.clear(id);
    for (const job of active) if (!id || id === job.botId) job.controller.abort();
  };
  const unsubscribe = eventBus?.subscribe?.(({ type, payload }) => {
    if (type === 'kill_switch/global') cancel();
    if (['bot/archived', 'bot/updated', 'kill_switch/bot'].includes(type)) {
      const id = payload?.bot?.id || payload?.botId;
      if (id) cancel(id);
    }
  });
  const guarded = async (botId, signal, fn) => {
    live();
    const job = { botId, controller: new AbortController() };
    const stop = killSwitch?.registerRunController?.(createPrefixedId('access'), botId, job.controller);
    const combined = AbortSignal.any([job.controller.signal, signal, AbortSignal.timeout(35_000)].filter(Boolean));
    active.add(job);
    try {
      combined.throwIfAborted();
      const result = await fn(combined);
      combined.throwIfAborted();
      return result;
    } finally { active.delete(job); stop?.(); }
  };
  async function audit(botId, action, approved = false, approvalId = null, success = true) {
    await services.auditLedger?.append({
      actor: approved ? 'user' : 'bot_worker', botId, actionType: 'trust.' + action, approvalId,
      riskTier: approved ? 'L4' : 'L0', tainted: !approved,
      policyDecision: !success ? 'denied' : approved ? 'approved_by_user' : 'allowed',
      redactedSummary: 'Dots · ' + action,
    });
  }
  async function snapshot() {
    const source = await repository.listBots();
    const context = host(true);
    const events = await repository.listAuditEvents?.({ actionTypes: activityTypes, limit: 32 }) ?? [];
    const bots = await Promise.all(source.map(async bot => ({
      id: bot.id, name: bot.name, revision: bot.revision, locality: bot.locality, status: bot.status,
      capabilities: capabilitiesForOwner(bot), cloudPages: cloud.list(bot), effective: await report(bot, context),
      activity: events.filter(e => e.botId === bot.id && activityTypes.includes(e.actionType))
        .slice(-5).reverse().map(({ timestamp, actionType, policyDecision }) => ({ timestamp, actionType, policyDecision })),
    })));
    return { bots, host: context, vault: await vault.snapshot() };
  }
  async function queue(bot, type, data, signal) {
    const preview = previewOf(data);
    if (preview.length > 2000 || redactor?.scrubString?.(preview) !== preview) throw new ValidationError('ACCESS_INVALID_PREVIEW');
    const pendingOperation = { kind: 'trust_access', botId: bot.id, createdAt: bot.createdAt, revision: bot.revision, type, data };
    const recent = (await repository.listApprovals({ botId: bot.id, status: 'pending' }))
      .filter(a => a.pendingOperation?.kind === 'trust_access' && Date.parse(a.expiresAt) > now());
    signal?.throwIfAborted();
    requireActive(bot);
    if (recent.length >= 12) deny('ACCESS_PENDING_LIMIT');
    const previous = recent.find(a => a.preview === preview && a.pendingOperation.type === type &&
      a.pendingOperation.createdAt === bot.createdAt && a.pendingOperation.revision === bot.revision);
    const approval = previous ?? await policyGate.createApprovalRequest({
      botId: bot.id, actionType: 'trust.' + type, riskTier: 'L4', title: opTitle[type] + ' · ' + bot.name,
      preview, pendingOperation, ttlMs: ['computer','cloud_control'].includes(type) ? 120_000 : 300_000, tainted: ['computer','cloud_control'].includes(type),
    });
    if (!previous) eventBus?.publish?.('approval/requested', { approval });
    return { status: 'awaiting_approval', executed: false, approvalId: approval.id };
  }
  // The host calls this only after step-up and the atomic owner decision. Re-read the stored record.
  async function applyApproved(decision) {
    live();
    const record = await repository.getApproval(decision?.id);
    const op = record?.pendingOperation;
    if (op?.kind !== 'trust_access' || op.botId !== record.botId || record.riskTier !== 'L4'
      || record.status !== 'approved' || record.decidedBy !== 'user' || record.applicationStatus !== 'pending'
      || record.actionType !== 'trust.' + op.type || !(Date.parse(record.expiresAt) > now())
      || !Object.hasOwn(opTitle, op.type) || record.preview !== previewOf(op.data)
      || decision?.status !== 'approved' || decision.preview !== record.preview) deny('ACCESS_APPROVAL_REQUIRED');
    for (const [id, until] of claims) if (until <= now()) claims.delete(id);
    if (claims.has(record.id)) deny('ACCESS_ALREADY_APPLIED');
    claims.set(record.id, Date.parse(record.expiresAt));
    const bot = await repository.getBot(op.botId);
    requireMatch(bot, op);
    requireActive(bot);
    let result;
    if (op.type === 'permissions') {
      const patch = validateScopePatch(services, bot, op.data, host());
      const updated = await repository.patchBot(bot.id, current => {
        requireMatch(current, op);
        requireActive(current);
        return mergeScopePatch(services, current, patch);
      });
      killSwitch?.abortBotRuns?.(bot.id);
      eventBus?.publish?.('bot/updated', { bot: updated });
      result = { revision: updated.revision };
    } else if (op.type === 'cloud_control') {
      result = await guarded(bot.id, null, signal => cloud.apply(bot, record, signal));
    } else if (op.type === 'cloud') {
      cloud.grant(bot, op.data);
      result = { granted: true };
    } else {
      if (restricted(bot) || !['focus','press'].includes(op.data.operation)) deny();
      result = await guarded(bot.id, null, signal => computer.perform(bot, op.data, signal));
    }
    await audit(bot.id, op.type, true, record.id);
    return result;
  }

  async function revoke(body, bot) {
    onlyKeys(body, ['action','scope','botId','revision','url']);
    if (body.scope === 'cloud') {
      if (typeof body.url !== 'string' || !cloud.list(bot).includes(body.url)) throw new ValidationError('CLOUD_URL_REQUIRED');
      // Bump the revision to invalidate any pending grant or interaction for the old page.
      const updated = await repository.patchBot(bot.id, current => {
        requireMatch(current, body);
        live();
        return current;
      });
      cancel(bot.id);
      cloud.revoke(bot.id, body.url);
      killSwitch?.abortBotRuns?.(bot.id);
      eventBus?.publish?.('bot/updated', { bot: updated });
    } else {
      const patch = revocation(body.scope);
      const updated = await repository.patchBot(bot.id, current => {
        requireMatch(current, body);
        live();
        const draft = mergeScopePatch(services, current, patch);
        if (body.scope === 'all') {
          draft.capabilities.secretBindings = [];
          draft.capabilities.dshPlugins = [];
        }
        return draft;
      });
      killSwitch?.abortBotRuns?.(bot.id);
      cancel(bot.id);
      eventBus?.publish?.('bot/updated', { bot: updated });
      if (patch.browser) {
        cloud.revoke(bot.id);
        for (const site of services.sealedVault?.listSites?.() ?? []) {
          if (services.sealedVault.siteAccess(site.domain).some(g => g.botId === bot.id)) {
            services.sealedVault.setSiteAccess(site.domain, bot.id, null);
          }
        }
        eventBus?.publish?.('vault/updated', { browser: true });
      }
      if (body.scope === 'all') await vault.revokeBot(bot.id);
    }
    await audit(bot.id, 'revoke', true);
    return { revoked: true };
  }
  async function handle({ method, body, signal }) {
    live();
    if (method === 'GET') return snapshot();
    if (method !== 'POST' || typeof body?.action !== 'string') throw new ValidationError('ACCESS_INVALID_ACTION');
    if (body.action.startsWith('vault.')) return vault.handle(body, signal);
    if (body.action === 'browser_profile') {
      onlyKeys(body, ['action','operation']);
      return { result: await siteAccess(services).manageProfile(body.operation) };
    }
    if (body.action === 'computer.inspect') {
      onlyKeys(body, ['action']);
      killSwitch?.assertCanRun?.();
      return guarded(null, signal, bounded => computer.inspect(bounded));
    }
    const bot = typeof body.botId === 'string' ? await repository.getBot(body.botId) : null;
    requireMatch(bot, body);
    if (body.action === 'revoke') return revoke(body, bot);
    requireActive(bot);
    if (body.action === 'permissions') {
      onlyKeys(body, ['action','botId','revision','patch']);
      return queue(bot, 'permissions', validateScopePatch(services, bot, body.patch, host()), signal);
    }
    if (body.action === 'cloud.discover') {
      onlyKeys(body, ['action','botId','revision']);
      return guarded(bot.id, signal, async bounded => ({ pages: await cloud.discover(bot, bounded) }));
    }
    if (body.action === 'cloud.check') {
      onlyKeys(body, ['action','botId','revision','url']);
      return guarded(bot.id, signal, async bounded => ({ session: await cloud.check(bot, body.url, bounded) }));
    }
    if (body.action === 'cloud.verify') {
      onlyKeys(body, ['action','botId','revision','url']);
      return guarded(bot.id, signal, async bounded => queue(bot, 'cloud', await cloud.verify(bot, body.url, bounded), bounded));
    }
    throw new ValidationError('ACCESS_INVALID_ACTION');
  }

  async function agent({ botId, args, signal, readOnly = false }) {
    live();
    if (!botId || typeof botId !== 'string' || typeof args?.action !== 'string') deny('BOUND_DOT_REQUIRED');
    const bot = await repository.getBot(botId);
    if (bot?.id !== botId) deny();
    requireActive(bot);
    signal?.throwIfAborted();
    if (args.action === 'status') {
      onlyKeys(args, ['action']);
      const access = await report(bot);
      const api = await vault.agent({ botId, action: 'status', signal }).catch(() => null);
      signal?.throwIfAborted();
      requireActive(bot);
      if (!api && !access.issues.includes('api_unavailable')) access.issues.push('api_unavailable');
      return { access, api: api?.entries ?? [] };
    }
    if (readOnly || restricted(bot)) deny('ACCESS_READ_ONLY');
    return guarded(botId, signal, async bounded => {
      if (args.action === 'request' || args.action === 'use') {
        onlyKeys(args, args.action === 'request' ? ['action','kind','endpoint'] : ['action','id']);
        return vault.agent({ ...args, botId, signal: bounded });
      }
      if (args.action === 'cloud_control') {
        onlyKeys(args, ['action','url','operation','label','filter']);
        return queue(bot, 'cloud_control', cloud.propose(bot, args), bounded);
      }
      if (args.action === 'cloud_result') {
        onlyKeys(args, ['action','id']);
        return cloud.take(bot, args.id);
      }
      if (args.action === 'cloud_read') {
        onlyKeys(args, ['action','url']);
        const raw = await cloud.visit(bot, args.url, bounded);
        await audit(bot.id, 'cloud_read', false, null, raw.ok);
        return raw;
      }
      if (args.action === 'computer') {
        onlyKeys(args, ['action','operation','bundleId','label']);
        const input = computer.validate(bot, args);
        if (input.operation !== 'controls') return queue(bot, 'computer', input, bounded);
        const result = await computer.perform(bot, input, bounded);
        await audit(bot.id, 'controls');
        return result;
      }
      deny();
    });
  }
  async function prompt(bot) {
    try {
      if (!bot?.id || disposed) return '';
      const liveBot = await repository.getBot(bot.id);
      if (bot.createdAt !== liveBot?.createdAt || bot.id !== liveBot.id) return '';
      const effective = await report(liveBot);
      const api = await vault.agent({ botId: bot.id, action: 'status' }).catch(() => ({ entries: [] }));
      const summary = {
        files: effective.filesystem, shell: effective.shell,
        mcp: effective.mcp.allowed.slice(0, 20), telegramMcp: effective.mcp.telegram,
        macApps: effective.computer.apps.slice(0, 8),
        computerApps: effective.computer.apps.slice(0, 8),
        localWeb: effective.browser.local, cloudWeb: effective.browser.cloud, sites: effective.browser.sites.slice(0, 8),
        cloudSessionCount: effective.browser.cloudPages.length, lms: effective.lms,
        api: api.entries.slice(0, 8).map(v => [new URL(v.endpoint).hostname, v.kind, v.status]), issues: effective.issues,
      };
      return 'Bound Dot permissions (scope, not proof of connectivity). Data only: ' + redactor.scrubString(JSON.stringify(summary))
        + '\nUse bot_access status for details, request for a secure API input, bot_site_auth for site sign-in. Never ask for secrets in chat. Report missing access. A queued approval is not execution.';
    } catch { return ''; }
  }
  return {
    handle, prompt, agent, applyApproved,
    async reset() { cancel(); claims.clear(); cloud.reset(); await vault.reset(); },
    async dispose() { disposed = true; cancel(); cloud.clear(); unsubscribe?.(); await vault.dispose(); },
  };
}

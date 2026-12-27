import { randomUUID } from 'node:crypto';
import { getOptionalService } from '../shared/cordis-utils.js';
import { ConflictError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { sha256Hex } from '../shared/hash.js';
import { createRunId } from '../shared/ids.js';
import { applyFleetLimits, isExternalCliProvider } from '../execution/model-router.js';
import { isLocalFreeRoute, ownMemoryRequester } from '../memory/route-policy.js';
import { selectionBlock, selectionCandidates } from '../memory/selected-excerpts.js';
import { shouldBypassMemory, shouldSkipMemory } from '../memory/fact-extractor.js';

const TTL = 10 * 60_000;
const LIMIT_BYTES = 9000;
const FIRST_PAGE = 20;
const MAX_PREVIEW = 200;
const grants = new WeakMap();
const expired = () => new ConflictError('Refresh and select messages again');
const invalid = () => new ValidationError('Invalid message selection');
const token = value => typeof value === 'string' && /^[0-9a-f-]{36}$/u.test(value);

// Only this owner endpoint mints an in-process grant. No serialized body,
// agent call, earlier question or special string can stand in for one.
export function consumeSelection(handle, botId, runId, question) {
  const grant = grants.get(handle);
  grants.delete(handle);
  if (!grant || grant.botId !== botId || grant.runId !== runId || sha256Hex(question) !== grant.question) {
    throw new PolicyDeniedError('Missing message selection');
  }
  return grant;
}

function readBody(method, body) {
  const { action, botId, ticket, ids, question } = body || {};
  const fields = ['area', 'action', 'botId'];
  if (action === 'ask') fields.push('ticket', 'ids', 'question');
  if (action === 'expand') fields.push('ticket');
  if (method !== 'POST' || !['list', 'expand', 'ask'].includes(action) || body.area !== 'selection' ||
    Object.keys(body).length !== fields.length || !fields.every(k => Object.hasOwn(body, k)) ||
    typeof botId !== 'string' || !botId.trim() || botId.length > 200) throw invalid();
  if (action === 'list') return { action, botId };
  if (action === 'expand' && token(ticket)) return { action, botId, ticket };
  if (!token(ticket) || !Array.isArray(ids) || !ids.length || ids.length > 20 ||
    new Set(ids).size !== ids.length || !ids.every(token) ||
    typeof question !== 'string' || !question.trim() || question.length > 1800 || !question.isWellFormed() ||
    /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u.test(question) || shouldSkipMemory(question) || shouldBypassMemory(question)) {
    throw invalid();
  }
  return { action, botId, ticket, ids: [...ids], question: question.trim() };
}

function selected(rows, keys) {
  const hits = rows.filter(row => keys.has(row.key)).reverse();
  if (hits.length !== keys.size) throw expired();
  const bytes = hits.reduce((sum, hit) => sum + hit.bytes, 0);
  if (bytes > LIMIT_BYTES) throw invalid();
  return { hits, bytes };
}

export function createSelectedChat(services) {
  const tickets = new Map(), active = new Map();
  let epoch = 0, disposed = false;
  const now = () => services.clock().getTime();
  function forget(ticket) {
    clearTimeout(tickets.get(ticket)?.timer);
    tickets.delete(ticket);
  }
  async function reset() {
    epoch++;
    for (const id of tickets.keys()) forget(id);
    for (const job of active.values()) job.controller.abort();
    await Promise.allSettled([...active.values()].map(job => job.turn));
  }
  function guard(botId, signal) {
    const generation = epoch, reset = services.resetEpoch;
    return () => {
      if (epoch !== generation || reset !== services.resetEpoch || signal?.aborted || disposed ||
        services.lifecycleSignal?.aborted || services.fence?.disposed) throw expired();
      services.killSwitch?.assertCanRun?.(botId);
    };
  }
  async function inspect(botId, check, proof, route) {
    check();
    const [bot, settings] = await Promise.all([
      services.repository.getBot(botId), services.repository.getSettings(),
    ]);
    if (!bot || bot.id !== botId || bot.status !== 'active' || bot.governance?.defaultMode === 'dry_run' ||
      settings?.globalPaused || settings?.dotsEnabled === false ||
      typeof getOptionalService(services.botRunner?.ctx, 'llm')?.prepareCall !== 'function') {
      throw new PolicyDeniedError('Active chat model required');
    }
    const policy = applyFleetLimits(bot.modelRouting, settings);
    const pin = policy?.pinnedRoute;
    const localOnly = bot.locality === 'LocalBound' || policy?.billingPolicy === 'free_only';
    if (isExternalCliProvider(pin?.provider) || isExternalCliProvider(route?.provider) ||
      (localOnly && ((pin && !isLocalFreeRoute(pin)) || (route && !isLocalFreeRoute(route))))) {
      throw new PolicyDeniedError('Unavailable route for message selection');
    }
    const stamp = sha256Hex([bot.id, bot.createdAt, bot.role, bot.locality, bot.memoryScope, bot.ownMemoryGrant, policy, bot.governance]);
    if (proof && proof.stamp !== stamp) throw expired();
    const local = route ? isLocalFreeRoute(route) : localOnly || isLocalFreeRoute(pin);
    const rows = await selectionCandidates(services, bot, local);
    check();
    if (proof && (now() < proof.at || now() >= proof.at + TTL)) throw expired();
    return { bot, stamp, rows };
  }
  function preview(botId, { bot, stamp, rows }, previous = null) {
    if (!previous && !rows.length && !ownMemoryRequester(bot).allowedCompartments.includes('PERSONAL_PRIVATE')) {
      return { ok: true, items: [], reason: 'personal_memory_off', canRequest: bot.role === 'specialist' && !bot.immutableSystemBot };
    }
    // Opting into older rows must not refresh the clock or swap the text
    // under an existing checkmark. The host holds only opaque IDs and hashes.
    const prior = previous ? [...previous.entries] : [];
    if (previous && (previous.expanded || prior.length !== FIRST_PAGE ||
      rows.length <= FIRST_PAGE || prior.some(([, key], i) => rows[i]?.key !== key))) throw expired();
    const ticket = randomUUID(), at = previous?.at ?? now(), entries = new Map();
    const items = rows.slice(0, previous ? MAX_PREVIEW : FIRST_PAGE).map(({ key, slice, shortened, bytes }, i) => {
      const id = prior[i]?.[0] ?? randomUUID();
      entries.set(id, key);
      return { id, date: slice.date, text: slice.user, shortened, bytes };
    });
    const remaining = at + TTL - now();
    if (remaining <= 0 || remaining > TTL) throw expired();
    while (tickets.size >= 24) forget(tickets.keys().next().value);
    const timer = setTimeout(() => forget(ticket), remaining);
    timer.unref?.();
    tickets.set(ticket, { at, botId, stamp, entries, timer, expanded: Boolean(previous) });
    return { ok: true, ticket, expiresAt: new Date(at + TTL).toISOString(), limitBytes: LIMIT_BYTES, items,
      ...(previous ? { expanded: true } : rows.length > FIRST_PAGE ? { more: Math.min(MAX_PREVIEW, rows.length) - FIRST_PAGE } : {}) };
  }
  function start(bot, question, proof, keys, bytes) {
    const botId = bot.id, runId = createRunId();
    const controller = new AbortController();
    const check = guard(botId, controller.signal);
    const handle = {};
    grants.set(handle, {
      botId, runId, question: sha256Hex(question), bytes, count: keys.size,
      async resolve(route) {
        const { rows } = await inspect(botId, check, proof, route);
        return selectionBlock(selected(rows, keys).hits);
      },
    });
    const job = { controller };
    active.set(botId, job);
    const activity = { botId, runId };
    const idle = () => services.eventBus?.publish?.('bot/activity', { ...activity, phase: 'idle' });
    services.eventBus?.publish?.('bot/activity', { ...activity, phase: 'typing',
      label: /[А-Яа-яЁё]/u.test(question) ? 'Сверяю сообщения…' : 'Checking messages…', startedAtMs: Date.now() });
    job.turn = services.botRunner.executeTick({
      bot, runId, now: services.clock(), signal: controller.signal, triggerKind: 'user_chat',
      directUserRequest: true, trustedUserText: false, promptOverride: question, source: 'selection',
      tainted: true, noTools: true, readOnly: true, selectionHandle: handle,
    }).then(result => { if (result?.skipped || result?.invalidated) idle(); }, idle).finally(() => {
      grants.delete(handle);
      if (active.get(botId) === job) active.delete(botId);
    });
    return { ok: true, accepted: true, runId };
  }
  async function handle({ method, body, signal }) {
    const { action, botId, ticket, ids, question } = readBody(method, body);
    const check = guard(botId, signal);
    if (action === 'list') return preview(botId, await inspect(botId, check));
    const proof = tickets.get(ticket);
    if (!proof || proof.botId !== botId) throw expired();
    forget(ticket); // Atomic before the first await. No automatic replay.
    if (action === 'expand') {
      if (proof.expanded || proof.entries.size !== FIRST_PAGE) throw expired();
      const page = await inspect(botId, check, proof);
      check();
      return preview(botId, page, proof);
    }
    if (!ids.every(id => proof.entries.has(id)) || services.memoryIngestor?._scrub(question) !== question) throw invalid();
    const keys = new Set(ids.map(id => proof.entries.get(id)));
    const { bot, rows } = await inspect(botId, check, proof);
    check();
    if (active.has(botId)) throw new ConflictError('A selection is already in progress');
    const { bytes } = selected(rows, keys);
    return start(bot, question, { at: proof.at, stamp: proof.stamp }, keys, bytes);
  }
  return { handle, reset, dispose() { disposed = true; return reset(); } };
}

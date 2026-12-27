import { computeStateHash } from '../shared/hash.js';
import { ASSIGNMENT_POLL_MS as POLL_MS } from '../governor/assignment-lookahead.js';
import { createMissionId, createRunId } from '../shared/ids.js';
import { ConflictError, DisposedError, NotFoundError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { assignmentRequestBytes } from '../execution/assignment-context.js';
import { searchMode } from '../execution/owner-search.js';
import { assignmentExcerpt, checkChatAssignment, checkChatText } from './chat-assignment.js';
import {
  assignmentSpec, assignmentDate, assignmentText, markAssignment, checkpointPrompt, checkpointResult,
} from './assignment-state.js';

const terminal = m => ['cancelled', 'completed'].includes(m.status);
const expired = (m, now) => m.deadlineAt && +now >= Date.parse(m.deadlineAt);
const ready = m => m.steps.length > 0 && m.steps.every(s => s.status === 'done' && s.checkpointNote);
const resetStall = () => ({ recentProgressHashes: [], recentToolFingerprints: [], stallReason: null });
const later = (now, start) => new Date(Math.max(+now, Date.parse(start))).toISOString();
const stepsFor = criteria => criteria.map(title => ({ title, locality: 'LocalBound' }));

/**
 * A mission and its scheduling claim share one CAS row. Persist the run id before
 * worker admission, advance the next date only after recording the result. A
 * missing final write is ambiguous on restart, so it requires owner inspection.
 */
export function createAssignments(services, overrides = {}) {
  const { repository, killSwitch, botRunner, redactor, eventBus, auditLedger } = services;
  const clock = overrides.clock ?? repository?.clock ?? (() => new Date());
  const tasks = new Map();
  const creating = new Map();
  let interval = null, sweep = null, generation = 0, disposed = false;

  function live(epoch) {
    if (disposed || epoch !== generation) throw new DisposedError();
  }

  function reportError() {
    if (!disposed) eventBus?.publish?.('assignment/error', { reason: 'storage_or_worker_unavailable' });
  }

  async function save(m, epoch, creating = false) {
    live(epoch);
    const saved = await repository.saveMission(m, creating ? {} : { expectedRevision: m.revision });
    live(epoch);
    eventBus?.publish?.('mission/updated', { mission: saved });
    if (auditLedger?.append) {
      await auditLedger.append({
        actor: 'governor', botId: saved.botId, actionType: 'assignment.' + saved.assignment.lastOutcome,
        riskTier: 'L1', policyDecision: 'allowed', tainted: false,
        redactedSummary: 'Assignment ' + saved.id + ' ' + saved.assignment.lastOutcome,
      }).catch(reportError);
    }
    return saved;
  }

  async function available(botId) {
    const settings = await repository.getSettings();
    if (settings?.dotsEnabled === false || settings?.globalPaused || killSwitch?.isGlobalPaused?.()
      || killSwitch?.isGlobalKilled?.() || killSwitch?.isBotPaused?.(botId) || killSwitch?.isPaused?.(botId)) return null;
    const bot = await repository.getBot(botId);
    return bot?.status === 'active' ? bot : null;
  }

  // A dropped HTTP response must not start a second schedule. The random form
  // token is scoped to creation, never a caller-selected mission identifier.
  async function createOnce(input, epoch) {
    if (input.requestKey == null) return create(input, false, epoch);
    if (typeof input.requestKey !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(input.requestKey)) {
      throw new ValidationError('Invalid assignment request key');
    }
    const id = 'msn_a_' + computeStateHash(['assignment', input.requestKey]).slice(0, 32);
    const hash = computeStateHash([input.requestKey, input.botId, input.title, input.objective,
      input.successCriteria, input.startAt, input.deadlineAt, input.cadenceMinutes, input.guidance, input.activate]);
    const replay = m => {
      if (m.assignment?.requestHash !== hash) throw new ConflictError('Assignment request already used');
      return m;
    };
    if (creating.has(id)) return replay(await creating.get(id));
    const op = (async () => {
      const existing = await repository.getMission(id);
      live(epoch);
      return existing ? replay(existing) : create(input, false, epoch, id, hash);
    })();
    creating.set(id, op);
    try { return await op; } finally { if (creating.get(id) === op) creating.delete(id); }
  }

  async function create(input, proposal, epoch, id = createMissionId(), requestHash = null) {
    const botId = assignmentText(input.botId, 128, redactor);
    const bot = await repository.getBot(botId);
    if (!bot || bot.status === 'archived') throw new NotFoundError('Assignment bot unavailable');
    const now = clock();
    const { startAt, cadenceMinutes, ...spec } = assignmentSpec(input, now, redactor);
    const guidance = assignmentText(input.guidance, 1000, redactor, true);
    if (!proposal && (input.chatDraft || input.excerpt)) await checkChatAssignment(services, input, spec, guidance);
    const active = !proposal && input.activate === true;
    if (active && bot.status !== 'active') throw new PolicyDeniedError('Assignment requires an active bot');
    return save(markAssignment({
      ...spec, id, botId, horizon: 'H3_mission', locality: 'LocalBound',
      status: active ? 'active' : 'draft', nextCheckAt: active ? later(now, startAt) : null,
      steps: stepsFor(spec.successCriteria), currentStepIndex: 0,
      assignment: {
        version: 1, requestHash, source: proposal ? 'proposal' : 'owner', startAt, cadenceMinutes,
        activatedAt: active ? now.toISOString() : null, history: [],
        guidance,
      },
    }, proposal ? 'proposed' : 'created', now), epoch, true);
  }

  function stop(m, now, outcome, status = 'paused', stepIndex = m.currentStepIndex) {
    const runId = m.assignment.inFlight?.runId;
    m.status = status;
    m.nextCheckAt = null;
    m.assignment.inFlight = null;
    m.assignment.pauseUntil = null;
    return markAssignment(m, outcome, now, { runId, stepIndex });
  }

  async function control(input, epoch) {
    const m = await repository.getMission(assignmentText(input.missionId, 128, redactor));
    if (!m?.assignment) throw new NotFoundError('Assignment not found');
    if (input.expectedRevision !== m.revision || terminal(m)) throw new ConflictError('Assignment changed or closed');
    const a = m.assignment;
    const now = clock();
    const action = input.action;
    if (action === 'cancel' || action === 'pause') {
      if (action === 'pause' && (m.status === 'draft' || ready(m))) throw new ConflictError('Assignment is not scheduled');
      const pending = tasks.get(m.id);
      stop(m, now, action === 'cancel' ? 'cancelled' : 'paused', action === 'cancel' ? 'cancelled' : 'paused');
      if (action === 'pause' && input.pauseUntil) {
        const until = assignmentDate(input.pauseUntil);
        if (Date.parse(until) <= +now || (m.deadlineAt && Date.parse(until) >= Date.parse(m.deadlineAt))) {
          throw new ValidationError('Invalid assignment pause');
        }
        a.pauseUntil = until;
      }
      const updated = await save(m, epoch);
      pending?.controller.abort();
      return updated;
    }
    if (a.inFlight || tasks.has(m.id)) throw new ConflictError('Assignment is running');
    if (action === 'accept') {
      if (!ready(m) || m.status !== 'waiting_external') throw new ConflictError('Review the outstanding criteria');
      return save(stop(m, now, 'accepted', 'completed'), epoch);
    }
    if (action === 'edit') {
      const { startAt, cadenceMinutes, ...spec } = assignmentSpec({
        ...m, startAt: a.startAt, cadenceMinutes: a.cadenceMinutes, ...input,
      }, now, redactor);
      if (input.chatDraft) {
        const changes = [spec.title !== m.title && spec.title, spec.objective !== m.objective && spec.objective,
          input.guidance !== a.guidance && input.guidance, ...spec.successCriteria.filter(s => !m.successCriteria.includes(s))];
        checkChatText(services, changes.filter(Boolean));
      }
      if (spec.objective !== m.objective || JSON.stringify(spec.successCriteria) !== JSON.stringify(m.successCriteria)) {
        if (m.runIds.length) throw new ConflictError('Change guidance or return a criterion for revision');
        m.steps = stepsFor(spec.successCriteria);
      }
      const rescheduled = startAt !== a.startAt;
      const cadenceChanged = cadenceMinutes !== a.cadenceMinutes;
      Object.assign(m, spec);
      Object.assign(a, { startAt, cadenceMinutes });
      if (input.guidance !== undefined) a.guidance = assignmentText(input.guidance, 1000, redactor, true);
      if (m.status === 'active' && rescheduled) m.nextCheckAt = later(now, startAt);
      else if (m.status === 'active' && cadenceChanged) {
        const previous = a.history.findLast(item => ['progress', 'submitted', 'deferred', 'resumed'].includes(item.outcome));
        if (previous && previous.outcome !== 'resumed') {
          m.nextCheckAt = new Date(Math.max(+now, Date.parse(startAt), Date.parse(previous.at) + cadenceMinutes * 60_000)).toISOString();
        }
      }
      if (a.pauseUntil && m.deadlineAt && Date.parse(a.pauseUntil) >= Date.parse(m.deadlineAt)) a.pauseUntil = null;
      return save(markAssignment(m, 'revised', now), epoch);
    }
    if (action === 'run') {
      if (m.status !== 'active' || expired(m, now) || Date.parse(a.startAt) > +now) throw new ConflictError('Assignment is not due');
      return launch(m, epoch);
    }
    if (action === 'return') {
      if (input.chatDraft) checkChatText(services, [input.guidance]);
      if (!Number.isInteger(input.stepIndex) || m.steps[input.stepIndex]?.status !== 'done') {
        throw new ConflictError('Select a submitted criterion');
      }
      m.steps[input.stepIndex].status = 'in_progress';
      m.currentStepIndex = m.steps.findIndex(step => step.status !== 'done');
      a.revisionNotes = { ...a.revisionNotes, [input.stepIndex]: assignmentText(input.guidance, 1000, redactor) };
      m.stallState = resetStall();
      return save(stop(m, now, 'revised', 'paused', input.stepIndex), epoch);
    }
    if (action === 'resume' || action === 'activate') {
      if (ready(m) || m.status === 'active' || expired(m, now)) throw new ConflictError('Assignment cannot resume');
      const bot = await repository.getBot(m.botId);
      if (bot?.status !== 'active') throw new PolicyDeniedError('Assignment requires an active bot');
      a.activatedAt ??= now.toISOString();
      a.pauseUntil = null;
      m.status = 'active';
      m.stallState = resetStall();
      m.nextCheckAt = later(now, a.startAt);
      return save(markAssignment(m, 'resumed', now), epoch);
    }
    throw new ValidationError('Unknown assignment action');
  }

  async function execute(m, bot, controller, epoch) {
    const { runId } = m.assignment.inFlight;
    const remaining = m.deadlineAt ? Date.parse(m.deadlineAt) - +clock() : Infinity;
    const timeout = setTimeout(() => controller.abort(), Math.max(0,
      Math.min(remaining, bot.governance?.budgets?.maxWallClockMs ?? 180_000)));
    timeout.unref?.();
    try {
      let result;
      const current = await repository.getMission(m.id);
      live(epoch);
      if (current?.assignment?.inFlight?.runId !== runId || controller.signal.aborted) return;
      const liveBot = await available(m.botId);
      live(epoch);
      if (liveBot && !expired(m, clock()) && !controller.signal.aborted) {
        const criterion = m.successCriteria[m.currentStepIndex];
        const ownerRequest = [m.objective, criterion, m.assignment.guidance,
          m.assignment.revisionNotes?.[m.currentStepIndex]].filter(Boolean).join('\n');
        const mode = searchMode(ownerRequest);
        const requiresWeb = mode === 'online';
        result = await botRunner.executeTick({
          bot: liveBot, runId, missionId: m.id, triggerKind: 'prospective', signal: controller.signal,
          assignmentStep: { requiresWeb, webDisabled: mode === 'offline', ownerRequest },
          promptOverride: checkpointPrompt(m, assignmentRequestBytes(liveBot, services.modelRouter, requiresWeb)),
        }).catch(() => null);
      }
      live(epoch);
      const stillAvailable = await available(m.botId);
      const now = clock();
      if (expired(m, now)) stop(m, now, 'deadline');
      else if (controller.signal.aborted || !stillAvailable) stop(m, now, 'interrupted');
      else checkpointResult(m, result, now, redactor);
      await save(m, epoch);
    } finally { clearTimeout(timeout); }
  }

  async function launch(m, epoch) {
    const bot = await available(m.botId);
    live(epoch);
    if (!bot || !botRunner?.executeTick) throw new PolicyDeniedError('Assignment bot unavailable');
    const now = clock();
    if (tasks.size >= 3 || [...tasks.values()].some(t => t.botId === m.botId)
      || tasks.has(m.id) || m.assignment.inFlight || !m.assignment.activatedAt || expired(m, now) || ready(m)) {
      throw new ConflictError('Assignment cannot start');
    }
    const runId = createRunId();
    const task = { controller: new AbortController(), botId: m.botId };
    tasks.set(m.id, task);
    try {
      m.assignment.inFlight = { runId, beganAt: now.toISOString() };
      m.runIds = [...m.runIds, runId].slice(-256);
      m.assignment.runCount++;
      m.nextCheckAt = null;
      const claimed = await save(markAssignment(m, 'started', now, { runId }), epoch);
      live(epoch);
      task.promise = execute(structuredClone(claimed), bot, task.controller, epoch)
        .catch(error => { if (!(error instanceof ConflictError || error instanceof DisposedError)) reportError(); })
        .finally(() => { if (tasks.get(m.id) === task) tasks.delete(m.id); });
      return claimed;
    } catch (error) {
      if (tasks.get(m.id) === task) tasks.delete(m.id);
      throw error;
    }
  }

  async function poll(epoch) {
    const list = (await repository.listMissions()).filter(m =>
      m.assignment?.activatedAt && (m.status === 'active' || (m.status === 'paused' && m.assignment.pauseUntil)));
    // Keep oldest-due work first except when waiting for one more poll would
    // necessarily miss a deadline. An earlier deadline wins a final-slot tie.
    const asOf = +clock();
    const urgent = m => m.deadlineAt && Date.parse(m.deadlineAt) <= asOf + POLL_MS
      ? Date.parse(m.deadlineAt) : Infinity;
    const due = m => Date.parse(m.nextCheckAt ?? m.assignment.pauseUntil) || 0;
    list.sort((a, b) => urgent(a) - urgent(b) || due(a) - due(b)
      || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const busy = new Set([...tasks.values()].map(task => task.botId));
    for (let m of list) {
      live(epoch);
      if (tasks.has(m.id)) continue;
      const now = clock();
      try {
        if (expired(m, now)) {
          await save(stop(m, now, 'deadline'), epoch);
          continue;
        }
        if (m.assignment.inFlight) {
          await save(stop(m, now, 'interrupted', 'stalled'), epoch);
          continue;
        }
        if (m.status === 'paused') {
          if (Date.parse(m.assignment.pauseUntil) > +now || !await available(m.botId)) continue;
          m = await control({ action: 'resume', missionId: m.id, expectedRevision: m.revision }, epoch);
        }
        if (Date.parse(m.nextCheckAt) <= +clock() && !busy.has(m.botId) && tasks.size < 3) {
          await launch(m, epoch);
          busy.add(m.botId);
        }
      } catch (error) {
        if (!(error instanceof ConflictError || error instanceof PolicyDeniedError || error instanceof DisposedError)) reportError();
      }
    }
  }

  function tick() {
    if (!sweep && !disposed) sweep = poll(generation).finally(() => { sweep = null; });
    return sweep;
  }

  function invalidate() {
    generation++;
    for (const task of tasks.values()) task.controller.abort();
    tasks.clear();
    creating.clear();
  }

  return {
    tick,
    async idle() {
      await sweep;
      await Promise.all([...tasks.values()].map(task => task.promise));
    },
    async start() {
      if (interval || disposed || !repository?.listMissions) return;
      interval = setInterval(() => { void tick()?.catch(reportError); }, POLL_MS);
      interval.unref?.();
      await tick().catch(reportError);
    },
    async reset() { invalidate(); },
    async dispose() { disposed = true; clearInterval(interval); invalidate(); },
    async handle({ method, query, body = {}, signal }) {
      live(generation);
      signal?.throwIfAborted?.();
      if (!repository?.listMissions) throw new PolicyDeniedError('Assignment storage unavailable');
      if (method === 'GET') {
        const botId = query?.get('botId') || undefined;
        return { assignments: (await repository.listMissions({ botId })).filter(m => m.assignment) };
      }
      if (method !== 'POST' || !body || typeof body !== 'object') throw new ValidationError('Invalid assignment method');
      if (body.action === 'excerpt') {
        const epoch = generation;
        const excerpt = await assignmentExcerpt(services, body.botId, body);
        live(epoch);
        signal?.throwIfAborted?.();
        return { excerpt };
      }
      return { mission: body.action === 'create' ? await createOnce(body, generation) : await control(body, generation) };
    },
    async manageMission(args, caller) {
      const epoch = generation;
      live(epoch);
      if (args.action === 'propose_assignment' || args.action === 'list_assignments') {
        const botId = assignmentText(args.botId ?? caller?.botId, 128, redactor);
        if (caller?.kind === 'agent_tool' && (!caller.botId || caller.botId !== botId)) {
          throw new PolicyDeniedError('Assignments belong to the calling bot');
        }
        if (args.action === 'propose_assignment') {
          return { action: args.action, mission: await create({ ...args.payload, botId }, true, epoch) };
        }
        return { assignments: (await repository.listMissions({ botId })).filter(m => m.assignment)
          .map(({ id, title, status, nextCheckAt, deadlineAt, currentStepIndex, steps }) =>
            ({ id, title, status, nextCheckAt, deadlineAt, currentStepIndex, criteria: steps.length })) };
      }
      if (args.missionId && (await repository.getMission(args.missionId))?.assignment) {
        throw new PolicyDeniedError('Use Today to manage an assignment');
      }
      return null;
    },
  };
}

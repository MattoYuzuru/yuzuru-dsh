import { ConflictError, DisposedError, NotFoundError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { createPrefixedId } from '../shared/ids.js';
import { sha256Hex } from '../shared/hash.js';
import { canLearn, dreamCohort, DREAM_RULES } from '../memory/dream-patterns.js';

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const LIMITATIONS = ['one_off_context', 'ambiguous_intent', 'narrow_sample', 'repeated_template'];
const REASONS = { analyst: 'distinct_requests', skeptic: 'bounded_reversible' };

function taskFor(role) {
  return [
    role === 'analyst'
      ? 'Assess whether the recurrence supports each suggested pattern. Look for weak, ambiguous or redundant signals.'
      : 'Independently challenge each suggestion. Is the stated effect narrow and reversible? Could it distort later answers?',
    'Only aggregate statistics of trusted, deduplicated requests from one bot are available. days counts distinct UTC dates in a 30-day window. These are associations, never proven preferences.',
    'Each effect is a temporary reference hint only on matching requests. Current instructions override it. No execution, permissions or source edits.',
    'Return only a JSON array. For each candidate create a NEW object. Copy only "code" (string), "distinctRequests" (integer) and "days" (integer) from it. Both "kind" and "effect" are input-only. Never output them.',
    'Add two strings to each new object, "reason" and "limitation". Exactly five keys per object. No Markdown.',
    'Choose the most important limitation from ' + LIMITATIONS.join(', ') + '.',
    'Set reason to "' + REASONS[role] + '" only if the evidence supports this specific hint (at least 3 distinct requests over 2 days) and its benefit outweighs that limitation.',
    'Otherwise use reason "insufficient" or "overgeneralization". No other fields or text.',
  ].join(' ');
}

// A review is a selection of evidence, reason and counterargument. Never
// persist unconstrained model prose, model names, raw error text or prompts.
function votesOf(result, candidates, role) {
  if (typeof result?.modelKey !== 'string' || !result.modelKey.trim()
      || typeof result.text !== 'string' || result.text.length > 5000) return null;
  let votes;
  try { votes = JSON.parse(result.text); } catch { return null; }
  if (!Array.isArray(votes) || votes.length !== candidates.length) return null;
  const byCode = new Map();
  for (const vote of votes) {
    const expected = candidates.find(c => c.code === vote?.code)?.evidence;
    if (!expected || byCode.has(vote.code) || Object.keys(vote).length !== 5
      || vote.distinctRequests !== expected.distinctRequests || vote.days !== expected.days
      || ![REASONS[role], 'insufficient', 'overgeneralization'].includes(vote.reason)
      || !LIMITATIONS.includes(vote.limitation)) return null;
    byCode.set(vote.code, { reason: vote.reason, limitation: vote.limitation });
  }
  return byCode;
}

function localSlot(now, zone) {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map(p => [p.type, p.value]));
  return { day: [parts.year, parts.month, parts.day].join('-'), time: parts.hour + ':' + parts.minute };
}

export function createDreams(services, overrides = {}) {
  const store = services.sqliteStore;
  const db = typeof store?.db?.prepare === 'function' ? store.db : null;
  const clock = overrides.clock ?? store?.clock ?? (() => new Date());
  const running = new Map();
  let disposed = false, epoch = 0, timer = null, ticking = false;
  const settings = () => services.getEffectiveSettings?.() ?? services.repository.getSettings();
  const schedule = id => db.prepare(`SELECT s.*, d.mode FROM dream_schedules s
    LEFT JOIN dream_modes d USING(bot_id) WHERE s.bot_id=?`).get(id);
  const scope = (bot, plan) => plan?.enabled && plan.mode ? plan.mode
    : (canLearn(bot) && plan?.mode !== 'format' ? 'full' : 'format');
  const reviewer = () => overrides.reviewEvidence ?? services.reviewEvidence;
  const paused = (bot, config) => !bot || !canLearn(bot, scope(bot, schedule(bot.id)))
    || config?.dotsEnabled === false || config?.globalPaused === true
    || services.killSwitch?.isGlobalPaused?.() || services.killSwitch?.isBotPaused?.(bot.id);
  const check = (generation, signal) => {
    if (disposed || generation !== epoch) throw new DisposedError();
    if (signal?.aborted) throw new ConflictError('Dream review cancelled');
  };

  function view(bot, config) {
    const plan = schedule(bot.id);
    const now = clock().toISOString();
    const mode = scope(bot, plan);
    // The top 40 can only contain active decisions or one of the newest 40.
    const history = db.prepare(`WITH recent AS (
        SELECT rowid FROM dream_reviews WHERE bot_id=? ORDER BY rowid DESC LIMIT 40
      ) SELECT r.*,
        (SELECT o.mode FROM dream_links l JOIN dream_observations o USING(record_id)
         WHERE l.review_id=r.id LIMIT 1) AS review_mode FROM dream_reviews r
      WHERE r.rowid IN (SELECT rowid FROM recent UNION ALL
        SELECT rowid FROM dream_reviews WHERE bot_id=? AND status='applied' AND expires_at>?)
      ORDER BY (status='applied' AND expires_at>?) DESC, rowid DESC LIMIT 40`).all(bot.id, bot.id, now, now).map(row => ({
      id: row.id, code: row.rule, kind: DREAM_RULES[row.rule]?.kind, reviewedAt: row.reviewed_at,
      state: row.status === 'applied' && row.expires_at <= now ? 'expired' : row.status,
      expiresAt: row.expires_at, undoneAt: row.undone_at, localOnly: Boolean(row.local_only),
      scopePaused: mode !== row.review_mode || !canLearn(bot, mode) || row.reviewed_at > now,
      proof: JSON.parse(row.proof), votes: JSON.parse(row.votes),
    }));
    return {
      botId: bot.id, enabled: Boolean(plan?.enabled), dailyTime: plan?.daily_time ?? '03:15',
      localOnly: bot.locality === 'LocalBound' || Boolean(plan?.local_only), localBound: bot.locality === 'LocalBound',
      timezone: config.defaultTimezone || 'UTC', eligible: canLearn(bot, mode), formatOnly: mode === 'format',
      canLearnTopics: canLearn(bot, 'full'),
      paused: Boolean(paused(bot, config)),
      available: typeof reviewer() === 'function', busy: running.has(bot.id),
      digest: plan?.digest ? JSON.parse(plan.digest) : null, history,
    };
  }

  function log(botId, eventType, payload, actor = 'sleep_worker') {
    store.appendForensicEvent({ actor, botId, eventType, compartment: 'INTERNAL', tainted: false,
      trustTier: actor === 'user' ? 'T0_USER_EXPLICIT' : 'T1_VERIFIED_LOCAL', payload });
  }

  function persist(botId, candidate, status, votes, localOnly, now) {
    const id = createPrefixedId('dream');
    const { distinctRequests, days } = candidate.evidence;
    db.prepare(`INSERT INTO dream_reviews
      (id,bot_id,rule,status,reviewed_at,expires_at,proof,votes,last_input,local_only)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, botId, candidate.code, status, now.toISOString(), candidate.expiresAt,
        JSON.stringify({ distinctRequests, days }), JSON.stringify(votes), candidate.last, Number(localOnly));
    const link = db.prepare('INSERT INTO dream_links(review_id,record_id) VALUES(?,?)');
    for (const recordId of candidate.ids) link.run(id, recordId);
    log(botId, 'dreams.review', { id, status, distinctRequests, days });
  }

  async function run(bot, config, { signal, day = null } = {}) {
    const id = bot.id, generation = epoch;
    const plan = schedule(id);
    if (!plan?.enabled || !plan.mode || paused(bot, config)) throw new PolicyDeniedError('Dreams disabled or paused');
    if (running.has(id)) throw new ConflictError('Dream review already running');
    check(generation, signal);
    const control = new AbortController();
    const cancel = () => control.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    running.set(id, control);
    const unregister = services.killSwitch?.registerRunController?.(createPrefixedId('dream'), id, control);
    try {
      check(generation, control.signal);
      const now = clock();
      const { candidates, ...stats } = dreamCohort(store, id, now);
      const digest = { at: now.toISOString(), trigger: day ? 'daily' : 'manual', ...stats,
        proposals: candidates.length, applied: 0, state: candidates.length ? 'interrupted' : 'empty' };
      const save = () => db.prepare('UPDATE dream_schedules SET digest=? WHERE bot_id=?')
        .run(JSON.stringify(digest), id);
      // Claim the local calendar day before dispatch, including DST folds,
      // restarts and missed ticks. Manual checks do not advance the schedule.
      if (day && !db.prepare(`UPDATE dream_schedules SET last_day=? WHERE bot_id=? AND enabled=1
          AND (last_day IS NULL OR last_day<?)`).run(day, id, day).changes) return;
      save();
      if (!candidates.length) return;
      const localOnly = Boolean(plan.local_only) || bot.locality === 'LocalBound' || candidates.some(c => c.local);
      const opinions = {};
      let firstModel;
      let state = 'reviewed';
      for (const role of ['analyst', 'skeptic']) {
        const batch = role === 'analyst' ? candidates : [...candidates].reverse();
        try {
          const review = reviewer();
          const result = await review({ botId: id, role, task: taskFor(role),
            evidence: batch.map(c => ({ ...c.evidence })), signal: control.signal, localOnly,
            preferOtherModels: firstModel ? [firstModel] : [] });
          opinions[role] = votesOf(result, candidates, role);
          if (!opinions[role]) { state = 'invalid'; break; }
          if (role === 'analyst') firstModel = result.modelKey;
          else opinions.sameModel = firstModel === result.modelKey;
        } catch { state = 'unavailable'; break; }
        check(generation, control.signal);
        const [live, current] = await Promise.all([services.repository.getBot(id), settings()]);
        check(generation, control.signal);
        if (paused(live, current) || live.locality !== bot.locality || !schedule(id)?.enabled)
          throw new PolicyDeniedError('Dream review paused');
        if (sha256Hex(dreamCohort(store, id, clock()).candidates) !== sha256Hex(candidates)) {
          state = 'changed';
          break;
        }
      }
      check(generation, control.signal);
      store._runInTransaction(() => {
        if (state === 'reviewed' && sha256Hex(dreamCohort(store, id, clock()).candidates) !== sha256Hex(candidates)) {
          state = 'changed';
        }
        digest.state = state;
        if (state === 'reviewed') {
          for (const candidate of candidates) {
            const analyst = opinions.analyst.get(candidate.code);
            const skeptic = opinions.skeptic.get(candidate.code);
            const agreed = analyst.reason === REASONS.analyst && skeptic.reason === REASONS.skeptic;
            if (agreed) digest.applied++;
            persist(id, candidate, agreed ? 'applied' : 'rejected',
              { analyst, skeptic, sameModel: opinions.sameModel }, localOnly, clock());
          }
        }
        save();
        log(id, 'dreams.digest', digest);
      });
      if (digest.applied) services.eventBus?.publish?.('memory/updated', { botId: id });
    } finally {
      signal?.removeEventListener('abort', cancel);
      unregister?.();
      if (running.get(id) === control) running.delete(id);
    }
  }

  async function tick() {
    if (disposed || ticking || !db) return;
    ticking = true;
    const generation = epoch;
    try {
      // Observe all due days on the same tick, even when a reviewer takes
      // us across midnight. Keep independent bots moving with bounded fan-out.
      const observedAt = clock();
      const plans = db.prepare('SELECT bot_id FROM dream_schedules WHERE enabled=1').all();
      let cursor = 0;
      const worker = async () => {
        while (cursor < plans.length) {
          const id = plans[cursor++].bot_id;
          try {
            if (disposed || epoch !== generation) return;
            const config = await settings();
            check(generation);
            const slot = localSlot(observedAt, config.defaultTimezone || 'UTC');
            const plan = schedule(id);
            if (!plan?.enabled || slot.time < plan.daily_time || plan.last_day >= slot.day) continue;
            const bot = await services.repository.getBot(id);
            check(generation);
            if (!paused(bot, config) && schedule(id)?.daily_time === plan.daily_time)
              await run(bot, config, { day: slot.day });
          } catch { /* One unavailable bot must not block other schedules. */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, plans.length) }, worker));
    } finally { ticking = false; }
  }

  async function handle({ method, body, query, signal }) {
    const generation = epoch;
    check(generation, signal);
    if (!db) throw new PolicyDeniedError('DendrEM storage unavailable');
    const id = method === 'GET' ? query?.get('botId') : body?.botId;
    if (typeof id !== 'string' || !id.trim()) throw new ValidationError('Select a Dot');
    const [bot, config] = await Promise.all([services.repository.getBot(id), settings()]);
    check(generation, signal);
    if (!bot || bot.id !== id || bot.status === 'archived') throw new NotFoundError('Dot unavailable');
    if (method === 'GET') return view(bot, config);
    if (method !== 'POST') throw new ValidationError('Unsupported dream request');
    switch (body.action) {
      case 'configure': {
        const { enabled, dailyTime, localOnly } = body;
        if (typeof enabled !== 'boolean' || typeof dailyTime !== 'string' || !TIME.test(dailyTime)
          || typeof localOnly !== 'boolean') throw new ValidationError('Invalid dream schedule');
        const previous = schedule(id);
        const mode = enabled ? (body.formatOnly === true ? 'format' : 'full') : (previous?.mode ?? 'format');
        if (enabled && !canLearn(bot, mode)) throw new PolicyDeniedError('Unavailable learning mode');
        if (enabled && previous?.mode === 'format' && mode === 'full' && body.formatOnly !== false)
          throw new PolicyDeniedError('Explicit learning scope required');
        running.get(id)?.abort();
        store._runInTransaction(() => {
          db.prepare(`INSERT INTO dream_schedules (bot_id,enabled,daily_time,local_only) VALUES (?,?,?,?)
            ON CONFLICT(bot_id) DO UPDATE SET enabled=excluded.enabled,daily_time=excluded.daily_time,
            local_only=excluded.local_only`).run(id, Number(enabled), dailyTime, Number(localOnly || bot.locality === 'LocalBound'));
          db.prepare(`INSERT INTO dream_modes(bot_id,mode,salt) VALUES(?,?,?)
            ON CONFLICT(bot_id) DO UPDATE SET mode=excluded.mode`).run(id, mode, createPrefixedId('salt'));
          log(id, 'dreams.configure', { enabled, dailyTime, localOnly, mode }, 'user');
        });
        break;
      }
      case 'run': await run(bot, config, { signal }); break;
      case 'undo': {
        if (typeof body.reviewId !== 'string') throw new ValidationError('Review ID required');
        store._runInTransaction(() => {
          const now = clock().toISOString();
          const result = db.prepare(`UPDATE dream_reviews SET status='undone', undone_at=?
            WHERE id=? AND bot_id=? AND status='applied' AND expires_at>?`).run(now, body.reviewId, id, now);
          if (!result.changes) throw new ConflictError('No matching active review');
          db.prepare(`UPDATE dream_reviews SET status='undone', undone_at=? WHERE bot_id=? AND status='applied'
            AND expires_at>? AND rule=(SELECT rule FROM dream_reviews WHERE id=?)`).run(now, id, now, body.reviewId);
          log(id, 'dreams.undo', { id: body.reviewId }, 'user');
        });
        services.eventBus?.publish?.('memory/updated', { botId: id });
        break;
      }
      default: throw new ValidationError('Unsupported dream action');
    }
    check(generation, signal);
    return view(bot, config);
  }

  function stop() {
    epoch++;
    for (const control of running.values()) control.abort();
    running.clear();
  }

  return {
    handle,
    async start() {
      if (disposed || !db || timer) return;
      timer = (overrides.setInterval ?? setInterval)(() => tick().catch(() => {}), 60_000);
      timer?.unref?.();
      void tick().catch(() => {});
    },
    dispose() {
      disposed = true;
      if (timer) (overrides.clearInterval ?? clearInterval)(timer);
      timer = null;
      stop();
    },
    reset() {
      stop();
      if (db && !disposed) store._runInTransaction(() =>
        db.exec('DELETE FROM dream_reviews; DELETE FROM dream_inputs; DELETE FROM dream_schedules;'));
    },
  };
}

import { PROACTIVITY_STYLES } from '../domain/defaults.js';
import { assignmentLookahead, compareSuggestions, LOOKAHEAD_HOURS, prepareAssignment } from '../governor/assignment-lookahead.js';
import { ConflictError, DisposedError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { computeStateHash } from '../shared/hash.js';
import { alertsAwake, allowsAssignmentAlert, createAlertLedger, expireBeforeQuiet } from './initiative-alerts.js';
import { assignmentExcerpt } from './chat-assignment.js';

const MAX_HIDDEN = 128;
const MAX_VISIBLE = 3;
const botKey = bot => computeStateHash([bot.id, bot.createdAt]);
const alertActions = new Set(['claim_alert', 'snooze_alert', 'hide_alert']);
const canOfferDraft = style => style === 'assertive' || style === 'prepare';
const OFFER_TTL = 15 * 60_000;

function validStyle(style) {
  return typeof style === 'string' && Object.hasOwn(LOOKAHEAD_HOURS, style);
}

// Store only the owner's explicit opt-in and suppressed state hashes. Avoid
// prompt/graph storage, SOUL rewrites and automatic opt-in from a template.
function preferences(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS dots_initiative_v1 (
    bot_key TEXT PRIMARY KEY, style TEXT NOT NULL, revision INTEGER NOT NULL, hidden TEXT NOT NULL
  )`);
  // Keep the original table readable by older versions. A missing row in
  // the extra table always means passive, including on an upgrade.
  db.exec('CREATE TABLE IF NOT EXISTS dots_initiative_enabled_v1 (bot_key TEXT PRIMARY KEY)');
  db.exec('CREATE TABLE IF NOT EXISTS dots_commitment_opt_in_v1 (bot_key TEXT PRIMARY KEY, since INTEGER NOT NULL)');
  const optIn = db.prepare('INSERT OR IGNORE INTO dots_commitment_opt_in_v1 VALUES (?, ?)');
  const optOut = db.prepare('DELETE FROM dots_commitment_opt_in_v1 WHERE bot_key = ?');
  const enabled = db.prepare('SELECT 1 FROM dots_initiative_enabled_v1 LIMIT 1');
  const enable = db.prepare('INSERT OR IGNORE INTO dots_initiative_enabled_v1 VALUES (?)');
  const disable = db.prepare('DELETE FROM dots_initiative_enabled_v1 WHERE bot_key = ?');
  const select = db.prepare(`SELECT p.style, p.revision, p.hidden, e.bot_key AS alerts, c.since FROM dots_initiative_v1 p
    LEFT JOIN dots_initiative_enabled_v1 e ON p.bot_key = e.bot_key
    LEFT JOIN dots_commitment_opt_in_v1 c ON p.bot_key = c.bot_key WHERE p.bot_key = ?`);
  const preparing = db.prepare("SELECT 1 FROM dots_initiative_v1 WHERE style = 'prepare' LIMIT 1");
  const insert = db.prepare(`INSERT OR IGNORE INTO dots_initiative_v1 (bot_key, style, revision, hidden)
    VALUES (?, ?, 1, ?)`);
  const update = db.prepare(`UPDATE dots_initiative_v1 SET style = ?, hidden = ?, revision = revision + 1
    WHERE bot_key = ? AND revision = ?`);
  return {
    preparing() { return Boolean(preparing.get()); },
    enabled() { return Boolean(enabled.get()); },
    read(bot, epoch) {
      const key = botKey(bot);
      const row = select.get(key);
      const revision = row?.revision ?? 0;
      const hidden = JSON.parse(row?.hidden ?? '[]');
      return {
        key, revision, version: computeStateHash([key, revision, epoch]),
        style: validStyle(row?.style) ? row.style : 'off',
        alerts: Boolean(row?.alerts && validStyle(row.style) && row.style !== 'off'),
        commitmentsSince: canOfferDraft(row?.style) ? row.since : null,
        hidden: Array.isArray(hidden) ? hidden.slice(-MAX_HIDDEN) : [],
      };
    },
    write({ key, style, revision, hidden, alerts, commitmentsSince }, after) {
      const json = JSON.stringify(hidden.slice(-MAX_HIDDEN));
      db.exec('BEGIN IMMEDIATE');
      try {
        const change = revision ? update.run(style, json, key, revision) : insert.run(key, style, json);
        if (!change.changes) throw new ConflictError('Initiative settings have changed');
        (alerts && style !== 'off' ? enable : disable).run(key);
        if (canOfferDraft(style) && commitmentsSince != null) optIn.run(key, commitmentsSince);
        else optOut.run(key);
        after?.();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    reset() { db.exec('DELETE FROM dots_initiative_v1; DELETE FROM dots_initiative_enabled_v1; DELETE FROM dots_commitment_opt_in_v1'); },
  };
}

export function createInitiative(services = {}, overrides = {}) {
  const { repository, killSwitch } = services;
  const clock = overrides.clock ?? services.clock ?? services.governor?.clock ?? (() => new Date());
  let prefs;
  let ledger;
  let restoring;
  let disposed = false;
  let epoch = 0;
  let unsubscribe;
  const drafts = new Map();
  const commitmentAvailable = (bot, style) => Boolean(canOfferDraft(style) && bot.locality !== 'LocalBound'
    && ledger.available && repository.listChatMessages && services.redactor?.scrubString);
  async function settingsForAlerts() {
    // Keep live pause and policy fields authoritative, but honour the
    // runtime's env/host timezone overlay without persisting it.
    const stored = await repository.getSettings();
    if (!services.timezoneOverridden || !services.getEffectiveSettings) return stored;
    return { ...stored, defaultTimezone: (await services.getEffectiveSettings()).defaultTimezone };
  }
  const paused = (bot, settings) => Boolean(settings?.globalPaused || settings?.dotsEnabled === false
    || killSwitch?.isGlobalPaused?.() || killSwitch?.isBotPaused?.(bot.id)
    || killSwitch?.isGlobalKilled?.() || killSwitch?.isPaused?.(bot.id)
    || services.governor?.attentionState?.globalPaused
    || bot.status !== 'active' || bot.initiative?.enabled === false || bot.channels?.desktopUi === false);

  // The preparation style works even when Today is closed. Cache only the
  // latest structural outline. Load the authoritative record instead of
  // trusting an event body. Today can also rebuild on a cold start.
  async function onUpdate({ payload }) {
    const { id, botId } = payload?.mission ?? {};
    if (disposed || !id || !botId) return;
    drafts.delete(id);
    if (!prefs.preparing()) return;
    const generation = epoch;
    const [bot, settings] = await Promise.all([repository.getBot(botId), repository.getSettings()]);
    if (disposed || generation !== epoch || !bot || paused(bot, settings) || prefs.read(bot, epoch).style !== 'prepare') return;
    const m = await repository.getMission(id);
    if (disposed || generation !== epoch || m?.botId !== botId || paused(bot, settings) || prefs.read(bot, epoch).style !== 'prepare') return;
    if (!assignmentLookahead([m], { botId, style: 'prepare', now: clock() }).length) return;
    if (drafts.size >= 128) drafts.delete(drafts.keys().next().value);
    drafts.set(id, { botId, revision: m.revision, draft: prepareAssignment(m) });
  }
  function start() {
    if (disposed) throw new DisposedError();
    if (!prefs && services.sqliteStore?.db) {
      prefs = preferences(services.sqliteStore.db);
      ledger = createAlertLedger(services.sqliteStore.db, services.governor);
      const generation = epoch;
      if (ledger.available && ledger.hasRecent(clock()) && repository?.listBots) {
        restoring = repository.listBots().then(bots => {
          if (disposed || generation !== epoch) return;
          ledger.restore(clock(), new Map(bots.map(b => [botKey(b), b.id])));
        });
      }
      unsubscribe = services.eventBus?.subscribeTopic?.('mission/updated', frame => {
        void onUpdate(frame).catch(() => { /* Today rechecks the authoritative state on read. */ });
      });
    }
    return restoring;
  }

  // Only a new, directly submitted chat turn can get a short-lived inline
  // control. No message text, mission, notification or attention receipt.
  async function checkCommitment({ botId, messageId }, live) {
    const read = async () => {
      const [bot, settings] = await Promise.all([repository.getBot(botId), settingsForAlerts()]);
      live();
      if (!bot || bot.locality === 'LocalBound' || paused(bot, settings)) return null;
      const pref = prefs.read(bot, epoch);
      const now = clock();
      if (pref.commitmentsSince == null || !commitmentAvailable(bot, pref.style) ||
          !alertsAwake(bot, settings, now) || ledger.budgetBlocked(now, pref.key) ||
          !services.governor?.preDeliveryReCheck?.({ bot, now, envelope: { level: 'I3' } })?.allow) return null;
      const { attentionState } = services.governor;
      const limits = bot.initiative.attentionBudget;
      if (!limits || !attentionState ||
          attentionState.getBotPingsLastHour(botId, now) >= limits.maxActivePingsPerHour ||
          attentionState.getGlobalPingsLastHour(now) >= attentionState.settings.globalMaxPingsPerHour ||
          attentionState.msSinceLastBotPing(botId, now) < limits.minCooldownBetweenPingsMs ||
          attentionState.msSinceLastGlobalPing(now) < attentionState.settings.globalMinPingSpacingMs) return null;
      return { bot, settings, now, pref };
    };
    const first = await read();
    if (!first) return {};
    let source;
    try {
      source = await assignmentExcerpt(services, botId, { role: 'user', messageId }, {
        since: Math.max(first.pref.commitmentsSince, +first.now - OFFER_TTL), now: first.now,
      });
    } catch (error) {
      if (error instanceof ConflictError) return {};
      throw error;
    }
    live();
    const last = await read();
    if (!last || first.pref.version !== last.pref.version || first.bot.revision !== last.bot.revision ||
        first.settings.revision !== last.settings.revision || source.sent + OFFER_TTL <= +last.now) return {};
    // The send time anchors relative dates only in this suggestion. Keep
    // manual excerpt stamps independent of storage timestamp changes.
    return expireBeforeQuiet({ stamp: source.stamp, version: computeStateHash([last.pref.version, source.sent]),
      zone: last.settings.defaultTimezone, expiresAt: source.sent + OFFER_TTL }, last.bot, last.settings, last.now);
  }

  async function handle({ method, body, query, signal }) {
    const generation = epoch;
    const live = () => {
      if (disposed || generation !== epoch) throw new DisposedError();
      signal?.throwIfAborted();
    };
    live();
    const writing = method === 'POST';
    if (!writing && method !== 'GET') throw new ValidationError('Unsupported initiative method');
    const botId = writing ? body?.botId : query?.get('botId');
    if ((writing || botId != null) && (typeof botId !== 'string' || !botId.trim())) throw new ValidationError('Select a Dot');
    const today = !writing && query?.get('view') === 'today';
    const preview = !writing && query?.get('view') === 'alerts';
    const action = writing ? body.action : null;
    const alertRequest = preview || alertActions.has(action);
    if (writing && ((!['set_style', 'set_alerts', 'set_commitments', 'check_commitment', 'hide', 'restore'].includes(action) && !alertRequest)
        || (action === 'set_style' && !validStyle(body.style))
        || (alertRequest && (typeof body.missionId !== 'string' || !body.missionId.trim()
          || !Number.isSafeInteger(body.revision) || body.revision < 1))
        || (['set_alerts', 'set_commitments'].includes(action) && typeof body.enabled !== 'boolean'))) throw new ValidationError('Invalid initiative action');
    await start();
    live();
    if (!prefs || !repository?.listBots) {
      if (writing) throw new PolicyDeniedError('Local initiative storage unavailable');
      return { available: false, profiles: [], items: [] };
    }

    if (action === 'check_commitment') return checkCommitment(body, live);
    if (alertRequest && (!ledger.available || !prefs.enabled())) {
      if (writing) throw new ConflictError('Assignment alerts unavailable');
      return { enabled: false };
    }
    if (preview && !query.get('receipt') && ledger.budgetBlocked(clock())) return { enabled: true, alert: null };
    const [bots, settings] = await Promise.all([
      botId && alertRequest && repository.getBot
        ? repository.getBot(botId).then(b => b ? [b] : []) : repository.listBots(),
      alertRequest ? settingsForAlerts() : repository.getSettings?.(),
    ]);
    live();
    const selected = bots.filter(b => b.status !== 'archived' && (!botId || b.id === botId));
    if (botId && selected.length !== 1) throw new ValidationError('Unknown Dot');
    if (preview && !selected.some(b => prefs.read(b, epoch).alerts)) return { enabled: false };
    const needsCards = (today || action === 'hide' || alertRequest) && selected.some(b => !paused(b, settings)
      && (alertRequest ? prefs.read(b, epoch).alerts && alertsAwake(b, settings, clock()) : prefs.read(b, epoch).style !== 'off'));
    const missions = needsCards ? await repository.listMissions({ botId: botId ?? undefined }) : [];
    live();
    const byBot = new Map();
    for (const mission of missions) {
      if (!mission?.assignment) continue;
      if (!byBot.has(mission.botId)) byBot.set(mission.botId, []);
      byBot.get(mission.botId).push(mission);
    }
    // Re-read exactly the affected objects after the potentially slow list
    // scan. An opt-out, pause or completed step must win a racing claim.
    if (writing && alertRequest) {
      const [current, config, latest] = await Promise.all([
        repository.getBot(botId), settingsForAlerts(), repository.getMission(body.missionId),
      ]);
      live();
      if (!current || current.revision !== selected[0].revision || botKey(current) !== botKey(selected[0])
        || config?.revision !== settings?.revision || paused(current, config) || !alertsAwake(current, config, clock())
        || !latest || latest.botId !== botId || latest.revision !== body.revision || !allowsAssignmentAlert(latest)) {
        throw new ConflictError('Assignment alert changed');
      }
    }
    const soulStyles = new Map();
    if (!writing && !today && !preview && repository.getSoul) {
      for (const bot of selected) {
        const soul = await repository.getSoul(bot.id);
        live();
        if (PROACTIVITY_STYLES.includes(soul?.proactivityStyle)) soulStyles.set(bot.id, soul.proactivityStyle);
      }
    }

    const profiles = [];
    const items = [];
    const candidates = [];
    const now = clock();
    // Read after all async work to observe a concurrent opt-out, pause or reset.
    for (const bot of selected) {
      const pref = prefs.read(bot, epoch);
      const suspended = paused(bot, settings);
      if (alertRequest && (!pref.alerts || suspended || !alertsAwake(bot, settings, now))) continue;
      const rows = byBot.get(bot.id) ?? [];
      const eligible = alertRequest ? rows.filter(allowsAssignmentAlert) : rows;
      const options = { botId: bot.id, style: pref.style, now };
      // Protected neighbours can change the overlap reason. A passive hide
      // must still veto an alert for the same current assignment.
      const hiddenMissions = pref.hidden.length && eligible.length !== rows.length
        ? new Set(assignmentLookahead(rows, options).filter(c => pref.hidden.includes(c.key)).map(c => c.missionId)) : null;
      const cards = byBot.has(bot.id) && !suspended
        ? assignmentLookahead(eligible, options)
          .filter(card => !pref.hidden.includes(card.key) && !hiddenMissions?.has(card.missionId))
        : [];
      if (alertRequest) {
        if (preview) {
          for (const card of cards) candidates.push({ bot, pref, card });
          continue;
        }
        const card = cards.find(c => c.missionId === body.missionId && c.key === body.key && c.revision === body.revision);
        if (!card || body.version !== pref.version) throw new ConflictError('Assignment alert changed');
        if (action === 'snooze_alert') {
          ledger.snooze(bot, pref, card, now, body.receipt);
          return { saved: true };
        }
        if (action === 'hide_alert') {
          const current = ledger.decide(bot, pref, card, now, body.receipt)?.details;
          if (!current?.receipt || current.receipt !== body.receipt) throw new ConflictError('Assignment alert changed');
          // A protected or in-flight neighbour may change the passive
          // overlap classification. Hide both versions of this one hint.
          const passive = assignmentLookahead(rows, options)
            .find(c => c.missionId === card.missionId);
          pref.hidden.push(card.key);
          if (passive && passive.key !== card.key) pref.hidden.push(passive.key);
          prefs.write(pref, () => ledger.dismiss(bot, pref, card, now));
          return { saved: true };
        }
        return { alert: expireBeforeQuiet(ledger.claim(bot, pref, card, now), bot, settings, now) };
      }
      if (writing) {
        if (pref.version !== body.version) throw new ConflictError('Initiative settings have changed');
        if (action === 'set_style') {
          pref.style = body.style;
          if (body.style === 'off') pref.alerts = false;
        }
        if (action === 'set_alerts') {
          if (body.enabled && (pref.style === 'off' || !ledger.available)) throw new PolicyDeniedError('Assignment alerts unavailable');
          pref.alerts = body.enabled;
        }
        if (action === 'set_commitments') {
          if (body.enabled && !commitmentAvailable(bot, pref.style)) throw new PolicyDeniedError('Assignment suggestions unavailable');
          pref.commitmentsSince = body.enabled ? +now : null;
        }
        if (action === 'restore') pref.hidden = [];
        if (action === 'hide') {
          if (!cards.some(card => card.key === body.key)) throw new ConflictError('This suggestion has changed');
          pref.hidden.push(body.key);
        }
        prefs.write(pref, () => {
          if (!pref.alerts) ledger.cancel(pref);
          if (action === 'hide' && pref.alerts) ledger.dismiss(bot, pref, cards.find(card => card.key === body.key), now);
        });
        if (pref.style !== 'prepare') {
          for (const [id, entry] of drafts) if (entry.botId === botId) drafts.delete(id);
        }
        return { saved: true };
      }
      profiles.push({ botId: bot.id, style: pref.style, suggested: soulStyles.get(bot.id),
        commitments: pref.commitmentsSince != null, commitmentsAvailable: commitmentAvailable(bot, pref.style),
        commitmentNeedsStyle: !canOfferDraft(pref.style) && commitmentAvailable(bot, 'assertive'),
        alerts: pref.alerts, alertsAvailable: ledger.available, version: pref.version, suspended, hiddenCount: pref.hidden.length });
      for (const card of cards.slice(0, MAX_VISIBLE)) {
        if (pref.style === 'prepare') {
          const cached = drafts.get(card.missionId);
          card.draft = cached?.botId === bot.id && cached.revision === card.revision
            ? structuredClone(cached.draft)
            : prepareAssignment(byBot.get(bot.id).find(m => m.id === card.missionId));
        }
        items.push(card);
      }
    }
    if (preview) {
      const receipt = query.get('receipt');
      for (const { bot, pref, card } of candidates.sort((a, b) => compareSuggestions(a.card, b.card))) {
        const candidate = ledger.decide(bot, pref, card, now, receipt);
        if (candidate) return { enabled: true, alert: expireBeforeQuiet(candidate.details, bot, settings, now) };
      }
      return { enabled: true, alert: null };
    }
    if (alertRequest) throw new ConflictError('Assignment alert changed');
    return { available: true, profiles, items: items.sort(compareSuggestions).slice(0, MAX_VISIBLE) };
  }

  return {
    handle, start,
    reset() { start(); epoch++; drafts.clear(); prefs?.reset(); ledger?.reset(); restoring = null; },
    dispose() { disposed = true; epoch++; drafts.clear(); unsubscribe?.(); unsubscribe = null; prefs = null; },
  };
}

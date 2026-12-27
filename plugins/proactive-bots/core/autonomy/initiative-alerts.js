import { isWithinQuietHours } from '../governor/initiative-governor.js';
import { shouldSkipMemory } from '../memory/fact-extractor.js';
import { computeStateHash } from '../shared/hash.js';
import { ConflictError } from '../shared/errors.js';

const HOUR = 3_600_000;
const VISIBLE = 15 * 60_000;
const SNOOZE = 2 * HOUR;
const DAY = 24 * HOUR;
const changed = () => { throw new ConflictError('Assignment alert changed'); };
const topicFor = (pref, card) => computeStateHash(['assignment-alert', pref.key, card.missionId]);

// Only vetoes. No indexing, learning, history search, content scoring or
// storing text. The owner's opt-out also applies to a manually typed task.
export function allowsAssignmentAlert(m) {
  return m?.assignment?.activatedAt && !m.assignment.inFlight && !m.assignment.pauseUntil
    && ['active', 'waiting_approval', 'waiting_local_bridge', 'waiting_external', 'stalled'].includes(m.status)
    && ![m.title, m.objective, m.assignment.guidance, ...(m.successCriteria ?? []),
      ...Object.values(m.assignment.revisionNotes || {})].some(text => text && shouldSkipMemory(text));
}

export function alertsAwake(bot, settings, now) {
  return Boolean(settings && bot.initiative?.enabled && bot.channels?.desktopUi &&
    !isWithinQuietHours(bot.initiative.quietHours, now) &&
    !isWithinQuietHours({
      enabled: settings.quietHoursEnabled, timezone: settings.defaultTimezone,
      startLocal: settings.quietHoursStart, endLocal: settings.quietHoursEnd,
    }, now));
}

// Do not leave an already visible notification up after quiet hours
// begin. Walk at most 15 UTC minutes; local hours may repeat or be skipped.
export function expireBeforeQuiet(alert, bot, settings, now) {
  if (!alert.expiresAt) return alert;
  for (let at = +now - (+now % 60_000) + 60_000; at < alert.expiresAt; at += 60_000) {
    if (!alertsAwake(bot, settings, new Date(at))) return { ...alert, expiresAt: at };
  }
  return alert;
}

// The passive horizon is deliberately wider than the interruption window.
// Score only facts the local dispatcher can establish, never a guess about
// how much the user cares. Scores and thresholds are product heuristics.
function urgencyFor(card, now) {
  switch (card.reason) {
    case 'blocked': case 'bridge': case 'approval': case 'cadence': return 0.82;
    case 'review': return 0.70;
    case 'tight': return Date.parse(card.startBeforeAt) <= +now + DAY ? 0.74 : 0;
    case 'overlap': case 'deadline': return Date.parse(card.deadlineAt) <= +now + 6 * HOUR ? 0.69 : 0;
    default: return 0;
  }
}

// A durable upper bound on interruptions, shared by all open windows.
// The record is written only on an explicit foreground claim, never on a
// preview. Lost replies cost one point rather than causing repeated alerts.
export function createAlertLedger(db, governor) {
  const attention = governor?.attentionState;
  const available = Boolean(attention?.recordPing && attention.recordDeliveryState &&
    governor.evaluateDecision && governor.preDeliveryReCheck);
  db.exec(`CREATE TABLE IF NOT EXISTS dots_initiative_receipts_v1 (
    receipt TEXT PRIMARY KEY, bot_key TEXT NOT NULL, topic TEXT NOT NULL, state_key TEXT NOT NULL,
    card_key TEXT NOT NULL, sent INTEGER NOT NULL, snooze INTEGER NOT NULL DEFAULT 0,
    cooldown INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS dots_initiative_recent ON dots_initiative_receipts_v1(sent);
  CREATE INDEX IF NOT EXISTS dots_initiative_topic ON dots_initiative_receipts_v1(topic, sent);`);
  const recent = db.prepare('SELECT * FROM dots_initiative_receipts_v1 WHERE sent >= ? ORDER BY sent');
  const consent = db.prepare(`SELECT 1 FROM dots_initiative_v1 p JOIN dots_initiative_enabled_v1 e ON p.bot_key=e.bot_key
    WHERE p.bot_key=? AND p.revision=? AND p.style=?`);
  const byTopic = db.prepare('SELECT * FROM dots_initiative_receipts_v1 WHERE topic = ? ORDER BY sent DESC');
  const insert = db.prepare(`INSERT INTO dots_initiative_receipts_v1
    (receipt, bot_key, topic, state_key, card_key, sent) VALUES (?, ?, ?, ?, ?, ?)`);
  const prune = db.prepare(`DELETE FROM dots_initiative_receipts_v1 WHERE receipt IN
    (SELECT receipt FROM dots_initiative_receipts_v1 WHERE bot_key = ? ORDER BY sent DESC LIMIT -1 OFFSET 128)`);
  const snooze = db.prepare('UPDATE dots_initiative_receipts_v1 SET snooze = ? WHERE receipt = ? AND snooze = 0');
  const dismiss = db.prepare('UPDATE dots_initiative_receipts_v1 SET snooze = 0, cooldown = ? WHERE receipt = ?');
  const cancel = db.prepare(`UPDATE dots_initiative_receipts_v1 SET snooze = 0, card_key = ''
    WHERE bot_key = ? AND (snooze > 0 OR card_key != '')`);

  function budgetBlocked(now, botKey) {
    const day = recent.all(+now - DAY);
    return day.length >= 3 || day.at(-1)?.sent >= +now - HOUR ||
      Boolean(botKey && day.filter(p => p.bot_key === botKey).length >= 2);
  }

  function decide(bot, pref, card, now, receipt) {
    const urgency = urgencyFor(card, now);
    if (!available || attention.globalPaused || !urgency) return null;
    const topic = topicFor(pref, card);
    const rows = byTopic.all(topic);
    const last = rows[0];
    if (last && (last.snooze > +now || last.cooldown > +now)) return null;
    const until = Math.min(last?.sent + VISIBLE, Date.parse(card.deadlineAt) || Infinity);
    const ongoing = Boolean(receipt && receipt === last?.receipt && card.key === last.card_key &&
      !last.snooze && !last.cooldown && +now >= last.sent && +now < until);
    // Progress, changed notes, a new next-check time or a different number
    // of competing assignments must not renew an already issued warning.
    const reason = card.reason === 'overlap' ? 'deadline' : card.reason;
    const state = computeStateHash([topic, reason, card.deadlineAt]);
    const repeat = last?.snooze > 0 && last.state_key === state;
    if (!ongoing && !repeat && rows.some(r => r.state_key === state)) return null;
    const details = {
      botId: bot.id, missionId: card.missionId, revision: card.revision, reason: card.reason,
      key: card.key, version: pref.version,
      // Both tight and already conflicting schedules have a last feasible
      // start. The final deadline can be hours too late to warn again.
      canSnooze: !card.deadlineAt || +now + SNOOZE < Date.parse(card.startBeforeAt ?? card.deadlineAt),
    };
    if (ongoing) return { details: { ...details, receipt, expiresAt: until } };

    if (budgetBlocked(now, pref.key)) return null;
    const stateHash = repeat ? computeStateHash([state, last.snooze]) : state;
    const decision = governor.evaluateDecision(bot, null, {
      actionNeeded: true, urgency, importance: 0.8, novelty: 0.75,
      confidence: 1, deadlineAt: card.deadlineAt, dedupeKey: topic, topicKey: topic, stateHash,
    }, { now });
    // I4 needs a second model and can bypass ordinary limits. Never escalate,
    // invoke a verifier, or turn a downgrade into a notification.
    if (decision.level !== 'I3' || decision.requiresVerifier ||
        !governor.preDeliveryReCheck({ bot, envelope: { level: 'I3' }, now }).allow) return null;
    return { details, topic, state, stateHash };
  }

  return {
    available,
    budgetBlocked,
    hasRecent: now => Boolean(recent.get(+now - DAY)),
    decide,
    claim(bot, pref, card, now) {
      // No await inside the transaction. Concurrent clients compete for
      // the same persisted slots, including across runtime restarts.
      db.exec('BEGIN IMMEDIATE');
      let result, receipt;
      try {
        if (!consent.get(pref.key, pref.revision, pref.style)) changed();
        result = decide(bot, pref, card, now);
        if (!result) changed();
        receipt = computeStateHash([result.topic, result.stateHash, +now]);
        insert.run(receipt, pref.key, result.topic, result.state, card.key, +now);
        prune.run(pref.key);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      attention.recordPing(bot.id, { level: 'I3', now, receipt });
      attention.recordDeliveryState(bot.id, result.topic, result.stateHash, result.topic, now);
      return { ...result.details, receipt, expiresAt: Math.min(+now + VISIBLE, Date.parse(card.deadlineAt) || Infinity) };
    },
    snooze(bot, pref, card, now, receipt) {
      const current = decide(bot, pref, card, now, receipt)?.details;
      if (!current?.receipt || current.receipt !== receipt || !current.canSnooze ||
        !snooze.run(+now + SNOOZE, receipt).changes) changed();
    },
    dismiss(bot, pref, card, now) {
      const topic = topicFor(pref, card);
      const last = byTopic.get(topic);
      if (last?.card_key !== card.key || !attention?.recordDismissal) return;
      const backoff = attention.recordDismissal(bot.id, topic, {
        baseCooldownMs: bot.initiative.deduplication.dismissedTopicCooldownMs, now,
      });
      dismiss.run(backoff.cooldownUntilMs, last.receipt);
    },
    cancel: pref => cancel.run(pref.key),
    restore(now, ids) {
      attention?.restoreReceipts?.(recent.all(+now - DAY).map(row => ({
        botId: ids.get(row.bot_key) ?? row.bot_key, timestampMs: row.sent, receipt: row.receipt, topic: row.topic,
      })), now);
    },
    reset() {
      const all = db.prepare('SELECT receipt,topic FROM dots_initiative_receipts_v1').all();
      db.exec('DELETE FROM dots_initiative_receipts_v1');
      attention?.forgetReceipts?.(all);
    },
  };
}

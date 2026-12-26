/**
 * Local-only replay, see docs/initiative.ru.md for the protocol and limitations.
 * Data adapted from Kuzilek J., Hlosta M., Zdrahal Z. (2015), Open University
 * Learning Analytics dataset, UCI, https://doi.org/10.24432/C5KK69
 * CC BY 4.0, https://creativecommons.org/licenses/by/4.0/
 * Only aggregated time differences survive. No student IDs or scores in fixtures.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../core/shared/hash.js';
import { validateBotManifest } from '../core/domain/schemas.js';
import { InitiativeGovernor } from '../core/governor/initiative-governor.js';
import { assignmentLookahead } from '../core/governor/assignment-lookahead.js';

function rows(dir, file, hash) {
  const csv = readFileSync(join(dir, file));
  if (sha256Hex(csv) !== hash) throw new Error('Unrecognized OULAD file version');
  // The pinned files contain only quoted categorical/numeric fields, no escaped quotes.
  return csv.toString('utf8').trim().split(/\r?\n/).slice(1);
}

export function histogram(dir) {
  const dates = new Map();
  for (const row of rows(dir, 'assessments.csv', '9ce92381e4a0ac457f8e251b2eb2c179ed51e023ab30d1d671a0268bd62316ba')) {
    const [, , id, kind, day] = row.slice(1, -1).split('","');
    if ((kind === 'TMA' || kind === 'CMA') && /^\d+$/.test(day) && Number(day) >= 8) dates.set(id, Number(day));
  }
  const distribution = Array(10).fill(0);
  for (const row of rows(dir, 'studentAssessment.csv', 'b1839e17618a5de36b6d189a242d3123f7939a56c8c9ccef0c17b9199c614a6b')) {
    const [id, , submitted, banked] = row.slice(1, -1).split('","');
    if (banked !== '0' || !dates.has(id) || !/^-?\d+$/.test(submitted)) continue;
    const daysEarly = dates.get(id) - Number(submitted);
    distribution[1 + Math.max(-1, Math.min(8, daysEarly))]++;
  }
  return distribution;
}

const due = new Date('2024-06-15T12:00:00Z');
const bot = validateBotManifest({ id: 'dot', name: 'Dot', status: 'active' }, { now: due });
const base = {
  id: 'one', botId: bot.id, steps: [{ status: 'pending' }], deadlineAt: due.toISOString(),
  assignment: { version: 1, activatedAt: '2024-06-01T12:00:00Z', cadenceMinutes: 60 },
};

export function replay(distribution, schedule = [8, 7, 6, 5, 4, 3, 2, 1]) {
  const result = {};
  for (const mode of ['governor', 'governor_low', 'governor_digest', 'off', 'reserved', 'balanced', 'assertive', 'prepare']) {
    let surfaced = 0, onTime = 0, late = 0, cardDays = 0, firstLeadDays = 0;
    for (const [bucket, count] of distribution.entries()) {
      // Only current completion state enters either policy. Future submission
      // time is reserved for retrospective stratification after prediction.
      const daysEarly = bucket - 1;
      const governor = new InitiativeGovernor();
      let first = null;
      for (const days of schedule) {
        const now = new Date(+due - days * 86_400_000);
        const open = daysEarly < days;
        let visible;
        if (mode.startsWith('governor')) {
          const decision = governor.evaluateDecision(bot, null, {
            actionNeeded: open, urgency: 0, importance: mode === 'governor_low' ? 0.25 : 0.5,
            confidence: 1, novelty: 0.5, deadlineAt: base.deadlineAt, dedupeKey: 'one', topicKey: 'one',
          }, { now });
          visible = mode === 'governor_digest' ? ['I2', 'I3', 'I4'].includes(decision.level) : decision.level !== 'I0';
          if (decision.level !== 'I0') governor.attentionState.recordDeliveryState(bot.id, 'one', '', 'one', now);
        } else {
          const observation = { ...base, status: open ? 'active' : 'completed', nextCheckAt: now.toISOString() };
          visible = assignmentLookahead([observation], { style: mode, now, botId: bot.id }).length > 0;
        }
        if (visible && !open) throw new Error('Closed assignment resurfaced');
        if (visible) { first ??= days; cardDays += count; }
      }
      if (first === null) continue;
      surfaced += count;
      firstLeadDays += count * first;
      if (daysEarly < 0) late += count;
      else onTime += count;
    }
    result[mode] = { surfaced, onTime, late, cardDays, leadDays: surfaced ? firstLeadDays / surfaced : null };
  }
  return result;
}

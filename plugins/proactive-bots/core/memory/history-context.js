// Final rendering only. These are scrubbed, speaker-filtered excerpts of
// exchanges already admitted by recall. No other turn can be introduced.
import { formatRecallBlock } from './inject-plan.js';
import { estimateTokens } from '../shared/hash.js';

const TIME = /(?:^|[^\p{L}])(?:when|how long|how (?:many|much) (?:time|minutes?|hours?|days?|weeks?|months?|years?)|since|ago|earlier|later|before|after|today|yesterday|когда|сколько (?:прошло|времени|минут|часов|дней|недель|месяцев|лет)|как давно|раньше|позже|вчера|сегодня)(?!\p{L})/iu;

function clockNote(now, zone) {
  const utc = 'Question time: ' + now.toISOString().slice(0, 16) + 'Z';
  if (!zone || zone === 'UTC') return utc;
  try {
    const formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    return utc + ' (' + formatter.format(now) + ' ' + zone + ')';
  } catch { return utc; }
}

// Grow from the original match, never start over from the first line. Finish
// its sentence, then consider adjoining context without jumping between
// unrelated parts of the message or joining halves of a quantity.
function passages(text, initial) {
  if (!initial || !text || initial === text || initial.length < 2) return [];
  const clean = text.replace(/\s+/gu, ' ').trim();
  const exact = initial.replace(/^…|…$/gu, '');
  const start = initial.startsWith('…') ? clean.lastIndexOf(exact) : clean.indexOf(exact);
  if (start < 0 || !exact) return [];
  const end = start + exact.length;
  const cuts = [0];
  for (const match of clean.matchAll(/[.?!…][»"”)]*\s+/gu)) cuts.push(match.index + match[0].length);
  cuts.push(clean.length);
  const a = cuts.findLastIndex(i => i <= start);
  const b = cuts.findIndex(i => i >= end);
  const span = (lo, hi) => (lo ? '…' : '') + clean.slice(lo, hi).trim() + (hi < clean.length ? '…' : '');
  return [
    span(cuts[a], cuts[b]),
    span(cuts[Math.max(0, a - 1)], cuts[Math.min(cuts.length - 1, b + 1)]),
    clean,
  ];
}

export function enrichHistory(lines, admitted, { budget, now, zone, intent, scrub }) {
  const replace = (i, line) => {
    const next = lines.slice();
    next[i] = scrub(line);
    if (estimateTokens(formatRecallBlock(next)) > budget) return false;
    lines[i] = next[i];
    return true;
  };
  const render = (prefix, sides) => prefix + [
    sides[0] && 'User: ' + sides[0], sides[1] && 'Dot: ' + sides[1],
  ].filter(Boolean).join(' ');
  const turns = [];
  for (const [index, row] of admitted.entries()) {
    if (!row.passage) continue;
    const { prefix, user, reply, initial, detail } = row.passage;
    // Keep every already-complete speaker. Reconsider space used only for
    // longer fragments. Unused space can restore those fragments at the end.
    const expanded = row.expanded && lines[index] !== row.line;
    const prior = expanded ? detail : initial;
    const original = [user, reply];
    const sides = prior.map((part, i) => original[i] === part ? part : initial[i]);
    if (expanded && !replace(index, render(prefix, sides))) continue;
    turns.push({ index, prefix, sides, prior,
      options: original.map((text, i) => passages(text, sides[i])) });
  }
  if (!turns.length) return;
  if (TIME.test(intent.historyTopic)) {
    const first = turns[0];
    const note = '[' + clockNote(now, zone) + '] ';
    if (replace(first.index, note + lines[first.index])) first.prefix = note + first.prefix;
  }

  // Complete the requested speaker's evidence across all records before
  // spending the rest on one long answer. Preserve the existing per-turn cap.
  const primary = intent.advice ? 1 : 0;
  const limit = intent.advice ? 1780 : 1200;
  for (const side of [primary, 1 - primary]) {
    for (let level = 0; level < 4; level++) {
      for (const turn of turns) {
        const part = level === 3 ? turn.prior[side] : turn.options[side][level];
        if (!part || part.length <= turn.sides[side].length) continue;
        if (part.length + (turn.sides[1 - side]?.length || 0) > limit) continue;
        // Don't fill the budget with an unrelated long answer to a question
        // about the user. A nearby full sentence can still clarify the turn.
        if (side !== primary && level === 2 && part.length > 600) continue;
        const sides = turn.sides.slice();
        sides[side] = part;
        if (replace(turn.index, render(turn.prefix, sides))) turn.sides = sides;
      }
    }
  }
}

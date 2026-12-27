import { shouldSkipMemory } from '../memory/fact-extractor.js';
import { ValidationError } from '../shared/errors.js';
import { parseCallCommand } from './call-commands.js';

const capacity = 3;
const limit = 104;
const labels = {
  decision:['Decision', 'Решение'],
  question:['Open question', 'Вопрос'],
  step:['Next step', 'Следующий шаг'],
};
const normalize = text => String(text ?? '').trim().replace(/\s+/gu, ' ');

export function reviewRestriction(manager, session, bot = session.bot) {
  // History may be suppressed while a call or its summary is in flight.
  // Never downgrade an earlier restriction by switching back to a cloud route.
  const memory = manager.servicesRef?.memoryIngestor ?? manager.memoryIngestor;
  if (!bot || bot.id !== session.botId || ['paused','archived'].includes(bot.status) ||
      bot.memoryScope?.episodicRetentionDays === 0 || session.privateTranscript ||
      session.fullTranscript.some(t => t.visual || t.private || t.localOnly ||
        t.metadata?.localOnly || shouldSkipMemory(t.text))) return 'private';
  try {
    if (memory?.isHistorySuppressed?.(session.botId, session.callId)) return 'private';
  } catch { return 'private'; }
  if (session.reviewLocal || session.routingPolicy.billingPolicy === 'free_only' ||
      bot.modelRouting?.billingPolicy === 'free_only') return 'local';
  return null;
}

function sourceText(session, row) {
  if (row.role !== 'user' || row.interrupted || typeof row.turnId !== 'string' ||
      !/^[\w.:-]{1,128}$/u.test(row.turnId)) return null;
  let text = row.text;
  if (row.callCommand) {
    const command = parseCallCommand(text, session.bot.name);
    if (command?.kind !== 'mark') return null;
    text = command.text;
  }
  text = normalize(text);
  return text && text.length <= limit && text.isWellFormed() && !shouldSkipMemory(text) ? text : null;
}

// Keep object identity while the call is alive. An id from a remote client
// can only select one unique user utterance. Never store client-supplied prose.
function candidates(session) {
  const rows = new Map();
  for (const row of session.fullTranscript) {
    if (row.role !== 'user') continue;
    rows.set(row.turnId, rows.has(row.turnId) || !sourceText(session, row) ? null : row);
  }
  return rows;
}

export function reviewControl(session, action, params, restricted) {
  const { turnId, mark, role } = params;
  if (params.botId !== session.botId) throw new ValidationError('Call does not match the Dot');
  const enabled = !restricted && !session.liveWindow && !session.chatMode && !session.held;
  const result = { ok:true, callId:session.callId, botId:session.botId, enabled, capacity, limit, rows:[] };
  if (!enabled) return { ...result, reason:'restricted' };
  const choices = candidates(session);
  const marks = session.reviewMarks;
  let reason;
  if (action === 'mark_turn') {
    const row = choices.get(turnId);
    if (!row || role !== 'user' || Object.keys(params).some(k => !['botId','role','turnId','mark'].includes(k))
      || (mark !== null && (typeof mark !== 'string' || !Object.hasOwn(labels, mark)))) {
      throw new ValidationError('Select an eligible user turn and category');
    }
    if (mark === null) marks.delete(row);
    else if (!marks.has(row) && marks.size >= capacity) reason = 'full';
    else marks.set(row, mark);
  }
  const eligible = [...choices.values()].filter(Boolean);
  result.rows = eligible.filter((row, i) => marks.has(row) || i >= eligible.length - 6)
    .map(row => ({ turnId:row.turnId, mark:marks.get(row) ?? null }));
  return reason ? { ...result, reason } : result;
}

export function reviewLines(session) {
  const lines = [];
  if (!session.reviewMarks.size) return lines;
  for (const row of candidates(session).values()) {
    const kind = session.reviewMarks.get(row);
    if (kind) lines.push(labels[kind][session.language === 'en' ? 0 : 1] + ' · ' + sourceText(session, row));
  }
  return lines;
}

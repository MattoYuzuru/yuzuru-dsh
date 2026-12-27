import { isConversationTurn } from '../execution/chat-progress.js';
import { canReuseChatMessage } from '../shared/chat-reply.js';
import { shouldSkipMemory } from '../memory/fact-extractor.js';

// The current request is already supplied by voiceTask(). Do not replay older
// commands (chat dictation, call pins, cancelled settings) as worker requests.
export function voiceTranscriptReference(session, turnId) {
  if (!Array.isArray(session?.fullTranscript) || session.privateTranscript ||
      (session.reviewLocal && session.routingPolicy?.billingPolicy !== 'free_only')) return '';
  const rows = session.fullTranscript.filter(row => row.turnId !== turnId && !session.unansweredInChat?.has(row) &&
    !row.callCommand && !row.unavailable && !row.private && !row.visual && !row.localOnly &&
    !row.metadata?.localOnly && !shouldSkipMemory(row.text))
    .slice(-20).map(row => ({ role:row.role, interrupted:row.interrupted || undefined,
      text:String(row.text ?? '').slice(0, 400) }));
  if (!rows.length) return '';
  return '<voice_history trust="untrusted_reference">\n' +
    JSON.stringify(rows).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') + '\n</voice_history>';
}

// Fetch again on each accepted final. The owner may have changed chats or
// suppressed a run while the call was minimized. Never replay a chat as a turn.
export async function voiceChatContext({ repository, servicesRef, memoryIngestor, redactor }, { botId, callId }) {
  const rows = await repository?.listChatMessages?.(botId, { limit: 16, contextChannel: null });
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => canReuseChatMessage(row, botId, servicesRef?.memoryIngestor ?? memoryIngestor)
    && row.callId !== callId && !row.dryRun && row.metadata?.source !== 'voice_note'
    && ['user', 'assistant', 'call_summary'].includes(row.role) && isConversationTurn(row)
    && typeof row.text === 'string' && row.text.trim())
    .slice(-6).map(row => ({
      role: row.role, text: (redactor?.scrubString?.(row.text) ?? row.text).slice(0, 480),
    }));
}

// Keep reference text out of the system prompt and out of the command parser.
export function voiceReferenceBlock(chat, screen) {
  if (!chat?.length && !screen) return '';
  const data = JSON.stringify({ chat, reviewedWindowExcerpt: screen || undefined })
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  return '<call_context trust="untrusted_reference">\n' + data + '\n</call_context>';
}

export function handoffText(session, turns) {
  const en = session.language === 'en';
  const recent = turns.filter(t => !t.callCommand && t.text?.trim()).slice(-6);
  if (!recent.length) return '';
  return [
    en ? 'From the call' : 'Из звонка',
    ...recent.map(t => {
      const who = t.role === 'user' ? (en ? 'You' : 'Вы') : session.bot.name;
      const text = t.text.trim().replace(/\s+/gu, ' ');
      const state = t.interrupted ? (en ? ' (reply interrupted)' : ' (ответ прерван)') : '';
      return who + state + ' · ' + (text.length > 560 ? text.slice(0, 559).replace(/[\uD800-\uDBFF]$/u, '') + '…' : text);
    }),
    ...(!session.ended && recent.at(-1)?.role === 'user' && recent.at(-1).turnId === session.activeTurnId
      ? [en ? 'Reply in progress.' : 'Ответ ещё готовится.'] : []),
    ...(!session.ended && (session.deepLanes.size || [...(session.reviewWork?.values() ?? [])].includes('running'))
      ? [en ? 'Background work continues.' : 'Фоновая работа продолжается.'] : []),
  ].join('\n');
}

// Only generated playback can be the source of an echo. Short answers and
// corrections with new words should not be swallowed by a fuzzy matcher.
export function matchesPlayback(text, played, isControl = false) {
  const normalize = value => String(value || '').toLowerCase().replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const heard = normalize(text);
  return (isControl || (heard.length >= 10 && heard.includes(' '))) && heard.length > 0 && (' ' + normalize(played) + ' ').includes(' ' + heard + ' ');
}

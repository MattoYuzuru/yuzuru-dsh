import { isConversationTurn } from '../execution/chat-progress.js';

// Fetch again on each accepted final. The owner may have changed chats or
// suppressed a run while the call was minimized. Never replay a chat as a turn.
export async function voiceChatContext({ repository, servicesRef, redactor }, { botId, callId }) {
  const rows = await repository?.listChatMessages?.(botId, { limit: 16, contextChannel: null });
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => row?.botId === botId && row.callId !== callId && !row.dryRun
    && !row.metadata?.channelId && !['voice_note', 'telegram', 'deepdive'].includes(row.metadata?.source)
    && !row.metadata?.localOnly
    && ['user', 'assistant', 'call_summary'].includes(row.role) && isConversationTurn(row)
    && !servicesRef?.memoryIngestor?.isHistorySuppressed?.(botId, row.runId)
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
      return who + ' · ' + (text.length > 560 ? text.slice(0, 559) + '…' : text);
    }),
    ...(session.deepLanes.size ? [en ? 'Background work continues.' : 'Фоновая работа продолжается.'] : []),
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

import { PolicyDeniedError } from '../shared/errors.js';
import { compactSurfaceText, surfacePrompt } from '../surfaces/protocol.js';
import { wantsRawJson } from './task-contract.js';
import { requiresLiveSearch } from './chat-intent.js';

// Inputs are estimates until the host reports actual usage. UTF-8 bytes
// give more room to Cyrillic and CJK than the four-characters heuristic.
export function estimatedText(text) {
  return Math.ceil(Buffer.byteLength(String(text ?? ''), 'utf8') / 3);
}
export function responseLimit(model, requested) {
  const max = Number(model?.maxTokens);
  return Number.isSafeInteger(max) && max > 0 ? Math.min(requested, max) : requested;
}

export function contextLimit(model) {
  const available = Number(model?.contextWindow);
  return Math.floor((Number.isFinite(available) && available > 0 ? available : 32768) * .92);
}
const ROOM = Object.freeze({ reflex: 2250, form: 480, cardReply: 160, calculation: 0, worker: 5200, lane: 0, synthesis: 0, verification: 0 });
const wrapHistory = rows => rows.length
  ? '<conversation_history trust="untrusted_reference">\n' + rows.join('\n') + '\n</conversation_history>' : '';
const escapeTags = line => String(line).replace(/<(\/?)(?:conversation_history|recalled_memory|system|tool|assistant|developer)\b[^>]*>/giu,
  tag => tag.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));

// Keep the user's request and explicit attachments intact. Shrink optional
// reference data only, dropping whole entries instead of slicing JSON/markup.
export function assembleContext({
  model, role = 'worker', system = '', request, required = [], history = [], memory = '', lesson = '',
  reserve = 2048, images = 0,
}) {
  const limit = contextLimit(model);
  reserve = responseLimit(model, reserve);
  const mandatory = [...required, request].filter(Boolean).join('\n\n');
  const fixed = estimatedText(system + '\n' + mandatory) + images * 1536 + 96;
  if (fixed + reserve > limit) throw new PolicyDeniedError('Selected model context is too small for this request. Choose a larger model or shorten the attachment.');
  let budget = Math.min(ROOM[role] ?? ROOM.worker, limit - reserve - fixed);
  const take = block => {
    const cost = estimatedText(block) + 1;
    if (!block || cost > budget) return '';
    budget -= cost;
    return block;
  };
  const saved = take(memory), example = take(lesson);
  const turns = [];
  if (budget > 0) {
    for (const raw of history.slice().reverse()) {
      const row = escapeTags(compactSurfaceText(raw));
      if (estimatedText(wrapHistory([row, ...turns])) + 1 > budget) break;
      turns.unshift(row);
    }
  }
  const clipped = turns.length < history.length || Boolean((memory && !saved) || (lesson && !example));
  const userText = [saved, example, wrapHistory(turns), mandatory].filter(Boolean).join('\n\n');
  return { system, userText, clipped, input: fixed + estimatedText(userText) - estimatedText(mandatory) };
}

// Always preserve the original mission, budget space equally for the
// independent results, keep source URLs even if a long quote is cut.
export function boundedFindings(rows, maxBytes = 24000) {
  const per = Math.max(256, Math.floor(maxBytes / Math.max(1, rows.length)));
  return rows.map(({ index, title, bodyMarkdown }) => {
    const text = compactSurfaceText(String(bodyMarkdown || ''));
    if (Buffer.byteLength(text) <= per) return { index, title, findings: text };
    const links = [...new Set(text.match(/https?:\/\/[^\s<>")\]]+/giu) ?? [])].filter(v => v.length <= 280).slice(0, 3);
    const excerpt = Buffer.from(text).subarray(0, per).toString().replace(/\ufffd$/u, '').trimEnd();
    return { index, title, findings: excerpt, truncated: true, sourceReferences: links.filter(link => !excerpt.includes(link)) };
  });
}

// A form is an explicit request for a UI, never an implicit booking,
// purchase, reservation or a replacement for a request about live listings.
export function interactiveRequest(text, attachments = []) {
  if (typeof text !== 'string' || !text || text.length > 2200 || attachments.length || wantsRawJson(text)
    || requiresLiveSearch(text)) return null;
  const directive = surfacePrompt(text);
  if (!directive || /(?:без (?:форм|кнопок|интерактив)|не (?:показывай|делай|добавляй|рисуй)|\b(?:no|without) (?:interactive|buttons|forms?)|объясни|расскажи|напиши код|реализуй|протокол|документаци|настрой|файл|отправь|поищи|найди|проверь|забронируй|купи|оплати|свободн(?!\p{L}*\s+(?:текст|ответ|ввод))|наличи|регистраци|актуальн|сегодня|завтра в кино|утвержд|сайт|https?:\/\/|\b(?:api|implementation|register|docs|documentation|buy|book|pay|availability|available|reserve|today|search|live)\b)/iu.test(text)) return null;
  const seating = /схем[ауые] (?:зала|мест)|выб[а-яё]+ мест|кинотеатр|\b(?:seat(?:s|ing)?|tickets?)\b/iu.test(text);
  if (seating && !/(?:^|[^\p{L}])(?:демо(?:нстрационн\p{L}*)?|пример(?:а|ом|ы)?|воображаем\p{L}*|вымышлен\p{L}*|макет(?:а|ом)?|образец|sample|demo|mock|fictional)(?!\p{L})/iu.test(text)) return null;
  if (!seating && !/(?:покажи|выведи|нарисуй|сделай|составь|предложи|спроси|дай выбра|создай|давай выбер|хочу выбра|помоги выбра|\b(?:create|show|give|poll|let me|ask me|make|draw|offer)\b)/iu.test(text)) return null;
  if (!seating && !/(?:кнопк|опрос|интерактив|варианты ответа|выбор дат|выбрать дат|календар[ья] (?:с выбором|для выбора)|форм[ау] (?:для|с )|a2ui|дай выбра|\b(?:poll|questionnaire|interactive|buttons|multiple choice|picker)\b)/iu.test(text)) return null;
  return { seating, directive };
}

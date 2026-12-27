import { PolicyDeniedError } from '../shared/errors.js';
import { compactSurfaceText, surfacePrompt } from '../surfaces/protocol.js';
import { wantsRawJson } from './task-contract.js';
import { webReferences } from './web-references.js';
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
export function contextOverflow() {
  return new PolicyDeniedError('Selected model context is too small for this request. Choose a larger model or shorten the attachment.',
    { reason: 'context_limit' });
}
const ROOM = Object.freeze({ reflex: 2250, form: 480, cardReply: 160, calculation: 0, worker: 5200, lane: 0, synthesis: 0, verification: 0 });
const wrapHistory = rows => rows.length
  ? '<conversation_history trust="untrusted_reference">\n' + rows.join('\n') + '\n</conversation_history>' : '';
const escapeTags = line => String(line).replace(/<(\/?)(?:conversation_history|recalled_memory|system|tool|assistant|developer)\b[^>]*>/giu,
  tag => tag.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));

// Keep both the lead and the conclusion. Work at UTF-8 boundaries so neither
// Cyrillic nor the two halves of an emoji become a replacement character.
const omission = ' …[omitted]… ';
const bytes = value => Buffer.byteLength(value, 'utf8');

export function contextExcerpt(text, maxBytes) {
  if (bytes(text) <= maxBytes) return text;
  const room = maxBytes - bytes(omission);
  if (room < 24) return '';
  const data = Buffer.from(text);
  let left = Math.ceil(room / 2), right = data.length - Math.floor(room / 2);
  while ((data[left] & 0xc0) === 0x80) left--;
  while ((data[right] & 0xc0) === 0x80) right++;
  return data.toString('utf8', 0, left).trimEnd() + omission + data.toString('utf8', right).trimStart();
}

// Only the renderer's ranked, one-line records may be pruned individually.
// Unknown formats, lessons, attachments and quoted requests stay atomic.
function fitMemory(memory, room, historyFloor) {
  const opening = '<recalled_memory_data trust="untrusted_reference_data">\n';
  const start = memory.indexOf(opening);
  const end = memory.indexOf('\n</recalled_memory_data>', start);
  const full = bytes(memory) <= room;
  if (start < 0 || end < 0) return { text: full ? memory : '', reminders: [] };
  const lines = memory.slice(start + opening.length, end).split('\n');
  const intro = lines.shift();
  if (!intro || !lines.every(line => line.startsWith('- '))) return { text: full ? memory : '', reminders: [] };
  const header = memory.slice(0, start + opening.length) + intro;
  const footer = memory.slice(end);
  let available = room - bytes(header) - bytes(footer);
  const kept = [], reminders = [], positions = [];
  let cue = 0;
  for (const [pos, line] of lines.entries()) {
    const reminder = line.startsWith('- [Reminder |') ? cue++ : null;
    const cost = bytes(line) + 1;
    // A due reminder comes first. Ordinary recalled facts respect the
    // reserved exchange, even when it leaves only one fact in the prompt.
    if (cost > available + (reminder === null ? 0 : historyFloor)) continue;
    kept.push(line);
    positions.push(pos);
    if (reminder !== null) reminders.push(reminder);
    available -= cost;
  }
  return { text: kept.length ? [header, ...kept].join('\n') + footer : '', reminders, positions };
}

// Count separators after joining, not on both sides of a rounding boundary.
// The role cap is an upper bound even when the provider has a very large window.
export function assembleContext({
  model, role = 'worker', system = '', compactSystem, request, required = [], history = [], memory = '', lesson = '',
  reserve = 2048, images = 0,
}) {
  const limit = contextLimit(model);
  reserve = responseLimit(model, reserve);
  const mandatory = [...required, request].filter(Boolean).join('\n\n');
  const overhead = images * 1536 + 96;
  const capacity = (limit - reserve - overhead) * 3 - bytes('\n' + mandatory);
  const compact = Boolean(capacity < bytes(system) && compactSystem && bytes(compactSystem) < bytes(system));
  if (compact) system = compactSystem;
  const available = capacity - bytes(system);
  if (available < 0) throw contextOverflow();
  let budget = Math.min((ROOM[role] ?? ROOM.worker) * 3, available);
  const rows = budget > 0 ? history.map(raw => escapeTags(compactSurfaceText(raw)).toWellFormed()) : [];
  // A routine recall or demonstration should never crowd out the last
  // exchange. Spend any unused part of its allowance on older turns.
  const floor = rows.length ? Math.min(Math.floor(budget / 2), bytes(wrapHistory(rows.slice(-2))) + 2) : 0;
  const saved = fitMemory(memory, budget - floor - 2, floor);
  if (saved.text) budget -= bytes(saved.text) + 2;
  const example = lesson && bytes(lesson) + 2 <= budget - floor ? lesson : '';
  if (example) budget -= bytes(example) + 2;
  let left = budget - bytes(wrapHistory([''])) - 2;
  const turns = [];
  let shortened = false;
  for (let i = rows.length - 1; i >= 0 && left > 0; i--) {
    const row = rows[i];
    // Even an enormous answer should leave room for the question it answers.
    const previous = Math.min(i, Math.max(0, 2 - turns.length));
    const need = rows.slice(i - previous, i).reduce((sum, prior) => sum + bytes(prior) + 1, 0);
    const paired = Math.min(need, Math.floor(left * previous / (previous + 1)));
    const kept = contextExcerpt(row, left - paired);
    if (!kept) break;
    shortened ||= kept !== row;
    turns.unshift(kept);
    left -= bytes(kept) + 1;
  }
  const clipped = compact || shortened || turns.length < history.length || memory !== saved.text || lesson !== example;
  // Retrieval and lessons depend on this question. Keep them behind the
  // chronological history so a different hit does not change the whole prefix.
  const userText = [wrapHistory(turns), saved.text, example, mandatory].filter(Boolean).join('\n\n');
  return { system, userText, clipped, input: estimatedText(system + '\n' + userText) + overhead,
    ...(role === 'historyAnswer' && { excerpts: saved.positions ?? [], recent: turns.length }),
    reminders: saved.reminders };
}

// Constrain the actual JSON payload, including escaping, titles, references
// and separators. Finish small lanes first and share their unused capacity.
const jsonBytes = value => bytes(JSON.stringify(value));
function compactFinding(row, room) {
  const links = new Set();
  const segments = [];
  let pos = 0;
  for (const { href, start, end } of webReferences(row.findings)) {
    segments.push(row.findings.slice(pos, start));
    pos = end;
    links.add(href);
  }
  segments.push(row.findings.slice(pos));
  const text = segments.join('').trim();
  const part = { index: row.index, title: contextExcerpt(row.title, Math.floor(room / 4)),
    findings: '', truncated: true, sourceReferences: [] };
  for (const link of links) {
    if (jsonBytes(part) + jsonBytes(link) + 1 > room * .7) continue;
    part.sourceReferences.push(link);
    if (part.sourceReferences.length === 3) break;
  }
  let low = 0, high = room - jsonBytes(part);
  // Escapes for quotes, control characters and backslashes have variable cost.
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const excerpt = contextExcerpt(text, mid);
    if (jsonBytes({ ...part, findings: excerpt }) > room) high = mid - 1;
    else low = mid;
  }
  part.findings = contextExcerpt(text, low);
  if (!part.findings && !part.sourceReferences.length) throw new PolicyDeniedError('Insufficient space for all research findings.');
  return part;
}

export function boundedFindings(rows, maxBytes = 24000) {
  const result = rows.map(({ index, title, bodyMarkdown }) => ({
    index, title: String(title ?? ''), findings: compactSurfaceText(String(bodyMarkdown || '')),
  }));
  const sizes = result.map((row, i) => ({ i, cost: jsonBytes(row) })).sort((a, b) => a.cost - b.cost);
  let remaining = maxBytes - 2 - Math.max(0, rows.length - 1);
  for (const [pos, { i, cost }] of sizes.entries()) {
    const room = Math.floor(remaining / (rows.length - pos));
    if (cost > room) result[i] = compactFinding(result[i], room);
    remaining -= jsonBytes(result[i]);
  }
  return result;
}

// An existing poll, a quote about buttons or a survey result must keep the
// ordinary conversation route. In the compact form route no profile is sent.
function asksForChoice(text) {
  const request = text.trim().replace(/\s+/gu, ' ');
  if (/(?:\b(?:do not|don['’]t|never)\s+(?:make|build|create|show|give|draw|ask|poll)\b|\b(?:results?|data|statistics|responses?|findings|analysis)\s+(?:of|from|for)\s+(?:(?:the|our|a|an|this)\s+)?(?:poll|questionnaire)\b|\b(?:poll|questionnaire)\s+(?:results?|data|statistics|responses?|findings|analysis)\b|(?:результат|ответ|итог|данн|сводк|вывод)\p{L}*\s+(?:(?:по|из|на|для|этого|нашему|нового)\s+){0,2}опрос\p{L}*)/iu.test(request)) return false;
  const directPoll = /^(?:(?:please|пожалуйста)[ ,]+)?(?:poll me\b|(?:poll|опрос)\s*:)/iu.test(request);
  if (directPoll) return true;
  const invite = /(?:покажи|выведи|нарисуй|сделай|составь|предложи|спроси|дай выбра|создай|давай выбер|хочу выбра|помоги выбра|\b(?:create|show|give|let me|ask me|make|draw|offer)\b)/iu;
  if (!invite.test(request)) return false;
  if (/(?:кнопк|интерактив|варианты ответа|выбор дат|выбрать дат|календар[ья] (?:с выбором|для выбора)|форм[ау] (?:для|с )|a2ui|дай выбра|\b(?:interactive|buttons|multiple choice|picker)\b)/iu.test(request)) return true;
  // “A shop poll of 40 customers” is quoted evidence, not an instruction.
  return /(?:^|[^\p{L}])(?:сделай|составь|предложи|создай|покажи|выведи|нарисуй)\s+(?:(?:мне|нам|короткий|новый|простой|быстрый|небольшой)\s+){0,3}опрос(?!\p{L})|\b(?:create|make|show|give|offer|draw)\s+(?:(?:me|us|a|an|the|new|short|brief|quick|simple)\s+){0,4}(?:poll|questionnaire)\b/iu.test(request);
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
  if (!seating && !asksForChoice(text)) return null;
  return { seating, directive };
}

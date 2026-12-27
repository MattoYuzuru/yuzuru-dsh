import { referencesResources } from './parallel-plan.js';

// Keep the fast model off requests whose answer must come from an external source.
// These hints affect scheduling only. Tool and billing policy are enforced separately.
const WEB = /https?:\/\/|(?:^|[^\p{L}])(?:в\s+сети|в\s+интернет\p{L}*|онлайн|загугли|сайт\p{L}*|по\s+ссылке|источник\p{L}*|ссылк\p{L}*|веб[- ]?поиск|браузер\p{L}*|погод\p{L}*|новости|search\s+(?:the\s+)?(?:web|internet)|web\s+(?:search|page)|website|browse|online|sources|weather|latest\s+news)(?=$|[^\p{L}])/iu;
const COMPLEX = /(?:спроектируй|реализуй|оптимизируй|диагностируй|проведи\s+(?:глубок\p{L}*\s+)?аудит|первопричин|миграци|доказательств|докажи|\b(?:debug|implement|refactor|migration|prove|trade-?offs?|root cause|deep dive)\b)/iu;
const NEGATIVE = /(?:без\s+(?:интернет|поиск|источник)|не\s+(?:ищи|гугли|открывай|заходи|используй\s+(?:сеть|интернет|веб))|offline|do not (?:browse|search)|no web|without (?:the )?internet)/iu;

export function chatIntent(prompt, attachments = []) {
  const text = String(prompt || '').trim();
  const ru = /[А-Яа-яЁё]/u.test(text);
  const describe = (kind, en, localized) => ({ kind, label: ru ? localized : en });
  if (attachments.length) return describe('attachment', 'Reviewing attachments…', 'Изучаю вложения…');
  if (COMPLEX.test(text)) return describe('analysis', 'Analyzing the task…', 'Разбираю задачу…');
  if (WEB.test(text) && !NEGATIVE.test(text)) return describe('web', 'Checking sources…', 'Проверяю источники…');
  return null;
}

// An explicit visual question can be answered from the uploaded pixels alone.
// Only consider the owner's words. Text recognized inside the photo is untrusted.
export function imageQuestion(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 560 || /[\r\n\x60]/u.test(prompt)
    || referencesResources(prompt) || requiresLiveSearch(prompt)
    || /найди|открой|проверь|запусти|сверь|предыдущ|прошл|диск|таблиц|в приложении|рабоч\p{L}* стол|\b(?:find|open|check|run|verify|previous|last|drive|sheet|desktop|app)\b/iu.test(prompt)) return false;
  return /(?:^|[^\p{L}])(?:фото\p{L}*|картинк\p{L}*|изображени\p{L}*|скрин\p{L}*|рисунк\p{L}*|снимк\p{L}*|photos?|images?|pictures?|screenshots?)(?!\p{L})/iu.test(prompt)
    && /(?:^|[^\p{L}])(?:что|кто|како\p{L}*|назови|опиши|прочитай|распознай|переведи|сколько|каки\p{L}*|what|who|which|read|name|describe|identify|translate|count|how many)(?!\p{L})/iu.test(prompt);
}

// Describe an explicit request without altering admission or tool access.
export function localChatActivity(prompt) {
  const text = String(prompt ?? '').trim();
  if (!/^(?:(?:пожалуйста|please),?\s+)?(?:(?:проверь|загляни|посмотри)\s+(?:в\s+)?(?:тг|телеграм[еа]?|telegram)|(?:check|inspect|look\s+(?:at|in))\s+telegram)(?=$|[\s,.!?])/iu.test(text)) return null;
  return /[А-Яа-яЁё]/u.test(text)
    ? { label: 'Проверяю Telegram…', acknowledgment: 'Секунду, проверю Telegram.' }
    : { label: 'Checking Telegram…', acknowledgment: 'One moment, I’ll check Telegram.' };
}

// A reference to a website in a writing task is not an explicit live lookup.
// Only require observed web access for an instruction to actually go online.
export function requiresLiveSearch(prompt) {
  const text = String(prompt ?? '');
  return !NEGATIVE.test(text) && /(?:загугли|(?:найди|поищи|ищи|сверь|проверь|сравни|посмотри|открой|прочитай|исследуй|узнай).{0,110}(?:в интернете|в сети|онлайн|через браузер|на (?:официальн\p{L}* )?сайт|по (?:официальн\p{L}* )?сайт|https?:\/\/)|\b(?:search (?:the )?(?:internet|web)|(?:look up|check|find|verify|compare).{0,100}online|browse (?:the )?web|(?:open|read|fetch) https?:\/\/))/iu.test(text);
}

export function isWebRead(name, args) {
  const inner = /^(?:mcp__.*__call(?:_tool)?)$/iu.test(name) ? args?.tool : name;
  return /(?:^|__)(?:search_web|web_search|web_fetch|fetch_web|web_extract|fetch_url|read_url|http_get|browser_(?:navigate|read|open))$/iu.test(inner)
    || (inner === 'bot_browser' && ['read', 'open'].includes(args?.action ?? args?.op ?? 'read'));
}

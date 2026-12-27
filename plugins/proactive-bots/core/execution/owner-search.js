import { requiresLiveSearch } from './chat-intent.js';

// Pass only owner-authored task text. A withdrawal takes precedence over
// earlier requests in the brief, without changing the bot's permissions.
const STOP_WEB_RU = /(?:без\s+(?:интернет|веб[- ]?поиск|поиска\s+в\s+(?:сети|интернет))|не\s+(?:гугли|(?:ищи|проверяй|смотри)\s+[^.!?\n]{1,60}\s+(?:в\s+(?:интернет|сети)|онлайн)|(?:ищи|проверяй|смотри|используй|открывай)\s+(?:в\s+)?(?:интернет|сети|сеть|веб|браузер|онлайн|сайт))|(?:останови|отмени|прекрати|выключи)\s+(?:веб[- ]?поиск|поиск\s+(?:в\s+(?:интернете|сети)|онлайн))|веб[- ]?поиск\s+не\s+нужен)/iu;
const STOP_WEB_EN = /\b(?:offline only|(?:stay|work) offline|no web(?: search)?|without (?:the )?internet|(?:stop|cancel|disable) (?:the )?(?:web search|online (?:lookup|search)|browsing)|(?:do not|don['’]t) (?:browse|search (?:online|the web)|use (?:the )?(?:internet|web)))\b/iu;

// For classification only. An opt-out such as "без интернета" would
// otherwise match the same resource keywords as an online task.
const WEB_OPT_OUT = new RegExp(STOP_WEB_RU.source + '\\p{L}*|' + STOP_WEB_EN.source, 'giu');
export function withoutWebOptOut(text) {
  return String(text ?? '').replace(WEB_OPT_OUT, ' ');
}

export function searchMode(text) {
  const request = String(text ?? '');
  if (STOP_WEB_RU.test(request) || STOP_WEB_EN.test(request)) return 'offline';
  return requiresLiveSearch(request) ? 'online' : null;
}

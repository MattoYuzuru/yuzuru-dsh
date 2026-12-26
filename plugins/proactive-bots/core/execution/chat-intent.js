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

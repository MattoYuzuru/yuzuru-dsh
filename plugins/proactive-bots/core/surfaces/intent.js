import { buildSurfaceFence } from './protocol.js';

const numbers = 'один одна одно два две три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать'.split(' ');
const value = word => {
  if (/^\d{1,2}$/u.test(word)) return Number(word);
  const i = numbers.indexOf(word);
  return i < 0 ? 0 : i < 3 ? 1 : i < 5 ? 2 : i - 2;
};
const prefix = /^(?:пожалуйста[ ,]+)?(?:покажи|сделай|создай|составь|нарисуй|выведи|давай|show|make|create|draw)\s/iu;

// A literal choice list or an explicitly fictional seating plan can be
// compiled without a model. Ambiguous or richer requests stay with the
// normal planner. Never infer prices, sold seats, a date or a booking.
export function literalCard(prompt, intent) {
  if (!intent || typeof prompt !== 'string' || prompt.length > 1024 || !prefix.test(prompt.trim())) return '';
  const text = prompt.trim().replace(/\s+/gu, ' ');
  if (/(?:ещ[её]|затем|после этого|кроме|добавь|запиши|запомни|придумай|объясни|отметь|исключи|или же|\b(?:also|and then|then|except|explain|remember|add|include)\b)/iu.test(text)) return '';
  try {
    if (!intent.seating) {
      const match = /^(?:[^?.!]{1,90}[.!:]\s*)?(?:вопрос|question)\s*[:—-]?\s*[«"“]([^"»”]{1,160})[»"”]\s*[.?!]?\s*(?:варианты(?: ответа| ответов)?|options|choices)\s*[:—-]?\s*([^.!?\n]{1,540})[.]?(?:\s*(один вариант(?: на выбор)?|можно выбрать несколько|choose one|multiple choice)\.?)?$/iu.exec(text);
      if (!match || !/[,|;]/u.test(match[2]) || /(?:[«»"]|\d,\d)/u.test(match[2])) return '';
      const multiple = /несколько|multiple/iu.test(match[3] ?? '');
      const choices = match[2].split(/\s*[,|;]\s*|\s+(?:и|или|or|and)\s+/iu);
      if (choices.some(s => s.length > 64 || s.trim().split(' ').length > 5)) return '';
      return buildSurfaceFence({ label: match[1], options: choices, multiple });
    }
    const lower = text.toLowerCase();
    if (/(?:руб|цен(?!тр)|₽|[$€]|vip|занят|продан|льгот|свободн|комфорт|инвалид|ряд[ауов]*\s*№|(?:первый|последний) ряд|сбоку|два прохода|проход[аы]|мест[ао] \d|исклю|случай|брон|доступн|время|\d:\d|sold|taken|price|occupied|wheelchair|disabled)/iu.test(lower)) return '';
    const dims = /(?:^|[\s.])([\dа-яё]{1,13})\s+ряд(?:а|ов)?\s+по\s+([\dа-яё]{1,13})\s+мест(?:а|у|о)?(?!\p{L})/u.exec(lower)
      ?? /(?:^|\s)(\d{1,2})\s*rows?\s+(?:of|with)\s+(\d{1,2})\s+seats?\b/u.exec(lower);
    if (!dims) return '';
    const rows = value(dims[1]), width = value(dims[2]);
    if (rows < 1 || width < 2 || rows > 16 || width > 23 || rows * width > 180) return '';
    const directions = Object.entries({ bottom: /экран(?:ом)? (?:внизу|снизу)|screen (?:at the )?bottom/u,
      left: /экран(?:ом)? слева|screen (?:on the )?left/u, right: /экран(?:ом)? справа|screen (?:on the )?right/u,
      top: /экран(?:ом)? (?:сверху|вверху)|screen (?:at the )?top/u }).filter(([,p]) => p.test(lower));
    if (directions.length > 1 || (!directions.length && /экран|screen/u.test(lower))) return '';
    const maxMatch = /(?:выбрать(?: можно)?|можно выбрать|максимум|выбор|не более|выбери|pick|choose)\s+(?:до |up to )?([\dа-яё]{1,13})\s+(?:мест|seats?)/u.exec(lower);
    const max = maxMatch ? value(maxMatch[1]) : 1;
    if (!max || max > rows * width || max > 8) return '';
    const aisle = /(?:проход(?:ом)? (?:по центру|посередине)|центральн(?:ый|ым) проход|cent(?:er|ral|re) aisle)/u.test(lower);
    if (!aisle && /проход|aisle/u.test(lower) && !/без прохода|no aisle/u.test(lower)) return '';
    const side = Math.floor(width / 2);
    const layout = '.'.repeat(side) + (aisle ? '_' : '') + '.'.repeat(width - side);
    const russian = /[а-яё]/iu.test(text);
    const title = text.match(/[«“"]([^"»”]{1,80})[»”"]/u)?.[1];
    const label = (russian ? 'Демо · ' : 'Demo · ') + (title || (russian ? 'Зал' : 'Theater'));
    return buildSurfaceFence({ label, screen: directions[0]?.[0] ?? 'top', max, rows: Array(rows).fill(layout) });
  } catch { return ''; }
}

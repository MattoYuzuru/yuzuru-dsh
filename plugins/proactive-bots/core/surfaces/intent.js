import { buildSurfaceFence } from './protocol.js';
import { quantity, quantityOf } from './counts.js';

const prefix = /^(?:пожалуйста[ ,]+)?(?:покажи|сделай|создай|составь|нарисуй|выведи|давай|show|make|create|draw)\s/iu;

// A requested *fictional* plan permits illustrative dimensions. Supplied
// dimensions, counts and orientation are constraints. If their meaning is
// ambiguous, leave it to the interactive model. No real listings or prices.
const single = (text, regex) => {
  const match = [...text.matchAll(regex)];
  if (match.length > 1) throw new RangeError();
  return match[0];
};
const clause = expression => new RegExp('(?<![\\p{L}\\d])' + expression + '(?![\\p{L}\\d])', 'giu');
const layoutSize = clause(quantity + '\\s*(?:ряд(?:а|ов)?\\s+по|rows?\\s+(?:of|with))\\s+' + quantity + '\\s*(?:мест[ауо]?|seats?)');
const vipCount = clause(quantity + '\\s+(?:ряд(?:а|ов)?\\s+(?:vip|вип)|(?:vip|вип)[ -](?:ряд(?:а|ов)?|rows?))');
const takenCount = clause(quantity + '\\s+(?:занят\\p{L}*\\s+(?:мест|кресл)\\p{L}*|(?:taken|booked|occupied|sold)\\s+seats?)');
const allowedCount = clause('(?:выбрать(?: можно)?|можно выбрать|выбирать|максимум|выбор|не более|выбери|pick|choose|select)\\s+(?:до |up to )?' + quantity + '\\s+(?:мест[ао]?|seats?)');
const avoid = /(?:руб|цен(?!тр)|₽|[$€]|продан|льгот|свободн|комфорт|инвалид|ряд[ауов]*\s*№|(?:первый|последний) ряд|сбоку|два прохода|проход[аы]|мест[ао] \d|исклю|случай|брон|доступн|время|\d:\d|price|wheelchair|disabled|accessible|front row|last row|premium|абонемент|по краям|часть мест|лож[ае]|балкон|партер|барьер|минут|часов)/iu;
function demoLayout(text) {
  const russian = /[а-яё]/iu.test(text);
  const title = single(text, /[«“"]([^"»”]{1,80})[»"”"]/gu);
  const lower = (title ? text.replace(title[0], '') : text).toLowerCase()
    .replace(/(?:без цен(?:ы)?|no prices?|without prices?|без прохода|no aisle)(?!\p{L})/gu, '');
  if (avoid.test(lower) || /(?:^|\s)(?:не|кроме|кроме того|но|только один из|no|not|instead|except|without|без)(?=\s)(?! более)/iu.test(lower)) return '';
  const size = single(lower, layoutSize);
  const limit = single(lower, allowedCount);
  const sold = single(lower, takenCount);
  const vip = single(lower, vipCount);
  const rowCount = size ? quantityOf(size[1]) : 4;
  const width = size ? quantityOf(size[2]) : 6;
  const taken = sold ? quantityOf(sold[1]) : 0;
  const special = vip ? quantityOf(vip[1]) : 0;
  const max = limit ? quantityOf(limit[1]) : 1;
  if (!size && !sold && !vip) return '';
  if (rowCount < 1 || width < 2 || rowCount > 16 || width > 23 || rowCount * width > 180 ||
      taken >= rowCount * width || special > rowCount || !max || max > rowCount * width - taken || max > 8) return '';
  let rest = lower;
  for (const match of [size, limit, sold, vip]) if (match) rest = rest.replace(match[0], ' ');
  if (/(?:\d|занят|продан|vip|вип|ряд|(?:^|[\s.])(?:row|seat number|taken|booked|occupied|sold|choose|pick|select)\b|выбр|выбир)/iu.test(rest)) return '';
  const directions = Object.entries({
    bottom: /экран(?:ом)? (?:внизу|снизу)|screen (?:at the |on the )?bottom/u,
    left: /экран(?:ом)? слева|screen (?:on the )?left/u,
    right: /экран(?:ом)? справа|screen (?:on the )?right/u,
    top: /экран(?:ом)? (?:сверху|вверху)|screen (?:at the |on the )?top/u,
  }).filter(([,p]) => p.test(rest));
  if (directions.length > 1 || (!directions.length && /экран|screen/u.test(rest))) return '';
  const aisle = /(?:проход(?:ом)? (?:по центру|посередине)|центральн(?:ый|ым) проход|cent(?:er|ral|re) aisle)/u.test(rest);
  if (!aisle && /проход|aisle/u.test(rest)) return '';
  const rows = Array.from({ length: rowCount }, (_, r) => {
    const cells = Array.from({ length: width }, (_, c) => c * rowCount + r < taken ? 'x' : '.');
    if (aisle) cells.splice(Math.floor(width / 2), 0, '_');
    const layout = cells.join('');
    return r < rowCount - special ? layout : { label: String(r + 1), layout, type: 'vip' };
  });
  const label = (russian ? 'Демо · ' : 'Demo · ') + (title?.[1] || (russian ? 'Зал' : 'Theater'));
  return buildSurfaceFence({ label, screen: directions[0]?.[0] ?? 'top', max, rows });
}

// Match the entire field list. A different ordering, an extra input, a
// specific date or a stricter bound must stay with the ordinary planner.
const ranges = [
  {
    intro: /^(?:пожалуйста )?(?:покажи|создай|сделай|составь|выведи)(?: мне)? (?:(?:интерактивную )?форму|(?:интерактивный )?календарь)(?: (?:для выбора|с выбором|с))? /u,
    count: /^(?:нужн[ыо] )?(?:три|тремя|3) поля(?:ми)? /u,
    bound: / (?:обратно|возвращение|дата возвращения|окончание|конец|дата окончания) не (?:раньше|ранее) (?:даты )?(?:отъезда|выезда|начала)$/u,
    time: / (?:и )?(?:удобн(?:ое|ого) )?врем(?:я|ени)$/u,
    trip: /^(?:(?:день|дат[ау]) (?:отъезда|выезда) (?:и )?(?:день|дат[ау]) возвращения|дат(?:ы)? (?:отъезда|выезда) и возвращения)$/u,
    range: /^(?:диапазон(?:а)? дат|дат(?:ы)? начала и окончания|дат[ау] начала (?:и )?дат[ау] окончания)$/u,
    travelLabels: ['Дата отъезда', 'Дата возвращения', 'Удобное время'],
    rangeLabels: ['Дата начала', 'Дата окончания', 'Удобное время'],
  },
  {
    intro: /^(?:please )?(?:show|create|make)(?: me)? (?:an? )?(?:interactive )?(?:(?:trip |travel )?form (?:for |with )?)?/u,
    count: /^(?:three|3) fields /u,
    bound: / (?:return|end)(?: date)? (?:must be |should be )?(?:no earlier than|not before) (?:the )?(?:departure|start)(?: date)?$/u,
    time: / (?:and |with )?(?:a )?(?:preferred |convenient )?time(?: field| picker)?$/u,
    trip: /^departure(?: date (?:and )?return date| and return dates)$/u,
    range: /^(?:(?:a )?date range(?: picker)?|start date (?:and )?end date|start and end dates)$/u,
    travelLabels: ['Departure date', 'Return date', 'Preferred time'],
    rangeLabels: ['Start date', 'End date', 'Preferred time'],
  },
];

function dateRange(text) {
  const request = text.toLowerCase().replace(/[.,:;!—–]/gu, ' ').replace(/ +/gu, ' ').trim();
  const lang = ranges.find(r => r.intro.test(request));
  if (!lang) return '';
  const list = request.replace(lang.intro, '').replace(lang.bound, '');
  if (!lang.time.test(list)) return '';
  const fields = list.replace(lang.time, '');
  const travel = lang.trip.test(fields.replace(/^(?:дат поездки|trip dates|travel dates) /u, '').replace(lang.count, ''));
  if (!travel && !lang.range.test(fields.replace(lang.count, ''))) return '';
  const [start, end, time] = travel ? lang.travelLabels : lang.rangeLabels;
  return buildSurfaceFence({ fields: [
    { type: 'date', label: start }, { type: 'date', label: end, minFrom: 1 }, { type: 'time', label: time },
  ] });
}

// A literal choice list, a date range or an explicitly fictional seating plan can be
// compiled without a model. Ambiguous or richer requests stay with the
// normal planner. Never claim real prices, availability or a booking.
export function literalCard(prompt, intent) {
  if (!intent || typeof prompt !== 'string' || prompt.length > 1024) return '';
  const text = prompt.trim().replace(/\s+/gu, ' ');
  if (/(?:ещ[её]|затем|после этого|кроме|добавь|запиши|запомни|придумай|объясни|отметь|исключи|или же|\b(?:also|and then|then|except|explain|remember|add|include)\b)/iu.test(text)) return '';
  try {
    if (!intent.seating) {
      const dates = dateRange(text);
      if (dates) return dates;
    }
    if (!prefix.test(prompt.trim())) return '';
    if (!intent.seating) {
      const match = /^(?:[^?.!]{1,90}[.!:]\s*)?(?:вопрос|question)\s*[:—-]?\s*[«"“]([^"»”]{1,160})[»"”]\s*[.?!]?\s*(?:варианты(?: ответа| ответов)?|options|choices)\s*[:—-]?\s*([^.!?\n]{1,540})[.]?(?:\s*(один вариант(?: на выбор)?|можно выбрать несколько|choose one|multiple choice)\.?)?$/iu.exec(text);
      if (!match || !/[,|;]/u.test(match[2]) || /(?:[«»"]|\d,\d)/u.test(match[2])) return '';
      const multiple = /несколько|multiple/iu.test(match[3] ?? '');
      const choices = match[2].split(/\s*[,|;]\s*|\s+(?:и|или|or|and)\s+/iu);
      if (choices.some(s => s.length > 64 || s.trim().split(' ').length > 5)) return '';
      return buildSurfaceFence({ label: match[1], options: choices, multiple });
    }
    return demoLayout(text);
  } catch { return ''; }
}

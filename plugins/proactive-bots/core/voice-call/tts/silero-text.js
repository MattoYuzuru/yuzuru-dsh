// Speech-only Russian frontend for Silero. Keep the original text for the UI,
// conversation history, alignment and all other providers.
const SMALL = 'ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(' ');
const TENS = '  двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто'.split(' ');
const HUNDREDS = ' сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот'.split(' ');
const SCALES = [
  '', 'тысяча тысячи тысяч', 'миллион миллиона миллионов', 'миллиард миллиарда миллиардов',
  'триллион триллиона триллионов', 'квадриллион квадриллиона квадриллионов',
];

function form(n, forms) {
  const pair = Number(String(n).slice(-2)), last = pair % 10;
  return forms.split(' ')[pair >= 11 && pair <= 14 ? 2 : last === 1 ? 0 : last >= 2 && last <= 4 ? 1 : 2];
}

function spellDigits(s) {
  return Array.from(s, c => SMALL[c]).join(' ');
}

// Work with groups of three, never round-trip an ID or a price through a float.
function integer(s, gender = 'm') {
  if (s.length > SCALES.length * 3 || /^0\d/.test(s)) return spellDigits(s);
  if (s === '0') return SMALL[0];
  const parts = [];
  for (let scale = Math.floor((s.length - 1) / 3); scale >= 0; scale--) {
    const end = s.length - 3 * scale;
    const n = Number(s.slice(Math.max(0, end - 3), end));
    if (!n) continue;
    const tail = n % 100, last = tail < 20 ? tail : tail % 10;
    const g = scale === 1 ? 'f' : scale ? 'm' : gender;
    if (n >= 100) parts.push(HUNDREDS[Math.floor(n / 100)]);
    if (tail >= 20) parts.push(TENS[Math.floor(tail / 10)]);
    if (last) parts.push(last === 1 && g === 'n' ? 'одно' :
      g === 'f' && last < 3 ? (last === 1 ? 'одна' : 'две') : SMALL[last]);
    if (scale) parts.push(form(n, SCALES[scale]));
  }
  return parts.join(' ');
}

const MONEY = {
  '₽': ['рубль рубля рублей', 'копейка копейки копеек', 'f'],
  '$': ['доллар доллара долларов', 'цент цента центов'],
  '€': ['евро евро евро', 'цент цента центов'],
  '£': ['фунт фунта фунтов', 'пенни пенса пенсов'],
};
const UNITS = new Map();
function unit(aliases, forms, gender = 'm') {
  for (const alias of aliases.split(' ')) UNITS.set(alias, { forms, gender });
}
unit('%', 'процент процента процентов');
unit('°', 'градус градуса градусов');
unit('ч h', 'час часа часов');
unit('мин min', 'минута минуты минут', 'f');
unit('с сек s', 'секунда секунды секунд', 'f');
unit('мс ms', 'миллисекунда миллисекунды миллисекунд', 'f');
unit('км km', 'километр километра километров');
unit('м m', 'метр метра метров');
unit('см cm', 'сантиметр сантиметра сантиметров');
unit('мм mm', 'миллиметр миллиметра миллиметров');
unit('кг kg', 'килограмм килограмма килограммов');
unit('г g', 'грамм грамма граммов');
unit('мг mg', 'миллиграмм миллиграмма миллиграммов');
unit('л l', 'литр литра литров');
unit('мл ml', 'миллилитр миллилитра миллилитров');
unit('шт', 'штука штуки штук', 'f');
unit('тыс', SCALES[1], 'f');
unit('млн', SCALES[2]);
unit('млрд', SCALES[3]);
unit('гб gb', 'гигабайт гигабайта гигабайт');
unit('мб mb', 'мегабайт мегабайта мегабайт');
unit('кб kb', 'килобайт килобайта килобайт');
unit('тб tb', 'терабайт терабайта терабайт');
unit('гц hz', 'герц герца герц');
unit('ггц ghz', 'гигагерц гигагерца гигагерц');
unit('вт w', 'ватт ватта ватт');
unit('квт kw', 'киловатт киловатта киловатт');
const CURRENCY = new Map(Object.entries({
  руб: '₽', rub: '₽', usd: '$', eur: '€', gbp: '£',
  '₽': '₽', '$': '$', '€': '€', '£': '£',
}));

function counted(n, forms, gender) {
  return integer(n, gender) + ' ' + form(n, forms);
}

const PLACES = ['', 'десят', 'сот', 'тысячн', 'десятитысячн', 'стотысячн', 'миллионн'];
function quantity(raw, measure, money, gender) {
  const [whole, fraction] = raw.replaceAll(' ', '').split(/[.,]/);
  if (money && (!fraction || fraction.length <= 2)) {
    const [main, minor, g] = MONEY[money];
    const cents = fraction ? String(Number(fraction.padEnd(2, '0'))) : '0';
    const parts = [];
    if (whole !== '0' || cents === '0') parts.push(counted(whole, main));
    if (cents !== '0') parts.push(counted(cents, minor, g));
    return parts.join(' ');
  }
  if (!fraction) return measure ? counted(whole, measure.forms, measure.gender) : integer(whole, gender);
  const suffix = measure?.forms ?? MONEY[money]?.[0];
  let spoken;
  if (fraction.length < PLACES.length) {
    const n = String(Number(fraction));
    spoken = counted(whole, 'целая целых целых', 'f') + ' ' + integer(n, 'f') + ' '
      + PLACES[fraction.length] + form(n, 'ая ых ых');
  } else {
    spoken = integer(whole) + ' запятая ' + spellDigits(fraction);
  }
  return spoken + (suffix ? ' ' + suffix.split(' ')[1] : '');
}

const MONTHS = ' января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const ORDINAL = 'нулев перв втор трет четвёрт пят шест седьм восьм девят десят одиннадцат двенадцат тринадцат четырнадцат пятнадцат шестнадцат семнадцат восемнадцат девятнадцат'.split(' ');
const ROUND = '  двадцат тридцат сороков пятидесят шестидесят семидесят восьмидесят девяност'.split(' ');
function ordinal(n, ending) {
  const pair = n % 100, last = pair < 20 || pair % 10 === 0 ? pair : pair % 10;
  if (!last) return '';
  const stem = last < 20 ? ORDINAL[last] : ROUND[last / 10];
  return (n > last ? integer(String(n - last)) + ' ' : '') +
    (last === 3 ? 'треть' + (ending === 'ое' ? 'е' : 'его') : stem + ending);
}
function yearWords(y) {
  const year = Number(y);
  if (year === 2000) return 'двухтысячного';
  if (year === 1000) return 'тысячного';
  if (year % 100 === 0) return integer(y);
  return ordinal(year, 'ого');
}

function dateWords(raw, before) {
  const iso = raw.includes('-');
  const [a, b, c] = raw.split(/[.-]/);
  const [year, month, day] = iso ? [a, +b, +c] : [c, +b, +a];
  const leap = +year % 4 === 0 && (+year % 100 !== 0 || +year % 400 === 0);
  const days = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!+year || !day || !month || day > (days[month] ?? 0)) {
    return [a, b, c].map(s => integer(s)).join(iso ? ' дефис ' : ' точка ');
  }
  const genitive = /^(с|со|до|после|от|кроме|начиная)$/.test(before);
  return ordinal(day, genitive ? 'ого' : 'ое') + ' ' + MONTHS[month] + ' ' + yearWords(year) + ' года';
}

function clockWords(raw) {
  const [h, min, sec] = raw.split(':');
  if (+h > 23 || +min > 59 || +sec > 59) return raw.split(':').map(n => integer(n)).join(' двоеточие ');
  if (sec) return [counted(String(+h), 'час часа часов'), counted(String(+min), 'минута минуты минут', 'f'),
    counted(String(+sec), 'секунда секунды секунд', 'f')].join(' ');
  return (+h === 1 ? 'час' : integer(String(+h))) + ' ' + (min === '00' ? 'ровно' : integer(min));
}

const NAMES = new Map(Object.entries({
  ai: 'эй ай', api: 'эй пи ай', ui: 'ю ай', id: 'ай ди', it: 'ай ти', usb: 'ю эс би',
  http: 'эйч ти ти пи', https: 'эйч ти ти пи эс', cpu: 'си пи ю', gpu: 'джи пи ю',
  pdf: 'пи ди эф', vpn: 'ви пи эн', url: 'ю ар эл', qr: 'кью ар', sms: 'эс эм эс',
  sql: 'эс кью эл', json: 'джейсон', html: 'эйч ти эм эл', css: 'си эс эс',
  openai: 'оупен эй ай', chatgpt: 'чат джи пи ти', gpt: 'джи пи ти', claude: 'клод',
  codex: 'кодекс', gemini: 'джемини', deepseek: 'дипсик', harness: 'харнесс', dots: 'дотс',
  silero: 'силеро', whisper: 'виспер', gigaam: 'гига эй эм', qwen: 'квен',
  apple: 'эпл', mac: 'мак', macbook: 'макбук', iphone: 'айфон', ipad: 'айпад',
  airpods: 'эйрподс', ios: 'ай о эс', macos: 'мак о эс', windows: 'виндоус',
  microsoft: 'майкрософт', google: 'гугл', android: 'андроид', chrome: 'хром',
  youtube: 'ютуб', telegram: 'телеграм', whatsapp: 'ватсап', zoom: 'зум', yandex: 'яндекс',
  ozon: 'озон', github: 'гитхаб', gitlab: 'гитлаб', git: 'гит', docker: 'докер',
  python: 'пайтон', javascript: 'джаваскрипт', typescript: 'тайпскрипт', java: 'джава',
  'node.js': 'ноуд джи эс', node: 'ноуд', 'c++': 'си плюс плюс', 'c#': 'си шарп',
  npm: 'эн пи эм', 'wi-fi': 'вай фай', wifi: 'вай фай', bluetooth: 'блютус',
  pro: 'про', max: 'макс', air: 'эйр', mini: 'мини', plus: 'плюс',
  ok: 'окей', hello: 'хеллоу', world: 'уорлд', test: 'тест', run: 'ран',
  'ии': 'и и', 'рф': 'эр эф', 'сша': 'сэ шэ а', 'ссср': 'эс эс эс эр',
  'мск': 'эм эс ка', 'сми': 'сми', 'снг': 'эс эн гэ', 'жкх': 'жэ ка ха',
}));
const LETTERS = 'эй би си ди и эф джи эйч ай джей кей эл эм эн оу пи кью ар эс ти ю ви даблъю икс уай зэд'.split(' ');
function latin(word) {
  return Array.from(word.toLowerCase(), c => LETTERS[c.charCodeAt(0) - 97]).join(' ');
}

const SYMBOLS = new Map(Object.entries({
  '+': 'плюс', '−': 'минус', '-': 'минус', '±': 'плюс минус', '*': 'умножить на', '×': 'умножить на',
  '÷': 'разделить на', '/': 'делить на', '=': 'равно', '≈': 'примерно равно', '≠': 'не равно',
  '<': 'меньше', '>': 'больше', '≤': 'меньше или равно', '≥': 'больше или равно',
  '%': 'процент', '°': 'градус', '₽': 'рубль', '$': 'доллар', '€': 'евро', '£': 'фунт',
  '№': 'номер', '#': 'решётка', '@': 'собака', '&': 'и', '_': 'нижнее подчёркивание',
  '^': 'в степени', '²': 'в квадрате', '³': 'в кубе', '√': 'корень из', 'π': 'пи',
}));
const FRACTIONS = ['', '', 'вторая вторых вторых', 'треть трети третьих', 'четверть четверти четвертей',
  'пятая пятых пятых', 'шестая шестых шестых', 'седьмая седьмых седьмых',
  'восьмая восьмых восьмых', 'девятая девятых девятых', 'десятая десятых десятых'];

const TOKENS = /\d{4}-\d\d-\d\d(?!\d)|\d{1,2}\.\d{1,2}\.\d{4}(?!\d)|\d{1,2}:\d\d(?::\d\d)?(?!\d)|\d+(?:\.\d+){2,}|\d{1,3}(?: \d{3})+(?!\d)(?:[.,]\d+)?|\d+(?:[.,]\d+)?|node\.js|wi-fi|c\+\+|c#|[a-z]+|[а-яё]+|\S/giu;
function prepare(text) {
  return text.normalize('NFC').replace(/\s+/gu, ' ')
    .replace(/(?:\b(?:[a-z]{2,12}:\/\/|www\.)|[\w.+-]{1,64}@)[^\s<>()]+/gi, ' ')
    .replace(/(?:\b(?:bearer |(?:api[_-]?key|token|password|secret) *[=:] *)|(?:пароль|токен) *[=:] *)\S+/giu, 'скрыто')
    .replace(/\b(?:sk[-_]|gh[pousr]_|github_pat_)[a-z0-9_-]{8,}/gi, 'скрыто')
    .replace(/\[redacted\]/gi, 'скрыто')
    .replace(/([a-z])-(?=\d)/gi, '$1 ')
    .replace(/(^| )т\. *е\./giu, '$1то есть').replace(/(^| )т\. *д\./giu, '$1так далее')
    .replace(/(^| )т\. *п\./giu, '$1тому подобное');
}
function numberGender(after) {
  if (/^(?:задач[аиу]|минут[аыу]|секунд[аыу]|недел[яию]|встреч[аиу]|книг[аиу]|ошибк[аиу]|штук[аиу]|попытк[аиу]|копейк[аиу]|часовая|тысяч[аиу])$/.test(after)) return 'f';
  if (/^(?:окно|письмо|сообщение|задание|слово|место|приложение|дело)$/.test(after)) return 'n';
  return 'm';
}

export function sileroSpeechText(text) {
  if (typeof text !== 'string' || !text) return '';
  const tokens = prepare(text).match(TOKENS) ?? [];
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i], key = raw.toLowerCase();
    const before = tokens[i - 1]?.toLowerCase() ?? '', after = tokens[i + 1]?.toLowerCase() ?? '';
    const next = tokens[i + 2]?.toLowerCase() ?? '';
    if (CURRENCY.has(key) && /^\d/.test(after)) {
      out.push(quantity(after, null, CURRENCY.get(key)));
      i++;
    } else if (/^\d/.test(key)) {
      if (key.includes(':')) out.push(clockWords(key));
      else if (/^\d{4}-|^\d{1,2}\.\d{1,2}\.\d{4}$/.test(key)) out.push(dateWords(key, before));
      else if (/^\d+\.\d+\./.test(key) || (/^(v|версия|версии|gpt|chatgpt|deepseek|claude|qwen|gemini)$/.test(before) && key.includes('.'))) {
        out.push(key.split('.').map(n => integer(n)).join(' точка '));
      } else if (after === '/' && key === '1' && next === '2') {
        out.push(/^(за|на|через|в)$/.test(before) ? 'половину' : 'половина');
        i += 2;
      } else if (after === '/' && /^\d+$/.test(key) && /^\d+$/.test(next) && FRACTIONS[next]) {
        out.push(counted(key, FRACTIONS[next], 'f'));
        i += 2;
      } else if (MONTHS.includes(after) && after && +key >= 1 && +key <= 31) {
        out.push(ordinal(+key, /^(с|до|после|от)$/.test(before) ? 'ого' : 'ое'));
      } else if (/^[12]\d{3}$/.test(key) && (after === 'года' || after === 'г' || MONTHS.includes(before) && before)) {
        out.push(yearWords(key), 'года');
        if (after === 'года' || after === 'г') i++;
      } else {
        const money = CURRENCY.get(after), measure = UNITS.get(after);
        out.push(quantity(key, measure, money, numberGender(after)));
        if (money || measure) i++;
        if (after === '°' && ['c', 'с', 'f'].includes(next)) {
          out.push(next === 'f' ? 'по Фаренгейту' : 'по Цельсию');
          i++;
        }
      }
    } else if ((key === 'x' || key === 'х') && /^\d/.test(before) && /^\d/.test(after)) {
      out.push('умножить на');
    } else if (key === '-' && /[а-яёa-z]$/i.test(before) && /^[а-яёa-z]/i.test(after)) {
      out.push('-');
    } else if (NAMES.has(key)) out.push(NAMES.get(key));
    else if (/^[a-z]+$/i.test(key)) out.push(latin(key));
    else if (SYMBOLS.has(key)) out.push(SYMBOLS.get(key));
    else if (/^[а-яё]+$|^[.,!?;:…—–«»()]$/i.test(raw)) out.push(raw);
  }
  return out.join(' ').replace(/ +([.,!?;:…»)])/g, '$1').replace(/([«(]) +/g, '$1')
    .replace(/ - /g, '-').trim();
}

// Speech-only Russian frontend for Silero. Keep the original text for the UI,
// conversation history, alignment and all other providers.
const SMALL = 'ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(' ');
const TENS = '  двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто'.split(' ');
const HUNDREDS = ' сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот'.split(' ');
const SMALL_GEN = 'нуля одного двух трёх четырёх пяти шести семи восьми девяти десяти одиннадцати двенадцати тринадцати четырнадцати пятнадцати шестнадцати семнадцати восемнадцати девятнадцати'.split(' ');
const TENS_GEN = '  двадцати тридцати сорока пятидесяти шестидесяти семидесяти восьмидесяти девяноста'.split(' ');
const HUNDREDS_GEN = ' ста двухсот трёхсот четырёхсот пятисот шестисот семисот восьмисот девятисот'.split(' ');
const SCALES = [
  '', 'тысяча тысячи тысяч', 'миллион миллиона миллионов', 'миллиард миллиарда миллиардов',
  'триллион триллиона триллионов', 'квадриллион квадриллиона квадриллионов',
];

function form(n, forms, mode = 'nom', gender = 'm') {
  const pair = Number(String(n).slice(-2)), last = pair % 10;
  const [one, few, many] = forms.split(' ');
  if (pair >= 11 && pair <= 14) return many;
  if (mode === 'gen') return last === 1 ? few : many;
  if (last !== 1) return last >= 2 && last <= 4 ? few : many;
  return mode === 'acc' && gender === 'f' ? one.replace(/а$/, 'у') : one;
}

function spellDigits(s) {
  return Array.from(s, c => SMALL[c]).join(' ');
}

// Work with groups of three, never round-trip an ID or a price through a float.
function integer(s, gender = 'm', mode = 'nom') {
  if (s.length > SCALES.length * 3 || /^0\d/.test(s)) return spellDigits(s);
  const gen = mode === 'gen';
  const small = gen ? SMALL_GEN : SMALL;
  if (s === '0') return small[0];
  const parts = [];
  for (let scale = Math.floor((s.length - 1) / 3); scale >= 0; scale--) {
    const end = s.length - 3 * scale;
    const n = Number(s.slice(Math.max(0, end - 3), end));
    if (!n) continue;
    const tail = n % 100, last = tail < 20 ? tail : tail % 10;
    const g = scale === 1 ? 'f' : scale ? 'm' : gender;
    if (n >= 100) parts.push((gen ? HUNDREDS_GEN : HUNDREDS)[Math.floor(n / 100)]);
    if (tail >= 20) parts.push((gen ? TENS_GEN : TENS)[Math.floor(tail / 10)]);
    if (last === 1 && g === 'f') parts.push(gen ? 'одной' : mode === 'acc' ? 'одну' : 'одна');
    else if (last === 1 && g === 'n' && !gen) parts.push('одно');
    else if (last === 2 && g === 'f' && !gen) parts.push('две');
    else if (last) parts.push(small[last]);
    if (scale) parts.push(form(n, SCALES[scale], mode, g));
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
unit('мбит mbit', 'мегабит мегабита мегабит');
unit('гбит gbit', 'гигабит гигабита гигабит');
unit('коп', 'копейка копейки копеек', 'f');
unit('т', 'тонна тонны тонн', 'f');
unit('об', 'оборот оборота оборотов');
const PER = new Map(Object.entries({
  ч: 'час', h: 'час', мин: 'минуту', min: 'минуту', с: 'секунду', сек: 'секунду', s: 'секунду',
}));
const CURRENCY = new Map(Object.entries({
  руб: '₽', rub: '₽', usd: '$', eur: '€', gbp: '£',
  '₽': '₽', '$': '$', '€': '€', '£': '£',
}));

function counted(n, forms, gender, mode) {
  return integer(n, gender, mode) + ' ' + form(n, forms, mode, gender);
}

const PLACES = ['', 'десят', 'сот', 'тысячн', 'десятитысячн', 'стотысячн', 'миллионн'];
function quantity(raw, measure, money, gender, mode) {
  const [whole, fraction] = raw.replaceAll(' ', '').split(/[.,]/);
  if (money && (!fraction || fraction.length <= 2)) {
    const [main, minor, g] = MONEY[money];
    const cents = fraction ? String(Number(fraction.padEnd(2, '0'))) : '0';
    const parts = [];
    if (whole !== '0' || cents === '0') parts.push(counted(whole, main, 'm', mode));
    if (cents !== '0') parts.push(counted(cents, minor, g, mode));
    return parts.join(' ');
  }
  if (!fraction) return measure ? counted(whole, measure.forms, measure.gender, mode) : integer(whole, gender, mode);
  const suffix = measure?.forms ?? MONEY[money]?.[0];
  let spoken;
  if (fraction.length < PLACES.length) {
    const n = String(Number(fraction));
    const endings = mode === 'gen' ? 'ой ых ых' : mode === 'acc' ? 'ую ых ых' : 'ая ых ых';
    const adjective = k => form(k, endings);
    spoken = integer(whole, 'f', mode) + ' цел' + adjective(whole) + ' ' + integer(n, 'f', mode) + ' '
      + PLACES[fraction.length] + adjective(n);
  } else {
    spoken = integer(whole) + ' запятая ' + spellDigits(fraction);
  }
  return spoken + (suffix ? ' ' + suffix.split(' ')[1] : '');
}

function isMeasure(after, next) {
  // In "100 с НДС", с is a preposition, not a second.
  return UNITS.has(after) && !(after === 'с' && /^(?:ндс|половиной|уч[её]том|самого|начала|конца|тобой|ним|ними|ней|\d+)$/.test(next));
}

function measuredNumber(tokens, i, mode) {
  const raw = tokens[i], after = tokens[i + 1]?.toLowerCase() ?? '', next = tokens[i + 2]?.toLowerCase() ?? '';
  const measure = isMeasure(after, next) ? UNITS.get(after) : null, money = CURRENCY.get(after);
  let words = quantity(raw, measure, money, numberGender(after), mode);
  if (!measure && !money) return [words, 0];
  const last = tokens[i + 3]?.toLowerCase() ?? '';
  if (after === '°' && ['c', 'с', 'f'].includes(next)) {
    return [words + (next === 'f' ? ' по Фаренгейту' : ' по Цельсию'), 2];
  }
  if (next === '/' && PER.has(last)) return [words + ' в ' + PER.get(last), 3];
  if (/^(км|см|мм|м|km|cm|mm|m)$/.test(after) && (next === '²' || next === '³')) {
    const square = next === '²';
    const plural = square ? 'квадратных' : 'кубических';
    const singular = mode === 'gen' || /[,.]/.test(raw) ?
      (square ? 'квадратного' : 'кубического') : (square ? 'квадратный' : 'кубический');
    const adjective = /[,.]/.test(raw) ? singular : form(raw, [singular, plural, plural].join(' '));
    words = words.replace(/ [^ ]+$/, tail => ' ' + adjective + tail);
    return [words, 2];
  }
  if (/^(тыс|млн|млрд)$/.test(after)) {
    const suffix = CURRENCY.get(next === '.' ? last : next);
    if (suffix) return [words + ' ' + MONEY[suffix][0].split(' ')[2], next === '.' ? 3 : 2];
  }
  return [words, 1];
}

const MONTHS = ' января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const ORDINAL = 'нулев перв втор трет четвёрт пят шест седьм восьм девят десят одиннадцат двенадцат тринадцат четырнадцат пятнадцат шестнадцат семнадцат восемнадцат девятнадцат'.split(' ');
const ROUND = '  двадцат тридцат сороков пятидесят шестидесят семидесят восьмидесят девяност'.split(' ');
const HUNDREDTH = ' сот двухсот трёхсот четырёхсот пятисот шестисот семисот восьмисот девятисот'.split(' ');
const THOUSANDTH = ' тысячн двухтысячн трёхтысячн четырёхтысячн пятитысячн шеститысячн семитысячн восьмитысячн девятитысячн'.split(' ');
function ordinal(n, ending) {
  const pair = n % 100, last = pair < 20 || pair % 10 === 0 ? pair : pair % 10;
  const suffix = last || n % 1000 || n;
  const prefix = n > suffix ? integer(String(n - suffix)).replace(/^одна тысяча/, 'тысяча') + ' ' : '';
  if (last === 3) return prefix + ({ ое: 'третье', ого: 'третьего', ом: 'третьем', ому: 'третьему', ый: 'третий' })[ending];
  if (ending === 'ый' && [2, 6, 7, 8, 40].includes(last)) ending = 'ой';
  const stem = !last ? (suffix >= 1000 ? THOUSANDTH[suffix / 1000] : HUNDREDTH[suffix / 100]) :
    last < 20 ? ORDINAL[last] : ROUND[last / 10];
  return prefix + stem + ending;
}

function dayEnding(before) {
  if (/^(с|со|до|после|от|кроме|начиная|встреча|состоится|будет|пройдёт|прошла|назначена)$/.test(before)) return 'ого';
  return before === 'к' ? 'ому' : 'ое';
}

function dateWords(raw, before) {
  const iso = raw.includes('-');
  const [a, b, c] = raw.split(/[.-]/);
  const [year, month, day] = iso ? [a, +b, +c] : [c, +b, +a];
  const leap = year === undefined || (+year % 4 === 0 && (+year % 100 !== 0 || +year % 400 === 0));
  const days = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if ((year !== undefined && !+year) || !day || !month || day > (days[month] ?? 0)) {
    return raw.split(/[.-]/).map(s => integer(s)).join(iso ? ' дефис ' : ' точка ');
  }
  return ordinal(day, dayEnding(before)) + ' ' + MONTHS[month] + (year ? ' ' + ordinal(+year, 'ого') + ' года' : '');
}

function clockWords(raw, mode) {
  const [h, min, sec] = raw.split(':');
  if (+h > 23 || +min > 59 || +sec > 59) return raw.split(':').map(n => integer(n)).join(' двоеточие ');
  if (sec) return [counted(String(+h), 'час часа часов', 'm', mode), counted(String(+min), 'минута минуты минут', 'f', mode),
    counted(String(+sec), 'секунда секунды секунд', 'f', mode)].join(' ');
  if (mode === 'gen') {
    const hour = +h === 1 ? 'часа' : integer(String(+h), 'm', mode);
    return hour + (min === '00' ? '' : ' ' + integer(min, 'm', mode));
  }
  if (+h === 0 && min === '00') return 'полночь';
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
  dsh: 'ди эс эйч', tts: 'ти ти эс', stt: 'эс ти ти', llm: 'эл эл эм', ram: 'рэм',
  ssh: 'эс эс эйч', cli: 'си эл ай', ip: 'ай пи', tcp: 'ти си пи', sdk: 'эс ди кей',
  linux: 'линукс', ubuntu: 'убунту', slack: 'слэк', teams: 'тимс', vscode: 'ви эс код',
  gmail: 'джимейл', drive: 'драйв', meet: 'мит', maps: 'мэпс', search: 'сёрч',
  word: 'ворд', excel: 'эксель', powerpoint: 'пауэрпойнт', notion: 'ноушен',
  figma: 'фигма', spotify: 'спотифай', discord: 'дискорд', samsung: 'самсунг',
  flash: 'флэш', lite: 'лайт', ultra: 'ультра', studio: 'студио', cloud: 'клауд',
  package: 'пэкэдж', js: 'джей эс', ts: 'ти эс', md: 'эм ди', txt: 'ти икс ти',
  server: 'сервер', user: 'юзер', data: 'дэйта', file: 'файл', log: 'лог', code: 'код',
  main: 'мэйн', build: 'билд', install: 'инстол', start: 'старт', stop: 'стоп',
  pro: 'про', max: 'макс', air: 'эйр', mini: 'мини', plus: 'плюс',
  ok: 'окей', hello: 'хеллоу', world: 'уорлд', test: 'тест', run: 'ран',
  'ии': 'и и', 'рф': 'эр эф', 'сша': 'сэ шэ а', 'ссср': 'эс эс эс эр',
  'мск': 'эм эс ка', 'сми': 'сми', 'снг': 'эс эн гэ', 'жкх': 'жэ ка ха',
  'ндс': 'эн дэ эс', 'пдф': 'пэ дэ эф', 'ввп': 'вэ вэ пэ', 'ук': 'у ка',
  'дтп': 'дэ тэ пэ', 'ржд': 'эр жэ дэ', 'зож': 'зож', 'вуз': 'вуз',
}));
const LETTERS = 'эй би си ди и эф джи эйч ай джей кей эл эм эн оу пи кью ар эс ти ю ви дабл-ю икс уай зэд'.split(' ');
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
  '∞': 'бесконечность', '≃': 'приблизительно равно', '~': 'примерно',
  '→': 'переходит в', '⇒': 'следовательно', '⋅': 'умножить на', '·': 'умножить на',
  'α': 'альфа', 'β': 'бета', 'γ': 'гамма', 'δ': 'дельта', 'λ': 'лямбда', 'σ': 'сигма',
  '∑': 'сумма', 'ω': 'омега', 'μ': 'мю', '₿': 'биткоин',
  '½': 'половина', '¼': 'четверть', '¾': 'три четверти', '⅓': 'одна треть', '⅔': 'две трети',
}));
const FRACTIONS = ['', '', 'вторая вторых вторых', 'треть трети третьих', 'четверть четверти четвертей',
  'пятая пятых пятых', 'шестая шестых шестых', 'седьмая седьмых седьмых',
  'восьмая восьмых восьмых', 'девятая девятых девятых', 'десятая десятых десятых'];

// Match compound values before their components. Every other non-space
// character gets its own token so it cannot merge adjacent identifiers.
const TOKENS = /\d{4}-\d\d-\d\d(?!\d)|\d{1,2}\.\d{1,2}\.\d{4}(?!\d)|\d{1,2}:\d\d(?::\d\d)?(?!\d)|\d+(?:\.\d+){2,}|\d{1,3}(?: \d{3})+(?!\d)(?:[.,]\d+)?|\d+(?:[.,]\d+)?|node\.js|wi-fi|c\+\+|c#|[a-z]+|[а-яё]+|\S/giu;
function prepare(text) {
  // Input has already passed through RedactionEngine and the call cleaner.
  // Do not turn remaining redaction handles, common links or addresses into
  // letter-by-letter audio. Keep numeric input and prose outside those spans.
  return text.normalize('NFC').replace(/\s+/gu, ' ')
    .replace(/\[REDACTED(?:[:_][^\]\[]*)?\]/gi, 'скрыто')
    .replace(/(?:\b(?:[a-z]{2,12}:\/\/|www\.)|[\w.+-]{1,64}@)[^\s<>()]+/gi, ' ')
    .replace(/(?<![\w.-])(?:[\w-]{1,63}\.){1,8}(?:ru|com|net|org|io|ai|dev|app|me|edu|gov|co|example|test|invalid)\b(?:[/?#:][^\s<>()]*)?/gi, ' ')
    .replace(/(?:\b(?:bearer |(?:api[_-]?key|token|password|secret) *[=:] *)|(?:пароль|токен) *[=:] *)\S+/giu, 'скрыто')
    .replace(/\b(?:sk[-_]|gh[pousr]_|github_pat_)[a-z0-9_-]{8,}/gi, 'скрыто')
    .replace(/[０-９Ａ-Ｚａ-ｚ]/gu, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\p{Script=Latin}+/gu, word => word.normalize('NFD').replace(/\p{Mark}/gu, ''))
    .replace(/(?<![\d,])\d{1,3}(?:,\d{3})+(?=\.\d)/g, n => n.replaceAll(',', ''))
    .replace(/(?<![\d.])\d{1,3}(?:\.\d{3})+(?=,\d)/g, n => n.replaceAll('.', ''))
    .replace(/(?<![^ (+−=/$€₽-])\.(?=\d)/g, '0.')
    .replace(/(?<=[a-z])(?<!\bnode)\.(?=[a-z])/gi, ' точка ')
    .replace(/<=/g, '≤').replace(/>=/g, '≥').replace(/!=/g, '≠').replace(/==/g, '=')
    .replace(/(\d) +\/ +(?=\d)/g, '$1÷')
    .replace(/\b(gpt|chatgpt|qwen|claude|deepseek|gemini|wi-fi|usb)-(?=\d)/gi, '$1 ')
    .replace(/\b([a-z]{2,})-(?=\d)/gi, '$1 дефис ')
    .replace(/(^| )т\. *е\./giu, '$1то есть').replace(/(^| )т\. *д\./giu, '$1так далее')
    .replace(/(^| )т\. *п\./giu, '$1тому подобное')
    .replace(/(^| )т\. *к\./giu, '$1так как')
    .replace(/((?:\d|тыс|млн|млрд) *)(руб|коп|тыс|млн|млрд|мин|сек|шт|г)\.(?= [а-яё\d$₽€£]|[,;])/gu, '$1$2');
}
function numberGender(after) {
  if (/^(?:(?:задач|встреч|книг|ошибк|штук|попытк|копейк|тысяч|точк|страниц|строк|ссылк|карточк|папк|проверк)[аиу]|(?:минут|секунд|команд|недостач|групп|машин)[аыу]|недел[яию])$/.test(after)) return 'f';
  if (/^(?:окно|письмо|сообщение|задание|слово|место|приложение|дело)$/.test(after)) return 'n';
  return 'm';
}

function numberCase(before, after, next) {
  if (/^(из|до|от|около|более|менее|больше|меньше|свыше|после|без|вместо|для|порядка|кроме|среди|√)$/.test(before)) return 'gen';
  if (before === 'с' && (after === 'до' || after === 'по' || next === 'до')) return 'gen';
  if (/^(за|на|через|в|спустя)$/.test(before) || /[ую]$/.test(after)) return 'acc';
  return 'nom';
}

// Return the rendered words and number of *additional* tokens consumed.
// Reading bounded context here keeps the caller's clause boundaries intact.
function spokenNumber(tokens, i, before, after, next) {
  const raw = tokens[i], last = tokens[i + 3]?.toLowerCase() ?? '';
  const mode = numberCase(before, after, next);
  if (raw.includes(':')) return [clockWords(raw, mode), 0];

  const version = /^(v|версия|версии|gpt|chatgpt|deepseek|claude|qwen|gemini)$/.test(before);
  const date = /^\d{4}-|^\d{1,2}\.\d{1,2}\.\d{4}$/.test(raw);
  const shortDate = /^\d\d\.\d\d$/.test(raw) && /^(встреча|сегодня|завтра|дата|состоится|пройдёт)$/.test(before);
  if (shortDate || (date && (!version || raw.includes('-')))) {
    return [dateWords(raw, before), date && /^(г|года)$/.test(after) ? 1 : 0];
  }
  if (/^\d+\.\d+\./.test(raw) || (version && raw.includes('.'))) {
    return [raw.split('.').map(n => integer(n)).join(' точка '), 0];
  }

  if (after === '/' && last !== '=') {
    if (/^(шаг|вопрос|урок|страница|слайд|задание|этап)$/.test(before) && /^\d+$/.test(raw) && /^\d+$/.test(next)) {
      return [integer(raw) + ' из ' + integer(next, 'm', 'gen'), 2];
    }
    if (raw === '24' && next === '7') return ['двадцать четыре на семь', 2];
    if (raw === '1' && next === '2') return [mode === 'gen' ? 'половины' : mode === 'acc' ? 'половину' : 'половина', 2];
    if (/^\d$/.test(raw) && +raw < +next && FRACTIONS[next]) return [counted(raw, FRACTIONS[next], 'f'), 2];
  }

  if (/^\d{1,2}$/.test(raw) && +raw >= 1 && +raw <= 31) {
    if (before === 'с' && after === 'по' && last && MONTHS.includes(last)) return [ordinal(+raw, 'ого'), 0];
    if (after && MONTHS.includes(after)) return [ordinal(+raw, dayEnding(before)), 0];
  }
  const month = before && MONTHS.includes(before);
  const yearAbbr = after === 'г' && ((next === '.' && +raw >= 1500) || /^(в|с|до|от|после)$/.test(before));
  if (/^[12]\d{3}$/.test(raw) && (/^(год|года|году)$/.test(after) || yearAbbr || month)) {
    if (after === 'году' || (after === 'г' && before === 'в')) return [ordinal(+raw, 'ом') + ' году', 1];
    if (after === 'год' || (after === 'г' && mode !== 'gen' && before !== 'с' && !month)) {
      return [ordinal(+raw, 'ый') + ' год', 1];
    }
    return [ordinal(+raw, 'ого') + ' года', /^(г|года)$/.test(after) ? 1 : 0];
  }

  if (/^[-–]$/.test(after) && /^\d{1,9}$/.test(raw) && /^\d{1,9}$/.test(next) && +raw < +next &&
    (after === '–' || UNITS.has(last) || /^(минут|час|дн|рубл|секунд|недел)/.test(last))) {
    const gender = UNITS.get(last)?.gender ?? numberGender(last);
    const [end, consumed] = measuredNumber(tokens, i + 2, mode);
    return [integer(raw, gender, mode) + '-' + end, 2 + consumed];
  }
  return measuredNumber(tokens, i, mode);
}

export function sileroSpeechText(text) {
  if (typeof text !== 'string' || !text) return '';
  const tokens = prepare(text).match(TOKENS) ?? [];
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i], key = raw.toLowerCase();
    const before = tokens[i - 1]?.toLowerCase() ?? '', after = tokens[i + 1]?.toLowerCase() ?? '';
    if (CURRENCY.has(key) && /^[\d ]+(?:[.,]\d+)?$/.test(after)) {
      out.push(quantity(after, null, CURRENCY.get(key), 'm', numberCase(before, '', '')));
      i++;
    } else if (/^\d/.test(key)) {
      const [words, consumed] = spokenNumber(tokens, i, before, after, tokens[i + 2]?.toLowerCase() ?? '');
      out.push(words);
      i += consumed;
    } else if ((key === 'x' || key === 'х') && /^\d/.test(before) && /^\d/.test(after)) {
      out.push('умножить на');
    } else if (key === '-' && /[а-яёa-z]$/i.test(before) && /^[а-яёa-z]/i.test(after)) {
      out.push('-');
    } else if (key === 'мск' && /^\d+:\d+/.test(before)) {
      out.push('по Москве');
    } else if (NAMES.has(key)) out.push(NAMES.get(key));
    else if (/^[a-z]+$/i.test(key)) out.push(latin(key));
    else if (SYMBOLS.has(key)) out.push(SYMBOLS.get(key));
    else if (/^[а-яё]+$|^[.,!?;:…—–«»()]$/i.test(raw)) out.push(raw);
    else if (/[\p{Letter}\p{Number}]/u.test(raw)) {
      if (out.at(-1) !== 'фрагмент на другом языке') out.push('фрагмент на другом языке');
    } else if (/[\p{Math_Symbol}\p{Currency_Symbol}]/u.test(raw)) out.push('специальный знак');
  }
  const result = out.join(' ').replace(/ +([.,!?;:…»)])/g, '$1').replace(/([«(]) +/g, '$1')
    .replace(/ - /g, '-').trim();
  return /[а-яё]/i.test(result) ? result : '';
}

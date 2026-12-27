// Narrow speech-only normalization. Numeric answers have no script cue for
// multilingual readers. Do not edit the transcript, prices, IDs, decimal
// fractions, phone numbers, formatted text or fragments of longer phrases.
const small = [
  'ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять',
  'десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать',
  'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать',
];
const tens = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const hundreds = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];
const thousands = ['', 'одна тысяча', 'две тысячи', 'три тысячи', 'четыре тысячи',
  'пять тысяч', 'шесть тысяч', 'семь тысяч', 'восемь тысяч', 'девять тысяч'];

export function callSpeechText(text, language, clauseIndex, isFinal) {
  if (language !== 'ru' || clauseIndex !== 0 || !isFinal || typeof text !== 'string') return text;
  const match = /^([+−-]?)(0|[1-9]\d{0,3})([.!?]?)$/u.exec(text.trim());
  if (!match) return text;
  const [, sign, digits, dot] = match;
  const n = Number(digits), pair = n % 100;
  const words = [
    sign && (sign === '+' ? 'плюс' : 'минус'),
    thousands[Math.floor(n / 1000)], hundreds[Math.floor(n / 100) % 10], tens[Math.floor(pair / 10)],
    pair < 20 ? (pair || !n ? small[pair] : '') : (pair % 10 ? small[pair % 10] : ''),
  ].filter(Boolean).join(' ');
  return words[0].toUpperCase() + words.slice(1) + (dot || '.');
}

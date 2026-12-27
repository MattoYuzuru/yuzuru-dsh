const numbers = 'один одна одно два две три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать'.split(' ');
const value = word => {
  if (/^\d{1,2}$/u.test(word)) return Number(word);
  const i = numbers.indexOf(word);
  return i < 0 ? 0 : i < 3 ? 1 : i < 5 ? 2 : i - 2;
};
const english = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen'.split(' ');
const inflected = { одним: 1, одного: 1, двумя: 2, двух: 2, тремя: 3, трех: 3, трёх: 3, четырех: 4, четырёх: 4, пяти: 5, шести: 6, семи: 7, восьми: 8 };
const cardinal = [...numbers, ...english, ...Object.keys(inflected)].join('|');
export const quantity = '(\\d{1,2}|' + cardinal + ')';
export function quantityOf(word) {
  return value(word) || inflected[word] || english.indexOf(word) + 1;
}

// A hint for generated choices. It must not change the user's selection
// limits, truncate a list supplied by the owner, or add a second model call.
const requestedList = new RegExp(
  '(?<![\\p{L}\\d.,+%–-])' + quantity + '(?:\\s+(?:или|or)\\s+' + quantity + ')?\\s+' +
  '(?:(?:разн(?:ых|ые)|различн(?:ых|ые)|нов(?:ых|ые)|different|distinct)\\s+)?' +
  '(?:вариант(?:а|ов|ы)?|опци(?:и|й)|тем(?:ы)?|кноп(?:ки|ок)|иде(?:и|й)|город(?:а|ов)|режим(?:а|ов)|формат(?:а|ов)|options?|choices?|topics?|buttons?|ideas?|cities|modes?|formats?)(?!\\p{L})', 'gu');
export function suggestedChoices(prompt) {
  const lower = prompt.toLowerCase();
  const candidates = [];
  for (const match of lower.matchAll(requestedList)) {
    const before = lower.slice(0, match.index);
    if (/(?:^|[^\p{L}])(?:выб[а-яё]+|отмет[а-яё]+|возьм[а-яё]+|количество|можно|ровно выбрать|да|нет|только|не|до|от|или|по|максимум|минимум|менее|более|из|примерно|около|не больше|не меньше|between|from|select|pick|choose|to|at least|at most|only|or|not|than|about|around|either|and|up to|no more than)(?: ровно| exactly)?\s*$/u.test(before) ||
        /(?:\d+\s*[-–—]\s*|[«“"]\s*)$/u.test(before)) continue;
    const min = quantityOf(match[1]);
    const max = match[2] ? quantityOf(match[2]) : min;
    if (min < 2 || max > 24 || min > max) continue;
    candidates.push(max);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

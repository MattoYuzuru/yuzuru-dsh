import { presetReplyRule } from '../domain/preset-language.js';

// Use a single reasoned pass for short, self-contained numerical questions.
// Deliberately leave follow-ups, mixed tasks, web requests, decisions and
// quoted material on the normal path with their original context and tools.
const needsContext = /(?:вчера|завтра|сегодня|недел|дедлайн|актуальн|недавн|прошл|предыдущ|первого|второго|помниш|напомни|повтори|ещ[ёе] раз|вместо|замени|посмотр|поиск|найди|проверь|стар(ый|ую)|добавь в|сохрани|составь|поставь|закажи|купи|забронируй|напиши|переведи|исследу|отправ|варианты ответа|кнопк|опрос|голос|параллел|поток|таблиц|файл|новост|календарь|письм|кредит|валют|курс |акци|плат[её]ж|парол|сайт|браузер|адрес|телеграм|погода|докумен|договор|страниц|диагноз|лекарст|дозиров|рецепт|врач|api|json|https?:|@|\x60|\b(?:browse|find|search|prior|previous|last|next|same|yesterday|tomorrow|today|above|before|use my|remind|schedule|message|file|account|weather|order|pay(?!\s+off\s*[.?!])|book|buy|loan|credit|debt|mortgage|balance|invoice|doctor|prescription|medicine|dose|parallel|workers|agents|telegram|email|window|app|translate)\b)/iu;
const quantities = /(?:сколько|посчитай|рассчитай|вычисли|сравни|разниц|остаток|сумм|итог|процент|скидк|дешевле|дороже|тяжелее|легче|быстрее|медленнее|длиннее|короче|прибав|вычти|умнож|раздели|снизь|округли|ответь (?:только )?числом|\b(?:how (?:many|much)|calculate|subtract|costs?|percent|cheaper|discount|longer|shorter|heavier|lighter|difference|multiply|divide|round up)\b)/iu;
const unit = /(?:ярд|фут|метр|дюйм|грамм|литр|километр|мил[ияь]|фунт|тонн|кило|yards?|feet|foot|inches|miles?|met(?:er|re)s?|grams?)/giu;
// Do not treat two numbers (product names, years, account identifiers)
// alone as evidence that the question is entirely in the current turn.
const contextWords = /(?:^|[^\p{L}])(?:мой|моя|мою|мои|наши?|у меня|они|им|ему|её|него|эт\p{L}*|тем же|ту же|них|оттуда|таких|том же|тех|тогда|по нему|снова|суть|выше|ниже|обсужд\p{L}*|указанн\p{L}*|итого осталось|во втором|колонк\p{L}*|строк\p{L}*|пост\p{L}*|занят\p{L}* на|личн\p{L}*|план\p{L}*|верс\p{L}*|програм\p{L}*|отч[её]т\p{L}*|нарисуй|подскажи где|запусти|сделай|помощник\p{L}*|агент\p{L}*|код\p{L}*|модель\p{L}*|ссылк\p{L}*|пересчитай|представь|чуж\p{L}*|my|our|previous|earlier|it|that|them|these|him|her|your|mine|those|instead|again|file|explain how|write|create|run|summarize|product|model|version|bill me|stock|prescription)(?=$|[^\p{L}])/iu;
const quantitiesPresent = /(?:[%₽$€£×÷]|[+-]\s*\d|\d\s*[*\/]\s*\d|рубл|руб\.|человек|копеек|гривен|цен[ауы]|стоимост|доллар|скидк|плюс|минус|прибав|вычти|умнож|раздели|округли|\d\s*(?:[км]?[глм]|см|шт|кг|км|час\p{L}*|минут\p{L}*|градус\p{L}*)(?=$|[^\p{L}])|\b(?:discount|price|people|per (?:unit|person)|percent|costs?|dollars?|plus|minus|add|subtract|multiply|divide|round up|kg|lb|oz)\b|\d\s*(?:[km]m|ml|lit(?:er|re)s?|kph|mph|min(?:ute)?s?|h(?:ou)?rs?)\b)/iu;
const schema = 'Solve the self-contained quantity question only. Check the operation order, discount base, fixed fees, unit conversions, comparison direction and integer rounding as relevant. Recompute the final value before answering.';
export function quantityQuestion(prompt, { replyProfile = '' } = {}) {
  if (typeof prompt !== 'string' || prompt.length > 510 || needsContext.test(prompt) || contextWords.test(prompt) ||
      /[\n\r«»“”"<>@№#]|\d{1,4}[-./]\d{1,2}[-./]\d{1,4}|\d{1,2}:\d\d|^\s*[!/]/u.test(prompt) ||
      /^(?:а |также |и |а если|учти|теперь|дальше|из них|and |what about |then |now )/iu.test(prompt.trim())) return '';
  const count = prompt.match(/\d+(?:[.,]\d+)?/gu)?.length ?? 0;
  const unitCount = prompt.match(unit)?.length ?? 0;
  if (!quantities.test(prompt) || (unitCount < 2 && (count < 2 || !quantitiesPresent.test(prompt)))) return '';
  const instruction = [
    replyProfile,
    schema,
    replyProfile ? presetReplyRule(replyProfile) || 'Use the preferred language and format unless explicitly overridden by the user or required below.'
      : 'Use the language and format of the user.',
    'Do not invent missing inputs. No tools or actions.',
  ].filter(Boolean).join(' ');
  if (/(?:только (?:одн[оу] )?числ|только цифр|only (?:the |a )?number|number only)/iu.test(prompt)) {
    return instruction + ' Output the final number only, no equation, text, units or Markdown.';
  }
  if (/(?:да или нет|yes or no)/iu.test(prompt)) return instruction + ' Output only one word, yes or no, in the user language.';
  if (/(?:только [абab] или [абab]|only [ab] or [ab])/iu.test(prompt)) return instruction + ' Output only the option letter in the original alphabet.';
  return instruction + ' A brief calculation followed by the answer is enough unless the user requests a shorter format.';
}

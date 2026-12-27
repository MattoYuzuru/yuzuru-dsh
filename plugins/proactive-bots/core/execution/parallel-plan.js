import { forParallelClassification } from './web-intent.js';
import { withoutWebOptOut } from './owner-search.js';

// Turn a direct request for a specific number of workers into a dispatch
// contract. The model still proposes a breakdown for unnumbered research.
// A statement about concurrency, another person's quote, or a request to
// write parallel code is not an instruction to start agents.
const numbers = { два: 2, две: 2, двух: 2, двумя: 2, три: 3, трёх: 3, трех: 3, тремя: 3,
  четыре: 4, четырёх: 4, четырех: 4, четырьмя: 4, two: 2, three: 3, four: 4 };
const count = '(2|3|4|' + Object.keys(numbers).join('|') + ')';
const ru = new RegExp(
  '^(?:(?:пожалуйста|давай|можешь)[, ]+){0,3}(?:(?:запусти|подключи|выдели|используй)\\s+' + count +
  '\\s+(?:параллельн\\p{L}*\\s+)?(?:субагент|сабагент|агент|помощник|исполнител|поток|ветк)\\p{L}*' +
  '|(?:(?:выполни|раздели|разбери|разбей|исследуй|проанализируй|обработай|сделай|проверь|оцени|реши|сравни|посчитай|проведи|организуй|подготовь|спланируй|поработай)(?:[, ]+[^\\n"«»\x60.!?]{0,112}?)?\\s+)?' +
  '(?:в|на)\\s+' + count + '\\s+(?:независим\\p{L}*\\s+|параллельн\\p{L}*\\s+)?(?:поток|ветк|ветв|субагент|сабагент|групп[ыах]?\\s+аналитик)\\p{L}*)(?=$|[^\\p{L}])', 'iu');
const en = new RegExp(
  '^(?:(?:please|can you|could you)[, ]+)?(?:(?:launch|use|start|run|assign|dispatch)\\s+' + count +
  '\\s+(?:parallel\\s+|independent\\s+)?(?:agents|assistants|sub-?agents|streams|lanes|workers)' +
  '|(?:analy[sz]e|research|compare|work|plan|evaluate|calculate|review|audit|split|examine|run|break)(?:\\s+[^\\n"\\x60.!?]{0,112}?)?\\s+' +
  '(?:into|across|in|with)\\s+' + count + '\\s+(?:parallel\\s+|independent\\s+)?(?:streams|lanes|tracks|agents|sub-?agents)' +
  '|(?:calculate|evaluate|compare|analy[sz]e|review|research|work)\\s+using\\s+' + count +
  '\\s+(?:parallel\\s+(?:agents|sub-?agents)|(?:agents|sub-?agents)\\s+in\\s+parallel))\\b', 'iu');
const declined = /(?:без\s+(?:параллел|агент|субагент|сабагент|поток)|не\s+(?:надо|нужно|запускай|используй|разбивай|распараллел|делегируй)|в\s+од(?:ин|ном)\s+поток|single[- ](?:thread|lane)|(?:no|without|do\s+not\s+use)\s+(?:parallel|agents|sub[- ]?agents)|\b(?:do not|don['’]t)\s+(?:delegate|(?:use|launch|start|run)\s+(?:(?:any|two|three|four|[2-4]|parallel|independent)\s+)*(?:agents?|sub-?agents?|workers?|lanes?))\b)/iu;
// An explicit limit on web or tools is not a request to cancel the
// workers. Only ignore complete, unambiguous clauses for the headcount
// decision. The unchanged owner text still determines each lane's scope.
const exceptWeb = String.raw`(?:web_search(?:[ \t]+и|,)[ \t]+web_fetch|web_fetch(?:[ \t]+и|,)[ \t]+web_search)`;
const unrelatedLimit = new RegExp(String.raw`(?<!\p{L})не\s+используй[ \t]+(?:интернет|поиск[ \t]+в[ \t]+интернете|(?:другие[ \t]+)?инструменты,[ \t]+кроме[ \t]+${exceptWeb})[ \t]*(?=$|[.!?;\n])`, 'giu');
export function declinesParallel(text) {
  return declined.test(forParallelClassification(String(text ?? '')).replace(unrelatedLimit, ' '));
}
export function explicitParallelPlan(text) {
  const input = String(text ?? '').trim().toLowerCase();
  if (!input || declinesParallel(input) ||
      /(?:поток\p{L}* (?:данных|ввода|событий|звука|видео|воды|исполнения|в процессоре)|скрипт|пример кода|реализуй|потокобезопасн|data streams|thread[- ]safe|source code|\x60\x60\x60)/iu.test(input)) return null;
  const match = input.match(ru) || input.match(en);
  const number = match?.[1] || match?.[2] || match?.[3];
  const size = numbers[number] || Number(number);
  if (!(size >= 2 && size <= 4)) return null;
  const russian = /[а-яё]/iu.test(input);
  const tr = (a,b) => russian ? a : b;
  const numerical = /\d.*(?:%|₽|\$|руб|минут|\b(?:price|cost|hours)\b)|смет[ауы]|расч[её]т|прибыл|budget|calculat/iu.test(input);
  const review = numerical ? [
    [tr('Основной расчёт', 'Base calculation'), tr('Проверь исходные данные и выведи основной результат по шагам. Укажи единицы.', 'Calculate the base result step by step and label units.')],
    [tr('Независимая проверка', 'Independent check'), tr('Независимо пересчитай результат. Проверь знаки, порядок операций, фиксированные и переменные величины.', 'Independently recompute, checking signs, order of operations and fixed versus variable amounts.')],
    [tr('Альтернативный сценарий', 'Alternative scenario'), tr('Разбери альтернативы и изменения условий. Сравни каждую с базовым вариантом.', 'Work through variations and compare each with the base case.')],
    [tr('Условия и границы', 'Constraints'), tr('Проверь неоднозначные условия и крайние случаи, которые могут изменить решение.', 'Check ambiguous inputs and boundary cases that change the decision.')],
  ] : [
    [tr('Основной вариант', 'Primary approach'), tr('Разбери цель, основные условия и предложи обоснованное решение.', 'Analyze requirements and propose an evidence-based solution.')],
    [tr('Проверка и альтернативы', 'Review and alternatives'), tr('Ищи независимые подтверждения и опровержения. Проверь ограничения и лучшую альтернативу.', 'Find independent supporting or conflicting evidence, limitations and the best alternative.')],
    [tr('Практический план', 'Practical plan'), tr('Проверь выполнимость, порядок действий и критерии успеха.', 'Evaluate feasibility, sequence and acceptance criteria.')],
    [tr('Риски', 'Risks'), tr('Найди неочевидные риски и предложи способы их проверить.', 'Identify subtle risks and ways to verify them.')],
  ];
  const listed = String(text).split(/\r?\n/).map(line => /^\s*(?:\d+[.)]|[-*])\s+(.{2,500})\s*$/u.exec(line)?.[1]).filter(Boolean);
  const lanes = listed.length === size
    ? listed.map((objective,i) => ({ title: tr('Часть ', 'Part ') + (i+1), objective }))
    : review.slice(0, size).map(([title, objective]) => ({ title, objective }));
  return { mode:'multi_lane', text:'', tokensIn:0, tokensOut:0, costUsd:0, lanes };
}

// Keep references to other material on the normal read-only path. These
// hints only select a narrower execution mode. They never grant access.
const fileReference = /(?:^|\s)[~./]*\/\p{L}|\.(?:csv|xlsx?|pdf|json|txt|docx?|md)\b|файл|папк|документ|вложени|вложенны|репозитори|\b(?:files?|folders?|documents?|attachments?|repository|workspace|github)\b/iu;
const privateReference = /почт[аеуы]|писем|письм|календар|расписани|переписк|из чата|истори[ию]|из памяти|помнишь|сесси|телеграм|замет[ко]|сохрани|отправь|напомни|\b(?:api|mcp|lms|telegram|email|mail|history|memory|calendar|schedule|chat|sessions?|notes?|remind|send|save)\b/iu;
const webReference = /интернет|веб[- ]?поиск|браузер|сайт|ссылк|источник|новост|погод|поищи|загугли|\b(?:website|links?|sources?|browser|search|online|fetch|news|weather)\b/iu;
export function referencesResources(text) {
  return /https?:|www\.|@/iu.test(text) || fileReference.test(text) || privateReference.test(text)
    || webReference.test(withoutWebOptOut(text));
}

const supplied = /по\s+(?:(?:этим|предоставленным|указанным|следующим|исходным|привед[её]нным)\s+)?данным|только\s+(?:из\s+)?(?:условия|сообщения|текста)|\b(?:(?:provided|supplied|given|following|these) (?:data|figures|numbers|values|options)|data below)\b/iu;
const quantities = /посчитай|рассчитай|вычисли|сколько|расч[её]т|смет[ауы]|стоимост|дешевле|скидк|руб|прибыл|минут|час(?:а|ов)?(?!\p{L})|[%₽$€£×÷]|\d\s*[-+*/]\s*\d|\b(?:calculate|compute|how much|how many|costs?|prices?|minutes?|hours?|discount|budget)\b/iu;
export function suppliedParallelData(text, lanes) {
  if (referencesResources(text) || lanes.some(l => referencesResources([l.title, l.objective, l.focus].join('\n')))) return false;
  return supplied.test(text) || (text.match(/\p{L}\s*[:=–—]\s*\d/gu) ?? []).length >= 2
    || (quantities.test(text) && (text.match(/\d+(?:[.,]\d+)?/gu) ?? []).length >= 2);
}

// For a direct, self-contained calculation the built-in synthesis prompt
// contains the word 'synthesize' even when the owner only wants a total.
// Keep lookups, longer analyses, and requests for deeper reasoning on the
// normal plan. This signal never authorizes a worker or changes its tools.
export function simpleParallelCalculation(text, lanes) {
  if (typeof text !== 'string' || text.length > 500) return false;
  const brief = withoutWebOptOut(text);
  if ((text.match(/\d+(?:[.,]\d+)?/gu) ?? []).length < 2 ||
      /[\r\n<>@#\x60]|https?:|www\./iu.test(text) ||
      /глубок|подробн|тщательн|исслед|анализ|аудит|архитектур|оптимиз|стратег|риск|прогноз|максимальн\p{L}* (?:усили|вниман)|усиленн|с максимальным|сильн\p{L}* модел|максимум усилий/iu.test(text) ||
      /источник|новост|проверь в|расписани|программ|код(?!\p{L})|сайт|интернет|веб-поиск|поиск в|поищи|в файл|из файл|помнишь|сохрани|напомни|браузер|отправь/iu.test(brief) ||
      /инвест|трейд|налог|курс\p{L}* валют|закон(?!ч)|юридич|кредит|банков|страхов|здоров|лекарств|диагноз|медицин|дозиров|рецепт/iu.test(text) ||
      /\b(?:high|max|xhigh|advanced|deep|thorough|detailed|research|analys[ie]|audit|architect|optimi[sz]|strategy|forecast|risk|invest|banking|loan|tax(?:es)?\b|legal|lawyer|medic|treatment|sources?|website|online|code\b|prescription|dose|browse|search|send\b|calendar|file\b)/iu.test(brief)) return false;
  // A direct API launch can also include arbitrary owner-authored lane
  // descriptions. Keep the shortcut scoped to our own dispatch plan.
  const plan = explicitParallelPlan(text);
  if (!plan || plan.lanes.length !== lanes?.length || !plan.lanes.every((item, i) =>
      item.title === lanes[i]?.title && item.objective === lanes[i]?.objective && !lanes[i]?.focus)) return false;
  return /(?:%|₽|\$|руб|минут|час(?:а|ов)?(?!\p{L})|стоимост|смет[ауы]|расч[её]т|прибыл|скидк|\b(?:budget|costs?|prices?|minutes?|hours?|calculate|discount)\b)/iu.test(text);
}

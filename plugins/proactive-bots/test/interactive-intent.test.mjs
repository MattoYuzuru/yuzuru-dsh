import test from 'node:test';
import assert from 'node:assert/strict';
import { interactiveRequest } from '../core/execution/context-budget.js';
import { literalCard } from '../core/surfaces/intent.js';
import { prepareSurfaceMessage } from '../core/surfaces/protocol.js';
import { suggestedChoices } from '../core/surfaces/counts.js';

function local(prompt) {
  const match = interactiveRequest(prompt);
  return literalCard(prompt, match);
}
function hall(prompt) {
  const text = local(prompt);
  const surface = prepareSurfaceMessage({ role: 'assistant', text }).metadata?.surface;
  const [block] = surface?.blocks ?? [];
  assert.equal(surface?.version, '1.0', text);
  assert.equal(block.kind, 'seats');
  assert.match(block.label, /Демо|Demo/);
  const { rows, screen, max } = block;
  const seats = rows.flatMap(row => row.seats).filter(Boolean);
  return [screen, max, rows.length, seats.length, seats.filter(s => s.taken).length,
    rows.filter(row => row.seats.filter(Boolean).every(s => s.type === 'vip')).length,
    rows.every(row => row.seats.includes(null)), seats.every(s => s.price == null)];
}

test('demo seats: keep explicit directions, size, maximum, VIP, sold and aisle exactly; do not make up prices', () => {
  assert.deepEqual(hall('Покажи пример интерактивной схемы зала кинотеатра. Фильм «Пенал». В маленьком зале нужен проход по центру. Сделай один ряд VIP и одно занятое место. Экран внизу, выбрать можно два места.'),
    ['bottom', 2, 4, 24, 1, 1, true, true]);
  assert.deepEqual(hall('Сделай демонстрационную схему зала с кнопками. Экран слева, выбирать до двух мест. Четыре ряда по пять мест с одним занятым креслом во всём зале. Без цен.'),
    ['left', 2, 4, 20, 1, 0, false, true]);
  assert.deepEqual(hall('Show an interactive fictional seat map. Put the screen on the right, one VIP row, two booked seats, choose up to 3 seats, no prices.'),
    ['right', 3, 4, 24, 2, 1, false, true]);
  assert.deepEqual(hall('Draw a demo seat map. 3 rows of ten seats, center aisle. Screen at the top. 2 vip rows. 6 occupied seats.'),
    ['top', 1, 3, 30, 6, 2, true, true]);
});
test('requests about real venues and availability do not pass through the demo route by accident', () => {
  for (const prompt of [
    'Покажи примерно схему зала кинотеатра с 4 рядами по 6 мест.',
    'Покажи схему зала в кинотеатре, например, два ряда по семь мест.',
    'Show a seat map for the Mocksville cinema with two rows of 6 seats.',
    'Покажи пример схемы зала со свободными местами.',
    'Покажи пример схемы зала и купи билеты.',
  ]) assert.equal(interactiveRequest(prompt), null, prompt);
  assert.ok(interactiveRequest('Покажи интерактивную форму с кнопками и полем со свободным текстом.'));
});
test('keep complex, conflicting or impossible seat constraints out of the local compiler', () => {
  for (const request of [
    'один ряд VIP и ещё два ряда VIP', '2 ряда по 4 места и 9 занятых мест',
    'один ряд по два места, выбрать три места', 'экран слева и экран внизу, 3 ряда по 4 места',
    '2 ряда по 6 мест с двумя проходами', '2 ряда по 6 мест. Места 1 и 2 заняты',
    '2 ряда по 4 места, цены 100 рублей', '2 ряда по 5 мест, последний ряд доступный',
    '16 рядов по 16 мест', 'один ряд VIP. Экран по диагонали', 'первый ряд VIP и одно занятое место',
    '2 ряда по 5 мест, три ряда VIP', '5 рядов по 7 мест. Часть мест занята',
  ]) assert.equal(local('Покажи пример схемы зала, ' + request), '', request);
});
test('the number of suggestions is independent from the number of picks, multiple fields and bounds', () => {
  for (const [q,n] of [
    ['Придумай три разных города на Волге для летней поездки. Только один вариант на выбор.', 3],
    ['Спроси меня с помощью интерактивной формы, какие три или четыре темы про космос мне интересны.', 4],
    ['Show a poll with five distinct choices. Let me pick two options.', 5],
    ['Three choices, choose up to two options.', 3],
    ['Сделай 4 варианта. Выбрать ровно два варианта.', 4],
    ['Предложи до пяти вариантов', null], ['Choose two options', null],
    ['Около 5 тем', null], ['Три темы и четыре варианта', null], ['2–7 тем',null],
    ['Между 2 и 4 вариантами', null], ['Только 1 вариант',null], ['Придумай 125 идей', null],
    ['Three separate questions', null], ['выбрать из 5 вариантов',null],
  ]) assert.equal(suggestedChoices(q), n, q);
  assert.match(interactiveRequest('Сделай опрос с кнопками. Какие три или четыре темы мне интересны? Дай выбрать несколько.').directive, /exactly 4 different entries/);
  assert.doesNotMatch(interactiveRequest('Покажи сравнение цен с кнопками, четыре варианта.').directive, /different entries/);
});

test('a survey mentioned as evidence is not a request for a new poll', () => {
  for (const prompt of [
    'A shop poll of forty recent buyers says the fan is quiet. How strong is this evidence?',
    'An online poll is the only source. Show why the sample could be biased.',
    'Show me our poll results in two sentences.',
    'Give the results of the questionnaire as a short table.',
    'What does this poll show? Can we generalise?',
    'Please do not make a poll. Give me plain text.',
    'Don’t show buttons. Explain how interactive forms work.',
    'Покажи результаты опроса покупателей в таблице.',
    'Предложи выводы по нашему опросу. Было только 20 ответов.',
    'Сделай вывод из опроса в классе.',
    'Покажи вопрос, который лучше всего отражает проблему.',
  ]) assert.equal(interactiveRequest(prompt), null, prompt);
});
test('explicit natural-language poll controls still use the compact route', () => {
  for (const prompt of [
    'Make a poll with three lunch options.', 'Could you create a short poll?',
    'Show me a quick questionnaire.', 'Please poll me on weekend trips.',
    'Poll: Which tea? Black, oolong, green.', 'Опрос: выбери из А и Б',
    'Сделай опрос, один вариант.', 'Создай мне короткий опрос про выходные.',
    'Дай выбрать способ доставки из трёх вариантов.',
  ]) assert.ok(interactiveRequest(prompt), prompt);
});

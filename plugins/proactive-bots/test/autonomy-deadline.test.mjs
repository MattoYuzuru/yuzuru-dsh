import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = ['02-helpers', '05x-autonomy-chat', '05x-autonomy-deadline', '05x-autonomy-assignments']
  .map(name => readFileSync(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8')).join('\n');
const deadline = runInNewContext(source + '\ndotsAssignmentDeadline');
const clock = Date.parse('2026-12-31T23:30:00Z'); // Jan 1, 2027 at 05:15 in Kathmandu
const suggest = (objective, fields = {}, now = clock, zone = 'Asia/Kathmandu') =>
  deadline({ objective, ...fields }, zone, now);

test('one marked deadline in the chat goal produces a civil minute and a precise instant', () => {
  for (const [objective, value] of [
    ['Подготовь сводку завтра к 18:30.', '2027-01-02T18:30'],
    ['Собери 3 варианта до завтра 18:30', '2027-01-02T18:30'],
    ['Сравни цены до завтра в 09:00', '2027-01-02T09:00'],
    ['Подготовь отчёт до завтра, 18:30.', '2027-01-02T18:30'],
    ['К завтрашнему дню в 12:45 подготовь отчёт', '2027-01-02T12:45'],
    ['Завтра к 18:30, подготовь письмо', '2027-01-02T18:30'],
    ['Подготовить черновик к 15 января 2027 в 10:00', '2027-01-15T10:00'],
    ['Пожалуйста, составь список к 5 марта 2027 года в 8:05!', '2027-03-05T08:05'],
    ['СВЕРЬ ДАННЫЕ   ДО   2027-05-01   В  10:45', '2027-05-01T10:45'],
    ['Проверь версии.\nСрок: послезавтра в 10:17', '2027-01-03T10:17'],
    ['Подготовьте отчёт, дедлайн: сегодня 05:16', '2027-01-01T05:16'],
    ['сегодня до 18:30', '2027-01-01T18:30'],
    ['Prepare a draft by tomorrow 5pm', '2027-01-02T17:00'],
    ['By tomorrow at 5:05 PM, compare the options.', '2027-01-02T17:05'],
    ['Please review these notes by the day after tomorrow at 12 am', '2027-01-03T00:00'],
    ['Write the summary today by 12pm', '2027-01-01T12:00'],
    ['Draft the agenda. Deadline: tomorrow at 17:00', '2027-01-02T17:00'],
    ['Compile the list by January 15, 2027 at 5:15pm.', '2027-01-15T17:15'],
    ['Prepare slides by 15 January 2027 17:00', '2027-01-15T17:00'],
    ['By 2028-02-29 at 23:59', '2028-02-29T23:59'],
  ]) assert.equal(suggest(objective)?.value, value, objective);
  assert.equal(suggest('завтра к 18:30').instant, '2027-01-02T12:45:00.000Z');
  assert.equal(suggest('by tomorrow 5pm', {}, clock, 'UTC').instant, '2027-01-01T17:00:00.000Z');
});

test('missing or ambiguous parts, impossible dates and elapsed minutes have no default', () => {
  for (const objective of [
    'Подготовь отчёт к завтрашнему дню', 'Подготовь отчёт до завтра', 'Подготовь отчёт завтра утром',
    'Подготовь отчёт завтра в 18:30', 'Собери список к 18:30', 'Собери список к 15 января в 18:30',
    'Составь письмо к 15.01.27 в 18:30', 'Завтра 18:30', 'завтра к 18', 'сегодня к 05:15',
    'сегодня к 05:14', 'к 31 декабря 2026 в 23:59', 'к 29 февраля 2027 в 10:15', 'к 31 апреля 2027 в 10:15',
    'до 2028-13-01 19:00', 'к 2028-00-01 19:00', 'до 2027-04-00 в 09:00', 'к 2030-01-01 в 24:00',
    'завтра к 14:67', 'завтра к 23:60', 'завтра к 12:3', 'завтра к 18:30:30', 'до завтра 6pm',
    'Завтра к 14:00 МСК', 'Prepare a list by tomorrow 5pm EST', 'by tomorrow at 5pm +04:00',
    'by tomorrow at 5pm UTC', 'by tomorrow 5:15pm-7pm', 'by 03/04/27 at 7pm', 'by Tuesday 18:00',
    'by tomorrow 00pm', 'by tomorrow 13pm', 'by tomorrow 5', 'by tomorrow 5:00', 'by tomorrow', 'tomorrow at 5 pm',
    'by Feb 5 at 5 pm', 'by January 15, 2027 at night', 'by 2027-02-29 5:00 pm', 'by tomorrow 5pm?',
  ]) assert.equal(suggest(objective), null, objective);
});

test('the goal is one instruction, not a quoted example, an event, a start or conflicting dates', () => {
  for (const objective of [
    'Отмени заказ завтра к 18:30', 'Нужно ли подготовить отчёт завтра к 18:30?',
    'Подготовь перевод фразы «завтра к 18:30»', 'Подготовь письмо с примером: завтра к 18:30',
    'Подготовь отчёт не завтра к 18:30', 'Не подготовь отчёт завтра к 18:30', 'Подготовь отчёт не до завтра 18:30',
    'Подготовь отчёт к пятнице или завтра к 18:30', 'Подготовь отчёт в понедельник, завтра к 18:30',
    'Составь план сегодня к 09:30 или завтра к 18:30', 'Сравни даты с 2026-10-25 до завтра 18:30',
    'Сверь цены к 15 января 2027 в 10:00 и к 16 января 2027 в 10:00',
    'Подготовь отчёт завтра к 18:30 или в 20:00', 'Завтра к 18:30 или послезавтра к 09:00',
    'Подготовь отчёт завтра к 18:30, если получится', 'Подготовь отчёт с 9 до завтра 18:30',
    'Проверь рейсы до завтра 18:30', 'Напомни о встрече завтра к 18:30', 'Начни завтра к 18:30',
    'Напиши письмо с просьбой ответить завтра к 18:30', 'Подготовь отчёт за 10–12 марта завтра к 18:30',
    'Напиши записку, попроси ответить завтра к 18:30', 'Составь письмо со словами завтра к 18:30',
    'Подготовь отчёт по местному времени завтра к 18:30', 'Write a note saying by tomorrow 5pm',
    'Подготовь черновик, начни завтра к 18:30', 'Подготовь отчёт по Москве завтра к 18:30',
    'Schedule a meeting by tomorrow 5pm', 'Do not prepare the report by tomorrow 5pm',
    'Prepare a summary, not by tomorrow 5pm', 'Write an example by tomorrow at 5 pm',
    'Write “by tomorrow 5pm”', 'Prepare a list of flights by tomorrow 5pm', 'Please start by tomorrow 5pm',
    'Prepare the notes due Monday by tomorrow 5pm', 'Prepare the summary by today or by tomorrow 5pm',
    'Prepare a review at 4pm by tomorrow 5pm', 'Prepare a summary by tomorrow 5pm or next Monday',
    'Prepare a report in EST by tomorrow 5pm', 'Prepare a report by tomorrow 5pm unless canceled',
    'Prepare a report by tomorrow 5pm\nDeadline: today 18:30', 'Prepare the report late tonight by tomorrow 5pm',
  ]) assert.equal(suggest(objective), null, objective);
});

test('the local form owns the start and deadline, copied exchanges and competing constraints are excluded', () => {
  const objective = 'Подготовь отчёт завтра к 18:30';
  for (const other of [
    { excerpt: { role: 'user' } }, { excerpt: { role: 'assistant' } }, { deadline: '2027-01-03T10:00' },
    { start: '2027-01-02T18:30' }, { start: '2027-01-02T18:31' }, { start: '2027-02-29T18:00' },
    { title: 'Отчёт на сегодня' }, { guidance: 'Без срока' }, { criteria: 'Сверить цены до 17:30' },
  ]) assert.equal(suggest(objective, other), null, JSON.stringify(other));
  const form = Object.freeze({ objective, start: '2027-01-02T18:29', cadence: '1440', criteria: 'Цены\nВыводы' });
  assert.equal(deadline(form, 'Asia/Kathmandu', clock).value, '2027-01-02T18:30');
});

test('calendar arithmetic in Dots time skips neither dates nor the checks for repeated or missing minutes', () => {
  const at = (goal, now) => suggest(goal, {}, Date.parse(now), 'America/New_York')?.instant;
  const spring = '2026-03-08T04:30:00Z'; // March 7 at 23:30
  assert.equal(at('завтра к 02:15', spring), undefined);
  assert.equal(at('завтра к 03:15', spring), '2026-03-08T07:15:00.000Z');
  assert.equal(at('к 8 марта 2026 в 02:15', spring), undefined);
  const fall = '2026-11-01T04:30:00Z'; // November 1 at 00:30
  assert.equal(at('by today at 1:15am', fall), undefined);
  assert.equal(at('by tomorrow 5pm', fall), '2026-11-02T22:00:00.000Z');
  assert.equal(at('by November 1, 2026 1:15am', fall), undefined);
  assert.equal(at('by November 1, 2026 2:15am', fall), '2026-11-01T07:15:00.000Z');
});

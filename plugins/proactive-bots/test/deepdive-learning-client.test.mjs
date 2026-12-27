import test from 'node:test';
import assert from 'node:assert/strict';
import { library } from './deepdive-learning-ui.mjs';
import { createLearning } from '../core/dive/learning.js';

test('DeepDive owner UI rehearses, edits, restores, approves with explicit consent and deletes through the scoped handler', async () => {
  const engine = createLearning();
  const botId = 'bot_prime';
  const { ids } = await engine.ingest({ source: 'demo', botId, events: [{ kind: 'note', note: 'Сверить счета за {{месяц}}' }] });
  const { click, input, select, calls, render, find } = library(engine, botId);
  render();
  await new Promise(resolve => setImmediate(resolve));
  select(ids[0]);
  assert.ok(render('en').includes('Dry run'));
  await click('Пробный прогон');
  input('месяц', 'апрель');
  await click('Показать шаги');
  assert.ok(render().includes('Сверить счета за апрель'));
  await click('Отмена');
  await click('Изменить');
  input('Название', 'Сверка');
  await click('Добавить шаг');
  input('Шаг 2', 'Сверить выписки');
  await click('Выше');
  await click('Сохранить черновик');
  assert.ok(render().includes('Сверка'));
  await click('История');
  await click('Вернуть как черновик');
  assert.ok(!render().includes('Сверка'));
  await click('К одобрению');
  const box = find('input');
  assert.equal(box.props.checked, false);
  box.props.onChange({ target: { checked: true } });
  await click('Одобрить и для облака');
  const recall = () => engine.recall({ botId, query: 'счета' });
  assert.match(await recall(), /Сверить счета/);
  await click('Отозвать');
  assert.equal(await recall(), '');
  await click('Удалить');
  assert.equal(calls.at(-1), 'skill.revoke');
  await click('Удалить навсегда');
  assert.deepEqual(calls, ['GET', 'skill.trial', 'skill.edit', 'skill.history', 'skill.restore', 'skill.approve', 'skill.revoke', 'skill.delete']);
  assert.ok(!render().includes('Сверить счета за {{месяц}}'));
});

test('arbitrary slots show the actual instruction and step references; edits preserve all original keys', async () => {
  const engine = createLearning();
  const botId = 'bot_prime';
  const { ids:[id] } = await engine.ingest({ source:'window', botId, events:[
    { kind:'note', note:'Найти материалы за «август» и «сентябрь»' },
    { kind:'note', note:'Сверить итог за «август»' },
  ] });
  const { click, select, render, find, input } = library(engine, botId);
  render();
  await new Promise(resolve => setImmediate(resolve));
  select(id);
  const text = () => render().filter(s => typeof s === 'string').join(' ');
  assert.doesNotMatch(text(), /value1|value2|август|сентябрь/);
  await click('Пробный прогон');
  const field = key => find('input', key).props;
  assert.equal(field('value1').value, '');
  assert.equal(field('value2').value, '');
  assert.equal(field('value1')['aria-label'], 'Поле 1 · Шаги 1, 2 · Найти материалы за ___ и [Поле 2]');
  assert.equal(field('value2')['aria-label'], 'Поле 2 · Шаг 1 · Найти материалы за [Поле 1] и ___');
  input('value1', 'октябрь');
  await click('Показать шаги');
  assert.match(text(), /Сверить итог за октябрь/);
  assert.match(text(), /Не заполнено · Поле 2/);
  assert.doesNotMatch(text(), /value1|value2/);
  await click('К одобрению');
  assert.equal(find('input').props.checked, false);
  assert.doesNotMatch(text(), /октябрь/);
  await click('Отмена');
  await click('Изменить');
  assert.equal(field('Шаг 1').value, 'Найти материалы за {{value1}} и {{value2}}');
  assert.equal(field('Шаг 2').value, 'Сверить итог за {{value1}}');
});

test('partial demos and edited samples get no default values, including slots outside steps', async () => {
  const engine = createLearning();
  const botId = 'bot_prime';
  const { ids:[id] } = await engine.ingest({ source:'demo', botId, events:[
    { kind:'note', app:'Numbers', note:'Экспортировать отчёт в «PDF»' },
  ] });
  const { click, select, render, find, input } = library(engine, botId);
  render();
  await new Promise(resolve => setImmediate(resolve));
  select(id);
  await click('Пробный прогон');
  assert.equal(find('input','value1').props.value, '');
  await click('Отмена');
  await click('Изменить');
  input('Ожидаемый результат', 'Готов отчёт за {{период}}');
  await click('Сохранить черновик');
  await click('Пробный прогон');
  assert.equal(find('input','период').props['aria-label'], 'период · Ожидаемый результат · Готов отчёт за ___');
  assert.equal(find('input','период').props.value, '');
});

test('only generated controls get named translations; a long owner instruction centers the actual gap', async () => {
  const engine = createLearning();
  const botId = 'bot_prime';
  const { ids:[id] } = await engine.ingest({ source:'window', botId, locale:'ru', events:[
    { kind:'frame', app:'Editor', labels:['Найти', 'synthetic label'] },
    { kind:'note', app:'Numbers', note:'Строка ___ в начале. ' + 'Проверить материалы. '.repeat(5)
      + 'Сверить раздел «весна» с группой {{format}}' },
  ] });
  const { click, select, render, find } = library(engine, botId);
  render();
  await new Promise(resolve => setImmediate(resolve));
  select(id);
  await click('Пробный прогон');
  const label = key => find('input', key).props['aria-label'];
  assert.equal(label('query'), 'Поисковый запрос · Шаг 1 · Найти ___ и проверить совпадения');
  assert.match(label('value1'), /^Поле 1 · Шаг 2 · ….*Сверить раздел ___ с группой \[format\]$/u);
  assert.match(label('format'), /^format · Шаг 2 · ….*Сверить раздел \[Поле 1\] с группой ___$/u);
  assert.equal(find('input','value1').props.value, '');
  assert.doesNotMatch(render().filter(v => typeof v === 'string').join(' '), /synthetic label|весна/);
});

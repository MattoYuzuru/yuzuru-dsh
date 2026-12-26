import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createLearning } from '../core/dive/learning.js';

// Render the two stateful components against the actual owner handler, with
// keyed state and effect cleanup but no browser, profile or live server.
function library(engine, botId) {
  const calls = [], components = new Map();
  let active, index;
  const ui = {
    h: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'fragment', dotsText: (lang, en, ru) => lang === 'ru' ? ru : en,
    useState(value) {
      const current = active, offset = index++;
      if (!(offset in current)) current[offset] = value;
      return [current[offset], next => {
        current[offset] = typeof next === 'function' ? next(current[offset]) : next;
      }];
    },
    useRef(value) { return ui.useState({ current: value })[0]; },
    useEffect(effect, deps) {
      const slot = index++;
      if (!active[slot] || active[slot].deps.some((d, i) => deps[i] !== d)) {
        active[slot]?.cleanup?.();
        active[slot] = { cleanup: effect(), deps };
      }
    },
  };
  runInNewContext(readFileSync(new URL('../client/src/05x-dive-learning.js', import.meta.url), 'utf8'), ui);
  const store = { api: async (target, options = {}) => {
    const url = new URL(target, 'http://localhost');
    assert.equal(url.pathname, '/api/proactive-bots/dive');
    assert.equal(options.body?.botId ?? url.searchParams.get('botId'), botId);
    calls.push(options.body?.action || 'GET');
    return engine.handle({ method: options.method ?? 'GET', query: url.searchParams, body: structuredClone(options.body) });
  } };
  const walk = node => {
    if (!node) return [];
    if (typeof node.type === 'function') {
      const key = node.type.name + '-' + node.props.key;
      if (!components.has(key)) components.set(key, []);
      active = components.get(key);
      index = 0;
      return walk(node.type(node.props));
    }
    return [node, ...(node.children ?? []).flatMap(walk)];
  };
  const render = (t = 'ru') => walk(ui.DotsDiveLearning({ store, t, botId }));
  const find = (type, label) => {
    const hit = render().find(node => node.type === type && !node.props?.disabled
      && (label == null || node.children.includes(label) || node.props?.['aria-label'] === label));
    assert.ok(hit, 'missing ' + (label ?? type));
    assert.ok(!hit.props?.disabled);
    return hit;
  };
  return { render, calls, click: label => find('button', label).props.onClick(),
    input: (label, value) => find('input', label).props.onChange({ target: { value } }),
    select: value => find('select').props.onChange({ target: { value } }), find };
}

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

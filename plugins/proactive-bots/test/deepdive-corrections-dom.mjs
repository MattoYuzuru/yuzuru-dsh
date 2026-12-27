// Run after npm run build:client with the same external React + jsdom
// dependencies as deepdive-walk-dom.mjs. Only synthetic, in-memory data.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { Script } from 'node:vm';
import { ProactiveBotsHttpController } from '../core/transport/http-controller.js';
import { featureRegistry } from '../core/features/index.js';
import { RedactionEngine } from '../core/security/redactor.js';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.argv[2], 'package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<div id="app"></div>', { url:'https://dots.invalid/', runScripts:'outside-only', pretendToBeVisual:true });
const w = dom.window, d = w.document;
w.innerWidth = 320;
w.structuredClone = structuredClone;
Object.assign(globalThis, { window:w, document:d, HTMLElement:w.HTMLElement });
const React = require('react');
const { createRoot } = require('react-dom/client');
const { flushSync } = require('react-dom');
let plugin;
w.__ModuleLoader__ = { load:spec => { plugin = spec.factory(name => {
  assert.equal(name, 'react');
  return React;
}); } };
const path = process.env.DOTS_QA_PACKAGE ? resolve(process.env.DOTS_QA_PACKAGE, 'client.js') : new URL('../client.js', import.meta.url);
new Script(await readFile(path, 'utf8'), { filename:'client.js' }).runInContext(dom.getInternalVMContext());

const bot = { id:'bot_prime', name:'Prime', role:'chief_meta', status:'active' };
const writes = [], unexpected = [], routes = new Map();
const outside = () => { unexpected.push('external call'); throw new Error('test is local only'); };
const off = () => ({});
const services = { dataDir:':memory:', redactor:new RedactionEngine(), repository:{ getBot:async id => id === bot.id ? bot : null },
  modelRouter:{ resolveRoute:outside }, actuationGateway:{ execute:outside }, botRunner:{ _streamDirectLlm:outside } };
const registry = services.featureRegistry = featureRegistry(services, {
  available:false, localModel:outside, launchNative:outside,
  featureFactories:{trust:off, remote:off, surfaces:off, autonomy:off, performance:off},
});
await registry.prepare();
await registry.start();
const unregister = new ProactiveBotsHttpController(services).register({ connection:{ fetch:{ register(route) {
  routes.set(route.path, route);
  return () => routes.delete(route.path);
} } } });
const api = '/api/proactive-bots/dive';
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, api);
    const body = req.method === 'POST' ? await text(req) : undefined;
    if (body) writes.push(JSON.parse(body));
    const result = await routes.get(api).fetch(new Request(url, { method:req.method, body, headers:req.headers }));
    res.writeHead(result.status, { 'content-type':'application/json' });
    res.end(await result.text());
  } catch (e) { unexpected.push(e); res.writeHead(500).end(); }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const t = key => plugin.LOCALES.ru[key] || key;
const store = new plugin.DotsClientStore({ t, fetchImpl:async (url, opts) => {
  const local = new URL(url, origin);
  if (local.origin !== origin || local.pathname !== api) return outside();
  return fetch(local, opts);
} });
store.loadRouting = async () => {};
store.setState({ loaded:true, loading:false, settings:{}, dotsSettingsSection:'dive',
  interfaceLanguage:'ru', selectedBotId:bot.id, bots:[bot], compactStudio:true, rightPanelOpen:false });
const root = createRoot(d.getElementById('app'));
const render = (page, lang) => flushSync(() => {
  store.setState({ interfaceLanguage:lang, activeView:'bot' });
  root.render(React.createElement(page, { store, t, view:'studio' }));
});
const one = selector => d.querySelector(selector);
const button = label => [...d.querySelectorAll('button')].find(el => !el.closest('[hidden]') && el.textContent.trim() === label);
const until = async (label, condition) => {
  for (let i=0; i<500; i++) { await sleep(8); if (condition()) return; }
  assert.fail('timeout waiting for ' + label);
};
const click = async label => {
  await until(label, () => button(label) && !button(label).disabled);
  flushSync(() => button(label).click());
};
const type = (el, value) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
  flushSync(() => { setter.call(el, value); el.dispatchEvent(new w.Event('input', { bubbles:true })); });
};
const select = (el, value) => flushSync(() => { el.value = value; el.dispatchEvent(new w.Event('change', { bubbles:true })); });
const key = (el, key) => flushSync(() => el.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles:true, cancelable:true, key })));
const list = async () => (await store.api(api + '?skills=1&botId=' + bot.id)).skills[0];
const show = text => d.body.textContent.includes(text);
const next = 'Дальше';
const mark = () => one('input[aria-label="Отметить для правки после практики"]');
const correction = () => one('textarea[aria-label^="Новая инструкция"]');
const openChatPractice = async (corrected = false) => {
  const input = one('.dots-composer-input');
  type(input, '/practice');
  key(input, 'Enter');
  await until('approved chat skill', () => one('.dots-dive-match'));
  assert.ok(one('.dots-dive-match').textContent.includes('Deliveries report'));
  flushSync(() => one('.dots-dive-match').click());
  if (corrected) {
    await until('approved fields', () => one('[data-dive-param="value2"]'));
    assert.ok(one('[data-dive-param="value2"]').getAttribute('aria-label').startsWith('Period · Step 2'));
    assert.deepEqual([...d.querySelectorAll('[data-dive-param]')].map(e => e.value), ['', '', '']);
    assert.ok(!show('Check the file format.'));
  }
  await click('Start practice');
  await until('first step', () => button('Next'));
};
try {
  render(plugin.DotsSettingsPage, 'ru');
  await click('Открыть пример');
  await click('Создать локальный черновик');
  await click('К одобрению');
  flushSync(() => one('input[type="checkbox"]').click());
  await click('Одобрить и для облака');
  await click('Пройти по шагам');
  type(one('[data-dive-param="value2"]'), 'уникальный месяц');
  await click('Начать практику');
  await click(next);
  await until('expanded step', () => show('Выбрать период уникальный месяц'));
  flushSync(() => mark().click());
  await click('Назад');
  await until('first step', () => one('progress')?.value === 1);
  assert.equal(mark().checked, false);
  await click(next);
  await until('second step', () => one('progress')?.value === 2);
  assert.equal(mark().checked, true);
  await click('Пауза');
  await until('pause', () => button('Продолжить'));
  assert.equal(mark(), null);
  await click('Продолжить');
  await click(next);
  await click(next);
  await click(next);
  await click('Готово');
  await click('Исправить шаги');
  const picker = one('select[aria-label="Какой шаг исправить"]');
  assert.equal(picker.value, '2');
  assert.equal(d.activeElement, picker);
  assert.equal(correction().value, 'Выбрать период [Период]');
  assert.ok(show('Было · Выбрать период [Период]'));
  assert.doesNotMatch(d.body.textContent, /\{\{value|уникальный месяц|\bPDF\b/);
  assert.equal(button('[Период]').title, 'Шаг 2 · Выбрать период ___');
  assert.ok(!show('уникальный месяц'));
  assert.ok(button('Сохранить черновик').disabled);
  await until('locked bot', () => one('select[aria-label="Кого обучить"]').disabled);
  await click('Отмена');
  assert.equal(d.activeElement, button('Исправить шаги'));
  await click('Исправить шаги');
  type(correction(), 'Проверить [Период] {{broken');
  await click('Сохранить черновик');
  await until('bad placeholder', () => one('[role="alert"]'));
  assert.equal(correction().value, 'Проверить [Период] {{broken');
  assert.equal((await list()).version.number, 1);
  type(correction(), 'Ввести пароль [Период]');
  await click('Сохранить черновик');
  await until('sensitive correction', () => one('[role="alert"]'));
  assert.equal((await list()).version.number, 1);
  type(correction(), 'Проверить диапазон за месяц в фильтре');
  assert.ok(button('Сохранить черновик').disabled);
  assert.ok(show('Сохранить без подстановок · Шаг 2 · [Период]'));
  const at = correction().value.indexOf('месяц');
  correction().setSelectionRange(at, at + 'месяц'.length);
  await click('[Период]');
  assert.equal(correction().value, 'Проверить диапазон за [Период] в фильтре');
  assert.equal(d.activeElement, correction());
  assert.equal(correction().selectionStart, at + '[Период]'.length);
  assert.ok(show('Исправлен шаг 2'));
  assert.ok(!button('Сохранить черновик').disabled);
  correction().setSelectionRange(at + 2, at + 2);
  await click('[Формат экспорта]');
  assert.equal(correction().value, 'Проверить диапазон за [Период] [Формат экспорта] в фильтре');
  type(correction(), 'Проверить диапазон за [Период] в фильтре');
  const updated = 'Проверить диапазон за {{value2}} в фильтре';
  select(one('select[aria-label="Какой шаг исправить"]'), '3');
  type(correction(), 'Сравнить суммы по складам');
  await click('Отмена');
  await click('Продолжить правку');
  await click('Сохранить черновик');
  await until('draft', () => show('Черновик с правками · v2'));
  assert.ok(show('Исправлены шаги 2, 3'));
  assert.ok(show('Демо · Отчёт по поставкам'));
  assert.ok(show('Проверить диапазон за [Период] в фильтре'));
  assert.doesNotMatch(d.body.textContent, /\{\{value|Поле [123]|Проверьте формат файла|уникальный месяц/);
  assert.ok(button('Пройти по шагам · v1'));
  const draft = await list();
  assert.equal(draft.published.cloud, true);
  assert.equal(draft.cloud, false);
  assert.equal(draft.version.steps[1].text, updated);
  assert.equal(draft.version.steps[2].text, 'Сравнить суммы по складам');
  assert.equal(draft.version.reportLabels, true);
  assert.doesNotMatch(JSON.stringify(draft.version), /уникальный месяц|май|PDF|пароль|\[Период\]/);
  assert.deepEqual(Object.keys(writes.at(-1)).sort(), ['action','botId','corrections','id','revision']);
  assert.deepEqual(writes.at(-1).corrections, [{ step:2, text:updated }, { step:3, text:'Сравнить суммы по складам' }]);
  assert.ok(writes.filter(a => a.action !== 'practice.start').every(a => !JSON.stringify(a).includes('уникальный месяц')));
  await click('Пробный прогон');
  const fields = [...d.querySelectorAll('[data-dive-param]')];
  assert.deepEqual(fields.map(e => e.value), ['', '', '']);
  assert.deepEqual(fields.map(e => e.getAttribute('aria-label').split(' · ')[0]), ['Название отчёта','Период','Формат экспорта']);
  await click('Отмена');

  w.innerWidth = 1280;
  render(plugin.DotsStudioPage, 'en');
  await openChatPractice();
  await click('Next');
  await until('old approval', () => show('Выбрать период май'));
  assert.ok(!show('Проверить диапазон'));
  await click('Stop practice');
  assert.equal(button('Correct steps'), undefined);
  await click('Close');

  render(plugin.DotsSettingsPage, 'ru');
  const skillPicker = () => [...d.querySelectorAll('select')].find(el => [...el.options].some(o => o.value === draft.id));
  await until('reloaded', skillPicker);
  select(skillPicker(), draft.id);
  await click('К одобрению');
  assert.equal(one('input[type="checkbox"]').checked, false);
  await click('Одобрить локально');
  await until('approved v2', () => button('Пройти по шагам'));
  assert.equal((await list()).cloud, false);

  render(plugin.DotsStudioPage, 'en');
  await openChatPractice(true);
  await click('Next');
  await until('approved correction', () => show('Проверить диапазон'));
  assert.ok(show('Проверить диапазон за [Period] в фильтре'));
  await click('Stop practice');
  await click('Correct steps');
  const editor = () => one('textarea[aria-label^="New instruction"]');
  assert.equal(editor().value, 'Открыть отчёт [Report name]');
  type(editor(), 'Check deliveries in');
  await click('[Report name]');
  assert.equal(editor().value, 'Check deliveries in [Report name]');
  key(editor(), 'Escape');
  await click('Keep editing');
  await click('Save draft');
  await until('chat confirmation', () => show('Draft saved locally'));
  assert.ok(show('Changed step 1'));
  const pending = await list();
  assert.equal(pending.published.number, 2);
  assert.equal(pending.version.steps[0].text, 'Check deliveries in {{value1}}');
  assert.equal(pending.version.reportLabels, true);
  await click('Start practice');
  await until('original still active', () => show('Открыть отчёт'));
  assert.ok(!show('Check deliveries'));
  await click('Stop and close');
  assert.doesNotMatch(JSON.stringify(store.state), /уникальный месяц|Check deliveries|Проверить диапазон/);
  assert.equal(store.state.chatMessagesByBot[bot.id], undefined);
  assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ client:'production React + jsdom → loopback HTTP → registered DeepDive route',
    locales:['ru','en'], markedStep:2, approvedLocally:2, pendingDraft:3, externalCalls:unexpected.length }));
} finally {
  flushSync(() => root.unmount());
  store.dispose();
  await new Promise(resolve => server.close(resolve));
  unregister();
  await registry.dispose();
  w.close();
}

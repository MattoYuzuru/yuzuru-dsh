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
const openChatPractice = async () => {
  const input = one('.dots-composer-input');
  type(input, '/practice');
  key(input, 'Enter');
  await until('approved chat skill', () => one('.dots-dive-match'));
  flushSync(() => one('.dots-dive-match').click());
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
  assert.equal(correction().value, 'Выбрать период {{value2}}');
  assert.ok(!show('уникальный месяц'));
  assert.ok(button('Сохранить черновик').disabled);
  await until('locked bot', () => one('select[aria-label="Кого обучить"]').disabled);
  await click('Отмена');
  assert.equal(d.activeElement, button('Исправить шаги'));
  await click('Исправить шаги');
  type(correction(), 'Проверить {{value2');
  await click('Сохранить черновик');
  await until('bad placeholder', () => one('[role="alert"]'));
  assert.equal(correction().value, 'Проверить {{value2');
  assert.equal((await list()).version.number, 1);
  const updated = 'Проверить диапазон за {{value2}}';
  type(correction(), updated);
  select(one('select[aria-label="Какой шаг исправить"]'), '3');
  type(correction(), 'Сравнить суммы по складам');
  await click('Отмена');
  await click('Продолжить правку');
  await click('Сохранить черновик');
  await until('draft', () => show('Черновик с правками · v2'));
  assert.ok(button('Пройти по шагам · v1'));
  const draft = await list();
  assert.equal(draft.published.cloud, true);
  assert.equal(draft.cloud, false);
  assert.equal(draft.version.steps[1].text, updated);
  assert.equal(draft.version.steps[2].text, 'Сравнить суммы по складам');
  assert.deepEqual(Object.keys(writes.at(-1)).sort(), ['action','botId','corrections','id','revision']);
  assert.ok(writes.filter(a => a.action !== 'practice.start').every(a => !JSON.stringify(a).includes('уникальный месяц')));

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
  await openChatPractice();
  await click('Next');
  await until('approved correction', () => show('Проверить диапазон'));
  await click('Stop practice');
  await click('Correct steps');
  const editor = () => one('textarea[aria-label^="New instruction"]');
  type(editor(), 'Check deliveries in {{value1}}');
  key(editor(), 'Escape');
  await click('Keep editing');
  await click('Save draft');
  await until('chat confirmation', () => show('Draft saved locally'));
  assert.equal((await list()).published.number, 2);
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

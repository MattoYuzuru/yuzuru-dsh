#!/usr/bin/env node
// External QA dependencies, just like test/autonomy-chat-ui.mjs.
// node test/autonomy-commitment-ui.mjs /path/to/qa-deps
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.argv[2], 'package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<div id="app"></div>', { url: 'https://dots.invalid/', runScripts: 'outside-only',
  pretendToBeVisual: true });
const w = dom.window, d = w.document;
Object.assign(globalThis, { window: w, document: d, HTMLElement: w.HTMLElement });
const React = require('react');
const { createRoot } = require('react-dom/client');
const { flushSync } = require('react-dom');
let plugin;
w.__ModuleLoader__ = { load: spec => { plugin = spec.factory(name => {
  assert.equal(name, 'react');
  return React;
}); } };
w.structuredClone = structuredClone;
const path = process.env.DOTS_QA_PACKAGE ? resolve(process.env.DOTS_QA_PACKAGE, 'client.js') : new URL('../client.js', import.meta.url);
new Script(await readFile(path, 'utf8'), { filename: 'client.js' }).runInContext(dom.getInternalVMContext());

const dataDir = await mkdtemp(join(tmpdir(), 'dots-commitment-ui-'));
const unexpected = [], requests = [];
let chats = 0;
const runtime = await createProactiveBotsRuntime({}, { dataDir }, {
  env: {}, dbPath: ':memory:', forensicJsonlPath: null,
  fetchImpl: async () => { unexpected.push('network'); throw new Error('offline'); },
  fastChatInvoker: async () => { chats++; return '{"mode":"direct"}\nХорошо.'; },
  workerInvoker: async () => { unexpected.push('worker'); throw new Error('offline'); },
});
const { repository, features: { autonomy }, http } = runtime;
const botId = 'bot_prime';
const bot = await repository.patchBot(botId, b => ({ ...b, initiative: { ...b.initiative, enabled: true,
  quietHours: { enabled: false } } }));
const settings = await repository.saveSettings({ defaultTimezone: 'Asia/Kathmandu', quietHoursEnabled: false });
const t = key => plugin.LOCALES.ru[key] || key;
const store = new plugin.DotsClientStore({ t, fetchImpl: async (url, opts) => {
  const request = new Request(new URL(url, 'https://dots.invalid/'), opts);
  if (url === '/api/proactive-bots/routing' && request.method === 'GET') return http.handleRouting(request);
  if (url.startsWith('/api/proactive-bots/bots')) return http.handleBots(request);
  if (url.startsWith('/api/proactive-bots/memory?') && request.method === 'GET') return http.handleMemory(request);
  if (url.startsWith('/api/proactive-bots/missions')) return http.handleMissions(request);
  if (url.startsWith('/api/proactive-bots/autonomy')) {
    if (opts.body) requests.push(JSON.parse(opts.body));
    return http.handleFeature('autonomy', request);
  }
  unexpected.push(url);
  throw new Error('unexpected request');
} });
store.setState({ loaded: true, loading: false, compactStudio: true, streamConnected: true, rightPanelOpen: false,
  interfaceLanguage: 'ru', selectedBotId: botId, bots: [bot], botDetailsById: { [botId]: { manifest: bot } }, settings });
const unsubscribe = runtime.eventBus.subscribe(frame => store.applyFrame(frame));
const root = createRoot(d.getElementById('app'));
const one = selector => d.querySelector(selector);
const composer = () => one('.dots-composer-input');
const field = label => one('[aria-label="' + label + '"]');
const button = label => [...d.querySelectorAll('button')]
  .find(el => !el.closest('[hidden]') && el.textContent.trim() === label);
const click = node => {
  const el = typeof node === 'string' ? button(node) : node;
  assert.ok(el && !el.disabled, 'enabled ' + node);
  flushSync(() => el.click());
};
const wait = async (check, label) => {
  for (let n = 0; n < 180; n++) { await sleep(8); if (check()) return; }
  console.log({ label, chats, unexpected, running: Boolean(store.state.runningBotIds[botId]), actions: requests.map(r => r.action),
    roles: store.state.chatMessagesByBot[botId]?.map(m => [m.role, m.metadata?.beat]) });
  assert.fail('timeout waiting for ' + label);
};
const state = next => flushSync(() => store.setState(next));
const type = (el, value) => {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
  flushSync(() => { set.call(el, value); el.dispatchEvent(new w.Event('input', { bubbles: true })); });
};
const send = async text => {
  const before = chats;
  type(composer(), text);
  flushSync(() => composer().dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: 'Enter', cancelable: true })));
  await wait(() => chats > before && !store.state.runningBotIds[botId], 'ordinary chat response');
};
const offer = () => button('Черновик поручения') || button('Draft an assignment');
const dialog = () => one('dialog.da-dialog[open]');
const ru = 'Я обещал подготовить отчёт до завтра.';
const en = 'I promised to prepare the outline by tomorrow 5pm.';
const setElsewhere = async enabled => {
  const { profiles } = await autonomy.handle({ method: 'GET', query: new URLSearchParams({ area: 'initiative', botId }) });
  await autonomy.handle({ method: 'POST', body: { area: 'initiative', botId, action: 'set_commitments',
    enabled, version: profiles[0].version } });
};
try {
  flushSync(() => root.render(React.createElement(plugin.DotsStudioPage, { store, t })));
  await send(ru);
  await sleep(50);
  assert.equal(offer(), undefined);
  flushSync(() => store.openDotsSettings('autonomy'));
  const select = () => one('.dots-initiative select');
  await wait(select, 'assignment profiles');
  assert.equal(select().value, 'off');
  assert.match(d.body.textContent, /Для черновиков по обещаниям выберите/);
  flushSync(() => { select().value = 'assertive'; select().dispatchEvent(new w.Event('change', { bubbles: true })); });
  const control = () => one('.dots-initiative input[aria-label^="Предлагать черновик"]');
  await wait(control, 'commitment toggle');
  assert.equal(control().checked, false);
  click(control());
  await wait(() => control().checked, 'opt-in');
  flushSync(() => store.setActiveView('bot'));
  assert.equal(offer(), undefined);
  const checks = () => requests.filter(r => r.action === 'check_commitment').length;
  const before = checks();
  await send('Я не обещал подготовить отчёт до завтра.');
  await send('Я обещал подготовить отчёт в шутку до завтра.');
  await send('I promised to make a payment by tomorrow.');
  assert.equal(offer(), undefined);
  assert.equal(checks(), before);
  await send(ru);
  await wait(offer, 'a visible suggestion can be revoked in another window');
  await setElsewhere(false);
  click(offer());
  await wait(() => !offer(), 'revoked suggestion gone');
  assert.equal(dialog(), null);
  assert.equal(requests.filter(r => r.action === 'excerpt').length, 0);
  await setElsewhere(true);
  await send(ru);
  await wait(offer, 'ordinary RU owner promise');
  assert.equal(offer().closest('[data-message-role]').dataset.messageRole, 'user');
  assert.equal(dialog(), null);
  click(field('Скрыть подсказку'));
  assert.equal(offer(), undefined);
  await send(ru);
  await wait(offer, 'next promise');
  await send('Отчёт больше не нужен, мы всё отменили.');
  assert.equal(offer(), undefined);
  await send(ru);
  await wait(offer, 'owner draft action');
  click(offer());
  await wait(() => field('Цель и ограничения'), 'draft');
  assert.equal(field('Цель и ограничения').value, 'Подготовить отчёт до завтра');
  const timeOnly = () => field('К какому времени (необязательно)');
  assert.equal(timeOnly().value, '');
  assert.equal(timeOnly().type, 'time');
  assert.match(dialog().textContent, /Сверьте день.*Время не указано/);
  assert.doesNotMatch(dialog().textContent, /г\.\./);
  type(timeOnly(), '16:43');
  assert.equal(timeOnly().value, '16:43');
  const requiredCriteria = 'Добавьте хотя бы один критерий готовности';
  const criteriaField = field('Критерии готовности · каждый с новой строки');
  assert.equal(button('Проверить условия').disabled, true);
  assert.equal(criteriaField.required, true);
  click(requiredCriteria);
  assert.equal(d.activeElement, criteriaField);
  assert.equal(criteriaField.value, '');
  assert.equal(timeOnly().value, '16:43');
  type(criteriaField, 'Лимиты и источники');
  assert.equal(button(requiredCriteria), undefined);
  assert.equal(button('Проверить условия').disabled, false);
  type(criteriaField, 'Сроки\nСроки');
  click('Проверьте критерии готовности');
  assert.equal(d.activeElement, criteriaField);
  type(criteriaField, '  ');
  assert.equal(button('Проверить условия').disabled, true);
  click(requiredCriteria);
  assert.equal(d.activeElement, criteriaField);
  type(timeOnly(), '');
  assert.equal(timeOnly().value, '');
  type(timeOnly(), '17:38');
  click('Изменить дату');
  const tomorrow = new Date(Date.now() + 86400000 + (5 * 60 + 45) * 60000).toISOString().slice(0, 10);
  assert.equal(field('Срок (необязательно)').value, tomorrow + 'T17:38');
  click('Закрыть');
  click('Закрыть без сохранения');
  assert.deepEqual(await repository.listMissions(), []);
  assert.equal(offer(), undefined);

  state({ interfaceLanguage: 'en' });
  await send(en);
  await wait(offer, 'English promise');
  type(composer(), 'Keep my other message');
  click(offer());
  const goal = () => field('Goal and constraints');
  const due = () => field('Deadline (optional)');
  const fill = () => [...d.querySelectorAll('button')].find(el => el.textContent.startsWith('Use deadline from goal'));
  await wait(goal, 'English draft');
  assert.equal(goal().value, 'Prepare the outline by tomorrow 5pm');
  click('Add at least one acceptance criterion');
  assert.equal(d.activeElement, field('Acceptance criteria · one per line'));
  assert.equal(button('Review').disabled, true);
  assert.equal(due().value, '');
  assert.match(fill().textContent, /17:00/);
  type(goal(), 'Prepare the paper');
  assert.equal(fill(), undefined);
  type(goal(), 'Prepare the outline by tomorrow 5pm');
  click(fill());
  assert.equal(d.activeElement, due());
  assert.match(due().value, /T17:00$/);
  const day = due().value.slice(0, 10);
  type(field('Acceptance criteria · one per line'), 'Section headings');
  click('Review');
  assert.equal(button('Confirm schedule'), undefined);
  assert.deepEqual(await repository.listMissions(), []);
  assert.equal(requests.filter(r => r.action === 'create').length, 0);
  click('Save draft');
  await wait(() => button('Review and schedule'), 'saved');
  click('Close');
  assert.equal(composer().value, 'Keep my other message');
  await autonomy.assignments.tick();
  await autonomy.assignments.idle();
  const [draft] = await repository.listMissions();
  assert.equal(draft.status, 'draft');
  assert.equal(draft.deadlineAt, day + 'T11:15:00.000Z');
  assert.equal(draft.nextCheckAt, null);
  assert.equal(draft.assignment.activatedAt, null);
  assert.doesNotMatch(JSON.stringify(draft), /I promised|Keep my|stamp|excerpt/);
  const create = requests.filter(r => r.action === 'create');
  assert.equal(create.length, 1);
  assert.equal(create[0].activate, false);
  assert.equal(create[0].excerpt.role, 'user');
  for (const request of requests.filter(r => r.action === 'check_commitment')) {
    assert.deepEqual(Object.keys(request).sort(), ['action', 'area', 'botId', 'messageId']);
  }
  assert.equal(chats, 10);
  assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ kind: 'React production + jsdom, real owner HTTP and async chat with local fake reply',
    chats, scheduled: 0, drafts: create.length, verified: ['opt-in', 'RU/EN', 'negation', 'uncertainty', 'external action',
      'remote opt-out before click', 'hide', 'correction',
      'day only', 'explicit time', 'goal edit', 'preserve composer', 'no scheduling'] }));
} finally {
  unsubscribe();
  flushSync(() => root.unmount());
  store.dispose();
  w.close();
  await runtime.dispose();
  await rm(dataDir, { recursive: true, force: true });
}

#!/usr/bin/env node
// External QA dependencies, just like test/autonomy-chat-ui.mjs.
// node test/initiative-alert-ui.mjs /path/to/qa-deps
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

const dataDir = await mkdtemp(join(tmpdir(), 'dots-alert-ui-'));
const unexpected = [], requests = [];
let now = Date.parse('2026-03-08T10:00:00Z');
const clock = () => new Date(now);
const after = h => new Date(now + h * 3_600_000).toISOString();
w.Date.now = () => now;
const runtime = await createProactiveBotsRuntime({}, { dataDir }, {
  env: {}, clock, dbPath: ':memory:', forensicJsonlPath: null,
  fetchImpl: async () => { unexpected.push('network'); throw new Error('offline'); },
  workerInvoker: async () => { unexpected.push('model'); throw new Error('offline'); },
});
const { repository, features: { autonomy }, http } = runtime;
const botId = 'bot_prime';
const bot = await repository.patchBot(botId, b => ({ ...b, initiative: { ...b.initiative, enabled: true,
  quietHours: { enabled: false } } }));
const other = await repository.saveBot({ id: 'other', name: 'Other', status: 'active' });
const t = key => plugin.LOCALES.ru[key] || key;
const store = new plugin.DotsClientStore({ t, fetchImpl: async (url, opts) => {
  const request = new Request(new URL(url, 'https://dots.invalid/'), opts);
  if (url === '/api/proactive-bots/routing' && request.method === 'GET') return http.handleRouting(request);
  if (url.startsWith('/api/proactive-bots/missions')) return http.handleMissions(request);
  if (url.startsWith('/api/proactive-bots/autonomy')) {
    if (opts.body) requests.push(JSON.parse(opts.body));
    return http.handleFeature('autonomy', request);
  }
  unexpected.push(url);
  throw new Error('unexpected request');
} });
const create = async (title, due) => (await autonomy.handle({ method: 'POST', body: {
  area: 'assignments', botId, action: 'create', title, objective: 'Private objective',
  successCriteria: ['Private target'], startAt: after(1), deadlineAt: after(due), activate: true,
} })).mission;
const task = await create('Private priority', 5);
await create('Other private assignment', 48);
store.setState({ loaded: true, loading: false, compactStudio: true, rightPanelOpen: false, interfaceLanguage: 'ru',
  selectedBotId: botId, bots: [bot, other], botDetailsById: { [botId]: { manifest: bot } },
  missions: await repository.listMissions(), settings: await repository.getSettings() });
const root = createRoot(d.getElementById('app'));
const one = selector => d.querySelector(selector);
const composer = () => one('.dots-composer-input');
const strip = () => one('.dots-assignment-alert');
const marker = () => one('.dots-today-link.dots-alert-link');
const button = label => [...d.querySelectorAll('button')]
  .find(el => !el.closest('[hidden]') && el.textContent.trim() === label);
const click = node => {
  const el = typeof node === 'string' ? button(node) : node;
  assert.ok(el && !el.disabled, 'enabled ' + node);
  flushSync(() => el.click());
};
const wait = async (check, label) => {
  for (let n = 0; n < 180; n++) { await sleep(8); if (check()) return; }
  assert.fail('timeout waiting for ' + label);
};
const view = activeView => flushSync(() => store.setActiveView(activeView));
const state = next => flushSync(() => store.setState(next));
const type = value => {
  const el = composer();
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
  flushSync(() => { set.call(el, value); el.dispatchEvent(new w.Event('input', { bubbles: true })); });
};
const wake = () => w.dispatchEvent(new w.Event('focus'));
try {
  flushSync(() => root.render(React.createElement(plugin.DotsStudioPage, { store, t })));
  // jsdom has no layout. Explicitly emulate a visible studio pane only.
  one('.dots-root').getClientRects = () => [{}];
  await sleep(340);
  assert.equal(strip(), null);
  assert.equal(requests.length, 0);
  flushSync(() => store.openDotsSettings('autonomy'));
  const select = () => one('.dots-initiative select');
  await wait(select, 'assignment profiles');
  assert.equal(select().value, 'off');
  flushSync(() => { select().value = 'balanced'; select().dispatchEvent(new w.Event('change', { bubbles: true })); });
  const control = () => one('.dots-initiative input[type=checkbox]');
  await wait(control, 'alert toggle');
  assert.equal(control().checked, false);
  click(control());
  await wait(() => control().checked, 'alert opt-in');
  view('bot');
  type('Saved draft');
  await sleep(400);
  assert.equal(strip(), null);
  assert.equal(runtime.governor.attentionState.pingLog.length, 0);
  type('');
  composer().focus();
  wake();
  await wait(strip, 'inline warning');
  assert.equal(d.activeElement, composer());
  assert.doesNotMatch(strip().textContent, /Private/i);
  assert.match(strip().textContent, /шести часов/);
  assert.equal(runtime.governor.attentionState.pingLog.length, 1);
  click('Отложить на 2 ч');
  await wait(() => !marker() && !strip(), 'snooze');
  assert.equal(d.activeElement, one('.dots-today-link'));
  now += 2 * 3_600_000;
  wake();
  await wait(strip, 'second alert');
  state({ interfaceLanguage: 'en' });
  assert.match(strip().textContent, /within six hours/);
  click('Open');
  await wait(() => d.activeElement?.id === 'dots-chat-assignment-' + task.id, 'exact dialog focus');
  assert.match(d.activeElement.textContent, /Private priority/);
  click('Close');
  await wait(() => d.activeElement === one('.dots-today-link'), 'return focus');
  state({ selectedBotId: other.id });
  type('A different draft');
  now += 25 * 3_600_000;
  const cross = await create('Unrelated private work', 3);
  state({ missions: await repository.listMissions() });
  await wait(marker, 'other chat marker');
  assert.equal(strip(), null);
  assert.doesNotMatch(d.body.textContent, /Unrelated private|Private priority/);
  assert.equal(composer().value, 'A different draft');
  click(marker());
  await wait(() => d.activeElement?.id === 'dots-assignment-' + cross.id, 'Today focus');
  assert.match(d.activeElement.textContent, /Unrelated private work/);
  view('bot');
  assert.equal(composer().value, 'A different draft');
  // No cost when the host only keeps this pane mounted in the background,
  // or while another activity occupies the owner.
  now += 25 * 3_600_000;
  const hidden = await create('Background task', 2);
  const count = () => requests.filter(r => r.action === 'claim_alert').length;
  one('.dots-root').getClientRects = () => [];
  state({ selectedBotId: botId, missions: await repository.listMissions() });
  await sleep(350);
  assert.equal(count(), 3);
  state({ call: { ...store.state.call, active: true } });
  one('.dots-root').getClientRects = () => [{}];
  wake();
  await sleep(350);
  assert.equal(count(), 3);
  state({ call: { ...store.state.call, active: false } });
  await wait(strip, 'visible again');
  assert.doesNotMatch(strip().textContent, /Snooze/);
  click('Hide');
  await wait(() => !marker() && !strip(), 'hide');
  assert.equal(d.activeElement, one('.dots-today-link'));
  const passive = await autonomy.handle({ method: 'GET', query: new URLSearchParams({ area: 'initiative', view: 'today' }) });
  assert.equal(passive.items.some(item => item.missionId === hidden.id), false);
  assert.deepEqual(unexpected, []);
  assert.equal(count(), 4);
  console.log(JSON.stringify({ kind: 'React production + jsdom, owner HTTP, simulated pane visibility',
    requests: requests.map(r => r.action), verified: ['opt-in', 'compose', 'snooze', 'EN/RU', 'chat focus', 'Today focus',
      'draft', 'hidden pane', 'voice call', 'dismissal'] }));
} finally {
  flushSync(() => root.unmount());
  store.dispose();
  w.close();
  await runtime.dispose();
  await rm(dataDir, { recursive: true, force: true });
}

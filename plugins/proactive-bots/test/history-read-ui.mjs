#!/usr/bin/env node
// Run against the assembled client with the external qa-preview dependencies:
// node test/history-read-ui.mjs /path/to/qa-deps
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Script } from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.argv[2], 'package.json'));
const { JSDOM } = require('jsdom');
const path = process.env.DOTS_QA_PACKAGE ? resolve(process.env.DOTS_QA_PACKAGE, 'client.js') : new URL('../client.js', import.meta.url);
const script = new Script(await readFile(path, 'utf8'), { filename: 'client.js' });
const results = [];

for (const [width, language] of [[320, 'ru'], [390, 'en'], [768, 'ru'], [1440, 'en']]) {
  const tr = (en, ru) => language === 'ru' ? ru : en;
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://dots.invalid/', runScripts: 'outside-only',
    pretendToBeVisual: true });
  const w = dom.window, d = w.document;
  w.structuredClone = structuredClone;
  w.innerWidth = width;
  Object.assign(globalThis, { window: w, document: d, HTMLElement: w.HTMLElement });
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { flushSync } = require('react-dom');
  let plugin;
  w.__ModuleLoader__ = { load: spec => { plugin = spec.factory(name => {
    assert.equal(name, 'react');
    return React;
  }); } };
  const timeouts = new Map(), pending = [], requests = [], unexpected = [];
  const schedule = w.setTimeout.bind(w);
  const cancel = w.clearTimeout.bind(w);
  let now = Date.UTC(2026, 10, 5, 2, 0), jumped;
  w.Date.now = () => now;
  w.setTimeout = (fn, ms, ...args) => {
    const id = schedule(fn, ms, ...args);
    timeouts.set(id, { fn, ms });
    return id;
  };
  w.clearTimeout = id => { timeouts.delete(id); cancel(id); };
  w.Element.prototype.scrollIntoView = function () { if (this.dataset.messageId) jumped = this.dataset.messageId; };
  script.runInContext(dom.getInternalVMContext());
  const t = key => plugin.LOCALES[language][key] || key;
  const bot = { id: 'bot_prime', name: 'Prime', status: 'active', role: 'chief_meta' };
  const other = { id: 'bot_other', name: 'Other', status: 'active' };
  const botId = bot.id;
  const row = (id, role, text, before, extra = {}) => ({ id, botId, role, text,
    createdAt: new Date(now - before).toISOString(), ...extra });
  const meta = patch => ({ metadata: { historyRead: { v: 1, excerpts: 4, recent: 3, clipped: true, unavailable: false, ...patch } } });
  const first = row('question', 'user', 'Picnic?', 1000, meta());
  const answer = row('answer', 'assistant', 'A picnic', 0, meta());
  const messages = [row('old', 'assistant', 'Expired', 20 * 60_000, meta()),
    row('ending', 'assistant', 'Ends soon', 20 * 60_000 - 5555, meta()),
    row('empty', 'assistant', 'No results', 120000, meta({ excerpts: 0, recent: 0, clipped: false })),
    row('unavailable', 'assistant', 'Unavailable', 3000, meta({ excerpts: 0, unavailable: true })),
    row('ordinary', 'assistant', 'Ordinary reply', 2000), first, answer];
  const store = new plugin.DotsClientStore({ t, fetchImpl: async (url, opts) => {
    if (url !== '/api/proactive-bots/autonomy' || opts.method !== 'POST') {
      unexpected.push(url);
      throw new Error('test blocks other endpoints');
    }
    const input = JSON.parse(opts.body);
    requests.push(input);
    const gate = Promise.withResolvers();
    pending.push(gate);
    return gate.promise;
  } });
  const active = { loaded: true, loading: false, compactStudio: width < 740, rightPanelOpen: false, interfaceLanguage: language,
    settings: { defaultTimezone: 'Europe/Moscow' },
    selectedBotId: bot.id, bots: [bot, other], botDetailsById: { [bot.id]: { manifest: bot }, [other.id]: { manifest: other } },
    chatMessagesByBot: { [bot.id]: messages, [other.id]: [{ ...answer, botId: other.id }] } };
  store.setState(active);
  const root = createRoot(d.getElementById('app'));
  const one = selector => d.querySelector(selector);
  const find = id => one('[data-message-id="' + id + '"] .dots-history-toggle');
  const panel = () => one('.dots-history-panel');
  const click = node => { assert.ok(node && !node.disabled); flushSync(() => node.click()); };
  const tick = ms => {
    const entry = [...timeouts.entries()].find(([, v]) => v.ms === ms);
    assert.ok(entry, 'scheduled ' + ms);
    w.clearTimeout(entry[0]);
    flushSync(entry[1].fn);
  };
  const wait = async condition => {
    for (let i = 0; i < 80; i++) { await sleep(8); if (condition()) return; }
    assert.fail('timed out waiting for the panel');
  };
  const literal = 'TEST-EXCERPT **text** <img src=x> [go](https://dots.invalid/next)';
  const resolveLast = patch => pending.at(-1).resolve(Response.json({ ok: true, expired: false, omitted: 1, excerpts: [
    { kind: 'chat', date: '2026-11-04T22:30Z', user: literal, assistant: 'Bot line', messageId: first.id },
    { kind: 'fact', date: '2026-11-02', text: 'Plan', messageId: 'not-visible' },
    { kind: 'note', date: null, text: 'Packing list' },
  ], ...patch }));
  const clean = () => {
    assert.ok(!panel());
    assert.doesNotMatch(d.body.textContent, /TEST-EXCERPT|TEST-ERROR/);
    assert.doesNotMatch(JSON.stringify([store.state, w.localStorage, w.sessionStorage, requests]), /TEST-EXCERPT|TEST-ERROR/);
  };
  try {
    flushSync(() => root.render(React.createElement(plugin.DotsStudioPage, { store, t })));
    assert.equal(find('ordinary'), null);
    assert.equal(find('question'), null);
    assert.match(find('answer').textContent, language === 'ru' ? /Что видел бот · 4 выдержки/ : /What the bot saw · 4 excerpts/);
    assert.equal(requests.length, 0);
    for (const [id, label] of [['old', '20'], ['empty', tr('no excerpts', 'не нашёл')], ['unavailable', tr('could not be read', 'не удалось прочитать')]]) {
      click(find(id));
      assert.ok(panel().textContent.includes(label));
    }
    assert.equal(requests.length, 0);
    click(find('answer'));
    assert.equal(d.querySelectorAll('.dots-history-panel').length, 1);
    assert.equal(find('answer').getAttribute('aria-controls'), panel().id);
    assert.deepEqual(requests, [{ area: 'history', botId, messageId: answer.id }]);
    flushSync(() => store.setState({ runningBotIds: {} }));
    assert.equal(pending.length, 1);
    resolveLast();
    await wait(() => panel()?.querySelector('li'));
    assert.ok(panel().textContent.includes(literal));
    assert.equal(panel().querySelectorAll('li').length, 3);
    assert.equal(panel().querySelectorAll('time').length, 2);
    assert.match(panel().querySelector('time').textContent, /01:30/);
    assert.doesNotMatch(panel().querySelectorAll('time')[1].textContent, /\d:\d/);
    assert.equal(panel().querySelectorAll('.dots-history-head button').length, 1);
    assert.equal(panel().querySelector('img, a, input, textarea, .dots-md, [data-reply-text-body]'), null);
    assert.equal(panel().closest('[data-reply-text-body]'), null);
    assert.equal(panel().dispatchEvent(new w.Event('copy', { cancelable: true, bubbles: true })), false);
    for (const label of [tr('You', 'Вы'), tr('Bot', 'Бот'), tr('Recent messages · 3', 'Недавние реплики · 3'),
      tr('rechecked · 1', 'сверить · 1'), tr('shortened', 'сокращена'), tr('Undated', 'Без даты')]) {
      assert.ok(panel().textContent.includes(label), label);
    }
    click(panel().querySelector('button'));
    assert.equal(jumped, first.id);
    assert.equal(d.activeElement.dataset.messageId, first.id);
    assert.equal(one('.dots-composer-input').value, '');
    assert.equal(store.state.replyTargetByBot[botId], undefined);
    clean();

    click(find('answer'));
    click(find('answer'));
    resolveLast();
    await sleep(18);
    clean();
    click(find('answer'));
    pending.at(-1).reject(new Error('TEST-ERROR'));
    await wait(() => panel()?.querySelector('button'));
    assert.doesNotMatch(panel().textContent, /TEST-ERROR/);
    click(panel().querySelector('button'));
    assert.equal(d.activeElement, find('answer'));
    resolveLast({ expired: true });
    await wait(() => panel()?.textContent.includes('20'));
    assert.doesNotMatch(panel().textContent, /TEST-EXCERPT/);
    panel().focus();
    flushSync(() => panel().dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    assert.equal(d.activeElement, find('answer'));
    clean();

    click(find('answer'));
    tick(12000);
    resolveLast();
    await sleep(15);
    assert.equal(panel().querySelector('button').textContent, tr('Retry', 'Повторить'));
    assert.doesNotMatch(panel().textContent, /TEST-EXCERPT/);
    click(panel().querySelector('button'));
    resolveLast();
    await wait(() => panel()?.querySelector('li'));
    tick(120000);
    clean();

    click(find('ending'));
    resolveLast();
    await wait(() => panel()?.querySelector('li'));
    now += 5556;
    tick(5555);
    clean();
    click(find('ending'));
    assert.ok(panel().textContent.includes('20'));
    click(find('answer'));
    flushSync(() => w.dispatchEvent(new w.Event('pagehide')));
    resolveLast();
    await sleep(15);
    clean();

    click(find('answer'));
    flushSync(() => { store.setState({ selectedBotId: other.id }); store.setState({ selectedBotId: bot.id }); });
    resolveLast();
    await sleep(15);
    clean();
    click(find('answer'));
    flushSync(() => store.setActiveView('today'));
    resolveLast();
    flushSync(() => store.setActiveView('bot'));
    await sleep(15);
    clean();
    click(find('answer'));
    flushSync(() => store.applyFrame({ type: 'onboarding.reset', payload: {} }));
    resolveLast();
    flushSync(() => store.setState(active));
    await sleep(15);
    clean();
    assert.equal(requests.length, 11);
    assert.deepEqual(unexpected, []);
    results.push({ width, language, clicksWithRequest: requests.length, navigation: true, expiry: true, isolated: true });
  } finally { flushSync(() => root.unmount()); store.dispose(); w.close(); }
}
console.log(JSON.stringify({ kind: 'Production React + jsdom, no layout', results }));

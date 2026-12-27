#!/usr/bin/env node
// Run the assembled client against adversarial responses and late events:
// node test/selection-ui.mjs /path/to/qa-deps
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
  let now = Date.UTC(2026, 10, 5, 2, 0);
  const timers = new Map(), pending = [], requests = [], unexpected = [], logged = [];
  w.Date.now = () => now;
  const schedule = w.setTimeout.bind(w), cancel = w.clearTimeout.bind(w);
  w.setTimeout = (fn, ms, ...args) => {
    const id = schedule(fn, ms, ...args);
    timers.set(id, { fn, ms });
    return id;
  };
  w.clearTimeout = id => { timers.delete(id); cancel(id); };
  for (const level of ['debug', 'log', 'info', 'warn', 'error']) w.console[level] = (...args) => logged.push(args);
  script.runInContext(dom.getInternalVMContext());
  const t = key => plugin.LOCALES[language][key] || key;
  const botId = 'bot_prime', otherId = 'bot_other';
  const bots = [{ id: botId, name: 'Prime', status: 'active', role: 'chief_meta' },
    { id: otherId, name: 'Other', status: 'active' }];
  const active = { loaded: true, loading: false, compactStudio: width < 740, rightPanelOpen: false, interfaceLanguage: language,
    settings: { defaultTimezone: 'Europe/Moscow' }, selectedBotId: botId, bots,
    botDetailsById: Object.fromEntries(bots.map(b => [b.id, { manifest: b }])) };
  const store = new plugin.DotsClientStore({ t, fetchImpl: async (url, opts) => {
    if (url !== '/api/proactive-bots/autonomy' || opts.method !== 'POST') {
      unexpected.push(url);
      throw new Error('test blocks other endpoints');
    }
    requests.push(JSON.parse(opts.body));
    const gate = Promise.withResolvers();
    pending.push({ ...gate, signal: opts.signal });
    return gate.promise;
  } });
  store.setState(active);
  const root = createRoot(d.getElementById('app'));
  const one = selector => d.querySelector(selector);
  const all = selector => [...d.querySelectorAll(selector)];
  const composer = () => one('.dots-composer-input');
  const menu = () => one('.dots-chat-topbar-right .dots-popover-anchor > button');
  const panel = () => one('.dots-excerpts');
  const row = () => all('.dots-excerpts input[type=checkbox]');
  const ask = () => one('.dots-excerpts .dots-btn-primary');
  const question = () => one('.dots-excerpts textarea');
  const filter = () => one('.dots-excerpts input[type=search]');
  const refresh = () => one('.dots-excerpts-empty button');
  const checked = () => row().filter(el => el.checked).length;
  const aggregate = () => one('.dots-excerpts-tools button');
  const set = patch => flushSync(() => store.setState(patch));
  const click = node => { assert.ok(node && !node.disabled, 'enabled control'); flushSync(() => node.click()); };
  const key = (node, key) => flushSync(() => node.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key })));
  const type = (node, text) => flushSync(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, text);
    node.dispatchEvent(new w.Event('input', { bubbles: true }));
  });
  const wait = async (label, condition) => {
    for (let i = 0; i < 80; i++) { await sleep(8); if (condition()) return; }
    assert.fail('timed out waiting for ' + label);
  };
  const tick = ms => {
    const entry = [...timers.entries()].find(([, v]) => v.ms === ms);
    assert.ok(entry, 'scheduled ' + ms);
    w.clearTimeout(entry[0]);
    flushSync(entry[1].fn);
  };
  const literal = 'TEST-EXCERPT **text** <img src=x> [go](https://dots.invalid/next) ' + 'x'.repeat(520);
  const stamp = ms => new Date(now + ms).toISOString();
  const items = Array.from({ length: 20 }, (_, i) => ({
    id: 'TEST-ID' + i, date: stamp(-60_000 * i), bytes: i ? 400 : 1400,
    text: i ? 'TEST-EXCERPT ' + i : literal, shortened: !i,
  }));
  const resolveLast = patch => pending.at(-1).resolve(Response.json({ ok: true, ...patch }));
  const resolveList = (patch = {}) => resolveLast({ items, ticket: 'TEST-TICKET', expiresAt: stamp(600_000), limitBytes: 9000, ...patch });
  const clean = () => {
    assert.ok(!panel());
    assert.doesNotMatch(d.body.textContent, /TEST-EXCERPT|TEST-ERROR|TEST-ID|TEST-TICKET/);
    assert.doesNotMatch(JSON.stringify([store.state, w.localStorage, w.sessionStorage, logged]), /TEST-EXCERPT|TEST-ERROR|TEST-ID|TEST-TICKET/);
    assert.doesNotMatch(JSON.stringify(requests), /TEST-EXCERPT|TEST-ERROR/);
  };
  const open = async slash => {
    const n = pending.length;
    if (slash) { type(composer(), slash); key(composer(), 'Enter'); }
    else {
      click(menu());
      click(all('.dots-menu-item').find(el => el.textContent === tr('Ask about messages', 'Спросить по сообщениям')));
    }
    await wait('one list request', () => pending.length > n);
    assert.equal(pending.length, n + 1);
    assert.deepEqual(requests.at(-1), { area: 'selection', action: 'list', botId });
    assert.equal(panel().getAttribute('role'), 'dialog');
    assert.ok(d.activeElement === panel());
    assert.ok(ask().disabled);
  };
  const ready = async (patch = {}) => {
    resolveList(patch);
    await wait('rows', () => row().length > 0);
    assert.equal(checked(), 0);
    assert.ok(ask().disabled);
  };
  const selection = tr('/excerpts', '/выдержки');
  const accept = async () => {
    resolveLast({ accepted: true, runId: 'run' });
    await wait('closed', () => !panel());
    clean();
  };
  try {
    flushSync(() => root.render(React.createElement(plugin.DotsStudioPage, { store, t })));
    type(composer(), '/');
    key(composer(), 'ArrowUp');
    key(d.activeElement, 'ArrowLeft');
    assert.ok(d.activeElement.textContent.startsWith(selection));
    assert.equal(requests.length, 0);
    click(d.activeElement);
    await wait('list', () => pending.length === 1);
    key(d.activeElement, 'Escape');
    assert.ok(pending.at(-1).signal.aborted);
    resolveList();
    await sleep(15);
    assert.equal(composer().value, '');
    assert.ok(d.activeElement === composer());
    clean();

    const attachment = { id: 'attachment', botId, name: 'Draft.txt' };
    const reply = { messageId: 'q', role: 'user', quote: 'Quoted text', isSelection: true };
    const draft = 'A draft which must survive';
    set({ draftByBot: { [botId]: { attachments: [attachment] } }, replyTargetByBot: { [botId]: reply } });
    type(composer(), draft);
    await open();
    await ready();
    assert.equal(row().length, 20);
    assert.ok(panel().textContent.includes(tr('cloud', 'облачной')));
    assert.ok(panel().textContent.includes(tr('other messages or tools', 'других сообщений и инструментов')));
    assert.ok(panel().textContent.includes(tr('stay in this chat', 'останутся в этом чате')));
    assert.ok(!panel().querySelector('img,a,.dots-md'));
    assert.equal(panel().querySelector('time').textContent.includes('05:00'), true);
    assert.ok(!panel().textContent.includes(literal));
    click(one('.dots-excerpts-list li button'));
    assert.ok(panel().textContent.includes(literal));
    assert.ok(!panel().querySelector('img,a,.dots-md'));
    key(filter(), 'ArrowDown');
    assert.ok(d.activeElement === row()[0]);
    key(d.activeElement, 'End');
    assert.ok(d.activeElement === row().at(-1));
    click(row()[0]);
    type(filter(), '19');
    assert.equal(row().length, 2);
    assert.equal(checked(), 1);
    click(aggregate());
    assert.equal(checked(), 2);
    type(filter(), '');
    assert.ok(row()[0].checked && row()[19].checked);
    click(aggregate());
    assert.equal(checked(), 20);
    assert.ok(panel().textContent.includes(tr('Limit reached', 'Лимит исчерпан')));
    assert.ok(!panel().textContent.includes('9000'));
    assert.ok(ask().disabled);
    click(one('.dots-excerpts-actions button'));
    assert.equal(checked(), 0);
    type(question(), '  ');
    click(row()[1]);
    assert.ok(ask().disabled);
    type(question(), 'a'.repeat(1801));
    assert.ok(ask().disabled);
    type(question(), 'a'.repeat(1800));
    assert.ok(!ask().disabled);
    type(question(), 'My question');
    key(question(), 'Enter');
    assert.equal(requests.length, 2);
    set({ runningBotIds: { [botId]: true } });
    assert.ok(ask().disabled);
    set({ runningBotIds: {} });
    click(row()[0]);
    const submit = ask();
    flushSync(() => { submit.click(); submit.click(); });
    assert.equal(pending.length, 3);
    assert.deepEqual(requests.at(-1), { area: 'selection', action: 'ask', botId, ticket: 'TEST-TICKET',
      ids: ['TEST-ID0', 'TEST-ID1'], question: 'My question' });
    await accept();
    assert.ok(d.activeElement === menu());
    assert.equal(composer().value, draft);
    assert.deepEqual(store.state.draftByBot[botId].attachments, [attachment]);
    assert.deepEqual(store.state.replyTargetByBot[botId], reply);

    await open(selection + ' Check the old note');
    await ready({ more: 1 });
    type(question(), 'Only what I marked');
    click(row()[1]);
    type(filter(), 'earlier');
    assert.equal(row().length, 1);
    assert.ok(panel().textContent.includes(tr('No matches', 'Совпадений нет')));
    const expand = one('.dots-excerpts-older');
    const beforeExpand = requests.length;
    flushSync(() => { expand.click(); expand.click(); });
    assert.equal(requests.length, beforeExpand + 1);
    assert.deepEqual(requests.at(-1), { area: 'selection', action: 'expand', botId, ticket: 'TEST-TICKET' });
    resolveList({ expanded: true, ticket: 'TEST-TICKET-2',
      items: [...items, { ...items[1], text: 'TEST-EXCERPT\n\n\n\n\n' + 'x'.repeat(210) + ' İzmir ёж EARLIER <img src=x>', id: 'TEST-ID20' }] });
    await wait('expanded list', () => row().length === 2);
    assert.equal(checked(), 1);
    assert.equal(filter().value, 'earlier');
    assert.ok(panel().textContent.includes(tr('Matches · 1', 'Найдено · 1')));
    assert.ok(panel().textContent.includes(tr('Selected 1 of 20 · Loaded 21', 'Выбрано 1 из 20 · Загружено 21')));
    assert.ok(row()[0].closest('label').textContent.includes(tr('Outside search', 'Вне поиска')));
    assert.ok(!row()[1].closest('label').textContent.includes(tr('Outside search', 'Вне поиска')));
    assert.equal(one('.dots-excerpts-list mark').textContent, 'EARLIER');
    assert.ok(!panel().querySelector('img,a,.dots-md'));
    assert.ok(!row()[1].closest('label').querySelector('bdi').textContent.includes('TEST-EXCERPT'));
    type(filter(), 'еж earlier');
    assert.deepEqual(all('.dots-excerpts-list mark').map(el => el.textContent), ['ёж', 'EARLIER']);
    type(filter(), 'earlier');
    assert.ok(panel().textContent.includes(tr('Selected outside the filter · 1', 'Выбрано вне фильтра · 1')));
    assert.equal(d.activeElement, filter());
    assert.equal(one('.dots-excerpts-older'), null);
    assert.equal(question().value, 'Only what I marked');
    click(row()[1]);
    assert.ok(panel().textContent.includes(tr('Selected 2 of 20 · Loaded 21', 'Выбрано 2 из 20 · Загружено 21')));
    click(ask());
    assert.deepEqual(requests.at(-1), { area: 'selection', action: 'ask', botId, ticket: 'TEST-TICKET-2',
      ids: ['TEST-ID1', 'TEST-ID20'], question: 'Only what I marked' });
    await accept();

    await open(selection + ' Today?');
    assert.equal(question().value, 'Today?');
    resolveList({ items: [] });
    await wait('empty', refresh);
    type(question(), 'My edited question');
    click(refresh());
    pending.at(-1).reject(new Error('TEST-ERROR'));
    await wait('load error', refresh);
    assert.ok(!panel().textContent.includes('TEST-ERROR'));
    click(refresh());
    await ready({ limitBytes: 1500 });
    assert.ok(aggregate().textContent.includes('1'));
    click(aggregate());
    assert.equal(checked(), 1);
    assert.equal(row().filter(el => el.disabled).length, 19);
    now += 600_001;
    tick(600_000);
    assert.equal(row().length, 0);
    assert.equal(question().value, 'My edited question');
    click(refresh());
    await ready();
    click(row()[0]);
    now += 600_001;
    const before = pending.length;
    click(ask());
    assert.equal(pending.length, before, 'stale ticket cannot be submitted');
    click(refresh());
    await ready();
    click(row()[2]);
    click(ask());
    resolveLast({ ok: false, error: 'TEST-ERROR' });
    await wait('ask error', refresh);
    assert.ok(!panel().textContent.includes('TEST-ERROR'));
    assert.equal(question().value, 'My edited question');
    assert.equal(row().length, 0);
    click(refresh());
    await ready();
    click(row()[3]);
    click(ask());
    await accept();
    assert.equal(composer().value, '');
    assert.ok(d.activeElement === composer());
    assert.deepEqual(store.state.replyTargetByBot[botId], reply);

    await open(tr('/выдержки', '/excerpts') + ' New question');
    tick(12_000);
    resolveList();
    await sleep(12);
    assert.equal(row().length, 0);
    click(refresh());
    await ready();
    click(row()[2]);
    click(ask());
    tick(30_000);
    resolveLast({ accepted: true, runId: 'late' });
    await sleep(12);
    assert.equal(question().value, 'New question');
    assert.ok(refresh());
    click(one('.dots-excerpts-head button'));
    clean();

    for (const leave of [
      () => { store.setState({ selectedBotId: otherId }); store.setState({ selectedBotId: botId }); },
      () => { store.setState({ pausedBots: [botId] }); store.setState({ pausedBots: [] }); },
      () => w.dispatchEvent(new w.Event('pagehide')),
      () => { store.applyFrame({ type: 'onboarding.reset', payload: {} }); store.setState(active); },
    ]) {
      await open();
      flushSync(leave);
      assert.ok(pending.at(-1).signal.aborted);
      resolveList();
      await sleep(12);
      clean();
    }
    await open();
    await ready();
    click(row()[3]);
    type(question(), 'Later');
    click(ask());
    set({ selectedBotId: otherId });
    type(composer(), 'Different chat');
    resolveLast({ accepted: true, runId: 'old' });
    await sleep(15);
    assert.equal(composer().value, 'Different chat');
    clean();
    set({ selectedBotId: botId });

    const metadata = { source: 'selection', historyRead: { v: 1, selection: true, excerpts: 20,
      recent: 0, clipped: true, unavailable: false }, surface: { summaryOnly: true },
      replyTo: { messageId: 'old', quote: 'PRIVATE', role: 'user' } };
    for (const role of ['user', 'assistant']) {
      const text = '<img src=x> [go](https://dots.invalid/next) **' + role + '**';
      const msg = { id: 'm_' + role, role, botId, text, createdAt: stamp(0), metadata };
      flushSync(() => store.applyFrame({ type: 'chat.message', payload: msg }));
      const el = one('[data-message-id="' + msg.id + '"]');
      assert.equal(el.querySelector('.dots-msg-content').textContent, text);
      assert.ok(!el.querySelector('img,a,.dots-md,.dots-msg-reply-quote,.dots-msg-actions,[data-reply-text-body]'));
      const target = { messageId: msg.id, role, quote: 'PRIVATE' };
      store.setReplyTarget(botId, target);
      assert.notEqual(store.state.replyTargetByBot[botId]?.messageId, msg.id);
      assert.equal(store.pinMessage(botId, msg.id), false);
      await assert.rejects(store.triggerBot(botId, { promptOverride: 'No', replyTo: target }));
    }
    assert.equal(all('.dots-history-toggle').length, 1);
    click(one('.dots-history-toggle'));
    assert.deepEqual(requests.at(-1), { area: 'history', botId, messageId: 'm_assistant' });
    resolveLast({ expired: false, omitted: 19, excerpts: [{ kind: 'chat', user: 'TEST-EXCERPT',
      assistant: 'PRIVATE', date: stamp(-60_000) }] });
    await wait('history disclosure', () => one('.dots-history-panel li'));
    assert.ok(one('.dots-history-panel').textContent.includes(tr('Your selection', 'Вы выбрали')));
    assert.doesNotMatch(one('.dots-history-panel').textContent, /PRIVATE/);
    click(one('.dots-history-toggle'));
    clean();
    assert.deepEqual(unexpected, []);
    results.push({ width, language, asks: requests.filter(r => r.action === 'ask').length, lateResponses: true, draft: true });
  } finally { flushSync(() => root.unmount()); store.dispose(); w.close(); }
}
console.log(JSON.stringify({ kind: 'Production React + jsdom, no layout', results }));

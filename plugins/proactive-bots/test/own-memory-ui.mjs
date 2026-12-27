// node test/own-memory-ui.mjs /path/to/qa-deps
// The assembled client, owner HTTP handlers and in-memory SQLite. No listener or external requests.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Script } from 'node:vm';
import { fixture } from './fixtures/history-host.mjs';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.argv[2], 'package.json'));
const { JSDOM } = require('jsdom');
const script = new Script(await readFile(new URL('../client.js', import.meta.url), 'utf8'));
for (const [language, width] of [['ru', 320], ['en', 1440]]) {
  const tr = (en, ru) => language === 'ru' ? ru : en;
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://dots.invalid/', runScripts: 'outside-only',
    pretendToBeVisual: true });
  const w = dom.window, d = w.document;
  w.structuredClone = structuredClone;
  w.AbortController = AbortController;
  w.Element.prototype.scrollIntoView = () => {};
  w.innerWidth = width;
  Object.assign(globalThis, { window: w, document: d, HTMLElement: w.HTMLElement });
  const React = require('react');
  const root = require('react-dom/client').createRoot(d.getElementById('app'));
  const { flushSync } = require('react-dom');
  let plugin;
  w.__ModuleLoader__ = { load: spec => { plugin = spec.factory(name => {
    assert.equal(name, 'react');
    return React;
  }); } };
  script.runInContext(dom.getInternalVMContext());
  const { runtime, calls, time, bot: prime } = await fixture({ after() {} });
  const routes = new Map();
  const stop = runtime.http.register({ connection: { fetch: { register(route) {
    routes.set(route.path, route.fetch);
    return () => routes.delete(route.path);
  } } } });
  const t = key => plugin.LOCALES[language][key] || key;
  const outcomes = [];
  let posts = 0;
  const store = new plugin.DotsClientStore({ t, fetchImpl: async (path, opts) => {
    const request = new Request(new URL(path, w.location.href), opts);
    if (request.method === 'POST') posts++;
    const url = new URL(request.url);
    const result = await routes.get(url.pathname)(request);
    if (opts.method === 'POST' || !result.ok) outcomes.push([url.pathname, JSON.parse(opts.body || '{}').action, result.status]);
    return result;
  } });
  const one = selector => d.querySelector(selector);
  const button = text => [...d.querySelectorAll('button:enabled')].find(el => el.textContent.trim() === text);
  const wait = async (label, check) => {
    for (let i = 0; i < 150; i++) {
      const el = check();
      if (el) return el;
      await sleep(12);
    }
    assert.fail(language + ' timed out waiting for ' + label + ' ' + JSON.stringify([outcomes, store.state.toast?.message,
      Object.values(store.state.memory.botRecordsByBotId).map(rows => rows.map(r => [r.layer, r.pinned]))]));
  };
  const click = async text => {
    const btn = await wait(text, () => button(text));
    flushSync(() => btn.click());
  };
  const type = (node, text) => flushSync(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, text);
    node.dispatchEvent(new w.Event('input', { bubbles: true }));
  });
  try {
    const data = await store.api(plugin.API.TEMPLATES, { method: 'POST', body: {
      templateId: 'learning-guide', overrides: { status: 'active', language },
    } });
    const bot = data.manifest, botId = bot.id;
    const text = tr('Our workshop is on Wednesday afternoon.', 'Наша встреча по геометрии пройдёт в среду вечером.');
    await runtime.primeHandlers.bot_trigger_now({ botId, promptOverride: text }, { _callerContext: { kind: 'http_owner' } });
    const before = calls.length;
    w.Date.now = () => Date.parse(time.value);
    store.setState({ loaded: true, loading: false, interfaceLanguage: language, compactStudio: width < 740,
      selectedBotId: botId, bots: [bot, prime], botDetailsById: { [botId]: data }, rightPanelOpen: false });
    flushSync(() => root.render(React.createElement(plugin.DotsStudioPage, { store, t })));
    flushSync(() => one('.dots-chat-topbar-right .dots-popover-anchor > button').click());
    await click(tr('Ask about messages', 'Спросить по сообщениям'));
    const open = tr('Review access in profile', 'Настроить доступ в профиле');
    await wait(open, () => button(open));
    type(one('.dots-excerpts textarea'), 'Question draft');
    const back = tr('Back to messages', 'К выбору сообщений');
    await click(open);
    await wait('return path', () => button(back));
    await click(t('botMem.addNote'));
    const note = one('.dots-visual-card textarea');
    type(note, 'Example note');
    await click(tr('Save without access', 'Сохранить без доступа'));
    const noteCard = () => [...d.querySelectorAll('.dots-visual-card')].find(el => el.textContent.includes('Example note'));
    const pin = await wait('saved note', () => noteCard()?.querySelector('button[title="' + t('botMem.pin') + '"]'));
    assert.equal(noteCard().textContent.split('Example note').length, 2, 'The same manual note is displayed once');
    if (language === 'ru') {
      const digest = await wait('localized digest', () => [...d.querySelectorAll('.dots-visual-card')]
        .find(el => el.textContent.includes('Сводка беседы')));
      assert.doesNotMatch(digest.textContent, /Active Context Digest|User asked/);
      assert.match(digest.textContent, /Встреча|встреча/);
    }
    pin.click();
    await wait('pin', () => noteCard()?.querySelector('button[title="' + t('botMem.unpin') + '"]'));
    const review = tr('Review access', 'Настроить доступ');
    const allow = tr('Allow until revoked', 'Разрешить до отзыва');
    await click(review);
    await wait('notice', () => button(allow));
    assert.match(one('.dots-profile-stack').textContent, tr(/cloud model/, /облачную модель/));
    assert.equal((await runtime.repository.getBot(botId)).ownMemoryGrant, null);
    await click(tr('Cancel', 'Отмена'));
    assert.equal((await runtime.repository.getBot(botId)).ownMemoryGrant, null);
    await click(review);
    await click(allow);
    const item = await wait('original message', () => one('.dots-excerpts-list bdi'));
    assert.equal(item.textContent, text);
    assert.equal(one('.dots-excerpts textarea').value, 'Question draft');
    await click(back);
    await wait('picker without profile', () => !one('.dots-rpanel'));
    assert.equal(one('.dots-excerpts textarea').value, 'Question draft');
    assert.ok(one('.dots-excerpts').contains(d.activeElement), 'Keyboard focus returns to the picker');
    flushSync(() => store.openBotProfile(botId, 'memory'));
    const help = () => [...d.querySelectorAll('.dots-profile-stack details')].find(el =>
      el.querySelector('summary')?.textContent.includes(tr('Topic reminders', 'Напоминания по теме')));
    const limited = tr(/Access to notes alone/, /Одного доступа к заметкам/);
    assert.match(help().textContent, limited, 'Permission for notes does not grant access to chat facts');
    await click(tr('Revoke access', 'Отозвать доступ'));
    await wait('restricted again', () => button(open));
    assert.ok(!one('.dots-excerpts-list'));
    assert.equal((await runtime.repository.getBot(botId)).ownMemoryGrant, null);
    assert.equal(calls.length, before);
    console.log(language, width, 'saved, pinned, declined, approved, previewed, revoked');

    flushSync(() => { store.setRightPanelOpen(false); store.selectBot(prime.id); });
    const composer = await wait('chat draft', () => one('.dots-composer-input'));
    type(composer, 'Keep this draft');
    flushSync(() => store.openBotProfile(prime.id, 'memory'));
    const panel = await wait('memory examples', help);
    const summary = panel.querySelector('summary');
    assert.match(summary.textContent, tr(/Facts in chat/, /Факты в чате/));
    assert.equal(panel.open, false);
    const prior = posts;
    summary.focus();
    summary.click();
    assert.ok(panel.open && d.activeElement === summary);
    assert.doesNotMatch(panel.textContent, limited);
    assert.match(panel.textContent, tr(/30 days/, /30 дней/));
    assert.match(panel.textContent, tr(/Correction:/, /Поправка/));
    const examples = [...panel.querySelectorAll('blockquote')];
    assert.equal(examples.length, 2);
    for (const example of examples) example.click();
    summary.click();
    await sleep(0);
    assert.equal(panel.open, false);
    assert.equal(one('.dots-composer-input').value, 'Keep this draft');
    assert.equal(posts, prior, 'No writes while reading the examples');

    // Send the displayed text explicitly through the offline host, including the suggested correction.
    const [reminder, fact] = examples.map(el => el.textContent);
    const correction = fact.replace(tr('Remember that', 'Запомни'), tr('Correction:', 'Поправка'))
      .replace(tr('Silver', 'утренний'), tr('Gold', 'вечерний'));
    for (const promptOverride of [reminder, fact, correction]) {
      time.value = new Date(Date.parse(time.value) + 1000).toISOString();
      const { chatMessage } = await store.triggerBot(prime.id, { promptOverride });
      assert.equal(chatMessage.metadata.localOnly, true);
      assert.match(chatMessage.text, promptOverride === reminder ? tr(/30 days/, /30 дней/) : tr(/Saved and verified/, /Сохранил и проверил/));
    }
    assert.equal(calls.length, before, 'All examples work without a model');
    console.log(language, width, 'memory examples, draft preserved, local reminder, save and correction');
  } finally {
    root.unmount();
    store.dispose();
    stop();
    await runtime.dispose();
    w.close();
  }
}

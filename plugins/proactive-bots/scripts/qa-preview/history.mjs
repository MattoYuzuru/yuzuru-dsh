#!/usr/bin/env node
// Measure React commit cost in a synthetic conversation. Same deps as smoke.mjs.
// node scripts/qa-preview/history.mjs /path/to/qa-deps
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Script } from 'node:vm';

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
const base = process.env.DOTS_QA_PACKAGE ? pathToFileURL(resolve(process.env.DOTS_QA_PACKAGE) + '/') : new URL('../../', import.meta.url);
new Script(readFileSync(new URL('client.js', base), 'utf8'), { filename: 'client.js' }).runInContext(dom.getInternalVMContext());
const t = key => plugin.LOCALES.ru[key] || key;
const bot = { id: 'bot_prime', name: 'Prime', status: 'active', role: 'chief_meta' };
const find = selector => d.querySelector(selector);
const stamp = Date.UTC(2026, 8, 24, 21, 31);
const message = i => ({ id: 'sample_' + i, role: i % 2 ? 'assistant' : 'user', botId: bot.id,
  createdAt: new Date(stamp + i * 120000).toISOString(),
  text: i % 6 === 1 ? '## Сравнение ' + i + '\n\n| План | Цена | Условие |\n|---|---:|---|\n' +
    Array.from({ length: 6 }, (_, index) => '| Вариант ' + index + ' | ' + (index + 1) * 10 + ' | **При оплате за год** |').join('\n')
    : i % 2 ? '**Раздел ' + i + '**\n\nСинтетический текст для проверки скорости интерфейса.\n\n- Пример\n- Сравнение\n- Объяснение'
    : 'Опиши пример ' + i + ' и дай краткий разбор.',
});
const ms = fn => {
  const start = performance.now();
  flushSync(fn);
  return +(performance.now() - start).toFixed(2);
};
const samples = fn => {
  for (let i = 0; i < 3; i++) ms(() => fn(i));
  const timings = Array.from({ length: 20 }, (_, i) => ms(() => fn(i + 3))).sort((a, b) => a - b);
  return { median: timings[9], p95: timings[18] };
};
const results = [];
// 120 is the initial fetch, 200 is the store's live cap. 600 is a stress
// case for the initial render and typing only. Appending trims it to 200.
for (const size of [10, 120, 200, 600]) {
  const store = new plugin.DotsClientStore({ t, fetchImpl: null });
  const messages = Array.from({ length: size }, (_, i) => message(i));
  store.setState({ loaded: true, loading: false, interfaceLanguage: 'ru', bots: [bot], selectedBotId: bot.id,
    botDetailsById: { [bot.id]: { manifest: bot } }, chatMessagesByBot: { [bot.id]: messages } });
  const root = createRoot(find('#app'));
  try {
    const mount = ms(() => root.render(React.createElement(plugin.DotsStudioPage, { store, t })));
    const lastId = 'sample_' + (size - 1);
    const original = find('[data-message-id="' + lastId + '"]');
    assert.ok(original);
    const input = find('.dots-composer-input');
    const set = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set;
    const type = value => {
      set.call(input, value);
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
    };
    const inputMs = samples(i => type('Вопрос ' + i));
    assert.equal(input.value, 'Вопрос 22');
    assert.equal(find('.dots-send-dsh').disabled, false);
    const startedAtMs = Date.now() - 15000;
    const activityMs = samples(i => store.applyFrame({ type: 'bot.activity', payload: {
      botId: bot.id, runId: 'live', phase: 'typing', stage: 'search', toolCount: i, startedAtMs,
    } }));
    assert.ok(find('.dots-typing-bubble'));
    assert.equal(find('[data-message-id="' + lastId + '"]'), original);
    const appendMs = size > 200 ? null : samples(i => store.applyFrame({ type: 'chat.message', payload: message(size + i) }));
    if (appendMs) assert.ok(find('[data-message-id="sample_' + (size + 22) + '"]'));
    if (size > 10) results.push({ size, mount, inputMs, activityMs, appendMs,
      mountedRows: d.querySelectorAll('[data-message-id]').length });
    if (size === 200) {
      flushSync(() => original.querySelector('.dots-msg-pin-btn').click());
      assert.equal(original.dataset.pinned, 'true');
      flushSync(() => original.querySelector('.dots-msg-pin-btn').click());
      assert.equal(original.dataset.pinned, undefined);
      flushSync(() => original.querySelector('.dots-msg-reply-btn').click());
      assert.equal(store.state.replyTargetByBot[bot.id].messageId, lastId);
      flushSync(() => store.applyFrame({ type: 'chat.message', payload: {
        ...message(size - 1), text: '**Уточнение** для уже показанного ответа',
      } }));
      assert.equal(original.querySelector('strong').textContent, 'Уточнение');
      assert.equal(input.value, 'Вопрос 22');
    }
  } finally { flushSync(() => root.unmount()); store.dispose(); }
}
w.close();
console.log(JSON.stringify({ kind: 'React production + jsdom synchronous commit ms (no layout)', results }));

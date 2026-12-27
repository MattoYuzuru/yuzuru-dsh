#!/usr/bin/env node
// npm run build:client && node test/selection-flow.mjs /path/to/qa-deps
// The actual QA shell, client, HTTP handlers, SSE stream and SQLite memory.
// Each language gets its own loopback server and the preview's offline model.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const deps = resolve(process.argv[2]);
const { JSDOM } = createRequire(join(deps, 'package.json'))('jsdom');
const server = fileURLToPath(new URL('../scripts/qa-preview/server.mjs', import.meta.url));

async function preview(lang) {
  const home = await mkdtemp(join(tmpdir(), 'dots-selection-'));
  const child = spawn(process.execPath, [server, deps, '--selection', ...(lang === 'en' ? ['--english'] : [])], {
    env: { HOME: home, TMPDIR: home, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const stopped = new Promise(done => child.once('close', done));
  try {
    let banner = '';
    for await (const chunk of child.stdout) {
      banner += chunk;
      if (banner.includes('\n')) break;
    }
    const base = /http:\/\/127\.0\.0\.1:\d+$/u.exec(banner.trim())?.[0];
    assert.ok(base, 'loopback preview started');
    return await exercise(base, lang);
  } finally {
    child.kill('SIGTERM');
    await stopped;
    await rm(home, { recursive: true, force: true });
  }
}

async function exercise(base, lang) {
  const tr = (en, ru) => lang === 'ru' ? ru : en;
  const dom = new JSDOM('<div id="app"></div>', { url: base + '/?lang=' + lang + '&compact=320',
    runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, d = w.document;
  const posts = [], messages = [], completed = [], failures = [];
  let baseline = false;
  const one = selector => d.querySelector(selector);
  const all = selector => [...d.querySelectorAll(selector)];
  const wait = async (label, check) => {
    const end = performance.now() + 7500;
    while (performance.now() < end) {
      if (failures.length) throw failures[0];
      const result = check();
      if (result) return result;
      await sleep(12);
    }
    throw Error(lang + ' timed out waiting for ' + label);
  };
  const local = (path, init = {}) => {
    const url = new URL(path, base);
    assert.equal(url.origin, base);
    return fetch(url, { ...init, redirect: 'error', headers: { ...init.headers, origin: base } });
  };
  w.structuredClone = structuredClone;
  w.AbortController = AbortController;
  w.Element.prototype.scrollIntoView = () => {};
  w.innerWidth = 320;
  w.addEventListener('error', event => failures.push(event.error));
  w.fetch = async (path, init) => {
    const response = await local(path, init);
    if (init?.method === 'POST') {
      if (path !== '/api/proactive-bots/autonomy' || !response.ok) {
        failures.push(Error('Unexpected POST or HTTP status ' + response.status));
      }
      posts.push({ body: JSON.parse(init.body), data: await response.clone().json() });
    }
    return response;
  };
  // jsdom has no EventSource. Decode the QA server's single-line data events,
  // preserving chunk boundaries within UTF-8 characters and multiple frames.
  w.EventSource = class {
    controller = new AbortController();
    constructor(path) {
      this.read(path).catch(error => { if (!this.controller.signal.aborted) failures.push(error); });
    }
    async read(path) {
      const response = await local(path, { signal: this.controller.signal });
      assert.equal(response.headers.get('content-type'), 'text/event-stream');
      const decoder = new TextDecoder();
      let pending = '';
      for await (const chunk of response.body) {
        const events = (pending + decoder.decode(chunk, { stream: true })).split('\n\n');
        pending = events.pop();
        for (const event of events) {
          assert.ok(event.startsWith('data: '));
          const data = event.slice(6);
          const { type, payload } = JSON.parse(data);
          if (type === 'baseline') baseline = true;
          if (type === 'chat/message') messages.push(payload);
          if (type === 'run/completed') completed.push(payload.run);
          this.onmessage({ data });
        }
      }
      if (!this.controller.signal.aborted) throw Error('Preview stream closed unexpectedly');
    }
    close() { this.controller.abort(); }
  };
  const botId = 'bot_prime';
  const question = tr('When are the exhibition and the picnic?', 'Когда выставка и пикник?');
  const prompt = tr('/excerpts ', '/выдержки ') + question;
  const rows = () => all('.dots-excerpts-list li');
  const checked = () => all('.dots-excerpts-list input:checked');
  const picker = () => one('.dots-excerpts');
  const history = () => all('.dots-history-panel .dots-history-line bdi').map(node => node.textContent);
  const untilPicker = async () => {
    await wait('seven saved turns', () => rows().length === 7);
    assert.equal(checked().length, 0);
    assert.ok(one('.dots-excerpts .dots-btn-primary').disabled);
  };
  try {
    for (const name of ['shell.js', 'client.js']) {
      const response = await local('/' + name);
      assert.ok(response.ok);
      new Script(await response.text(), { filename: name }).runInContext(dom.getInternalVMContext());
    }
    const composer = await wait('chat and SSE baseline', () => baseline &&
      all('[data-message-role=user]').length === 7 && one('.dots-composer-input'));
    composer.focus();
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(composer, prompt);
    composer.dispatchEvent(new w.Event('input', { bubbles: true }));
    await wait('command draft', () => one('.dots-send-dsh:enabled'));
    assert.equal(posts.length, 0);
    composer.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }));
    await untilPicker();
    assert.equal(one('.dots-excerpts textarea').value, question);
    assert.deepEqual(posts.map(p => p.body), [{ area: 'selection', action: 'list', botId }]);
    const preview = posts[0].data;
    const displayed = rows().map(row => row.querySelector('bdi').textContent);
    assert.deepEqual(displayed, preview.items.map(item => item.text));
    assert.ok(displayed[0].includes(tr('picnic', 'пикник')));
    assert.ok(displayed[2].includes(tr('lighthouse', 'маяков')));
    for (const index of [0, 2]) {
      rows()[index].querySelector('input').click();
      await wait('checked message', () => rows()[index].querySelector('input').checked);
    }
    const send = await wait('two selected', () => checked().length === 2 && one('.dots-excerpts .dots-btn-primary:enabled'));
    assert.equal(posts.length, 1);
    assert.equal(messages.length, 0);
    send.click();
    send.click();
    await wait('accepted question', () => posts[1]?.data.accepted && !picker());
    assert.equal(composer.value, '');
    const { body, data } = posts[1];
    assert.deepEqual(Object.keys(body).sort(), ['action', 'area', 'botId', 'ids', 'question', 'ticket']);
    assert.ok(body.ticket === preview.ticket && body.ids.length === 2 &&
      [0, 2].every((index, i) => body.ids[i] === preview.items[index].id));
    assert.equal(body.question, question);
    assert.equal(body.botId, botId);
    assert.equal(body.area, 'selection');
    await wait('completed synthetic run', () => completed.length > 0);
    assert.equal(completed[0].status, 'completed');
    assert.ok(completed[0].id === data.runId);
    assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']);
    assert.ok(messages.every(m => m.runId === data.runId && m.botId === botId && m.metadata?.source === 'selection'));
    assert.equal(messages[0].text, question);
    const reply = messages[1];
    assert.ok(reply.text.startsWith(tr('Demo reply', 'Демоответ')));
    assert.deepEqual(reply.metadata.historyRead,
      { v: 1, selection: true, excerpts: 2, recent: 0, clipped: false, unavailable: false });
    const toggle = await wait('What the bot saw', () => one('.dots-history-toggle'));
    assert.ok(toggle.textContent.includes(tr('What the bot saw', 'Что видел бот')));
    for (const msg of messages) {
      const bubble = one('[data-message-id="' + msg.id + '"]');
      assert.equal(bubble.querySelector('.dots-msg-content').textContent, msg.text);
      assert.ok(!bubble.querySelector('.dots-msg-actions,[data-reply-text-body]'));
    }
    for (let i = 0; i < 2; i++) {
      toggle.click();
      await wait('two matching owner excerpts', () => history().length === 2);
      assert.deepEqual(history(), [displayed[2], displayed[0]]);
      assert.deepEqual(posts.at(-1).body, { area: 'history', botId, messageId: reply.id });
      assert.equal(posts.at(-1).data.omitted, 0);
      assert.equal(all('.dots-history-head button').length, 2);
      toggle.click();
      await wait('closed disclosure', () => !one('.dots-history-panel'));
    }
    one('.dots-chat-topbar-right .dots-popover-anchor > button').click();
    (await wait('menu action', () => all('.dots-menu-item')
      .find(button => button.textContent === tr('Ask about messages', 'Спросить по сообщениям')))).click();
    await untilPicker();
    assert.equal(one('.dots-excerpts textarea').value, '');
    assert.deepEqual(rows().map(row => row.querySelector('bdi').textContent), displayed);
    const fresh = posts.at(-1).data;
    assert.ok(fresh.ticket !== preview.ticket && fresh.items.every(i => !preview.items.some(j => j.id === i.id)));
    one('.dots-excerpts-head button').click();
    await wait('closed fresh preview', () => !picker());
    const detail = await (await local('/api/proactive-bots/bots?botId=' + botId)).json();
    assert.deepEqual(detail.chatMessages.filter(m => m.metadata?.source === 'selection').map(m => m.id), messages.map(m => m.id));
    assert.deepEqual(posts.map(p => p.body.action ?? p.body.area), ['list', 'ask', 'history', 'history', 'list']);
    assert.equal(completed.length, 1);
    assert.equal(messages.length, 2);
    assert.equal(all('.dots-history-toggle').length, 1);
    assert.equal(failures.length, 0);
    return { lang, saved: displayed.length, selected: 2, historyReads: 2, completed: completed.length, messages: messages.length };
  } finally {
    w.dispatchEvent(new w.Event('pagehide'));
    w.close();
  }
}

for (const lang of ['ru', 'en']) console.log(JSON.stringify(await preview(lang)));

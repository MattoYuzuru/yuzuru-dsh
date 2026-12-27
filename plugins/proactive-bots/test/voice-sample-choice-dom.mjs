// After build:client, set DOTS_QA_DEPS to the external React/jsdom directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Script } from 'node:vm';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.env.DOTS_QA_DEPS, 'package.json'));
const { JSDOM } = require('jsdom');
const client = new Script(readFileSync(new URL('../client.js', import.meta.url), 'utf8'));
const examples = [
  { id: 'demo', engineId: 'local-qwen', voice: 'Ryan' },
  { id: 'large', engineId: 'local-large', voice: 'Eugene' },
  { id: 'ready', engineId: 'local-small', voice: 'Serena' },
  { id: 'absent', engineId: 'local-small', voice: 'Ryan' },
  { id: 'kore', engineId: 'cloud', voice: 'Kore' },
];
const engines = [
  { id: 'local-qwen', label: 'Qwen', configured: false, voices: ['Ryan', 'Serena'] },
  { id: 'local-large', label: 'Large', configured: true, ramCheck: { allowed: false }, voices: ['Eugene'] },
  { id: 'local-small', name: 'Small', group: 'local', available: true, voices: ['Serena', 'Eugene'] },
  { id: 'cloud', label: 'Cloud TTS', location: 'cloud', configured: true, voices: ['Kore'] },
  { id: 'browser-webspeech' },
];
async function until(fn) {
  for (let i = 0; i < 80; i++) {
    if (fn()) return;
    await sleep(5);
  }
  assert.fail('Timed out waiting for the voice picker');
}

for (const lang of ['ru', 'en']) test('voice comparison and explicit profile override · ' + lang, async t => {
  const dom = new JSDOM('<main style="width:320px"></main>', { url: 'https://dots.invalid/', runScripts: 'outside-only' });
  const w = dom.window, d = w.document;
  Object.assign(globalThis, { window: w, document: d, HTMLElement: w.HTMLElement });
  const React = require('react');
  const { flushSync } = require('react-dom');
  const root = require('react-dom/client').createRoot(d.querySelector('main'));
  let ui;
  w.__ModuleLoader__ = { load: spec => { ui = spec.factory(() => React); } };
  client.runInContext(dom.getInternalVMContext());
  const tr = key => ui.LOCALES[lang][key] || key;
  const store = new ui.DotsClientStore({ t: tr, fetchImpl: null });
  t.after(() => { flushSync(() => root.unmount()); store.dispose(); w.close(); });
  const starts = [], stops = [], reads = [], saves = [], overrides = [], unexpected = [];
  w.AudioContext = class {
    async resume() {}
    async close() {}
    async decodeAudioData(bytes) { return bytes; }
    createBufferSource() {
      return { connect() {}, disconnect() {}, start() { starts.push(true); }, stop() { stops.push(true); } };
    }
  };
  store.loadRouting = async () => {};
  store.api = async (path, opts) => {
    // The profile also renders its site panel. Stub its read and reject any writes.
    if (path === ui.API.VAULT && !opts) return { sites: [] };
    if (path === ui.API.CALL_ENGINES) return { items: engines };
    if (path === ui.API.CALL_ENGINES + '?list=samples') return { examples };
    if (path === ui.API.CALL_ENGINES + '?sample=demo') {
      reads.push(path);
      return { id: 'demo', audioBase64: 'AAAA' };
    }
    unexpected.push(path);
    throw new Error('Unmocked request');
  };
  store.selfConfigureBot = async (id, patch) => { overrides.push([id, { ...patch }]); };
  store.saveSettings = async patch => {
    saves.push({ ...patch });
    store.setState({ settings: { ...store.state.settings, ...patch } });
  };
  const bot = { id: 'example', name: 'Fixture', voiceConfig: { ttsEngineId: 'browser-webspeech' },
    modelRouting: { billingPolicy: 'free_only' } };
  const settings = { defaultTtsEngineId: 'local-qwen', defaultTtsVoice: 'Ryan', billingPolicy: 'subscription_first' };
  store.setState({ settings, bots: [bot], interfaceLanguage: lang, botDetailsById: { example: { manifest: bot } } });
  await store.loadCallEngines();
  const one = selector => d.querySelector(selector);
  const click = node => flushSync(() => node.click());
  const rows = () => [...d.querySelectorAll('.dots-voice-sample')];
  const row = model => rows().find(n => n.textContent.includes(model));
  const pick = model => row(model).querySelector('.dots-voice-pick');
  const open = async () => {
    await until(() => rows().length === examples.length);
    click(one('.dots-voice-examples summary'));
  };
  const ru = lang === 'ru';
  flushSync(() => root.render(React.createElement(ui.DotsSettingsPage, { store, t: tr, view: 'page' })));
  click(one('[data-dots-section=voice]'));
  await open();
  const engine = one('[data-dots-setting="settings.defaultTts"] select');
  const save = () => one('.dots-settings-foot .dots-btn-primary');
  assert.equal(engine.value, 'local-qwen');
  assert.ok(engine.selectedOptions[0].disabled);
  assert.ok(one('.dots-voice-row select').disabled);
  assert.match(row('Qwen').textContent, ru ? /Только образец · нужна настройка/ : /Sample only · needs setup/);
  assert.match(row('Large').textContent, ru ? /не хватает памяти/ : /not enough memory/);
  assert.equal(one('.dots-voice-chosen'), null);
  assert.deepEqual(rows().map(n => !!n.querySelector('.dots-voice-pick')), [true, true, false, false, false]);
  assert.match(rows()[0].textContent, /Serena.*Small/);
  assert.match(rows()[1].textContent, /Kore/);
  assert.match(one('[data-dots-pane=voice]').textContent, ru ? /свой голос в профиле/ : /takes precedence/);
  click(row('Qwen').querySelector('.dots-example-play'));
  await until(() => starts.length === 1);
  assert.equal(reads.length, 1);
  assert.ok(save().disabled);
  assert.equal(engine.value, 'local-qwen');
  click(pick('Small'));
  assert.equal(stops.length, 1);
  assert.equal(engine.value, 'local-small');
  assert.match(one('.dots-voice-chosen').textContent, ru ? /После сохранения/ : /Save to apply/);
  assert.deepEqual(saves, []);
  assert.deepEqual(overrides, []);
  click(save());
  await until(() => save().disabled && !one('.dots-settings-foot .dots-btn-ghost'));
  assert.deepEqual(saves, [{ defaultTtsEngineId: 'local-small', defaultTtsVoice: 'Serena' }]);
  assert.equal(bot.voiceConfig.ttsEngineId, 'browser-webspeech');
  const refresh = list => flushSync(() => store.setState({ call: { ...store.state.call, engines: list } }));
  refresh(engines.map(e => e.id === 'local-small' ? { ...e, available: false } : e));
  assert.equal(engine.value, 'local-small');
  assert.equal(one('.dots-voice-chosen'), null);
  assert.equal(pick('Small'), null);
  refresh(engines);
  assert.equal(one('.dots-voice-chosen').textContent, ru ? 'Выбран' : 'Selected');
  assert.ok(pick('Cloud TTS'), 'a local-only Dot must not restrict general settings');

  const manifest = { ...bot, voiceConfig: {} };
  flushSync(() => root.render(React.createElement(ui.RightProfileCustomizeTab, {
    bot, manifest, detail: { manifest }, store, snap: store.state, t: tr,
  })));
  await open();
  assert.equal(one('.dots-voice-chosen').textContent, ru ? 'Общий голос' : 'General setting');
  assert.match(row('Cloud TTS').textContent, ru ? /облачные голоса отключены/ : /cloud voices are off/);
  assert.equal(pick('Cloud TTS'), null);
  assert.deepEqual(overrides, []);
  const speaker = one('.dots-voice-row select');
  flushSync(() => {
    speaker.value = 'Eugene';
    speaker.dispatchEvent(new w.Event('change', { bubbles: true }));
  });
  assert.deepEqual(overrides, [['example', { ttsEngineId: 'local-small', voice: 'Eugene' }]]);
  assert.equal(saves.length, 1);
  assert.deepEqual(unexpected, []);
});

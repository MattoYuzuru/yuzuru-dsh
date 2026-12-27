// Production React client and owner HTTP, with a synthetic call and IPC.
// node test/deepdive-entry-dom.mjs /path/to/qa-directory
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Script } from 'node:vm';
import { ProactiveBotsHttpController } from '../core/transport/http-controller.js';
import { featureRegistry } from '../core/features/index.js';
import { createLearning } from '../core/dive/learning.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { row } from './deepdive-live-fixture.mjs';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.argv[2] || process.env.DOTS_QA_DEPS, 'package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<div id="app"></div>', { url:'https://dots.invalid/', runScripts:'outside-only', pretendToBeVisual:true });
const w = dom.window, d = w.document;
w.innerWidth = 320;
w.structuredClone = structuredClone;
w.HTMLCanvasElement.prototype.getContext = () => null;
assert.equal(w.navigator.mediaDevices, undefined);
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

const botId = 'bot_prime', otherId = 'bot_other';
const bots = [{ id:botId, name:'Prime', role:'chief_meta', status:'active' }, { id:otherId, name:'Other', status:'active' }];
const denied = [], requests = [], writes = [], commands = [];
const outside = () => denied.push('unexpected');
const services = { dataDir:':memory:', redactor:new RedactionEngine(), repository:{ getBot:async id => bots.find(b => b.id === id) },
  callManager:{ getState:id => store.state.call.callId === id ? store.state.call : null },
  modelRouter:{ resolveRoute:outside }, actuationGateway:{ execute:outside }, botRunner:{ _streamDirectLlm:outside } };
const learning = createLearning(services);
const off = () => ({});
const registry = services.featureRegistry = featureRegistry(services, {
  learning, available:true, localModel:outside, featureFactories:{trust:off, remote:off, surfaces:off, autonomy:off, performance:off},
  async launchNative({ onMessage }) {
    return {
      send(msg) {
        commands.push(msg.cmd);
        if (msg.cmd === 'configure') onMessage({ kind:'state', phase:'idle' });
        if (msg.cmd === 'practice') onMessage({ kind:'state', phase:'recording', source:'call', app:'Reports' });
        if (msg.cmd === 'read') onMessage({ kind:'reading', request:msg.request, audit:'Filter', rows:[row('Filter')] });
      },
      close() { commands.push('closed'); },
    };
  },
});
await registry.prepare();
await registry.start();
const http = new ProactiveBotsHttpController(services);
let waitForRead, failRead = false;
const t = key => plugin.LOCALES.ru[key] || key;
const store = new plugin.DotsClientStore({ t, fetchImpl:async (url, opts) => {
  const request = new Request(new URL(url, 'https://dots.invalid/'), opts);
  if (new URL(request.url).pathname !== '/api/proactive-bots/dive') { denied.push(url); throw new Error('offline'); }
  requests.push(url);
  if (opts.body) writes.push(JSON.parse(opts.body));
  const result = await http.handleFeature('dive', request);
  if (url.includes('skills=1')) {
    if (failRead) throw new Error('response omitted');
    await waitForRead;
  }
  return result;
} });
store.triggerBot = store.sendCallControl = store.endCall = outside;
store.loadRouting = async () => {};
store.setState({ loaded:true, loading:false, compactStudio:true, rightPanelOpen:false,
  interfaceLanguage:'ru', selectedBotId:botId, bots });
const root = createRoot(d.getElementById('app'));
const set = patch => flushSync(() => store.setState(patch));
const one = selector => d.querySelector(selector);
const entry = () => one('.dots-dive-entry');
const search = () => one('.dots-dive-entry input[placeholder]');
const composer = () => one('.dots-composer-input');
const matches = () => [...d.querySelectorAll('.dots-dive-match')];
const button = (label, el = entry() || d) => [...el.querySelectorAll('button')].find(b => b.textContent.trim() === label);
const until = async (label, check) => {
  for (let i=0; i<500; i++) { await sleep(8); if (check()) return; }
  assert.fail('timeout waiting for ' + label);
};
const click = node => {
  const el = typeof node === 'string' ? button(node) : node;
  assert.ok(el && !el.disabled, 'enabled ' + node);
  flushSync(() => el.click());
};
const type = (el, value) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
  flushSync(() => { setter.call(el, value); el.dispatchEvent(new w.Event('input', { bubbles:true })); });
};
const key = (el, key) => flushSync(() => el.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles:true, cancelable:true, key })));
const send = text => { type(composer(), text); key(composer(), 'Enter'); };
const escape = () => key(d.activeElement, 'Escape');
const alter = async (skill, action) => (await registry.invoke('dive',
  { method:'POST', body:{ botId, action:'skill.' + action, id:skill.id, revision:skill.revision } })).skill;
const seed = async (name, approve, id = botId) => {
  const { ids:[skillId] } = await learning.ingest({ source:'window', botId:id, locale:'ru',
    events:[{ kind:'note', note:name }, { kind:'note', note:'Проверить {{месяц}}' }] });
  if (approve) return (await registry.invoke('dive', { method:'POST',
    body:{ botId:id, action:'skill.approve', id:skillId, revision:1 } })).skill;
};
const start = 'Начать практику';
const guide = 'Фильтр поставок';
const open = async () => {
  send('/практика ПОСТАВ');
  await until('one title', () => matches().length === 1);
  assert.equal(search().value, 'ПОСТАВ');
  key(search(), 'Enter');
  await until('setup', () => button(start));
};
try {
  flushSync(() => root.render(React.createElement(React.Fragment, null,
    React.createElement(plugin.DotsStudioPage, { store, t }), React.createElement(plugin.VoiceCallOverlay, { store, t }))));
  type(composer(), '/');
  key(composer(), 'ArrowUp');
  assert.match(d.activeElement.textContent, /^\/практика /);
  assert.equal(requests.length, 0);
  click(d.activeElement);
  await until('empty', () => button('Открыть DeepDive'));
  assert.equal(composer().value, '');
  click('Открыть DeepDive');
  await until('sample', () => button('Открыть пример'));
  assert.equal(store.state.dotsSettingsSection, 'dive');
  assert.equal(writes.length, 0);
  set({ activeView:'bot' });
  assert.equal(commands.length, 0);
  const dictation = [];
  w.__dshDotsDictationProvider = async () => { denied.push('custom dictation during practice'); return ''; };
  type(composer(), '/practice ' + guide);
  const mic = () => one('button[aria-label="' + t('dictation.start') + '"]');
  store.loadDictationStatus = async () => ({ available:true, provider:'speechToText', providerId:'external' });
  click(mic());
  await until('local input required', () => store.state.toast?.message.includes('Для практики') && mic());
  assert.deepEqual(denied, []);
  store.loadDictationStatus = async () => ({ available:true, provider:'localVoice', providerId:'dots-local-gigaam' });
  plugin.ComposerDictationCapture.prototype.start = async () => {};
  plugin.ComposerDictationCapture.prototype.stop = async () => ({ audioBase64:'synthetic' });
  store.transcribeDictation = async body => {
    dictation.push([body.expectedProvider, body.expectedProviderId, Object.hasOwn(body, 'previousText')]);
    return {};
  };
  click(mic());
  await until('synthetic dictation', () => one('.dots-composer-pill .is-rec-active'));
  click(one('.dots-composer-pill .is-rec-active'));
  await until('host dictation', () => !composer().disabled);
  assert.deepEqual(dictation, [['localVoice', 'dots-local-gigaam', false]]);
  delete w.__dshDotsDictationProvider;
  const multiline = '/practice ' + guide + '\nUnfinished note';
  send(multiline);
  assert.equal(composer().value, multiline);
  assert.equal(entry(), null);
  const beforePause = requests.length;
  set({ pausedBots:[botId] });
  send('/practice');
  assert.match(entry().textContent, /Снимите паузу/);
  assert.equal(requests.length, beforePause);
  escape();
  set({ pausedBots:[] });
  let skill = await seed(guide, true);
  await seed('Открыть месячный отчёт', true);
  await seed('Черновая инструкция', false);
  await seed('Иной владелец', true, otherId);
  await seed('Чувствительный документ', true);
  services.redactor.registerSecret('fixture','Чувствительный документ');

  const gate = Promise.withResolvers();
  waitForRead = gate.promise;
  send('/practice');
  set({ selectedBotId:otherId });
  gate.resolve();
  waitForRead = null;
  await sleep(20);
  assert.equal(entry(), null);
  assert.ok(!d.body.textContent.includes(guide));
  set({ selectedBotId:botId });
  failRead = true;
  send('/практика');
  await until('retry', () => button('Обновить'));
  failRead = false;
  click('Обновить');
  await until('approved only', () => matches().length === 2);
  assert.doesNotMatch(entry().textContent, /Черновая|Иной владелец|Чувствительный/);
  assert.equal(d.activeElement, search());
  const before = requests.length;
  type(search(), 'ОТЧЕТ');
  assert.equal(matches().length, 1);
  assert.equal(requests.length, before);
  type(search(), 'нет совпадений');
  assert.equal(matches().length, 0);
  escape();
  await until('focus restoration', () => d.activeElement === composer());

  const attachment = { id:'att_fixture', botId, name:'file.csv', sizeBytes:43 };
  const reply = { messageId:'q', role:'user', quote:'Selected excerpt', isSelection:true };
  set({ draftByBot:{ [botId]:{ attachments:[attachment] } }, replyTargetByBot:{ [botId]:reply } });
  type(composer(), 'Unsent question');
  composer().setSelectionRange(2, 8);
  const icon = one('button[aria-label="Показать окно или пройти по шагам"]');
  click(icon);
  click('Пройти по шагам');
  await until('draft path', () => matches().length === 2);
  assert.equal(button('Открыть DeepDive'), undefined);
  key(search(), 'ArrowDown');
  assert.equal(d.activeElement, matches()[0]);
  click(matches().find(el => el.textContent.includes(guide)));
  await until('setup', () => button(start));
  assert.equal(writes.length, 0);
  assert.equal(one('.dots-dive-entry select').value, 'list');
  type(one('[data-dive-param]'), 'декабрь');
  click(start);
  await until('step one', () => button('Дальше'));
  assert.equal(writes[0].consent, false);
  assert.equal(writes[0].voiceConsent, undefined);
  assert.equal(writes[0].surface, 'list');
  assert.equal(writes[0].id, skill.id);
  assert.equal(commands.length, 0);
  click('Дальше');
  await until('bound step', () => entry().textContent.includes('Проверить декабрь'));
  escape();
  await until('return to launcher', () => !entry() && d.activeElement === icon);
  assert.equal(composer().value, 'Unsent question');
  assert.deepEqual([composer().selectionStart, composer().selectionEnd], [2,8]);
  assert.deepEqual(store.state.draftByBot[botId].attachments, [attachment]);
  assert.deepEqual(store.state.replyTargetByBot[botId], reply);
  assert.equal(writes.at(-1).action, 'practice.stop');

  send('/практика');
  await until('choose', () => matches().length);
  skill = await alter(skill, 'revoke');
  click(matches().find(el => el.textContent.includes(guide)));
  await until('stale selection', () => entry().textContent.includes('Навык изменился'));
  assert.ok(!entry().textContent.includes(guide));
  escape();
  skill = await alter(skill, 'approve');
  await open();
  skill = await alter(skill, 'revoke');
  click(start);
  await until('stale start', () => entry().textContent.includes('Навык изменился'));
  assert.ok(!entry().textContent.includes(guide));
  assert.ok(!button('Дальше'));
  assert.equal(commands.length, 0);
  escape();
  skill = await alter(skill, 'approve');

  // An existing owner session must never be replaced, even an empty panel.
  const idle = (await registry.invoke('dive', { method:'POST', body:{ action:'show', botId } })).session;
  await until('idle', () => commands.includes('configure'));
  const previous = [...commands];
  send('/practice');
  await until('busy', () => entry().textContent.includes('Завершите текущий сеанс'));
  click('Обновить');
  await until('still busy', () => entry().textContent.includes('Завершите текущий сеанс'));
  escape();
  assert.deepEqual(commands, previous);
  assert.equal((await registry.invoke('dive', { method:'GET' })).session.id, idle.id);
  await registry.invoke('dive', { method:'POST', body:{ action:'discard', botId, id:idle.id } });
  commands.length = 0;

  const call = { ...store.state.call, botId, botName:'Prime', callId:'fixture', active:true, state:'listening' };
  const link = () => services.features.dive.practiceVoice(call);
  w.innerWidth = 1280;
  set({ interfaceLanguage:'en', compactStudio:false, call });
  type(composer(), 'Keep my draft');
  type(one('.dots-call-text-bar input'), 'Keep typed fallback');
  click('Window');
  click('Practice a skill');
  await until('call picker', () => matches().length === 2);
  click(matches().find(el => el.textContent.includes(guide)));
  await until('call setup', () => button('Start practice'));
  const checkboxes = () => [...entry().querySelectorAll('input[type="checkbox"]')];
  assert.equal(checkboxes().length, 1);
  assert.equal(checkboxes()[0].checked, false);
  const select = one('.dots-dive-entry select');
  flushSync(() => { select.value = 'window'; select.dispatchEvent(new w.Event('change', { bubbles:true })); });
  assert.equal(checkboxes().length, 2);
  assert.ok(checkboxes().every(el => !el.checked));
  click(checkboxes()[1]);
  assert.ok(button('Choose one window').disabled);
  assert.equal(commands.length, 0);
  click(checkboxes()[0]);
  click('Choose one window');
  await until('linked', () => link() && commands.includes('card'));
  const voice = link();
  const response = await voice.answer({ text:'DeepDive hint' });
  assert.match(response.text, /Filter/iu);
  assert.doesNotMatch(response.text, /поставок/iu);
  assert.equal(commands.filter(cmd => cmd === 'read').length, 1);
  assert.equal((await voice.answer({ text:'DeepDive next' })).text, 'Step 2 of 2.');
  await until('advanced', () => entry().textContent.includes('Step 2 / 2'));
  click('Stop and close');
  await until('released', () => voice.signal.aborted && commands.at(-1) === 'closed');
  assert.equal(store.state.call.callId, call.callId);
  assert.ok(store.state.call.active);
  assert.equal(composer().value, 'Keep my draft');
  assert.equal(one('.dots-call-text-bar input').value, 'Keep typed fallback');
  assert.equal(link(), null);
  assert.equal(d.activeElement.textContent, 'Practice a skill');
  assert.deepEqual(denied, []);
  assert.ok(writes.every(b => b.action.startsWith('practice.') && b.botId === botId));
  assert.doesNotMatch(JSON.stringify({ requests, writes }), /Фильтр поставок|ПОСТАВ|практика|нет совпадений/);
  assert.doesNotMatch(JSON.stringify(store.state), /Фильтр поставок|ПОСТАВ|практика|декабрь/);
  assert.equal(store.state.chatMessagesByBot[botId], undefined);
  console.log(JSON.stringify({ component:'React + jsdom, production chat and call → owner HTTP → DeepDive, synthetic IPC',
    languages:['ru','en'], widths:[320,1280], staleSelectionBlocked:true, staleStartBlocked:true,
    sampleNavigation:true, draftsPreserved:true, idlePanelPreserved:true, dictationContexts:dictation,
    voiceNext:true, hints:1, chatOrModelCalls:denied.length,
    actions:writes.map(b => b.action) }, null, 2));
} finally {
  flushSync(() => root.unmount());
  store.dispose();
  await registry.dispose();
  w.close();
}

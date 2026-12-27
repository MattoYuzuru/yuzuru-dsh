// Optional production React smoke. See docs/deepdive-practice.ru.md.
// Owner HTTP and the feature registry are real. Native IPC and the call are
// synthetic, with no browser, screen, microphone, models or live profile.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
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
w.innerWidth=390;
w.structuredClone=structuredClone;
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
const source = new Script(await readFile(path, 'utf8'), { filename:'client.js' });
source.runInContext(dom.getInternalVMContext());
const bot = { id:'bot_prime', name:'Prime', role:'chief_meta', status:'active' };
const call = { botId:bot.id, callId:'call_fixture', active:true };
const services = { dataDir:':memory:', redactor:new RedactionEngine(), callManager:{ getState:() => call },
  repository:{ getBot:async id => id===bot.id ? bot : null } };
const off = () => ({});
let bridge;
const registry = services.featureRegistry = featureRegistry(services, {
  available:true, featureFactories:{trust:off, remote:off, surfaces:off, autonomy:off, performance:off},
  async launchNative({ onMessage, onClose }) {
    const state = (phase,reason='') => onMessage({ kind:'state', phase, source:'window', manual:true, reason });
    return bridge = {
      closed:false, cards:[],
      blocked() { state('blocked','private'); },
      next() { onMessage({ kind:'practice', action:'next', version:this.cards.at(-1).version }); },
      send(message) {
        const { cmd } = message;
        if (cmd==='configure') state('idle');
        if (cmd==='window') { state('picking'); state('recording'); }
        if (cmd==='mark') onMessage({ kind:'frame', marked:true, app:'Reports', labels:['Export'] });
        if (cmd==='stop') state('review');
        if (cmd==='practice') onMessage({ kind:'state', phase:'recording', source:'practice' });
        if (cmd==='card') this.cards.push(message);
      },
      close() { this.closed=true; onClose(false); }
    };
  }
});
await registry.prepare();
await registry.start();
const http=new ProactiveBotsHttpController(services);
const tr = key => plugin.LOCALES.ru[key] || key;
const actions=[];
const store = new plugin.DotsClientStore({ t:tr, fetchImpl:async (url, opts) => {
  const request = new Request(new URL(url, 'https://dots.invalid/'), opts);
  assert.equal(new URL(request.url).pathname, '/api/proactive-bots/dive');
  if (opts.body) actions.push(JSON.parse(opts.body));
  return http.handleFeature('dive',request);
} });
store.loadRouting = async () => {};
store.setState({ loaded:true, loading:false, settings:{}, dotsSettingsSection:'dive',
  interfaceLanguage:'ru', selectedBotId:bot.id, bots:[bot], compactStudio:true, call });
const root = createRoot(d.getElementById('app'));
const all = selector => [...d.querySelectorAll(selector)];
const button = label => all('button').find(el => !el.closest('[hidden]') && el.textContent.trim() === label);
const until = async (label, condition) => {
  for (let i=0; i<500; i++) { await sleep(8); if (condition()) return; }
  assert.fail('timeout waiting for '+ label);
};
const click = async label => {
  await until(label,()=>button(label) && !button(label).disabled);
  flushSync(() => button(label).click());
};
const type = (el,value) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
  flushSync(() => { setter.call(el, value); el.dispatchEvent(new w.Event('input', { bubbles:true })); });
};
const select = (el,value) => flushSync(() => { el.value = value; el.dispatchEvent(new w.Event('change', { bubbles:true })); });
const note = () => all('input').find(el => el.placeholder.includes('июнь'));
const picker = () => all('select').find(el => [...el.options].some(o => o.textContent.includes('Выберите навык')));
const name = () => d.querySelector('input[aria-label="Название"]');
const sample='Открыть пример', save='Создать локальный черновик', choose='Выбрать окно', trial='Пробный прогон';
const review = () => all('textarea').find(el => el.placeholder.includes('июнь'));
const show = text => d.body.textContent.includes(text);
try {
  flushSync(() => root.render(React.createElement(plugin.DotsSettingsPage, { store, t:tr, view:'studio' })));
  await click(choose);
  await click('Отметить шаг');
  await until('note', () => note() && !note().disabled);
  type(note(),'Проверить поставки');
  await click('Стоп');
  await until('review',()=>button(save));
  assert.equal(review().value, 'Проверить поставки');
  assert.equal(JSON.stringify(actions).includes('Проверить поставки'), false);
  assert.ok(show('Осталось около'));
  type(review(), 'Проверить {{месяц');
  await click(save);
  await until('validation', () => show('полей вида {{имя}}'));
  assert.equal(review().value, 'Проверить {{месяц');
  await click('Удалить запись');
  await click('Продолжить проверку');
  assert.equal(review().value, 'Проверить {{месяц');
  type(review(), 'Проверить {{месяц}}');
  await click(save);
  await until('saved', ()=>button(trial));
  assert.ok(show('Проверить [месяц]'));
  const savedId = picker().value;
  await click('Новая демонстрация');
  await click(choose);
  await until('second note', note);
  type(note(),'Заметка прошлого показа');
  bridge.blocked();
  await until('blocked',()=>show('Заблокировано'));
  await click(choose);
  await until('third note',note);
  assert.equal(note().value, '');
  await click('Отметить шаг');
  await click('Стоп');
  await until('third review',review);
  assert.equal(review().value, '');
  await click('Удалить запись');
  await click('Удалить безвозвратно');
  await click(sample);
  await click(save);
  await until('review demo',()=>picker()?.selectedOptions[0].textContent.includes('Демо'));
  await click('Изменить');
  type(name(),'Локальная правка');
  assert.ok(picker().disabled);
  assert.ok(d.querySelector('select[aria-label="Кого обучить"]').disabled);
  await click('Отмена');
  await click('Продолжить правку');
  assert.equal(name().value, 'Локальная правка');
  await click('Сохранить черновик');
  await until('saved edit', () => !picker().disabled && show('Локальная правка') && button(trial));
  select(picker(),savedId);
  await click(trial);
  type(d.querySelector('input[data-dive-param="месяц"]'),'август');
  await click('Показать шаги');
  await until('preview',()=>show('Проверить август'));
  await click('К одобрению');
  await click('Одобрить локально');
  await click('Новая демонстрация');
  await click('Показать панель');
  await until('idle',()=>show('Панель открыта'));
  const idlePanel = bridge;
  await click('Пройти по шагам');
  assert.ok(!button('Начать практику').disabled);
  select(d.querySelector('select[aria-label="Где проходить шаги"]'), 'island');
  const allow = () => all('input[type="checkbox"]').find(el=>el.getAttribute('aria-label')?.includes('в этом звонке'));
  assert.equal(allow().checked, false);
  flushSync(()=>allow().click());
  await click('Начать практику');
  await until('practice',()=>button('Дальше'));
  assert.equal(picker().disabled,true);
  assert.ok(idlePanel.closed && !bridge.closed);
  assert.equal(bridge.cards.at(-1).step, 1);
  const link = services.features.dive.practiceVoice(call);
  await link.answer({text:'Практика, дальше'});
  assert.equal(bridge.cards.at(-1).step, 2);
  bridge.next();
  await until('finish',()=>button('Готово') && show('«готово»'));
  assert.ok(bridge.cards.at(-1).result);
  assert.ok(link.matches('Практика, готово'));
  await link.answer({text:'Практика, готово'});
  await until('released',()=>show('Практика завершена') && !picker().disabled);
  assert.ok(link.signal.aborted && bridge.closed);
  assert.equal(services.features.dive.practiceVoice(call),null);
  flushSync(()=>root.render(null));
  flushSync(()=>root.render(React.createElement(plugin.DotsSettingsPage, { store, t:tr, view:'studio' })));
  await until('library reloaded',picker);
  select(picker(),savedId);
  await click('Пройти по шагам');
  assert.equal(allow().checked, false);
  assert.equal(d.querySelector('input[data-dive-param="месяц"]').value,'');
  const loaded = await store.api('/api/proactive-bots/dive?skills=1&botId=' + bot.id);
  assert.equal(loaded.skills.length, 2);
  assert.ok(loaded.skills.some(s => s.version.title === 'Локальная правка'));
  const original = loaded.skills.find(s => s.id === savedId);
  assert.equal(original.version.steps[1].text, 'Проверить {{месяц}}');
  assert.equal(original.approved,true);
  assert.equal(original.cloud,false);
  const start = actions.find(a => a.action==='practice.start');
  assert.equal(start.params['месяц'],undefined);
  assert.equal(start.consent, false);
  assert.equal(start.surface, 'island');
  assert.doesNotMatch(JSON.stringify(loaded),/август|Заметка прошлого показа/);
  assert.doesNotMatch(JSON.stringify(actions),/Заметка прошлого показа/);
  assert.ok(!actions.some(a => a.action === 'analyze' || a.action === 'share'));
  console.log(JSON.stringify({ kind:'React + jsdom -> DotsClientStore -> owner HTTP -> feature registry, synthetic IPC',
    unfinishedNoteRecovered:true, invalidSaveRetainsReview:true, blockedNoteCleared:true,
    editGuard:true, approvedLocally:true, emptyPanelReleased:true, synchronizedCards:bridge.cards.length,
    voiceFinish:true, consentResetAfterReopen:true, savedSkills:loaded.skills.length },null,2));
} finally {
  flushSync(()=>root.unmount());
  store.dispose();
  await registry.dispose();
  w.close();
}

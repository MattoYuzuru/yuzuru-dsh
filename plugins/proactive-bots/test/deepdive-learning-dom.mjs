// Optional React integration check. Run with the same external dependencies
// as scripts/qa-preview/history.mjs. No browser, profile or capture service.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Script } from 'node:vm';
import { createFeature } from '../core/features/dive.js';
import { createLearning } from '../core/dive/learning.js';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.argv[2], 'package.json'));
const { JSDOM } = require('jsdom');
const path = process.env.DOTS_QA_PACKAGE ? resolve(process.env.DOTS_QA_PACKAGE, 'client.js') : new URL('../client.js', import.meta.url);
const source = new Script(await readFile(path, 'utf8'), { filename:'client.js' });
const results = [];
for (const [width, language] of [[320,'ru'], [390,'en'], [768,'ru'], [1440,'en']]) {
  const ru = language === 'ru';
  const tr = (en, russian) => ru ? russian : en;
  const dom = new JSDOM('<div id="app"></div>', { url:'https://dots.invalid/', runScripts:'outside-only', pretendToBeVisual:true });
  const w = dom.window, d = w.document;
  w.innerWidth = width;
  w.structuredClone = structuredClone;
  Object.assign(globalThis, { window:w, document:d, HTMLElement:w.HTMLElement });
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { flushSync } = require('react-dom');
  let plugin;
  w.__ModuleLoader__ = { load:spec => { plugin = spec.factory(name => {
    assert.equal(name, 'react');
    return React;
  }); } };
  source.runInContext(dom.getInternalVMContext());
  const actions = [], unexpected = [];
  const bot = { id:'bot_prime', name:'Prime', role:'chief_meta', status:'active' };
  // Equal timestamps keep an unrelated, older skill at the top after save.
  const learning = createLearning({}, { clock:() => 1000 });
  const { ids:[previous] } = await learning.ingest({ source:'window', botId:bot.id, locale:language,
    events:[{ kind:'note', note:tr('Find articles on “architecture”', 'Найти статьи по теме «архитектура»') }] });
  const dive = createFeature({ dataDir:':memory:' }, { available:true, learning,
    launchNative() { unexpected.push('native'); throw new Error('test has no capture'); } });
  const t = key => plugin.LOCALES[language][key] || key;
  const store = new plugin.DotsClientStore({ t, fetchImpl:async (url, opts) => {
    const { pathname, searchParams } = new URL(url, 'https://dots.invalid/');
    if (pathname !== '/api/proactive-bots/dive') { unexpected.push(pathname); throw new Error('unexpected request'); }
    const body = opts.body && JSON.parse(opts.body);
    if (body) actions.push(body);
    const data = await dive.handle({ method:opts.method, body, query:searchParams });
    return new Response(JSON.stringify({ok:true, ...data}));
  } });
  store.loadRouting = async () => {};
  store.setState({ loaded:true, loading:false, settings:{}, dotsSettingsSection:'dive',
    interfaceLanguage:language, selectedBotId:bot.id, bots:[bot], compactStudio:width < 700 });
  const root = createRoot(d.getElementById('app'));
  const all = selector => [...d.querySelectorAll(selector)];
  const button = label => all('button').find(el => !el.closest('[hidden]') && el.textContent.trim() === label);
  const click = label => {
    const node = button(label);
    assert.ok(node && !node.disabled, 'enabled ' + label);
    flushSync(() => node.click());
  };
  const until = async (label, condition) => {
    for (let i=0; i<150; i++) { await sleep(8); if (condition()) return; }
    assert.fail('timeout waiting for ' + label);
  };
  const fields = () => all('input[data-dive-param]');
  const checkFields = () => {
    assert.deepEqual(fields().map(el => el.value), ru ? ['Поставки','май','PDF'] : ['Deliveries','May','PDF']);
    assert.deepEqual(fields().map(el => el.getAttribute('aria-label')), ru
      ? ['Название отчёта · Шаг 1','Период · Шаг 2','Формат экспорта · Шаг 4']
      : ['Report name · Step 1','Period · Step 2','Export format · Step 4']);
    assert.deepEqual(fields().map(el => el.dataset.diveParam), ['value1','value2','value3']);
    assert.equal(fields()[0].parentElement.parentElement.style.gridTemplateColumns, 'repeat(auto-fit, minmax(min(100%, 172px), 1fr))');
    assert.doesNotMatch(d.body.textContent, /\{\{value|\bvalue[123]\b/u);
  };
  try {
    flushSync(() => root.render(React.createElement(plugin.DotsSettingsPage, { store, t, view:'studio' })));
    const sample = tr('Try sample','Открыть пример');
    const save = tr('Create local draft','Создать локальный черновик');
    const trial = tr('Dry run','Пробный прогон');
    const approve = tr('Review approval','К одобрению');
    const practice = tr('Practice step by step','Пройти по шагам');
    const next = tr('Next','Дальше');
    const check = tr('Check the file format.', 'Проверьте формат файла.');
    await until('sample', () => button(sample));
    await until('library', () => all('select').some(el => [...el.options].some(o => o.value === previous)));
    assert.equal(button(trial), undefined);
    click(sample);
    await until('review', () => button(save));
    click(save);
    await until('selected draft', () => button(trial));
    await until('focus on saved draft', () => d.activeElement?.matches('select') && d.activeElement.value);
    const list = d.activeElement;
    assert.equal(list.options[1].value, previous);
    assert.equal(list.selectedIndex, 2);
    assert.ok(list.selectedOptions[0]?.textContent.includes(tr('Demo · ','Демо · ')));
    assert.match(list.selectedOptions[0].textContent, ru ? /Отчёт по поставкам/ : /Deliveries report/);
    assert.equal(button(sample), undefined);
    assert.equal(button(practice), undefined);
    click(trial);
    checkFields();
    const month = tr('June', 'июнь');
    const field = fields()[1];
    const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set;
    flushSync(() => { setter.call(field, month); field.dispatchEvent(new w.Event('input', { bubbles:true })); });
    click(tr('Preview steps','Показать шаги'));
    await until('preview', () => button(approve));
    assert.ok(d.body.textContent.includes(tr('Filter by June', 'Выбрать период июнь')));
    assert.ok(d.body.textContent.includes(check));
    click(approve);
    assert.ok(!d.body.textContent.includes(month));
    assert.equal(all('input[type="checkbox"]').filter(el => !el.closest('[hidden]')).some(el => el.checked), false);
    click(tr('Approve locally','Одобрить локально'));
    await until('approval', () => button(practice));
    click(practice);
    checkFields();
    click(tr('Start practice','Начать практику'));
    await until('active step', () => button(next));
    const outcome = tr('Expected result','Ожидаемый результат');
    const detail = all('summary').find(node => node.textContent === outcome)?.parentElement;
    assert.ok(detail && !detail.open && detail.textContent.includes(check));
    for (let i=1; i<=4; i++) {
      assert.equal(d.querySelector('progress').value, i);
      click(next);
      await until('next step', () => i === 4 ? button(tr('Finish','Готово')) : d.querySelector('progress')?.value === i+1);
    }
    assert.ok(!d.body.contains(detail) && d.body.textContent.includes(check));
    click(tr('Finish','Готово'));
    await until('finished', () => fields().length);
    checkFields();
    const [preview] = actions.filter(item => item.action === 'skill.trial');
    const start = actions.find(item => item.action === 'practice.start');
    assert.equal(preview.params.value2, month);
    assert.equal(start.params.value2, tr('May', 'май'));
    assert.equal(start.surface, 'list');
    assert.equal(start.consent, false);
    assert.equal(start.voiceConsent, undefined);
    assert.equal(actions.find(item => item.action === 'skill.approve').cloud, false);
    const { skills } = await dive.handle({ method:'GET', query:new URLSearchParams({ skills:'1', botId:bot.id }) });
    assert.equal(skills.length, 2);
    const saved = skills.find(item => item.source === 'demo');
    assert.equal(saved.id, list.value);
    assert.equal(saved.cloud, false);
    assert.equal(JSON.stringify(skills).includes(month), false);
    flushSync(() => { list.value = previous; list.dispatchEvent(new w.Event('change', { bubbles:true })); });
    click(trial);
    assert.deepEqual(fields().map(el => el.value), ['']);
    assert.ok(fields()[0].getAttribute('aria-label').includes(tr('Find articles on ___', 'Найти статьи по теме ___')));
    assert.equal(d.body.textContent.includes(check), false);
    assert.equal(button(practice), undefined);
    assert.deepEqual(unexpected, []);
    results.push({ width, language, steps:4, selectedSecond:true, focused:true, prefilled:3, otherSkillBlank:true,
      localOnly:true, ownerEditsPersisted:false });
  } finally { flushSync(() => root.unmount()); store.dispose(); await dive.dispose(); w.close(); }
}
console.log(JSON.stringify({ kind:'production React + jsdom, viewport state only, no layout', results }, null, 2));

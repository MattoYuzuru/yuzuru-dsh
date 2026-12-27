#!/usr/bin/env node
// Optional owner UI regression. Same external React/jsdom deps as scripts/qa-preview/history.mjs.
// node test/autonomy-chat-ui.mjs /path/to/qa-deps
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

const dataDir = await mkdtemp(join(tmpdir(), 'dots-assigned-ui-'));
const sent = [], requests = [], calls = [], unexpected = [];
const runtime = await createProactiveBotsRuntime({}, { dataDir }, {
  env: {}, dbPath: ':memory:', forensicJsonlPath: null,
  fetchImpl: async () => { throw new Error('offline'); },
  workerInvoker: async options => {
    calls.push(options);
    return { bodyMarkdown: JSON.stringify({ outcome: 'submitted', note: 'Checked the sample', refs: [] }),
      tokensIn: 100, tokensOut: 20 };
  },
});
const { repository, features: { autonomy }, http } = runtime;
const botId = 'bot_prime', bot = await repository.getBot(botId);
const other = await repository.saveBot({ id: 'other', name: 'Other', status: 'active' });
const add = (role, text, extras = {}) => repository.appendChatMessage({ botId, role, text, runId: 'pair', ...extras });
const question = await add('user', 'Compare the two proposals');
const answer = await add('assistant', 'Both proposals include two sections', { metadata: { beat: 'single' } });
const getMissions = () => repository.listMissions({ botId });
const post = body => autonomy.handle({ method: 'POST', body: { area: 'assignments', ...body } });
const control = (m, action, changes) => post({ missionId: m.id, expectedRevision: m.revision, action, ...changes });
const t = key => plugin.LOCALES.ru[key] || key;
const store = new plugin.DotsClientStore({ t, fetchImpl: async (url, opts) => {
  const request = new Request(new URL(url, 'https://dots.invalid/'), opts);
  if (url.startsWith('/api/proactive-bots/missions')) return http.handleMissions(request);
  if (url.startsWith('/api/proactive-bots/autonomy')) {
    if (opts.body) requests.push(JSON.parse(opts.body));
    return http.handleFeature('autonomy', request);
  }
  unexpected.push(url);
  throw new Error('unexpected request');
} });
store.triggerBot = async (id, payload) => { sent.push({ id, text: payload.promptOverride }); };
await post({ action: 'create', botId: other.id, title: 'Other task', objective: 'Different chat', successCriteria: ['One'] });
store.setState({ loaded: true, loading: false, compactStudio: true, rightPanelOpen: false, interfaceLanguage: 'ru',
  selectedBotId: botId, bots: [bot, other], botDetailsById: { [botId]: { manifest: bot } },
  chatMessagesByBot: { [botId]: [question, answer] }, missions: await repository.listMissions() });
const off = runtime.eventBus.subscribeTopic('mission/updated', frame => store.applyFrame(frame));
const root = createRoot(d.getElementById('app'));
const one = selector => d.querySelector(selector);
const panel = () => one('dialog.da-dialog[open]');
const composer = () => one('.dots-composer-input');
const command = text => {
  type(composer(), text);
  flushSync(() => composer().dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: 'Enter', cancelable: true })));
};
const type = (input, value) => {
  assert.ok(input && !input.disabled);
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
  flushSync(() => { set.call(input, value); input.dispatchEvent(new w.Event('input', { bubbles: true })); });
};
const field = label => one('[aria-label="' + label + '"]');
const button = label => [...(panel() || d).querySelectorAll('button')]
  .find(el => !el.closest('[hidden]') && el.textContent.trim() === label);
const click = node => {
  const el = typeof node === 'string' ? button(node) : node;
  assert.ok(el && !el.disabled, 'enabled ' + node);
  flushSync(() => el.click());
};
const wait = async (check, label) => {
  for (let n = 0; n < 100; n++) { await sleep(8); if (check()) return; }
  assert.fail('timeout waiting for ' + label);
};
const open = () => {
  click(one('.dots-chat-topbar-right button[aria-expanded]'));
  click('Поручения');
  assert.ok(panel());
  assert.doesNotMatch(panel().textContent, /Other task|Different chat/);
};
const goal = 'Цель и ограничения';
const criteria = 'Критерии готовности · каждый с новой строки';
const view = activeView => flushSync(() => store.setActiveView(activeView));
const language = interfaceLanguage => flushSync(() => store.setState({ interfaceLanguage }));
try {
  flushSync(() => root.render(React.createElement(plugin.DotsStudioPage, { store, t })));
  type(composer(), 'An unrelated question');
  open();
  click('Новое поручение');
  click('Последний ответ');
  await wait(() => field(goal)?.value === answer.text, 'last answer');
  assert.deepEqual(requests[0], { area: 'assignments', action: 'excerpt', botId, role: 'assistant', messageId: answer.id });
  assert.equal(button('Проверить условия').disabled, true);
  flushSync(() => panel().dispatchEvent(new w.Event('cancel', { cancelable: true })));
  click('Продолжить редактирование');
  assert.equal(field(goal).value, answer.text);
  click('Закрыть');
  click('Закрыть без сохранения');
  assert.equal(panel(), null);
  assert.equal(composer().value, 'An unrelated question');
  assert.equal((await getMissions()).length, 0);

  command('Поставь это поручением');
  await wait(() => button('Мой последний вопрос'), 'command entry');
  click('Мой последний вопрос');
  await wait(() => field(goal)?.value === question.text, 'last message');
  type(field(criteria), 'Price\nPrice');
  assert.equal(button('Проверить условия').disabled, true);
  type(field(criteria), 'Price\nTiming');
  click('Проверить условия');
  assert.match(panel().textContent, /Без срока/);
  assert.equal((await getMissions()).length, 0);
  language('en');
  assert.ok(button('Confirm schedule'));
  click('Back');
  assert.equal(field('Goal and constraints').value, question.text);
  click('Save draft');
  await wait(() => button('Review and schedule'), 'draft');
  const [draft] = await getMissions();
  assert.equal(draft.status, 'draft');
  assert.equal(one('.da-status').textContent, 'Draft');
  assert.equal(composer().value, '');
  click('Review and schedule');
  assert.equal((await getMissions())[0].status, 'draft');
  await control(draft, 'edit', { title: 'Updated elsewhere' });
  await wait(() => !button('Confirm schedule') && button('Review and schedule'), 'revision invalidation');
  click('Edit');
  type(field('Title'), 'Unsent local changes');
  await control((await getMissions())[0], 'edit', { title: 'Current title' });
  await wait(() => button('Save changes')?.disabled, 'edit conflict');
  assert.equal(field('Title').value, 'Unsent local changes');
  click('Discard changes');
  const prefs = await autonomy.handle({ method: 'GET', query: new URLSearchParams({ area: 'initiative', botId }) });
  assert.equal(prefs.profiles[0].style, 'off');
  await post({ area: 'initiative', action: 'set_style', style: 'prepare', version: prefs.profiles[0].version, botId });
  click('Review and schedule');
  click('Confirm schedule');
  await wait(() => button('Run one step'), 'activated assignment');
  assert.equal(calls.length, 0);
  assert.equal(sent.length, 0);
  assert.equal((await getMissions())[0].status, 'active');
  await wait(() => button('Go to assignment'), 'local plan');
  click('Collapse');
  click('Go to assignment');
  assert.equal(d.activeElement.id, 'dots-chat-assignment-' + draft.id);
  assert.ok(button('Run one step'));
  click('Hide until it changes');
  await wait(() => !button('Go to assignment'), 'hide plan');
  const hidden = await autonomy.handle({ method: 'GET', query: new URLSearchParams({ area: 'initiative', view: 'today' }) });
  assert.equal(hidden.profiles.find(p => p.botId === botId).hiddenCount, 1);
  assert.equal(hidden.items.length, 0);
  click('Close');
  click(one('.dots-today-link'));
  await wait(() => one('.dots-today-assignments'), 'shared visibility');
  assert.equal(one('.dots-initiative'), null);
  view('bot');
  language('ru');
  open();
  language('en');
  click('Details');
  click('Run one step');
  await wait(() => panel().textContent.includes('Checked the sample'), 'visible step result');
  await autonomy.assignments.idle();
  assert.equal(calls[0].readOnly, true);
  assert.equal(calls[0].onToolCall('bot_access', { action: 'status' }).abort, false);
  assert.equal(calls[0].onToolCall('bot_trigger_now', {}).abort, true);
  click('Close');
  click(one('.dots-today-link'));
  await wait(() => one('.dots-today-assignments'), 'Today');
  assert.match(one('.dots-today-assignments').textContent, /Checked the sample/);
  const shortcut = one('.dots-today .dots-today-row');
  assert.match(shortcut.textContent, /Current title/);
  click(shortcut);
  await wait(() => button('Run one step'), 'Today result shortcut');
  click('Collapse');
  click(shortcut);
  await wait(() => button('Run one step'), 'same result after collapse');
  click('Run one step');
  await wait(() => button('Accept result'), 'ready in Today');
  await autonomy.assignments.idle();
  view('bot');
  language('ru');
  open();
  click('Подробнее');
  click('Вернуть на доработку');
  assert.match(panel().textContent, /Результаты следующих шагов останутся прежними/);
  type(one('dialog .dots-field textarea'), 'В первой смете уточни НДС');
  click('Вернуть и приостановить');
  await wait(() => button('Продолжить') && panel().textContent.includes('В первой смете уточни НДС'), 'first revision');
  click('Вернуть на доработку');
  type(one('dialog .dots-field textarea'), 'Не округляй время');
  click('Вернуть и приостановить');
  await wait(() => button('Продолжить') && panel().textContent.includes('Не округляй время'), 'second revision');
  assert.match(panel().textContent, /В первой смете уточни НДС/);
  click('Продолжить');
  await wait(() => button('Выполнить шаг'), 'resume revisions');
  click('Выполнить шаг');
  await wait(() => calls.length === 3 && button('Выполнить шаг') && !button('Выполнить шаг').disabled, 'first revised');
  assert.match(calls[2].prompt, /В первой смете уточни НДС/);
  assert.doesNotMatch(calls[2].prompt, /Не округляй время/);
  click('Выполнить шаг');
  await wait(() => button('Принять результат'), 'revised assignment');
  assert.match(calls[3].prompt, /Не округляй время/);
  assert.doesNotMatch(calls[3].prompt, /В первой смете уточни НДС/);
  click('Принять результат');
  await wait(() => panel().textContent.includes('Принято'), 'accepted');
  assert.equal((await getMissions())[0].status, 'completed');
  click('Закрыть');

  command('Поставь поручение: Проверить версии\nКритерии:\nСверить даты');
  await wait(() => field(goal)?.value === 'Проверить версии', 'free text draft');
  assert.equal(field(criteria).value, 'Сверить даты');
  type(field(criteria), 'Сверить даты\nСравнить');
  type(field('Срок (необязательно)'), new Date(Date.now() + 1800000).toISOString().slice(0, 16));
  click('Проверить условия');
  assert.match(panel().textContent, /последний шаг не начнётся/);
  click('Назад');
  type(field('Срок (необязательно)'), '');
  click('Проверить условия');
  const confirm = button('Подтвердить запуск');
  flushSync(() => { confirm.click(); confirm.click(); });
  await wait(() => button('Отменить поручение'), 'schedule');
  assert.equal((await getMissions()).length, 2);
  click('Отменить поручение');
  click('Подтвердить отмену');
  await wait(() => panel().textContent.includes('Отменено'), 'cancel');
  await autonomy.assignments.tick();
  await autonomy.assignments.idle();
  assert.equal(calls.length, 4);
  click('Закрыть');

  // The actual command, editor, review and owner API must agree on one
  // instant. Force a non-integral offset and a date outside the current year.
  const settings = store.state.settings;
  const zone = defaultTimezone => flushSync(() => store.setState({ settings: { ...settings, defaultTimezone } }));
  zone('Asia/Kathmandu');
  const year = new Date().getUTCFullYear() + 2;
  const brief = 'Подготовь сводку к 15 января ' + year + ' в 10:00';
  const deadlineField = 'Срок (необязательно)';
  const startField = 'Начало · можно сразу';
  const cadenceField = 'Интервал между шагами в минутах · от 15 до 43 200';
  const offer = () => [...panel().querySelectorAll('button')].find(el => /^(Подставить срок из цели|Use deadline from goal)/.test(el.textContent));
  const count = requests.filter(r => r.action === 'create').length;
  command('Поставь поручение: ' + brief + '\nКритерии:\nИсточники\nВыводы');
  await wait(() => field(goal)?.value === brief, 'goal with deadline');
  assert.equal(field(deadlineField).value, '');
  assert.match(offer().textContent, new RegExp('15 янв.*' + year + '.*10:00'));
  assert.match(panel().textContent, /Asia\/Kath?mandu/);
  click('Проверить условия');
  assert.match(panel().textContent, /Без срока/);
  click('Назад');
  type(field(goal), 'Подготовь сводку к завтрашнему дню');
  assert.equal(offer(), undefined);
  assert.match(panel().textContent, /Укажите даты здесь.*завтра к 18:30/);
  // Advance only the client clock, with no rerender between preview and click.
  const realNow = w.Date.now;
  try {
    let now = Date.parse(year + '-01-01T23:59:00+05:45');
    w.Date.now = () => now;
    type(field(goal), 'Подготовь сводку завтра к 18:30');
    const yesterday = offer();
    assert.match(yesterday.textContent, /2 янв/);
    now += 60_000;
    click(yesterday);
    assert.equal(field(deadlineField).value, '');
    assert.match(offer().textContent, /3 янв/);
    type(field(goal), 'Подготовь сводку сегодня к 00:01');
    const expiring = offer();
    now += 60_000;
    click(expiring);
    assert.equal(field(deadlineField).value, '');
    assert.equal(offer(), undefined);
    type(field(goal), 'Подготовь сводку сегодня к 00:02');
    click(offer());
    click('Проверить условия');
    now += 60_000;
    click('Подтвердить запуск');
    assert.match(panel().textContent, /Перед запуском измените срок/);
    assert.equal(button('Подтвердить запуск').disabled, true);
    click('Назад');
    type(field(deadlineField), '');
  } finally { w.Date.now = realNow; }
  type(field(goal), 'Prepare a summary by tomorrow 5pm');
  language('en');
  assert.match(offer().textContent, /^Use deadline from goal .*17:00/);
  language('ru');
  type(field(goal), brief);
  type(field(startField), year + '-01-15T10:00');
  assert.equal(offer(), undefined);
  type(field(startField), year + '-01-15T09:00');
  type(field(deadlineField), year + '-01-16T08:30');
  assert.equal(offer(), undefined);
  type(field(goal), 'Подготовь сводку завтра к 18:30');
  assert.equal(field(deadlineField).value, year + '-01-16T08:30');
  type(field(goal), brief);
  type(field(deadlineField), '');
  click(offer());
  assert.equal(field(deadlineField).value, year + '-01-15T10:00');
  assert.equal(d.activeElement, field(deadlineField));
  assert.equal(field(startField).value, year + '-01-15T09:00');
  assert.equal(field(cadenceField).value, '1440');
  assert.equal(offer(), undefined);
  assert.match(panel().textContent, /последний шаг не начнётся/);
  click('Подставить 45 мин');
  type(field(goal), 'Подготовь сводку');
  assert.equal(field(deadlineField).value, year + '-01-15T10:00');
  type(field(goal), brief);
  zone('UTC');
  assert.match(panel().textContent, /Часовой пояс Dots изменился/);
  click('Проверить условия');
  assert.match(panel().textContent, new RegExp('Срок · 15 янв.*' + year + '.*10:00.*Asia/Kath?mandu'));
  assert.doesNotMatch(panel().textContent, /последний шаг не начнётся/);
  assert.equal(requests.filter(r => r.action === 'create').length, count);
  assert.equal((await getMissions()).length, 2);
  assert.equal(sent.length, 0);
  assert.equal(calls.length, 4);
  click('Подтвердить запуск');
  await wait(() => button('Отменить поручение'), 'schedule with selected deadline');
  const scheduled = (await getMissions()).find(m => m.objective === brief);
  assert.equal(requests.filter(r => r.action === 'create').length, count + 1);
  assert.equal(scheduled.status, 'active');
  assert.equal(scheduled.nextCheckAt, year + '-01-15T03:15:00.000Z');
  assert.equal(scheduled.deadlineAt, year + '-01-15T04:15:00.000Z');
  assert.equal(scheduled.assignment.cadenceMinutes, 45);
  await autonomy.assignments.tick();
  await autonomy.assignments.idle();
  assert.equal(calls.length, 4);
  click('Изменить');
  type(field(deadlineField), '');
  assert.equal(offer(), undefined);
  click('Отменить изменения');
  click('Закрыть');
  zone(settings?.defaultTimezone);

  command('Что означает «в работу»?');
  assert.deepEqual(sent, [{ id: botId, text: 'Что означает «в работу»?' }]);
  flushSync(() => store.setReplyTarget(botId, { messageId: question.id, quote: 'Compare', role: 'user' }));
  command('В работу');
  assert.equal(panel(), null);
  assert.equal(composer().value, 'В работу');
  assert.equal(sent.length, 1);
  flushSync(() => store.clearReplyTarget(botId));
  command('В работу');
  await wait(() => field(goal), 're-entry');
  assert.equal(field(goal).value, '');
  flushSync(() => store.setState({ selectedBotId: other.id }));
  assert.equal(panel(), null);
  flushSync(() => store.setState({ selectedBotId: botId }));
  assert.equal(composer().value, '');
  assert.equal(panel(), null);
  assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ kind: 'React production + jsdom, owner HTTP, simulated worker', requests: requests.map(r => r.action),
    calls: calls.length, assignments: (await getMissions()).map(m => m.status), chats: sent.length,
    deadline: { start: scheduled.nextCheckAt, end: scheduled.deadlineAt, cadenceMinutes: scheduled.assignment.cadenceMinutes } }));
} finally {
  flushSync(() => root.unmount());
  store.dispose();
  off();
  w.close();
  await runtime.dispose();
  await rm(dataDir, { recursive: true, force: true });
}

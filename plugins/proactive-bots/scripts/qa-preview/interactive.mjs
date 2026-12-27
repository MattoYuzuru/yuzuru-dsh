import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { seedGallery } from './scenario.mjs';
import { exerciseForms } from './forms.mjs';
import { exerciseGuide } from './try-guide.mjs';

function enter(page, el, value) {
  const { w } = page;
  const proto = el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : el.tagName === 'INPUT'
    ? w.HTMLInputElement.prototype : w.HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  el.dispatchEvent(new w.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

async function exerciseCommands({ stats, mount, until, countProviderCalls, commands, requests }) {
  const page = mount('?lang=ru&compact');
  try {
    const composer = await until(() => page.find('.dots-composer-input'), 'the composer');
    const previousCalls = countProviderCalls();
    const posts = () => requests.filter(req => req.method === 'POST' && req.path.endsWith('/bots')).length;
    for (const [command, label] of [['/опрос', 'Как ответить?'], ['/места', 'Северный ветер']]) {
      const before = posts();
      enter(page, composer, '/');
      const button = await until(() => [...page.d.querySelectorAll('.dots-card-example')]
        .find(node => node.textContent.startsWith(command)), 'hint for ' + command);
      button.click();
      await until(() => composer.value === button.title, 'command draft');
      assert.equal(posts(), before);
      if (!commands) continue;
      const seen = new Set([...page.d.querySelectorAll('.dots-surface-card')]);
      const send = await until(() => page.find('.dots-send-dsh:not(.is-stop):enabled'), 'ready to send command');
      send.click();
      await until(() => [...page.d.querySelectorAll('.dots-surface-card')]
        .some(node => !seen.has(node) && node.textContent.includes(label)), 'local response to ' + command);
      await until(() => !page.find('.dots-send-dsh.is-stop') && !composer.value, 'local command finished');
      assert.equal(posts(), before + 1);
    }
    stats.commandDrafts = true;
    assert.equal(countProviderCalls(), previousCalls);
    if (commands) stats.localCommands = { commands: 2, providerCalls: 0 };
  } finally { page.close(); }
}

export async function exerciseInteractive({ plugin, runtime, stats, requests, mount, until, full, commands, countProviderCalls }) {
  const { message, delivery } = await seedGallery(runtime, plugin);
  const post = () => requests.filter(req => req.method === 'POST' && req.path.endsWith('/surfaces'));
  const chat = mount();
  const botId = 'bot_prime';
  try {
    const { d, find, w } = chat;
    const source = await until(() => find('[data-message-id="' + message.id + '"] .dots-surface-card'), 'seat map');
    const seats = [...source.querySelectorAll('.dots-surface-seat')];
    assert.equal(seats.length, 30);
    assert.equal(source.querySelectorAll('.dots-surface-seat:disabled').length, 6);
    assert.equal(source.querySelector('.dots-surface-theatre').dataset.screen, 'top');
    assert.equal(source.querySelectorAll('.dots-surface-types > span').length, 4);
    assert.equal(source.querySelector('.dots-surface-review').disabled, true);
    seats[1].focus();
    seats[1].dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.equal(d.activeElement, seats[2]);
    seats[12].click();
    await until(() => seats[12].getAttribute('aria-pressed') === 'true', 'first seat');
    seats[13].click();
    await until(() => source.querySelectorAll('.dots-surface-seat[aria-pressed=true]').length === 2, 'two seats');
    source.querySelector('.dots-surface-review').click();
    const edit = await until(() => source.querySelector('.dots-surface-edit'), 'seat review');
    assert.match(source.textContent.replace(/\s/g, ''), /1500/);
    edit.click();
    await until(() => source.querySelector('.dots-surface-seat[aria-pressed=true]'), 'reversible selection');
    assert.equal(post().length, 0);
    source.querySelector('.dots-surface-seat[aria-pressed=true]').click();
    await until(() => source.querySelectorAll('.dots-surface-seat[aria-pressed=true]').length === 1, 'one seat');
    source.querySelector('.dots-surface-review').click();
    const submit = await until(() => source.querySelector('.dots-surface-submit'), 'explicit send');
    submit.click();
    submit.click();
    await until(() => post().length, 'seat response via owner endpoint');
    assert.equal(post().length, 1);
    assert.equal(post()[0].status, 200);
    const rows = await runtime.repository.listChatMessages(botId);
    const replies = rows.filter(m => m.metadata?.replyTo?.messageId === message.id);
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /ряд 3, место 2 · комфорт \(750 RUB\)/);
    assert.equal(replies[0].metadata?.tainted, true);
    assert.equal(rows.filter(m => m.role === 'assistant' && m.runId === replies[0].runId).length, 1);
    await until(() => find('[data-message-id="' + replies[0].id + '"] .dots-msg-reply-quote'), 'visible threaded reply');
    stats.seats = { cells: seats.length, classes: 4, explicitSend: true, oneReply: replies.length };
  } finally { chat.close(); }

  const next = mount('?lang=en&compact&dark');
  try {
    const source = await until(() => next.find('[data-message-id="' + message.id + '"] .dots-surface-card'), 'restored receipt');
    assert.match(source.textContent, /Sent to chat/);
    assert.equal(source.querySelector('button'), null);
    stats.receiptRemounted = true;
    await until(() => next.find('.dots-studio-v2.is-compact'), 'narrow DSH workspace');
    assert.equal(next.find('.dots-panel-scrim'), null);
    next.find('.dots-chat-topbar-right > button:last-child').click();
    await until(() => next.find('.dots-panel-scrim'), 'navigation drawer');
    next.d.dispatchEvent(new next.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await until(() => !next.find('.dots-panel-scrim'), 'drawer dismissal');
    stats.compactDrawer = true;
    next.find('.dots-today-link').click();
    const req = await until(() => next.find('.dots-today-decisions .dots-today-row'), 'pending decision');
    assert.match(req.textContent, /Добавить в план/);
    req.click();
    await until(() => next.d.body.textContent.includes('Календарь не подключён'), 'focused request');
    assert.equal((await runtime.repository.getApproval('apr_qa_dependable')).status, 'pending');
    next.find('.dots-global-bar .dots-rpanel-back').click();
    const change = await until(() => [...next.d.querySelectorAll('.dots-today-changes .dots-today-row')]
      .find(row => row.textContent.includes(delivery.title)), 'Today activity');
    change.click();
    const inbox = await until(() => next.find('article.dots-feed-item'), 'focused inbox');
    assert.match(inbox.textContent, /Интервальные повторения/);
    next.find('.dots-global-bar .dots-rpanel-back').click();
    await until(() => next.find('.dots-today'), 'Today again');
    if (full) {
      const row = await until(() => next.find('.dots-today-assignments .da-open'), 'real assignment');
      row.click();
      await until(() => row.getAttribute('aria-expanded') === 'true', 'assignment details');
      stats.assignment = true;
    }
    next.find('.dots-today-links button:last-child').click();
    const settings = await until(() => next.find('select.dots-settings-select'), 'compact settings nav');
    const names = [...settings.options].map(o => o.value);
    const must = ['general', 'models', 'surfaces', 'voice', 'alerts', 'integrations', 'reset'];
    if (full) must.push('trust', 'autonomy', 'remote', 'dive');
    for (const id of must) assert.ok(names.includes(id), 'Missing settings category ' + id);
    for (const name of names) {
      enter(next, settings, name);
      const pane = await until(() => next.find('[data-dots-pane="' + name + '"]:not([hidden])'), 'visible section ' + name);
      if (name === 'surfaces') assert.match(pane.textContent, /\/seats/);
      if (name === 'voice') assert.match(pane.textContent, /AI/);
      assert.equal(next.d.querySelectorAll('[data-dots-pane]:not([hidden])').length, 1);
      await delay(45);
    }
    stats.today = ['decisions', 'inbox', 'settings'];
    stats.settingsPanes = names;
  } finally { next.close(); }

  const { buildSurfaceFence } = await import(new URL('core/surfaces/protocol.js', plugin));
  const form = await runtime.repository.appendChatMessage({ botId, role: 'assistant', text: buildSurfaceFence({ fields: [
    { label: 'Subject', options: ['Coding', 'Analytics'] }, { label: 'Days', multiple: true, options: ['Friday', 'Monday'] },
    { label: 'Topic' },
  ] }) });
  const quiz = mount('?lang=en&dark');
  try {
    const root = await until(() => quiz.find('[data-message-id="' + form.id + '"] .dots-surface-card'), 'question form');
    const choices = root.querySelectorAll('.dots-surface-option');
    for (const choice of choices) {
      choice.click();
      await until(() => choice.getAttribute('aria-pressed') === 'true', 'selected ' + choice.textContent);
    }
    enter(quiz, root.querySelector('.dots-surface-input'), 'Cohorts');
    await until(() => !root.querySelector('.dots-surface-review').disabled, 'filled questions');
    root.querySelector('.dots-surface-review').click();
    const submit = await until(() => root.querySelector('.dots-surface-submit'), 'question review');
    assert.match(root.textContent, /Analytics/);
    assert.doesNotMatch(root.textContent, /Coding/);
    submit.click();
    await until(() => post().length === 2, 'question response via owner endpoint');
    const reply = (await runtime.repository.listChatMessages(botId)).find(m => m.metadata?.replyTo?.messageId === form.id);
    assert.equal(reply.text, 'Subject — Analytics\nDays — Friday, Monday\nTopic — Cohorts');
    stats.questions = true;
  } finally { quiz.close(); }

  await exerciseCommands({ stats, mount, until, countProviderCalls, commands, requests });
  if (commands) await exerciseForms({ stats, mount, until, countProviderCalls, requests, runtime, enter });
  if (full) await exerciseGuide({ stats, mount, until, countProviderCalls, requests, enter });

  const presets = mount('?lang=ru&view=presets');
  try {
    const first = await until(() => presets.find('button[data-preset="morning-chief"]'), 'preset gallery');
    assert.ok(presets.d.querySelectorAll('.dots-preset-card').length >= (full ? 10 : 6));
    first.click();
    const name = await until(() => presets.find('.dots-preset-detail input[type=text]'), 'configure a preset');
    const schedule = presets.d.querySelectorAll('.dots-preset-controls select')[1];
    assert.equal(schedule.value, 'manual');
    const language = presets.find('.dots-preset-language');
    assert.equal(language.value, 'ru');
    enter(presets, language, 'en');
    enter(presets, name, 'Тестовый помощник');
    enter(presets, presets.find('.dots-preset-detail textarea'), 'Понедельник и пятница');
    enter(presets, schedule, 'weekdays');
    const time = await until(() => presets.find('.dots-preset-detail input[type=time]'), 'weekday schedule');
    enter(presets, time, '10:15');
    await delay(20);
    presets.find('.dots-preset-create').click();
    await until(() => !presets.find('.dots-modal') && presets.find('.dots-center-identity-name')?.textContent === 'Тестовый помощник',
      'created preset chat');
    const created = (await runtime.repository.listBots()).find(b => b.name === 'Тестовый помощник');
    assert.equal(created.status, 'active');
    const [trigger] = await runtime.repository.getTriggers(created.id);
    if (full) {
      assert.equal(trigger.cron.expression, '15 10 * * 1-5');
      assert.match(trigger.promptTemplate, /Понедельник и пятница/);
      assert.match(trigger.promptTemplate, /Use English/);
    }
    stats.preset = { created: true, schedule: trigger.cron.expression };
  } finally { presets.close(); }
}


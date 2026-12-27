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
    const key = (node, key) => node.dispatchEvent(new page.w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }));
    const previousPosts = posts();
    composer.focus();
    enter(page, composer, '/');
    const first = await until(() => page.find('.dots-card-example'), 'card suggestions');
    assert.equal(page.find('.dots-send-dsh:not(.is-stop)').disabled, true);
    key(composer, 'Enter');
    assert.equal(page.d.activeElement, first);
    key(first, 'ArrowRight');
    const second = page.d.querySelectorAll('.dots-card-example')[1];
    assert.equal(page.d.activeElement, second);
    key(second, 'Escape');
    await until(() => !page.find('.dots-card-example'), 'dismissed examples');
    assert.equal(page.d.activeElement, composer);
    assert.equal(composer.value, '');
    assert.equal(posts(), previousPosts);
    stats.commandKeyboard = true;
    for (const [label, prefix] of [['Найти в переписке', 'Поищи в нашей переписке. '], ['Без памяти', 'Без памяти. ']]) {
      enter(page, composer, '/');
      const use = await until(() => [...page.d.querySelectorAll('.dots-card-example')]
        .find(node => node.textContent === label), 'memory draft ' + label);
      use.click();
      await until(() => composer.value === prefix && page.find('.dots-memory-turn'), 'visible memory prefix');
      assert.equal(page.find('.dots-send-dsh:not(.is-stop)').disabled, true);
      key(composer, 'Enter');
      assert.equal(posts(), previousPosts);
      enter(page, composer, prefix + 'Назови три маршрута.');
      await until(() => page.find('.dots-send-dsh:not(.is-stop):enabled'), 'question ready');
      enter(page, composer, '');
      await until(() => !page.find('.dots-memory-turn'), 'memory hint removed');
    }
    assert.equal(posts(), previousPosts);
    stats.memoryShortcuts = { prefixes: 2, posts: 0 };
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
      const { rawMarkdown } = await runtime.repository.getSoul(created.id);
      assert.match(rawMarkdown, /Понедельник и пятница/);
      assert.match(rawMarkdown, /Отвечай на английском/);
      assert.doesNotMatch(trigger.promptTemplate, /Понедельник и пятница/);
    }
    stats.preset = { created: true, schedule: trigger.cron.expression };
  } finally { presets.close(); }
}

export async function exercisePresetEditing({ stats, mount, until, countProviderCalls, requests, runtime }) {
  const calls = countProviderCalls();
  const posts = () => requests.filter(r => r.method === 'POST');
  for (const lang of ['ru', 'en']) {
    const ru = lang === 'ru';
    const page = mount('?view=presets&lang=' + lang + (ru ? '&compact=320' : '&dark'));
    const { find, d } = page;
    const click = async selector => (await until(() => find(selector), selector)).click();
    const before = posts().length;
    try {
      await until(() => find('.dots-preset-card'), 'preset list');
      const ids = [...d.querySelectorAll('.dots-preset-card')].map(button => button.dataset.preset);
      assert.equal(ids.length, 10);
      const filter = find('.dots-presets input[type=search]');
      enter(page, filter, ru ? 'почта' : 'email');
      await until(() => d.querySelectorAll('.dots-preset-card').length === 1, 'find by task');
      assert.equal(find('.dots-preset-card').dataset.preset, 'inbox-radar');
      enter(page, filter, '');
      await until(() => d.querySelectorAll('.dots-preset-card').length === 10, 'clear search');
      const start = () => click('[data-preset=learning-guide]');
      await start();
      const brief = await until(() => find('.dots-preset-detail textarea'), 'optional preferences');
      const text = ru ? 'Один пример.' : 'One example.';
      enter(page, brief, text);
      await click('.dots-preset-example button');
      await until(() => brief.value.startsWith(text + '\n'), 'added only after a click');
      await click('.dots-preset-example button');
      await until(() => brief.value === text, 'undo preserves other text');
      await click('.dots-preset-detail .dots-rpanel-back');
      for (const id of ids) {
        await click('[data-preset="' + id + '"]');
        await click('.dots-preset-document summary');
        const document = find('.dots-preset-document');
        assert.ok(document.open);
        assert.match(document.textContent, ru ? /Как работать/ : /How to work/);
        const example = find('.dots-preset-starter').textContent.split(ru ? '«' : '“')[1].slice(0, -1);
        assert.ok(!document.textContent.includes(example));
        assert.equal(find('.dots-preset-schedule').value, 'manual');
        await click('.dots-preset-detail .dots-rpanel-back');
      }
      await start();
      await until(() => find('.dots-preset-detail textarea')?.value === text, 'draft restored after comparing presets');
      const name = ru ? 'Проверка редактора' : 'Editing test';
      enter(page, find('.dots-preset-detail input[type=text]'), name);
      enter(page, find('.dots-preset-language'), ru ? 'en' : 'ru');
      await click('.dots-preset-document summary');
      await click('.dots-preset-document button');
      const editor = await until(() => find('.dots-instruction-editor'), 'all instructions editable');
      assert.match(editor.value, ru ? /Отвечай на английском/ : /Use Russian/);
      assert.ok(editor.value.includes(text));
      assert.equal(d.activeElement, editor);
      const original = editor.value;
      enter(page, editor, '');
      await until(() => find('.dots-preset-create:disabled'), 'blank instructions rejected');
      await click('.dots-preset-revert');
      await until(() => find('.dots-preset-detail textarea')?.value === text, 'restored preference fields');
      assert.equal(find('.dots-preset-language').value, ru ? 'en' : 'ru');
      let expected = original;
      if (ru) {
        await click('.dots-preset-document summary');
        await click('.dots-preset-document button');
        const editable = await until(() => find('.dots-instruction-editor'), 'edit restored document');
        assert.equal(editable.value, original);
        expected = '## Проверка\n\n- Покажи **один** пример.';
        enter(page, editable, expected);
        await click('.dots-preset-tools button');
        await until(() => find('.dots-preset-document strong.dots-md-strong') || find('.dots-preset-document .dots-settings-markdown strong'), 'Markdown preview');
      }
      assert.equal(posts().length, before);
      await click('.dots-preset-create');
      await until(() => find('.dots-center-identity-name')?.textContent === name, 'created bot');
      const bot = (await runtime.repository.listBots()).find(b => b.name === name);
      assert.equal((await runtime.repository.getSoul(bot.id)).rawMarkdown, expected);
      assert.deepEqual(await runtime.repository.getTriggers(bot.id), []);
      await click('.dots-center-identity');
      await click('.dots-profile-pill:nth-child(2)');
      const edit = '.dots-profile-block:has(.dots-soul-preview) .dots-card-head button:enabled';
      await click(edit);
      const input = await until(() => find('.dots-instruction-editor'), 'profile editor');
      assert.equal(input.value, expected);
      enter(page, input, 'discard');
      await click('.dots-preset-tools .dots-btn-ghost');
      await click(edit);
      const again = await until(() => find('.dots-instruction-editor'), 'cancelled edit');
      assert.equal(again.value, expected);
      assert.equal(posts().length, before + 1);
      const next = ru ? '## Задача\n\nТеперь два примера.' : '## Task\n\nNow two examples.';
      enter(page, again, next);
      await click('.dots-preset-tools .dots-btn-primary:enabled');
      await until(() => find('.dots-soul-preview')?.textContent.includes(ru ? 'Теперь два' : 'Now two'), 'saved Markdown');
      const saved = await runtime.repository.getSoul(bot.id);
      assert.equal(saved.rawMarkdown, next);
      assert.equal(saved.version, 2);
      assert.equal(posts().length, before + 2);
      assert.equal(countProviderCalls(), calls);
      stats[lang + 'PresetEditing'] = { inspected: ids.length, providerCalls: 0, writes: ['create', 'save'] };
    } finally { page.close(); }
  }
}

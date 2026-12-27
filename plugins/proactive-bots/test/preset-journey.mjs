// One isolated profile per process. Run via scripts/qa-preview/smoke.mjs <deps> --empty --preset-journey=<id>.
import assert from 'node:assert/strict';
import { listBotTemplates } from '../core/domain/templates.js';

const journeys = {
  'choice-guide': ['ru', 'сравнить тарифы', 'Семейный бюджет', 'Сравнивай полную стоимость за месяц.'],
  'writing-editor': ['en', 'edit my text', 'Parent newsletter', 'Keep any times and room numbers.'],
  'meeting-notes': ['ru', 'итоги созвона', 'Секретарь кружка', 'Отмечай, где мы не договорились о сроке.'],
  'inbox-radar': ['ru', 'разобрать почту', 'Подготовка праздника', 'Показывай отдельно письма, на которые нужен ответ.'],
  'morning-chief': ['en', 'plan my day', 'Part-time schedule', 'Leave five minutes between tasks.'],
  'market-monitor': ['ru', 'цена товара', 'Для дома', 'Включай доставку в цену.'],
  'research-scout': ['en', 'check facts', 'School paper', 'Distinguish headlines from evidence.'],
  'habit-coach': ['ru', 'итоги недели', 'Прогулки', 'Не оценивай пропуски без записей.'],
  'learning-guide': ['ru', 'разобраться в теме', 'Уроки для начинающих', 'Начинай с бытового примера.'],
};

export async function exercisePresetJourney({ stats, mount, until, countProviderCalls, requests, runtime }, id) {
  const [lang, query, name, preference] = journeys[id];
  const ru = lang === 'ru';
  const preset = listBotTemplates().find(item => item.id === id);
  const example = ru ? preset.exampleRu : preset.example;
  const { repository, features } = runtime;
  assert.deepEqual(await repository.listBots(), [], 'pass --empty to begin at onboarding');
  const page = mount('?compact=320&lang=' + lang);
  const { w, find, d } = page;
  const click = async selector => (await until(() => find(selector + ':enabled'), selector)).click();
  const change = (el, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new w.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const composer = () => find('.dots-composer-input');
  const starter = '.dots-preset-first button';
  const dreams = botId => features.autonomy.handle({ method: 'GET', query: new URLSearchParams({ area: 'dreams', botId }) });
  const posts = () => requests.filter(r => r.method === 'POST');
  const config = runtime.ctx.llm;
  const prepare = config.prepareCall;
  let expectedInstructions, received = false;
  const paths = [];
  // Inspect the outgoing request to the existing synthetic provider, without recording its contents.
  config.prepareCall = async (...args) => {
    const call = await prepare(...args);
    return { ...call, stream(input) {
      if (expectedInstructions && input.system?.includes(expectedInstructions)) received = true;
      paths.push(input.system?.includes('Dot Two-Beat Mode') ? 'reflex' :
        input.system?.includes('self-contained quantity') ? 'calculation' :
        input.system?.includes('SOUL.md') ? 'profile' : 'other');
      return call.stream(input);
    } };
  };
  try {
    await click('.dots-onboard .dots-suggestion-chip');
    await click('.dots-onboard-cta');
    await click('[data-message-role=assistant] .dots-open-try');
    await click('[data-try=presets]');
    const filter = await until(() => find('.dots-presets input'), 'preset search');
    change(filter, query);
    await until(() => d.querySelectorAll('.dots-preset-card').length === 1, 'specific match for ' + query);
    await click('[data-preset="' + id + '"]');
    const brief = await until(() => find('.dots-preset-detail textarea'), 'preference field');
    change(find('.dots-preset-detail input[type=text]'), name);
    change(brief, preference);
    assert.equal(find('.dots-preset-schedule').value, 'manual');
    const scheduled = id === 'morning-chief';
    if (scheduled) {
      change(find('.dots-preset-schedule'), 'weekdays');
      change(await until(() => find('.dots-preset-detail input[type=time]'), 'start time'), '08:45');
    }
    await click('.dots-modal .dots-seg-btn:nth-child(2)');
    await until(() => !find('.dots-preset-detail'), 'from scratch');
    await click('.dots-modal .dots-seg-btn');
    await until(() => find('.dots-preset-detail textarea')?.value === preference, 'retained fields');
    assert.equal(find('.dots-preset-detail input[type=text]').value, name);
    assert.equal(posts().length, 1);
    await click('.dots-preset-create');
    await until(() => find(starter), 'optional example');
    const bots = await repository.listBots();
    assert.equal(bots.length, 2);
    const bot = bots.find(b => b.name === name), first = bots.find(b => b.id !== bot.id);
    assert.equal(bot.status, 'active');
    assert.equal(posts().length, 2);
    const triggers = await repository.getTriggers(bot.id);
    if (scheduled) assert.equal(triggers[0]?.cron.expression, '45 8 * * 1-5');
    else assert.deepEqual(triggers, []);
    if (scheduled) {
      // A second source can add a separate watch. Neither clock should inherit UTC.
      const trigger = triggers[0];
      await repository.saveTriggers(bot.id, [
        { ...trigger, cron: { ...trigger.cron, timezone: 'Asia/Tokyo' } },
        { id: 'watcher', name: 'Check messages', kind: 'heartbeat', heartbeat: { baseIntervalMs: 900_000 },
          promptTemplate: 'Look for new messages.' },
      ]);
    }
    const soul = await repository.getSoul(bot.id);
    assert.ok(soul.rawMarkdown.includes(preference));
    assert.ok(!JSON.stringify({ bot, soul, triggers }).includes(example));
    assert.equal((await dreams(bot.id)).enabled, false);
    assert.equal(composer().value, '');
    change(composer(), 'Existing draft');
    await until(() => !find(starter), 'no suggestion while typing');
    change(composer(), '');
    await until(() => find(starter), 'empty draft');
    if (id === 'writing-editor') {
      const paste = new w.Event('paste', { bubbles: true, cancelable: true });
      const files = [new w.File(['Sample draft'], 'draft.txt', { type: 'text/plain' })];
      Object.defineProperty(paste, 'clipboardData', { value: { files } });
      composer().dispatchEvent(paste);
      await until(() => find('.dots-attach-chip button'), 'staged document');
      assert.ok(!find(starter));
      await click('.dots-attach-chip button');
      await until(() => find(starter), 'document removed');
    }
    const writes = posts().length;
    await click(starter);
    await until(() => composer()?.value === example, 'inserted sample draft');
    assert.equal(d.activeElement, composer());
    assert.equal(posts().length, writes);
    assert.deepEqual(await repository.listChatMessages(bot.id), []);
    const send = id === 'writing-editor' ? example.replace('5 pm', '4 pm') : example;
    change(composer(), send);
    const switchTo = async target => {
      await click('.dots-chat-topbar-right > button:last-child');
      const label = await until(() => [...d.querySelectorAll('.dots-chat-row-name')].find(el => el.textContent === target.name), 'chat list');
      label.closest('button').click();
      await until(() => find('.dots-center-identity-name')?.textContent === target.name, 'selected chat');
    };
    await switchTo(first);
    assert.equal(composer().value, '');
    assert.ok(!find(starter));
    await switchTo(bot);
    assert.equal(composer().value, send);
    assert.ok(!find(starter));
    await click('.dots-center-identity');
    await click('.dots-profile-pill:nth-child(2)');
    await click('.dots-profile-block:has(.dots-soul-preview) .dots-card-head button');
    const editor = await until(() => find('.dots-instruction-editor'), 'profile editor');
    assert.equal(editor.value, soul.rawMarkdown);
    expectedInstructions = editor.value + (ru ? '\n\nИзбегай сокращений.' : '\n\nAvoid abbreviations.');
    change(editor, expectedInstructions);
    await click('.dots-profile-pill:nth-child(3)');
    await until(() => !find('.dots-instruction-editor'), 'customize');
    if (!scheduled) {
      assert.ok(!find('.dots-profile-schedule .dots-rhythm-builder'));
      assert.equal(find('.dots-schedule-status').textContent, ru ? 'Только по запросу' : 'Only when I ask');
      await click('.dots-schedule-edit');
      await click('.dots-schedule-cancel');
      assert.deepEqual(await repository.getTriggers(bot.id), []);
    }
    await click('.dots-profile-pill:nth-child(2)');
    await until(() => find('.dots-instruction-editor')?.value === expectedInstructions, 'retained profile edits');
    await click('.dots-preset-tools .dots-btn-primary');
    await until(() => !find('.dots-instruction-editor'), 'saved');
    assert.equal((await repository.getSoul(bot.id)).rawMarkdown, expectedInstructions);
    assert.equal((await repository.getSoul(bot.id)).version, 2);
    assert.equal(find('.dots-dreams details').open, false);
    assert.ok(!find('.dots-dreams .dream-log'));
    if (id === 'writing-editor') {
      await click('.dots-profile-block:has(.dots-soul-preview) .dots-card-head button');
      change(await until(() => find('.dots-instruction-editor'), 'second edit'), 'Local working draft');
      expectedInstructions += '\n\nUse the latest draft.';
      // Another owner window updates the same bot. The follow frame carries
      // a manifest revision, not the new body of the instructions.
      await runtime.primeHandlers.bot_update({ botId: bot.id, expectedRevision: 2,
        patch: { soul: { rawMarkdown: expectedInstructions } } });
      await until(() => find('.dots-preset-tools .dots-btn-primary:disabled'), 'stale draft cannot overwrite newer edit');
      assert.equal(find('.dots-instruction-editor').value, 'Local working draft');
      await click('.dots-preset-tools .dots-btn-ghost');
      await until(() => find('.dots-soul-preview')?.textContent.includes('Use the latest draft.'), 'reload owner edits');
      assert.equal((await repository.getSoul(bot.id)).version, 3);
      stats.instructionConflict = 'newer edit kept';
    }
    if (id === 'learning-guide') {
      find('.dots-dreams summary').click();
      const action = () => [...d.querySelectorAll('.dots-dreams button')].find(el => !el.disabled);
      const toggle = async text => (await until(() => action()?.textContent === text && action(), text)).click();
      await toggle('Запоминать только формат');
      await until(() => action()?.textContent === 'Выключить', 'format learning enabled');
      const view = await dreams(bot.id);
      assert.ok(view.enabled && view.formatOnly && !view.canLearnTopics);
      assert.equal((await dreams(first.id)).enabled, false);
      assert.deepEqual((await repository.getBot(bot.id)).memoryScope, bot.memoryScope);
      await toggle('Выключить');
      await until(() => action()?.textContent === 'Запоминать только формат', 'disabled again');
      assert.equal((await dreams(bot.id)).enabled, false);
    }
    if (scheduled) await checkSchedule({ bot, runtime, find, click, until, change, stats });
    await click('.dots-rpanel-head button.dots-bare-icon:last-child');
    await until(() => !find('.dots-panel-scrim'), 'return to draft');
    assert.equal(countProviderCalls(), 0);
    assert.equal(composer().value, send);
    await click('.dots-send-dsh:not(.is-stop)');
    await until(() => d.body.textContent.includes('Проверка связи'), 'simulated assistant reply');
    await until(() => !find('.dots-send-dsh.is-stop'), 'end of run');
    const history = await repository.listChatMessages(bot.id);
    assert.deepEqual(history.filter(m => m.role === 'user').map(m => m.text), [send]);
    assert.ok(history.some(m => m.role === 'assistant' && m.text.includes('Проверка связи')));
    assert.ok(!find(starter));

    stats.journey = { id, lang, query, schedule: scheduled ? 'weekdays' : 'manual', optedIntoFormatsAndDisabled: id === 'learning-guide',
      attachment: id === 'writing-editor', persistedEdits: true, sent: 1, simulatedCalls: countProviderCalls(), paths, received };
    if (process.argv.includes('--expect-direct')) assert.ok(received, 'the saved instructions must reach the simulated worker');
  } finally {
    config.prepareCall = prepare;
    page.close();
  }
}

async function checkSchedule({ bot, runtime, find, click, until, change, stats }) {
  const triggers = () => runtime.repository.getTriggers(bot.id);
  const [original, watcher] = await triggers();
  const status = () => find('.dots-schedule-status')?.textContent;
  const time = () => find('.dots-profile-schedule input[type=time]');
  await click('.dots-profile-pill:nth-child(3)');
  await until(() => status()?.includes('Asia/Tokyo'), 'saved time zone');
  const select = n => click('.dots-profile-schedule .dots-actions .dots-react-pill:nth-child(' + n + ')');
  await select(2);
  await until(() => status()?.includes('15 min'), 'saved 15 minute interval');
  await click('.dots-schedule-edit');
  await until(() => find('.dots-rhythm-builder .dots-day-pill.is-active')?.textContent.includes('15 min'), 'actual pulse');
  await click('.dots-schedule-cancel');
  await select(1);
  await click('.dots-schedule-edit');
  change(await until(time, 'edit start time'), '08:30');
  await click('.dots-schedule-cancel');
  assert.deepEqual(await triggers(), [original, watcher]);
  await click('.dots-schedule-edit');
  change(await until(time, 'time after cancel'), '08:30');
  await click('.dots-profile-pill:nth-child(2)');
  await until(() => !time(), 'suspend schedule editor');
  await click('.dots-profile-pill:nth-child(3)');
  await until(() => time()?.value === '08:30', 'retained schedule draft');
  const handle = runtime.http.handleBots;
  let attempts = 0;
  runtime.http.handleBots = async function(request) {
    if (request.method !== 'POST') return handle.call(this, request);
    attempts++;
    if (attempts === 1) throw Error('Simulate lost connection before submission');
    await handle.call(this, request);
    throw Error('Simulate lost confirmation after saving');
  };
  try {
    await click('.dots-schedule-save');
    const warn = () => find('.dots-profile-schedule [role=alert]');
    await until(warn, 'connection error');
    assert.equal(time().value, '08:30');
    assert.deepEqual(await triggers(), [original, watcher]);
    await click('.dots-schedule-save');
    await until(() => warn() && status().includes('08:30') && find('.dots-schedule-save:disabled'), 'reload after lost confirmation');
    assert.equal(attempts, 2);
    assert.equal(time().value, '08:30');
    await click('.dots-schedule-cancel');
  } finally { runtime.http.handleBots = handle; }
  const [updated, second] = await triggers();
  assert.equal(updated.id, original.id);
  assert.equal(updated.cron.timezone, 'Asia/Tokyo');
  assert.equal(updated.cron.exactTime, true);
  assert.equal(updated.promptTemplate, original.promptTemplate);
  assert.match(updated.cron.expression, /^30 8 /);
  assert.deepEqual(second, watcher);
  await click('.dots-schedule-toggle');
  await until(() => status()?.includes('Paused'), 'pause one schedule');
  assert.equal((await triggers())[0].enabled, false);
  await click('.dots-schedule-toggle');
  await until(() => status() && !status().includes('Paused'), 'resume one schedule');
  assert.equal((await triggers())[0].enabled, true);
  assert.deepEqual((await triggers())[1], watcher);
  stats.scheduleEditor = { cancel: true, retry: true, lostConfirmation: true, selectedTime: '08:30',
    timezone: 'Asia/Tokyo', siblingPreserved: true, pausedAndResumed: true };
}

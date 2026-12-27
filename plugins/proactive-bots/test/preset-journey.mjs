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
    await click('.dots-profile-pill:nth-child(2)');
    await until(() => find('.dots-instruction-editor')?.value === expectedInstructions, 'retained profile edits');
    await click('.dots-preset-tools .dots-btn-primary');
    await until(() => !find('.dots-instruction-editor'), 'saved');
    assert.equal((await repository.getSoul(bot.id)).rawMarkdown, expectedInstructions);
    assert.equal((await repository.getSoul(bot.id)).version, 2);
    assert.equal(find('.dots-dreams details').open, false);
    assert.ok(!find('.dots-dreams .dream-log'));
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

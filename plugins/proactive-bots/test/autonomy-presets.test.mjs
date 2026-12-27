import test from 'node:test';
import assert from 'node:assert/strict';
import { instantiateTemplate, listBotTemplates } from '../core/domain/templates.js';
import { AdaptiveScheduler } from '../core/governor/scheduler.js';
import { ValidationError } from '../core/shared/errors.js';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const { dotsPresetDocument: clientDocument, dotsPresetMatches, DotsPresetStarter } =
  runInNewContext(readFileSync(new URL('../client/src/05x-presets.js', import.meta.url), 'utf8') +
    '\n({ dotsPresetDocument, dotsPresetMatches, DotsPresetStarter })', {
    h: (type, props, ...children) => ({ type, props, children }),
    dotsText: (lang, en, ru) => lang === 'ru' ? ru : en,
  });

test('everyday searches identify a role ahead of incidental mentions in examples', () => {
  const templates = listBotTemplates();
  for (const [query, id] of Object.entries({
    'Разобрать почту': 'inbox-radar', 'спланировать день': 'morning-chief', 'сравнить тарифы': 'choice-guide',
    'цена товара': 'market-monitor', 'итоги созвона': 'meeting-notes', 'написать письмо': 'writing-editor',
    'разобраться в теме': 'learning-guide', 'проверить факты': 'research-scout', 'итоги недели': 'habit-coach',
    'plan my day': 'morning-chief', 'choose a plan': 'choice-guide', 'edit my text': 'writing-editor',
    'check my inbox!': 'inbox-radar', email: 'inbox-radar', 'check facts': 'research-scout', 'бассейн': 'choice-guide',
  })) assert.deepEqual(dotsPresetMatches(templates, query).map(item => item.id), [id], query);
  assert.deepEqual(dotsPresetMatches(templates, ''), templates);
  assert.deepEqual(dotsPresetMatches(templates, 'no_such_task_999'), []);
});

test('starter drafts require a matching role and a deliberate click, including after reload and rename', () => {
  const templates = listBotTemplates();
  for (const item of templates) {
    const suggested = [];
    const bot = instantiateTemplate(item.id, { name: 'Renamed', language: 'en', slug: item.id + '-2' });
    const props = { ...bot, templates, t: 'ru', onDraft: draft => suggested.push(draft) };
    const starter = DotsPresetStarter(props);
    assert.deepEqual(suggested, []);
    starter.children[1].props.onClick();
    assert.deepEqual(suggested, [item.exampleRu]);
    assert.equal(DotsPresetStarter({ ...props, soul: null }), null);
    assert.equal(DotsPresetStarter({ ...props, soul: { rawMarkdown: 'A new task.' } }), null);
    assert.equal(DotsPresetStarter({ ...props, manifest: { ...bot.manifest, slug: 'unrelated' } }), null);
  }
});

test('every preset explains input and output in both languages and keeps examples separate', () => {
  const list = listBotTemplates();
  assert.equal(new Set(list.map(t => t.id)).size, 10);
  for (const tpl of list) {
    for (const key of ['name', 'description', 'outcome', 'example', 'setup', 'suggestion']) {
      assert.ok(tpl[key].length > 5);
      assert.match(tpl[key + 'Ru'], /[А-Яа-яё]/);
    }
    const a = instantiateTemplate(tpl.id, { language: 'ru', schedule: 'manual', format: 'steps', brief: 'Для новичка без опыта' });
    const b = instantiateTemplate(tpl.id, { language: 'en', schedule: 'manual' });
    assert.equal(a.manifest.name, tpl.nameRu);
    assert.equal(a.manifest.description, tpl.descriptionRu);
    assert.notEqual(a.manifest.slug, b.manifest.slug);
    assert.equal(a.triggers.length, 0);
    assert.match(a.soul.rawMarkdown, /Для новичка без опыта/);
    assert.match(a.soul.rawMarkdown, /пронумерованные шаги/);
    assert.match(a.soul.rawMarkdown, /## Ограничения/);
    assert.doesNotMatch(a.soul.rawMarkdown, /[A-Za-z]{3,}/);
    assert.ok(!a.soul.rawMarkdown.includes(tpl.suggestionRu));
    assert.ok(!b.soul.rawMarkdown.includes(tpl.suggestion));
    assert.ok(!JSON.stringify(a).includes(tpl.exampleRu));
    assert.ok(!JSON.stringify(b).includes(tpl.example));
    assert.doesNotMatch(b.soul.rawMarkdown, /Для новичка/);
    assert.deepEqual(a.manifest.capabilities, b.manifest.capabilities);
    assert.equal(a.manifest.capabilities.browser.mode, 'none');
    assert.equal(a.manifest.capabilities.shell.enabled, false);
    assert.equal(a.manifest.governance.riskOverrides.L4, 'ask_first');
    assert.deepEqual(a.manifest.memoryScope.lifeGraphReadSlices, []);
  }
});

test('owner time survives anti-herd scheduling and a daylight-saving boundary', () => {
  const now = new Date('2026-03-27T10:00:00Z');
  for (const [schedule, expected] of [['weekdays', '2026-03-30T07:00:00.000Z'], ['weekly', '2026-03-30T07:00:00.000Z'], ['daily', '2026-03-28T08:00:00.000Z']]) {
    const b = instantiateTemplate('choice-guide', { schedule, localTime: '09:00', format: 'table', brief: 'Use comparable units.' },
      { timezone: 'Europe/Berlin' });
    const trigger = b.triggers[0];
    assert.match(b.soul.rawMarkdown, /comparable units/);
    assert.match(b.soul.rawMarkdown, /comparison table/);
    assert.match(trigger.promptTemplate, /current instructions/);
    assert.doesNotMatch(trigger.promptTemplate, /comparable units|comparison table/);
    assert.equal(new AdaptiveScheduler().computeNextFire(trigger, { now }), expected);
  }
  for (const patch of [
    { schedule: 'weekly', localTime: '27:30' }, { schedule: 'holiday' }, { language: 'ru?' },
    { format: '__proto__' }, { brief: 'password=xyz' }, { brief: 'a'.repeat(451) },
    { instructionLanguage: 'ru?' }, { instructions: ' ' }, { instructions: 'a'.repeat(12001) },
    { instructions: 'password=xyz' }, { instructions: ['text'] },
  ]) assert.throws(() => instantiateTemplate('choice-guide', patch), ValidationError);
});

test('preset clock choices are exact while unmarked background triggers retain their spread', () => {
  const now = new Date('2026-03-28T05:00:00Z');
  const scheduler = new AdaptiveScheduler();
  const [picked] = instantiateTemplate('morning-chief', { schedule: 'preset' }).triggers;
  assert.equal(picked.cron.exactTime, true);
  assert.equal(scheduler.computeNextFire(picked, { now }), '2026-03-28T08:23:00.000Z');
  const [background] = instantiateTemplate('morning-chief', { triggers: [{
    kind: 'cron', cron: { expression: '30 8 * * *', timezone: 'UTC' }, promptTemplate: 'Check for updates.',
  }] }).triggers;
  assert.equal(background.cron.exactTime, undefined);
  assert.match(scheduler.computeNextFire(background, { now }), /^2026-03-28T08:(?:3[1-9]|4\d|5[0-8]):00\.000Z$/);
});

test('all ten preset previews match the saved Markdown regardless of response language', () => {
  for (const item of listBotTemplates()) {
    for (const instructionLanguage of ['ru', 'en']) {
      for (const language of ['ru', 'en']) {
        for (const format of ['steps', 'concise', 'table']) {
          const brief = '  One rule.\n- Вторая строка  ';
          const preview = clientDocument(item.instructions[instructionLanguage], format, language, brief);
          const created = instantiateTemplate(item.id, { instructionLanguage, format, language, brief });
          assert.equal(created.soul.rawMarkdown, preview);
          assert.equal(created.soul.coreDirectives.length, 0);
          assert.equal(created.soul.toneAndVoice, '');
          assert.equal(created.manifest.name, instructionLanguage === 'ru' ? item.nameRu : item.name);
          assert.equal(preview.split('One rule.').length, 2);
          assert.ok(!JSON.stringify(created.triggers).includes('One rule.'));
        }
      }
    }
  }
});

test('owner Markdown takes full effect without duplicating earlier guidance in automatic checks', () => {
  const instructions = '## Моя задача\n\n- Используй **две** колонки.';
  const { soul, triggers } = instantiateTemplate('inbox-radar', {
    instructionLanguage: 'ru', instructions, format: 'concise', language: 'en', brief: 'old preference',
  });
  assert.equal(soul.rawMarkdown, instructions);
  assert.doesNotMatch(JSON.stringify({ soul, triggers }), /old preference|Use English/);
  assert.match(triggers[0].promptTemplate, /текущей инструкции/);
  const custom = instantiateTemplate('inbox-radar', { instructions, triggers: [{ ...triggers[0], promptTemplate: 'My check.' }] });
  assert.equal(custom.triggers[0].promptTemplate, 'My check.');
});

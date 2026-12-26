import test from 'node:test';
import assert from 'node:assert/strict';
import { instantiateTemplate, listBotTemplates } from '../core/domain/templates.js';
import { AdaptiveScheduler } from '../core/governor/scheduler.js';
import { ValidationError } from '../core/shared/errors.js';

test('every preset explains input and output in both languages and keeps examples separate', () => {
  const list = listBotTemplates();
  assert.equal(new Set(list.map(t => t.id)).size, 10);
  for (const tpl of list) {
    for (const key of ['name', 'description', 'outcome', 'example', 'setup']) {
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
    assert.match(a.soul.rawMarkdown, /numbered/);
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
    assert.match(trigger.promptTemplate, /comparable units/);
    assert.match(trigger.promptTemplate, /comparison table/);
    assert.equal(new AdaptiveScheduler().computeNextFire(trigger, { now }), expected);
  }
  for (const patch of [
    { schedule: 'weekly', localTime: '27:30' }, { schedule: 'holiday' }, { language: 'ru?' },
    { format: '__proto__' }, { brief: 'password=xyz' }, { brief: 'a'.repeat(451) },
  ]) assert.throws(() => instantiateTemplate('choice-guide', patch), ValidationError);
});

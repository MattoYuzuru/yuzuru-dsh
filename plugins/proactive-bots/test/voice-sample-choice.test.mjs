import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const labels = JSON.parse(read('locale/en.json')).ui;
const t = key => labels[key];
const source = read('client/src/05b-onboarding-rhythm-auth.js');
const { dotsVoiceRestriction: reason, dotsEngineOptions: options } = runInNewContext(
  source + '\n({ dotsVoiceRestriction, dotsEngineOptions })', {
    h: (_, props, text) => ({ ...props, text }),
    dotsText: (_, en) => en,
  });
const engine = { id: 'local-example', location: 'local', configured: true, voices: ['Ryan'] };

test('a bundled sample is insufficient proof that an engine or a specific speaker can be used', () => {
  for (const [model, expected] of [
    [undefined, 'Voice unavailable'],
    [{ ...engine, configured: false, available: true }, 'Needs setup'],
    [{ ...engine, ramCheck: { allowed: false }, available: false }, 'Not enough memory'],
    [{ ...engine, available: false }, 'Temporarily unavailable'],
    [{ ...engine, configured: undefined }, 'Availability unknown'],
    [{ ...engine, voices: ['Serena'] }, 'Voice unavailable'],
    [{ ...engine, voices: undefined }, 'Voice unavailable'],
    [engine, ''],
    [{ ...engine, configured: undefined, available: true }, ''],
  ]) assert.equal(reason(t, model, false, 'Ryan'), expected);
});

test('an on-device policy leaves older local and system listings usable', () => {
  assert.equal(reason(t, { id: 'browser-webspeech' }, true), '');
  assert.equal(reason(t, { id: 'legacy', group: 'local', available: true }, true), '');
  assert.equal(reason(t, { ...engine, location: undefined }, true, 'Ryan'), '');
  assert.equal(reason(t, { ...engine, location: 'cloud' }, true, 'Ryan'), 'Cloud voices are off');
  assert.equal(reason(t, { ...engine, location: 'cloud' }, false, 'Ryan'), '');
});

test('engine choices preserve a saved identifier and stable order within each availability group', () => {
  const catalog = Object.freeze([
    { ...engine, id: 'blocked', configured: false }, engine,
    { ...engine, id: 'large', ramCheck: { allowed: false } }, { id: 'browser-webspeech' },
  ]);
  const result = Array.from(options(t, catalog, 'retired', false));
  assert.deepEqual(result.map(e => e.value), ['local-example', 'browser-webspeech', 'blocked', 'large', 'retired']);
  assert.deepEqual(result.map(e => e.disabled), [false, false, true, true, true]);
  assert.match(result.at(-1).text, /retired.*Availability unknown/);
  assert.equal(options(t, catalog, 'auto', false).length, catalog.length);
});

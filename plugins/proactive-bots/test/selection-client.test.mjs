import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const parts = await Promise.all(['05x-history-read', '05x-selection'].map(name =>
  readFile(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8')));
const { command, page, plan, summary, disclosure } = runInNewContext(parts.join('\n') + `
  ({ command: dotsSelectionCommand, page: dotsSelectionPage, plan: dotsSelectionPlan,
     summary: dotsHistorySummary, disclosure: dotsHistoryResult })`);
const now = Date.parse('2026-12-01T10:00:00Z');
const stamp = ms => new Date(now + ms).toISOString();
const item = { id: 'm1', date: stamp(-400), bytes: 580, text: 'Чай на пикнике', shortened: false };
const packet = { ok: true, limitBytes: 9000, ticket: 'ticket', expiresAt: stamp(600_000), items: [item] };

test('only explicit local excerpt commands claim the composer', () => {
  for (const prefix of ['/excerpts', '/Выдержки', '  /EXCERPTS']) {
    assert.equal(command(prefix), '');
    assert.equal(command(prefix + ' \n What did I say?\nMore'), 'What did I say?\nMore');
    assert.equal(command(prefix + '-old'), null);
    assert.equal(command('here ' + prefix), null);
  }
  assert.equal(command('/'), null);
});

test('one-use preview validates counts, IDs, dates and size before exposing any text', () => {
  const clean = page({ ...packet, items: [{ ...item, assistant: 'private' }], secret: 'private' }, now);
  assert.equal(clean.phase, 'ready');
  assert.equal(clean.picked.size, 0);
  assert.equal(clean.until, now + 600_000);
  assert.equal(page({ ...packet, expiresAt: stamp(999_999) }, now).until, now + 600_000);
  assert.equal(page({ ...packet, items: [] }, now).phase, 'empty');
  const stale = page({ ...packet, expiresAt: stamp(0) }, now);
  assert.equal(stale.phase, 'expired');
  assert.equal(stale.items, undefined);
  assert.doesNotMatch(JSON.stringify(clean), /private/);
  for (const change of [{ ok: false }, { ticket: '' }, { expiresAt: 'bad' }, { limitBytes: 9001 }, { items: null },
    { items: [item, item] }, { items: Array.from({ length: 21 }, (_, i) => ({ ...item, id: String(i) })) }]) {
    assert.throws(() => page({ ...packet, ...change }, now));
  }
  for (const change of [{ text: 1 }, { text: '' }, { id: '' }, { date: '2026-02-31T12:00Z' },
    { bytes: 0 }, { bytes: -20 }, { bytes: 0.1 }, { bytes: 9001 }, { shortened: 0 }]) {
    assert.throws(() => page({ ...packet, items: [{ ...item, ...change }] }, now));
  }
});

test('bulk filling respects the byte cap, preserves choices and cannot hide checked items under a filter', () => {
  const data = page({ ...packet, limitBytes: 1000, items: [
    item, { ...item, id: 'm2', text: 'Обед с друзьями', bytes: 500 },
    { ...item, id: 'm3', text: 'Черный чай в термосе', bytes: 420 },
    { ...item, id: 'm4', text: 'Обед', bytes: 100 },
  ] }, now);
  assert.deepEqual([...plan(data).add], ['m1', 'm3']);
  data.picked.add('m1');
  data.filter = 'ЧЁРН чай';
  const filtered = plan(data);
  assert.deepEqual([...filtered.visible.map(i => i.id)], ['m1', 'm3']);
  assert.deepEqual([...filtered.add], ['m3']);
  data.picked.add('m3');
  assert.equal(plan(data).bytes, 1000);
  data.filter = '';
  assert.deepEqual([...plan(data).add], []);
});

test('only selection answers disclose up to 20 owner excerpts with no other context', () => {
  const info = { selection: true, v: 1, excerpts: 20, recent: 0, clipped: true, unavailable: false };
  const row = { id: 'answer', botId: 'oak', role: 'assistant' };
  const make = (change = {}, source = 'selection') => ({ ...row, metadata: { source, historyRead: { ...info, ...change } } });
  assert.equal(summary(make(), 'oak').excerpts, 20);
  assert.equal(summary(make({ excerpts: 1 }), 'oak').excerpts, 1);
  assert.equal(summary(make({ excerpts: 2 }, 'chat'), 'oak'), null);
  assert.equal(summary(make({ selection: false, excerpts: 9 }, 'chat'), 'oak'), null);
  for (const change of [{ excerpts: 0 }, { excerpts: 21 }, { recent: 1 }, { unavailable: true }, { selection: false }]) {
    assert.equal(summary(make(change), 'oak'), null);
  }
  const result = disclosure({ expired: false, omitted: 0, excerpts: [
    { kind: 'chat', user: 'owner', assistant: 'private' }, { kind: 'note', text: 'private' },
  ] }, 2, true);
  assert.equal(result.excerpts.length, 1);
  assert.equal(result.excerpts[0].user, 'owner');
  assert.equal(result.omitted, 1);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

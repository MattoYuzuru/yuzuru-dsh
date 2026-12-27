import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const parts = await Promise.all(['05x-history-read', '05x-selection'].map(name =>
  readFile(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8')));
const { command, page, plan, preview, summary, disclosure } = runInNewContext(parts.join('\n') + `
  ({ command: dotsSelectionCommand, page: dotsSelectionPage, plan: dotsSelectionPlan,
     preview: dotsExcerptPreview, summary: dotsHistorySummary, disclosure: dotsHistoryResult })`);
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
  const off = page({ ok: true, items: [], reason: 'personal_memory_off', canRequest: true }, now);
  assert.equal(off.phase, 'restricted');
  assert.equal(off.canRequest, true);
  assert.equal(page({ ok: true, items: [], reason: 'unrelated', canRequest: true }, now).phase, 'empty');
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

test('the filter and checks survive verified expansion, but never allow 21 short messages', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ ...item, bytes: 94, id: 'm' + i, text: 'Чай ' + i }));
  const base = { ...packet, items: rows.slice(0, 20), more: 180 };
  const existing = page(base, now);
  existing.filter = 'чай 127';
  existing.picked.add('m2');
  const all = { ...packet, items: rows, expanded: true, ticket: 'next' };
  const expanded = page(all, now + 60_000, existing);
  assert.equal(expanded.phase, 'ready');
  assert.equal(expanded.until, existing.until);
  assert.deepEqual([...plan(expanded).visible].map(x => x.id), ['m2', 'm127']);
  assert.deepEqual([...expanded.picked], ['m2']);
  expanded.filter = '';
  assert.equal(plan(expanded).add.length, 19);
  for (const id of plan(expanded).add) expanded.picked.add(id);
  assert.equal(plan(expanded).add.length, 0);
  assert.equal(plan(expanded).selected.length, 20);
  for (const patch of [{ limitBytes: 8000 }, { expanded: false }, { ticket: 'ticket' }, { items: rows.slice(0, 20) },
    { items: [{ ...rows[0], text: 'different' }, ...rows.slice(1)] }, { items: rows.concat({ ...item, id: 'm220' }) }]) {
    assert.throws(() => page({ ...all, ...patch }, now, existing));
  }
  assert.throws(() => page(all, now));
  assert.throws(() => page({ ...base, more: 181 }, now));
  assert.equal(page(all, now + 600_000, existing).phase, 'expired');
});

test('local filter shows late matches without mutating text, fusing distant parts or splitting a surrogate pair', () => {
  const view = p => p.parts.map(x => typeof x === 'string' ? x : x.match).join('');
  const hits = p => [...p.parts].flatMap(x => x.match && typeof x === 'object' ? [x.match] : []);
  const text = 'a\nb\nc\nd\ne\n' + 'x'.repeat(183) + '😀' + 'x'.repeat(55) + 'Найден ёж' + 'x'.repeat(220);
  const local = plan({ items: [{ ...item, text }], picked: new Set(), filter:'еж Найден еж', limitBytes:9000 });
  assert.equal(local.matching.size, 1);
  assert.deepEqual([...local.words], ['еж', 'найден']);
  const hit = preview(text, local.words, false);
  assert.ok(hit.clipped);
  assert.ok(view(hit).isWellFormed());
  assert.equal(view(hit).indexOf('😀'), 1);
  assert.deepEqual(hits(hit), ['Найден', 'ёж']);
  assert.equal(view(preview(text, local.words, true)), text);
  const apart = 'Первая' + 'x'.repeat(560) + 'Вторая';
  assert.equal(view(preview(apart, ['первая', 'вторая'], false)), apart);
  const overlap = preview('İzmir. Палатка', ['i', 'zmir', 'палат', 'атка'], false);
  assert.equal(view(overlap), 'İzmir. Палатка');
  assert.equal(hits(overlap).join(''), 'İzmirПалатка');
});

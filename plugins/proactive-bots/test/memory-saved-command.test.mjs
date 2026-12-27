import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { savedStatementCommand } from '../core/memory/saved-command.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';

const save = 'Запомни: мой абонемент Лира — серебряный.';
const edit = 'Поправка: мой абонемент Лира — золотой.';
const cancel = 'Мой абонемент Лира больше не действует.';
const question = 'Какой сейчас мой абонемент Лира?';
const cloud = { provider: 'hosted', model: 'not-called' };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dots-save-'));
  let ms = Date.UTC(2026, 9, 3), next = 0;
  const clock = () => new Date(ms);
  const bot = {
    id: 'dot', status: 'active', modelRouting: { pinnedRoute: cloud },
    memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'], lifeGraphReadSlices: ['personal'],
      lifeGraphWritePolicy: 'propose_only', episodicRetentionDays: 2 },
  };
  const f = { bot, advance: days => { ms += days * 86_400_000; } };
  f.reopen = () => {
    f.store?.close();
    const store = new SqliteDendremStore({ dbPath: join(dir, 'memory.sqlite'), clock });
    const memory = new AutoMemoryIngestor({ clock, sqliteStore: store,
      dendrem: new DendremService(store, { clock }), botMemory: new BotMemoryService(store, { clock }) });
    Object.assign(f, { memory, store });
  };
  f.reopen();
  t.after(() => { f.store.close(); rmSync(dir, { recursive: true, force: true }); });
  f.send = (text, extra = {}) => {
    const command = savedStatementCommand(text);
    assert.ok(command);
    ms += 1000;
    return f.store._runInTransaction(() => command({
      memory: f.memory, bot, userText: text, runId: 'r' + ++next, now: clock(), ...extra,
    }));
  };
  f.ask = (queryText, target = bot) => f.memory.buildPromptMemoryBlock({ bot: target, queryText, route: cloud });
  return f;
}

for (const [label, original, correction, withdrawn, query, old, updated, inactive] of [
  ['ru', save, edit, cancel, question, /серебряный/, /золотой/, /больше не действует/],
  ['en', 'Remember that my Birch pass is Amber.', 'Correction: my Birch pass is Jade.',
    'My Birch pass is no longer valid.', 'What is my current Birch pass?', /Amber/, /Jade/, /no longer valid/],
]) {
  test(label + ' local save, correction and withdrawal are verifiable through ordinary recall on a cloud route', async t => {
    const f = setup(t);
    const saved = f.send(original);
    assert.equal(saved.changed, true);
    assert.doesNotMatch(saved.text, /навсегда|бессрочн|forever|permanent/iu);
    assert.doesNotMatch(saved.text, old);
    f.reopen();
    const initial = await f.ask(query);
    assert.match(initial.markdown, old);
    const first = f.store.listEdgesRaw()[0];
    assert.ok(initial.evidenceIds.includes(first.id));
    const other = { ...f.bot, id: 'second' };
    assert.equal((await f.ask(query, other)).markdown, '');
    assert.equal(f.send(withdrawn, { bot: other }).changed, false);
    assert.equal(f.send(correction, { bot: other }).changed, false);
    assert.equal(f.send(correction).changed, true);
    f.reopen();
    const revised = await f.ask(query);
    assert.doesNotMatch(revised.markdown, old);
    assert.match(revised.markdown, updated);
    assert.equal(f.store.listEdgesRaw()[0].supersedesId, first.id);
    assert.equal(f.send(withdrawn).changed, true);
    f.reopen();
    const final = await f.ask(query);
    assert.doesNotMatch(final.markdown, old);
    assert.doesNotMatch(final.markdown, updated);
    assert.match(final.markdown, inactive);
    assert.equal(f.send(withdrawn).changed, false);
    f.advance(3);
    assert.equal((await f.ask(query)).markdown, '');
  });
}

test('confirmed profile values remain reachable by the owner after restart', async t => {
  const f = setup(t);
  for (const [text, query, expected] of [
    ['Запомни, что я люблю клюкву.', 'Что я люблю?', /клюкву/],
    ['Запомни: меня зовут Алиса.', 'Как меня зовут?', /Алиса/],
    ['Remember that I live in Brighton.', 'Where do I live?', /Brighton/],
  ]) {
    assert.ok(f.send(text).changed);
    f.reopen();
    assert.match((await f.ask(query)).markdown, expected);
  }
  assert.throws(() => f.send('Remember that my name is Zoe.', { bot: { ...f.bot, id: 'other' } }));
  assert.match((await f.ask('Как меня зовут?')).markdown, /Алиса/);
});

test('questions, examples, borrowed speech, opt-out and multi-part requests have no local command', () => {
  for (const text of [
    'Не запоминай: мой абонемент Лира — серебряный.', 'Без памяти. ' + save, save + ' Не сохраняй.',
    'Переведи: ' + save, 'Например, ' + save, 'Запомни: «мой абонемент Лира — серебряный».',
    'Запомни: мой брат любит чернику.', 'Запомни: мой пропуск Лира — синий или красный.',
    'Запомни: мой абонемент Лира — серебряный?', save + '\n' + edit, 'User: ' + cancel,
    'Запомни: мой пароль — SYNTHETIC.', 'Remember a password.', 'Remember this conversation?',
    'Remember: my friend’s car is red.', 'Remember: my pass is probably gold.', 'Remember: I live in Paris. Book a flight.',
    cancel + ' Беру слова обратно.', 'Remember: I love tea and coffee.', 'Remember: I need to renew my passport.',
    'Remember that I love coffee. Do not save this.', 'Remember that my pass is Jade' + ' '.repeat(4000) + 'off the record',
  ]) assert.equal(savedStatementCommand(text), null, text);
});

test('access changes, disabled memory, stale content, redaction and replay do not produce a confirmation', t => {
  const f = setup(t);
  for (const policy of [
    { lifeGraphWritePolicy: 'disabled' }, { allowedCompartments: [] }, { lifeGraphReadSlices: [] },
    { allowedCompartments: ['PUBLIC'] }, { lifeGraphReadSlices: ['project'] },
  ]) assert.throws(() => f.send(save, { bot: { ...f.bot, memoryScope: { ...f.bot.memoryScope, ...policy } } }));
  assert.throws(() => f.send(save, { userText: edit }));
  assert.throws(() => f.send(save, { bot: { ...f.bot, status: 'paused' } }));
  f.memory.redactor = { scrubString: () => '[REDACTED]' };
  assert.throws(() => f.send(save));
  assert.equal(f.store.listBotMemoriesRaw().length, 0);
  f.reopen();
  assert.ok(f.send(save, { runId: 'verified' }).changed);
  assert.throws(() => f.send(save, { runId: 'verified' }));
  assert.equal(f.store.listEdgesRaw()[0].proofCount, 1);
});

test('unreadable result, lost write and failed correction roll back episode and graph together', async t => {
  const f = setup(t);
  f.memory.dendrem.search = () => [];
  assert.throws(() => f.send(save), /unverified/);
  assert.equal(f.store.listEdgesRaw().length, 0);
  assert.equal(f.store.listBotMemoriesRaw().length, 0);
  f.reopen();
  assert.equal(f.send(cancel).changed, false);
  assert.equal(f.send(edit).changed, false);
  assert.ok(f.send(save).changed);
  const edge = f.store.listEdgesRaw()[0];
  f.memory._writeTurn = () => ({ skipped: false, episodicId: 'missing', extractedCount: 1 });
  assert.throws(() => f.send(save), /unverified/);
  f.reopen();
  f.memory.dendrem.search = () => [];
  assert.throws(() => f.send(edit), /unverified/);
  f.reopen();
  assert.deepEqual(f.store.listEdgesRaw(), [edge]);
  assert.match((await f.ask(question)).markdown, /серебряный/);
});

test('a different value needs a correction, and repeated confirmations remain revocable', async t => {
  const f = setup(t);
  assert.ok(f.send(save).changed);
  assert.ok(f.send(save).changed);
  assert.equal(f.store.listEdgesRaw()[0].proofCount, 2);
  assert.equal(f.send(edit.replace('Поправка', 'Запомни')).changed, false);
  assert.equal(f.send(save.replace('Запомни', 'Поправка')).changed, false);
  assert.equal(f.store.listEdgesRaw().length, 1);
  const snapshot = f.store.createSnapshot('original');
  assert.ok(f.send(edit).changed);
  f.advance(3);
  f.reopen();
  f.store.restoreSnapshot(snapshot.snapshotId);
  const current = await f.ask(question);
  assert.match(current.markdown, /золотой/);
  assert.doesNotMatch(current.markdown, /серебряный/);
});

test('an ambiguous slot or an inaccessible local-only source cannot be amended', async t => {
  const f = setup(t);
  f.send(save);
  const original = f.store.listEdgesRaw()[0];
  f.store.upsertEdge({ ...original, syncPolicy: 'mac_only' });
  assert.equal(f.send(edit).changed, false);
  assert.equal(f.send(cancel).changed, false);
  f.store.upsertEdge(original);
  await f.memory.ingestTurn({ bot: f.bot, trustedUserText: true, source: 'user_chat', runId: 'legacy',
    userText: 'Запомни: мой абонемент Лира — запасной.' });
  const active = f.store.listEdgesRaw();
  assert.equal(active.length, 2);
  assert.equal(f.send(edit).changed, false);
  assert.equal(f.send(cancel).changed, false);
  assert.deepEqual(f.store.listEdgesRaw(), active);
});

async function tell(f, text, runId, extra = {}) {
  const turn = await f.memory.ingestTurn({ bot: f.bot, trustedUserText: true, source: 'user_chat', runId,
    userText: text, route: cloud, ...extra });
  assert.ok(turn.episodicId);
  f.advance(0.01);
  return turn;
}

for (const [label, original, correction, editAgain, withdrawn, query, initial, changed, latest] of [
  ['ru', 'Мой абонемент Лира — серебряный.', edit, 'Поправка: мой абонемент Лира — бронзовый.',
    cancel, question, /серебряный/, /золотой/, /бронзовый/],
  ['en', 'My Birch pass is Amber.', 'Correction: my Birch pass is Jade.', 'Correction: my Birch pass is Rose.',
    'My Birch pass is no longer valid.', 'What is my current Birch pass?', /Amber/, /Jade/, /Rose/],
]) {
  test(label + ' a unique plain observation can be corrected twice and withdrawn without reviving its original', async t => {
    const f = setup(t);
    await tell(f, original, 'first');
    assert.match((await f.ask(query)).markdown, initial);
    assert.deepEqual(f.store.listEdgesRaw(), []);
    assert.ok(f.send(correction).changed);
    f.reopen();
    const current = (await f.ask(query)).markdown;
    assert.doesNotMatch(current, initial);
    assert.match(current, changed);
    assert.equal(f.memory.isHistorySuppressed(f.bot.id, 'first'), true);
    assert.equal(f.memory.isHistorySuppressed(f.bot.id, 'first', { history: true }), false);
    assert.ok(f.send(editAgain).changed);
    f.reopen();
    const last = (await f.ask(query)).markdown;
    assert.doesNotMatch(last, initial);
    assert.doesNotMatch(last, changed);
    assert.match(last, latest);
    assert.ok(f.send(withdrawn).changed);
    f.reopen();
    const final = (await f.ask(query)).markdown;
    for (const oldValue of [initial, changed, latest]) assert.doesNotMatch(final, oldValue);
  });
}

test('ambiguous, stale, quoted, mixed, third-party and inaccessible prior claims are never amended locally', async t => {
  const value = 'Мой абонемент Лира — серебряный.';
  for (const source of ['ambiguous', 'expired', 'quoted', 'mixed', 'other', 'tainted', 'private', 'answer']) {
    await t.test(source, async t => {
      const f = setup(t);
      const text = source === 'quoted' ? 'Он сказал: «' + value + '»' : source === 'mixed' ? value + ' Мой город — Лион.'
        : source === 'answer' ? 'Пожалуйста, расскажи, что ты помнишь.' : value;
      const data = await tell(f, text, 'first', {
        ...(source === 'tainted' && { trustedUserText: false }),
        ...(source === 'answer' && { assistantText: value }),
        ...(source === 'other' && { bot: { ...f.bot, id: 'bob' } }),
      });
      if (source === 'expired') f.advance(3);
      if (source === 'ambiguous') await tell(f, 'Мой абонемент Лира — обычный.', 'second');
      if (source === 'private') {
        const row = f.store.getBotMemoryRaw(data.episodicId, { botId: f.bot.id });
        f.store.upsertBotMemory({ ...row, syncPolicy: 'mac_only' });
      }
      const before = f.store.listEdgesRaw();
      assert.equal(f.send(edit).changed, false);
      assert.deepEqual(f.store.listEdgesRaw(), before);
      assert.equal(f.memory.isHistorySuppressed(f.bot.id, 'first'), false);
    });
  }
});

test('an interrupted observation correction rolls back both the new value and the historical marker', async t => {
  const f = setup(t);
  await tell(f, 'Мой абонемент Лира — серебряный.', 'first');
  const append = f.store.appendForensicEvent.bind(f.store);
  const fail = t.mock.method(f.store, 'appendForensicEvent', row => {
    if (row.eventType === 'life_graph.edge.supersede') throw new Error('injected');
    return append(row);
  });
  assert.throws(() => f.send(edit), /injected/);
  fail.mock.restore();
  f.reopen();
  assert.equal(f.memory.isHistorySuppressed(f.bot.id, 'first'), false);
  assert.deepEqual(f.store.listEdgesRaw(), []);
  assert.match((await f.ask(question)).markdown, /серебряный/);
  assert.ok(f.send(edit).changed);
});

for (const scope of ['global', 'bot', 'preserveTurns']) {
  test('a ' + scope + ' snapshot cannot undo correction, withdrawal or hard forget of a plain observation', async t => {
    const f = setup(t);
    const first = await tell(f, 'Мой абонемент Лира — серебряный.', 'original');
    const opts = scope === 'global' ? {} : { botId: f.bot.id, preserveTurns: scope === 'preserveTurns' };
    const snapshot = f.store.createSnapshot('before correction', opts);
    const history = () => f.ask('Поищи в нашей переписке про абонемент Лира.');
    assert.ok(f.send(edit).changed);
    const edge = f.store.listEdgesRaw()[0];
    const foreign = { ...f.bot, id: 'foreign' };
    await tell(f, 'Мой абонемент Лира — чёрный.', 'other', { bot: foreign });
    await tell(f, 'Мой цвет — лазурный.', 'unrelated');
    f.reopen();
    if (scope !== 'global') assert.throws(() => f.store.restoreSnapshot(snapshot.snapshotId, { botId: foreign.id }));
    f.store.restoreSnapshot(snapshot.snapshotId);
    const after = await f.ask(question);
    assert.match(after.markdown, /золотой/);
    assert.doesNotMatch(after.markdown, /серебряный|чёрный/);
    assert.match((await history()).markdown, /серебряный/);
    assert.equal(f.store.getEdgeRaw(edge.id).status, 'confirmed');
    if (scope !== 'global') assert.match((await f.ask(question, foreign)).markdown, /чёрный/);
    if (scope !== 'preserveTurns') assert.equal(f.store.findTurn(f.bot.id, 'unrelated'), null);
    assert.ok(f.send(cancel).changed);
    f.reopen();
    f.store.restoreSnapshot(snapshot.snapshotId);
    const withdrawn = await f.ask(question);
    assert.match(withdrawn.markdown, /больше не действует/);
    assert.doesNotMatch(withdrawn.markdown, /серебряный|золотой/);
    assert.match((await history()).markdown, /серебряный/);
    f.memory.dendrem.hardForget(first.episodicId, { botId: f.bot.id });
    f.memory.dendrem.hardForget(edge.id, { botId: f.bot.id });
    f.store.restoreSnapshot(snapshot.snapshotId);
    assert.doesNotMatch((await history()).markdown, /серебряный|золотой/);
    assert.equal(f.store.getEdgeRaw(edge.id), null);
    assert.equal(f.store.getBotMemoryRaw(first.episodicId), null);
    f.advance(3);
    f.store.restoreSnapshot(snapshot.snapshotId);
    assert.equal((await f.ask(question)).markdown, '');
    assert.equal((await history()).markdown, '');
  });
}

for (const source of ['saved', 'plain']) {
  test('a late correction of a ' + source + ' fact cannot skip a newer or simultaneous plain observation', async t => {
    const f = setup(t);
    if (source === 'plain') await tell(f, 'Мой абонемент Лира — серебряный.', 'first');
    else assert.ok(f.send(save, { runId: 'first' }).changed);
    f.advance(0.1);
    const before = f.store.listEdgesRaw();
    const queued = f.memory.clock();
    f.advance(0.1);
    const simultaneous = f.memory.clock();
    await tell(f, 'Мой абонемент Лира — бронзовый.', 'newer');
    for (const now of [queued, simultaneous]) {
      assert.equal(f.send(edit, { now }).changed, false);
      assert.equal(f.send(cancel, { now }).changed, false);
      assert.deepEqual(f.store.listEdgesRaw(), before);
      assert.equal(f.memory.isHistorySuppressed(f.bot.id, 'first'), false);
      assert.equal(f.memory.isHistorySuppressed(f.bot.id, 'newer'), false);
      assert.doesNotMatch((await f.ask(question)).markdown, /золотой/);
    }
  });
}

test('a different value needs an explicit correction even for a plain statement, and dated history respects TTL', async t => {
  const f = setup(t);
  await tell(f, 'Мой абонемент Лира — серебряный.', 'original');
  f.advance(1);
  assert.equal(f.send(edit.replace('Поправка', 'Запомни')).changed, false);
  assert.match((await f.ask(question)).markdown, /серебряный/);
  assert.ok(f.send(edit).changed);
  const byDay = day => f.ask('Поищи в нашей переписке за 2026-10-0' + day + ' про абонемент Лира.');
  const old = await byDay(3);
  assert.match(old.markdown, /серебряный/);
  assert.doesNotMatch(old.markdown, /золотой/);
  const updated = await byDay(4);
  assert.match(updated.markdown, /золотой/);
  assert.doesNotMatch(updated.markdown, /серебряный/);
  assert.ok(f.send(cancel).changed);
  assert.ok(f.send(save).changed);
  f.advance(1);
  f.reopen();
  assert.equal((await byDay(3)).markdown, '');
  const latest = await f.ask(question);
  assert.match(latest.markdown, /серебряный/);
  assert.doesNotMatch(latest.markdown, /золотой|больше не действует/);
});

for (const [label, original, saved, correction, withdrawn, replacement, query, history, old, updated, retired, fresh] of [
  ['ru', 'Мой абонемент Лира — серебряный.', save, edit, cancel, 'Запомни: мой абонемент Лира — бронзовый.',
    question, 'Поищи в нашей переписке про абонемент Лира.', /серебряный/, /золотой/, /больше не действует/, /бронзовый/],
  ['en', 'My Birch pass is Amber.', 'Remember: my Birch pass is Amber.', 'Correction: my Birch pass is Jade.',
    'My Birch pass is no longer valid.', 'Remember: my Birch pass is Rose.', 'What is my current Birch pass?',
    'Search our chat history about my Birch pass.', /Amber/, /Jade/, /no longer valid/, /Rose/],
]) {
  test(label + ' a fresh save after explicit withdrawal leaves the prior status only in permitted history', async t => {
    const f = setup(t);
    await tell(f, original, 'original');
    assert.ok(f.send(saved).changed);
    assert.ok(f.send(correction).changed);
    assert.ok(f.send(withdrawn).changed);
    const snapshot = f.store.createSnapshot('inactive');
    const prior = await f.ask(query);
    assert.match(prior.markdown, retired);
    assert.ok(f.send(replacement).changed);
    for (const restore of [false, true]) {
      f.reopen();
      if (restore) f.store.restoreSnapshot(snapshot.snapshotId);
      const current = await f.ask(query);
      assert.match(current.markdown, fresh);
      for (const value of [old, updated, retired]) assert.doesNotMatch(current.markdown, value);
      const earlier = await f.ask(history);
      assert.match(earlier.markdown, retired);
      assert.match(earlier.markdown, old);
    }
    assert.ok(f.send(correction).changed);
    f.advance(3);
    const last = await f.ask(query);
    assert.match(last.markdown, updated);
    for (const value of [old, fresh, retired]) assert.doesNotMatch(last.markdown, value);
  });
}

test('one-turn opt-outs leave the previous correction unchanged across reopen and cannot be replayed as a new save', async t => {
  const f = setup(t);
  await tell(f, 'Мой абонемент Лира — серебряный.', 'original');
  assert.ok(f.send(edit).changed);
  const current = f.store.listEdgesRaw();
  for (const [index, userText] of [
    'Без памяти. ' + cancel, cancel + ' Не сохраняй.', edit + ' Не запоминай.',
    'Запомни: мой абонемент Лира — белый. Без памяти.',
  ].entries()) {
    const runId = 'private' + index;
    assert.equal(savedStatementCommand(userText), null);
    const turn = await f.memory.ingestTurn({ bot: f.bot, trustedUserText: true, source: 'user_chat', runId, userText });
    assert.equal(turn.skipped, 'private_turn');
    f.reopen();
    assert.equal((await f.ask('Без памяти. ' + question)).markdown, '');
    assert.throws(() => f.send(cancel, { runId }), /unverified/);
    assert.deepEqual(f.store.listEdgesRaw(), current);
    assert.match((await f.ask(question)).markdown, /золотой/);
    assert.doesNotMatch((await f.ask('Поищи в нашей переписке про абонемент Лира.')).markdown, /белый|больше не действует/);
  }
  assert.ok(f.send(cancel).changed);
});

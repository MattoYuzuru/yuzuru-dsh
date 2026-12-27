import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { localSemanticRanker, rankSemantically } from '../core/memory/semantic-ranker.js';
import { encodeStatic, packVocabulary, similarity } from '../core/memory/static-embedding.js';

function tinyModel() {
  const tokens = ['отель', 'гостиниц', '##а', 'музей', 'муз', 'hotel', 'inn', '##ей'];
  const weights = new Int8Array(tokens.length * 256);
  for (const [id, axis] of [0, 0, 1, 2, 1, 0, 0, 1].entries()) weights[256 * id + axis] = 5;
  return { ...packVocabulary(tokens, tokens.length, tokens.join('').length), weights };
}

test('WordPiece uses the longest match, discards broken words and normalizes signed vectors', () => {
  const model = tinyModel();
  const encode = text => encodeStatic(model, text);
  assert.equal(encode('музейз'), null);
  assert.equal(encode('!'), null);
  assert.equal(encode('x'.repeat(10_000)), null);
  assert.equal(similarity(encode('ОТЕЛЬ'), encode('INN')), 1);
  assert.equal(similarity(encode('музей'), encode('гостиница')), 0);
  assert.equal(similarity(encode('музей'), encode('музей')), 1);
  assert.ok(Math.abs(similarity(encode('отель'), encode('гостиница')) - Math.SQRT1_2) < 1e-6);
  model.weights[0] = -5;
  assert.equal(similarity(encode('отель'), encode('hotel')), -1);
});

test('disabled, missing, truncated and wrong-digest files cannot activate the ranker', async t => {
  assert.equal(localSemanticRanker(), null);
  assert.equal(localSemanticRanker('relative'), null);
  assert.equal(localSemanticRanker('https://example.invalid'), null);
  const dir = mkdtempSync(join(tmpdir(), 'dots-local-weights-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  for (const length of [null, 5, 11647800]) {
    if (length !== null) {
      const file = join(dir, 'tokenizer.json');
      writeFileSync(file, 'invalid');
      truncateSync(file, length);
    }
    const ranker = localSemanticRanker(dir);
    const rows = [];
    assert.equal(ranker.rank('тема', rows), rows);
    assert.equal(await ranker.ready, false);
    assert.equal(ranker.enabled, false);
    assert.equal(ranker.rank('тема', rows), rows);
  }
});

test('only a bounded contiguous group can move, without crossing revisions, scope or route', () => {
  const model = tinyModel();
  const row = (text, at = '2025-01-01', matches = ['тема']) => ({
    semantic: { text, at, compartment: 'PERSONAL_PRIVATE', syncPolicy: 'mac_only' },
    score: 11, matches,
  });
  const a = row('музей'), b = row('гостиница');
  const rank = rows => rankSemantically(model, 'отель', rows);
  const pair = [a, b];
  assert.deepEqual(rank(pair), [b, a]);
  assert.deepEqual(pair, [a, b]);
  assert.deepEqual(rank([a, {}, b]), [a, {}, b]);
  for (const extra of [{ compartment: 'INTERNAL' }, { syncPolicy: 'cloud_mirror' }]) {
    const other = { ...b, semantic: { ...b.semantic, ...extra } };
    assert.deepEqual(rank([a, other]), [a, other]);
  }
  const newer = row('музей', '2025-01-02', ['цена', 'билет']);
  const older = row('гостиница', '2025-01-01', ['цена', 'билет']);
  assert.deepEqual(rank([newer, older]), [newer, older]);
  assert.deepEqual(rank([older, newer]), [newer, older]);
  const full = [...Array(24).fill({}), a, b];
  assert.deepEqual(rank(full), full);
  assert.equal(rankSemantically(model, 'отель'.repeat(110), pair), pair);
  assert.equal(rankSemantically(model, 'неизвестно', pair), pair);
});

function fixture(t) {
  let ms = Date.UTC(2026, 2, 4);
  const clock = () => new Date(ms);
  const store = new SqliteDendremStore({ dbPath: ':memory:', clock });
  t.after(() => store.close());
  const memory = new AutoMemoryIngestor({ clock, sqliteStore: store, botMemory: new BotMemoryService(store, { clock }) });
  const bot = { id: 'dot', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'], lifeGraphWritePolicy: 'disabled' } };
  return {
    memory, bot, store,
    say: async (userText, options = {}) => {
      ms += 1000;
      const result = await memory.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
        runId: 'run' + ms, userText, assistantText: 'Ответ собеседника.', ...options });
      assert.ok(result.episodicId);
      return result.episodicId;
    },
    ask: async (queryText, options = {}) => {
      const result = await memory.buildPromptMemoryBlock({ bot, queryText, maxTokens: 1400, ...options });
      assert.ok(!result.stats.memoryUnavailable);
      return result;
    },
  };
}

test('actual prompt path ranks only scrubbed authorized observations and preserves exact corrections', async t => {
  const f = fixture(t);
  const target = await f.say('Я забронировал отель на выходные. Метка.');
  const other = await f.say('Я посетил музей на выходные.');
  await f.say('Я посетил закрытый отель на выходные.', { bot: { ...f.bot, id: 'other' } });
  await f.say('Я посетил соседний отель на выходные.', { trustedUserText: false });
  await f.say('Я арендовал отель на выходные. Беру слова обратно.');
  await f.say('Я посетил отель на выходные?', { assistantText: 'Чужой ответ.' });
  f.memory.redactor = { scrubString: text => text.replaceAll('Метка', '[masked]') };
  const question = 'Что я делал на выходные, гостиница? Метка';
  const base = await f.ask(question);
  assert.deepEqual(base.evidenceIds, [other, target]);
  const seen = [];
  const model = tinyModel();
  f.memory.semanticRanker = { enabled: true, rank(query, rows) {
    seen.push([query, rows.map(row => row.semantic?.text)]);
    return rankSemantically(model, query, rows);
  } };
  const result = await f.ask(question);
  assert.equal(seen.length, 1);
  assert.doesNotMatch(JSON.stringify(seen), /Метка|закрытый|соседний|арендовал|Ответ|Чужой/);
  assert.match(JSON.stringify(seen), /masked/);
  assert.deepEqual(result.evidenceIds, [target, other]);
  assert.equal((await f.ask(question, { bot: { ...f.bot, memoryScope: { allowedCompartments: [] } } })).markdown, '');
  assert.equal((await f.ask('Объясни гостиницу на выходные.')).markdown, '');
  await f.say('Мой билет — синий.');
  await f.say('Мой билет теперь красный.');
  const revision = await f.ask('Какой сейчас мой билет?');
  assert.match(revision.markdown, /красный/);
  assert.doesNotMatch(revision.markdown, /синий/);
  assert.equal(seen.length, 1);
  f.memory.semanticRanker.rank = () => { throw new Error('test failure'); };
  assert.deepEqual((await f.ask(question)).evidenceIds, base.evidenceIds);
});

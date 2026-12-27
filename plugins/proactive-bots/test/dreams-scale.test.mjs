import test from 'node:test';
import assert from 'node:assert/strict';
import { createDreams } from '../core/autonomy/dreams.js';
import { dreamCohort, dreamHints, observeDreamTurn } from '../core/memory/dream-patterns.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';

const DAY = 86_400_000;

async function fixture(t, { reject = false } = {}) {
  let day = 0, ordinal = 0;
  const clock = () => new Date(Date.UTC(2021, 0, 1, 4) + day * DAY);
  const at = delta => new Date(+clock() + delta * DAY).toISOString();
  const bot = { id: 'dot', status: 'active', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'] } };
  const store = new SqliteDendremStore({ clock });
  const calls = [];
  let tick;
  const dreams = createDreams({
    sqliteStore: store, repository: { getBot: async () => bot, getSettings: async () => ({}) },
    reviewEvidence: async ({ role, evidence }) => {
      calls.push(role);
      return { modelKey: role, text: JSON.stringify(evidence.map(({ code, distinctRequests, days }) => ({
        code, distinctRequests, days, limitation: 'narrow_sample',
        reason: role === 'analyst' ? 'distinct_requests' : reject ? 'insufficient' : 'bounded_reversible',
      }))) };
    },
  }, { setInterval: fn => { tick = fn; return 1; }, clearInterval: () => {} });
  t.after(() => { dreams.dispose(); store.close(); });
  const post = (action, opts = {}) => dreams.handle({ method: 'POST', body: { botId: bot.id, action, ...opts } });
  const get = () => dreams.handle({ method: 'GET', query: new URLSearchParams({ botId: bot.id }) });
  function say(text, offset = 0, expiry = 3650) {
    const id = 'episode-' + ++ordinal;
    const record = store.upsertBotMemory({
      id, sourceRunId: 'run-' + ordinal, botId: bot.id, title: text, content: text,
      compartment: 'PERSONAL_PRIVATE', layer: 'episodic_run', trustTier: 'T1_VERIFIED_LOCAL',
      createdAt: at(offset), updatedAt: at(offset), expiresAt: at(expiry),
    });
    observeDreamTurn(store, bot, record, text);
  }
  await dreams.start();
  await post('configure', { dailyTime: '03:15', enabled: true, localOnly: false });
  return { store, db: store.db, calls, tick, post, get, say, advance: n => { day += n; },
    cohort: () => dreamCohort(store, bot.id, clock()),
    hints: () => dreamHints(store, bot, {}, 'compare tickets', clock()).map(h => h.key) };
}

test('Five years of recurring schedules preserve expired decisions, sources, audit and owner veto', async t => {
  const f = await fixture(t);
  for (let month = 0; month < 60; month++) {
    if (month) f.advance(31);
    f.say('Compare cars in a table', -1);
    f.say('Compare trains in a table', -1);
    f.say('Compare tickets in a table');
    f.say('COMPARE tickets in a table!!!');
    await f.tick();
    await f.tick();
    const { digest, history } = await f.get();
    assert.equal(digest.trigger, 'daily');
    assert.equal(digest.scanned, 4);
    assert.equal(digest.duplicates, 1);
    assert.equal(digest.applied, 2);
    assert.deepEqual(history[0].proof, { distinctRequests: 3, days: 2 });
    assert.equal(f.calls.length, 2 * (month + 1));
    assert.deepEqual(f.calls.slice(-2), ['analyst', 'skeptic']);
  }
  const { history } = await f.get();
  assert.equal(history.length, 40);
  const expired = () => f.db.prepare('SELECT * FROM dream_reviews ORDER BY rowid LIMIT 118').all();
  const archive = expired();
  const audit = f.db.prepare('SELECT * FROM forensic_events ORDER BY seq').all();
  const sources = f.store.listBotMemoriesRaw();
  await assert.rejects(f.post('undo', { reviewId: archive[0].id }), { status: 409 });
  await f.post('undo', { reviewId: history.find(r => r.code === 'comparison').id });
  f.say('No table');
  assert.deepEqual(f.hints(), []);
  assert.deepEqual(expired(), archive);
  assert.deepEqual(f.store.listBotMemoriesRaw().filter(r => r.content !== 'No table'), sources);
  assert.deepEqual(f.db.prepare('SELECT * FROM forensic_events ORDER BY seq LIMIT ?').all(audit.length), audit);

  // The permanent veto still applies if the clock moves into an older decision's term.
  f.advance(-31);
  assert.ok(!f.hints().includes('dream:comparison'));
  f.advance(62);
  f.say('Compare houses', -1);
  f.say('Compare bikes', -1);
  f.say('Compare cars');
  await f.tick();
  assert.equal((await f.get()).digest.proposals, 0);
  assert.equal(f.calls.length, 120);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('A normalized duplicate alone cannot spend a second pair of reviews after rejection', async t => {
  const f = await fixture(t, { reject: true });
  f.say('Compare trains', -1);
  f.say('Compare flights', -1);
  f.say('Compare cars');
  assert.equal((await f.post('run')).history[0].state, 'rejected');
  f.say('COMPARE    cars!!!');
  assert.equal((await f.post('run')).digest.proposals, 0);
  assert.equal(f.calls.length, 2);
  f.say('Compare hotels');
  assert.equal((await f.post('run')).digest.proposals, 1);
  assert.equal(f.calls.length, 4);
});

test('Window probes keep ingestion order on clock rollback and exclude expired, stale and future turns', async t => {
  const f = await fixture(t);
  f.say('Compare trains', -30);
  f.say('Compare flights', -1, 0);
  f.say('Compare cars', 1);
  assert.equal(f.cohort().scanned, 0);
  for (let i = 0; i < 510; i++) f.say('Compare in a table option ' + i, -(i % 2));
  f.say('No table', -10);
  const { scanned, blocked, candidates } = f.cohort();
  assert.equal(scanned, 500);
  assert.equal(blocked, 1);
  assert.deepEqual(candidates.map(c => c.code), ['comparison']);
  assert.equal(candidates[0].evidence.distinctRequests, 32);
  assert.equal(candidates[0].ids[0], 'episode-513');
});

test('Indexed history includes a live decision even when it predates the 40 newest entries', async t => {
  const f = await fixture(t);
  f.say('Compare trains', -1);
  f.say('Compare flights', -1);
  f.say('Compare cars');
  const active = (await f.post('run')).history[0];
  const insert = f.db.prepare(`INSERT INTO dream_reviews(id,bot_id,status,reviewed_at,last_input,local_only)
    VALUES(?,?,'retired',?,0,0)`);
  for (let i = 0; i < 80; i++) insert.run('old-' + i, 'dot', active.reviewedAt);
  insert.run('other-bot', 'other', active.reviewedAt);
  const { history } = await f.get();
  assert.equal(history.length, 40);
  assert.deepEqual(history[0], active);
  assert.equal(history[1].id, 'old-79');
  assert.equal(history.at(-1).id, 'old-41');
  f.advance(30);
  assert.equal((await f.get()).history[0].id, 'old-79');
});

test('Legacy observation backfill indexes the original scope without touching episodes or links', async t => {
  const f = await fixture(t);
  f.say('Compare trains', -1);
  f.say('Compare flights', -1);
  f.say('Compare cars');
  await f.post('run');
  const links = () => f.db.prepare('SELECT * FROM dream_links ORDER BY record_id').all();
  const before = links(), sources = f.store.listBotMemoriesRaw();
  // Recreate the previous observation schema on this in-memory fixture only.
  f.db.exec(`DROP INDEX idx_dream_window;
    DROP TRIGGER dream_observation_owner;
    ALTER TABLE dream_observations DROP COLUMN bot_id;`);
  f.store._initRecallIndex();
  f.store._initRecallIndex();
  assert.deepEqual(links(), before);
  assert.deepEqual(f.store.listBotMemoriesRaw(), sources);
  assert.equal(f.cohort().scanned, 3);
  assert.deepEqual(f.hints(), ['dream:comparison']);
  assert.equal((await f.post('run')).digest.proposals, 0);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { VocabularyStore, normalizeWithEntries, countTerm, computeRisk } from '../core/index.js';

const project = { projectId: 'project-fixture-a' };
const candidate = (canonical = 'DeepSeek', aliases = ['дипсик']) => ({ canonical, aliases, kind: 'proper_name', evidenceStrength: 'single_user', sourceRefs: ['event-1'] });
const code = expected => error => error.code === expected;
function fixture(extra = {}) {
  let persisted = null;
  let saves = 0;
  const store = new VocabularyStore({ load: async () => persisted, save: async state => { saves++; persisted = structuredClone(state); },
    now: () => '2026-10-19T00:00:00.000Z', ...extra });
  return { store, get persisted() { return persisted; }, get saves() { return saves; } };
}
async function stage(store, candidates = [candidate()], scope = project, requestId = 'stage-1') {
  return store.stage({ expectedRevision: (await store.snapshot()).revision, requestId, scope, candidates });
}
async function confirm(store, entries, requestId = 'review-1') {
  return store.review({ expectedRevision: (await store.snapshot()).revision, requestId, ids: entries.map(entry => entry.id), status: 'confirmed' });
}

test('lazy whole-state persistence, pending staging, defensive copies and explicit confirmation', async () => {
  const f = fixture();
  const initial = await f.store.snapshot();
  assert.equal(initial.schemaVersion, 1); assert.equal(initial.revision, 0); assert.equal(f.saves, 0);
  const staged = await stage(f.store);
  const entry = staged.state.entries[0];
  assert.equal(entry.status, 'pending'); assert.equal(entry.risk, 'medium'); assert.equal(entry.scope.projectId, project.projectId);
  assert.deepEqual(await f.store.hints(project), []);
  assert.equal((await f.store.normalize('дипсик', project)).text, 'дипсик');
  staged.state.entries[0].canonical = 'MUTATED';
  assert.equal((await f.store.snapshot()).entries[0].canonical, 'DeepSeek');
  await confirm(f.store, [entry]);
  assert.deepEqual(await f.store.hints(project), ['DeepSeek']);
  const result = await f.store.normalize('Привет, дипсик!', project);
  assert.equal(result.text, 'Привет, DeepSeek!'); assert.equal(result.replacements[0].entryId, entry.id);
  assert.equal(f.saves, 2); assert.equal(f.persisted.revision, 2);
});

test('CAS serializes concurrent writes; retries with requestId are idempotent even at stale revision', async () => {
  const f = fixture();
  const request = { expectedRevision: 0, requestId: 'request-a', scope: project, candidates: [candidate()] };
  const [a, b] = await Promise.allSettled([f.store.stage(request), f.store.stage({ ...request, requestId: 'request-b' })]);
  assert.equal(a.status, 'fulfilled'); assert.equal(b.status, 'rejected'); assert.equal(b.reason.code, 'STALE_REVISION');
  const replay = await f.store.stage(request);
  assert.equal(replay.replayed, true); assert.equal(replay.journalId, a.value.journalId); assert.equal(f.saves, 1);
  await assert.rejects(f.store.stage({ ...request, candidates: [candidate('Different')] }), code('IDEMPOTENCY_CONFLICT'));
  const reloaded = new VocabularyStore({ load: async () => f.persisted, save: async () => {} });
  assert.equal((await reloaded.stage(request)).replayed, true);
  assert.deepEqual((await reloaded.snapshot()).entries, (await f.store.snapshot()).entries);
});

test('failed save publishes nothing and releases mutation queue for a retry', async () => {
  let saves = 0;
  const f = fixture({ save: async () => { if (++saves === 1) throw Error('fixture persistence failure'); } });
  const opts = { expectedRevision: 0, requestId: 'request-1', scope: project, candidates: [candidate()] };
  await assert.rejects(f.store.stage(opts), /fixture persistence failure/);
  assert.equal((await f.store.snapshot()).revision, 0);
  assert.equal((await f.store.stage(opts)).state.revision, 1);
});

test('per-project isolation, explicit global promotion, and no auto-promoting pending entries', async () => {
  const f = fixture();
  const s = await stage(f.store);
  await assert.rejects(f.store.promote({ expectedRevision: 1, requestId: 'promote-pending', ids: [s.state.entries[0].id] }), code('INVALID_PROMOTION'));
  await confirm(f.store, s.state.entries);
  assert.equal((await f.store.normalize('дипсик', { projectId: 'other-project' })).text, 'дипсик');
  assert.deepEqual(await f.store.hints({ projectId: 'other-project' }), []);
  const promoted = await f.store.promote({ expectedRevision: 2, requestId: 'promote-1', ids: [s.state.entries[0].id] });
  assert.equal(promoted.state.entries.length, 2); assert.deepEqual(promoted.state.entries[1].scope, { global: true });
  assert.equal((await f.store.normalize('дипсик', { projectId: 'other-project' })).text, 'DeepSeek');
  await assert.rejects(f.store.promote({ expectedRevision: 3, requestId: 'promote-2', ids: [s.state.entries[0].id] }), code('DUPLICATE_GLOBAL'));
});

test('reject/re-pend explicitly disables aliases and hints', async () => {
  const f = fixture(); const s = await stage(f.store); await confirm(f.store, s.state.entries);
  await f.store.review({ expectedRevision: 2, requestId: 'reject-1', ids: [s.state.entries[0].id], status: 'rejected' });
  assert.equal((await f.store.normalize('дипсик', project)).text, 'дипсик');
  assert.deepEqual(await f.store.hints(project), []);
  await f.store.review({ expectedRevision: 3, requestId: 'pending-1', ids: [s.state.entries[0].id], status: 'pending' });
  assert.equal((await f.store.snapshot()).entries[0].status, 'pending');
});

test('journal undo restores exact entries and rejects conflicting newer changes', async () => {
  const f = fixture(); const s = await stage(f.store); const c = await confirm(f.store, s.state.entries);
  await assert.rejects(f.store.undo({ expectedRevision: 2, requestId: 'undo-conflict', journalId: s.journalId }), code('UNDO_CONFLICT'));
  const u = await f.store.undo({ expectedRevision: 2, requestId: 'undo-review', journalId: c.journalId });
  assert.equal(u.state.entries[0].status, 'pending'); assert.equal(u.state.journal.find(j => j.id === c.journalId).undoneBy, 3);
  await assert.rejects(f.store.undo({ expectedRevision: 3, requestId: 'undo-again', journalId: c.journalId }), code('UNDO_UNAVAILABLE'));
  const removed = await f.store.undo({ expectedRevision: 3, requestId: 'undo-stage', journalId: s.journalId });
  assert.deepEqual(removed.state.entries, []);
});

test('persisted malformed states fail closed, and persisted risk is recomputed', async () => {
  for (const value of [{ schemaVersion: 2 }, { schemaVersion: 1, revision: -1, entries: [], journal: [], requests: [] }]) {
    const f = fixture({ load: async () => value }); await assert.rejects(f.store.snapshot(), code('INVALID_STATE'));
  }
  const f = fixture(); await stage(f.store);
  const stored = f.persisted; stored.entries[0].risk = 'low'; stored.entries[0].evidenceStrength = 'assistant_only';
  const reopened = fixture({ load: async () => stored });
  assert.equal((await reopened.store.snapshot()).entries[0].risk, 'high');
});

test('bounded validation rejects arbitrary scopes, unsafe shapes and exceeded caps', async () => {
  const f = fixture({ limits: { maxEntries: 1 } });
  for (const [index, scope] of [undefined, {}, { global: false }, { global: true, projectId: 'a' }, { projectId: '\n' }].entries()) {
    await assert.rejects(f.store.stage({ expectedRevision: 0, requestId: 'invalid-' + index, candidates: [candidate()], scope }), code('INVALID_SCOPE'));
  }
  for (const bad of [{ ...candidate(), canonical: ' padded ' }, { ...candidate(), aliases: Array(13).fill('alias') }, { ...candidate(), evidenceStrength: 'model_says_so' }, { ...candidate(), sourceRefs: [null] }]) {
    await assert.rejects(stage(f.store, [bad], project, 'bad-' + Math.random()));
  }
  const one = await stage(f.store);
  await assert.rejects(stage(f.store, [candidate('Another')], project, 'too-many'), code('VOCABULARY_LIMIT'));
  await assert.rejects(f.store.review({ expectedRevision: 1, requestId: 'missing', ids: ['missing'], status: 'confirmed' }), code('NOT_FOUND'));
  await assert.rejects(f.store.review({ expectedRevision: 1, requestId: 'wrong-status', ids: [one.state.entries[0].id], status: 'automatic' }), code('INVALID_STATUS'));
});

function entry(id, canonical, aliases, extra = {}) {
  return { id, canonical, aliases, status: 'confirmed', scope: project, kind: 'proper_name', ...extra };
}

test('literal Unicode boundaries, longest match, no regex or cascades, and ambiguous aliases fail closed', () => {
  const entries = [entry('1', 'DeepSeek', ['дип']), entry('2', 'Target', ['DeepSeek']), entry('3', 'Long', ['дип сик']), entry('4', 'Dot', ['a+b'])];
  assert.equal(normalizeWithEntries('дип сик, дип; недип _дип дип_ a+b aaab', entries, project).text, 'Long, DeepSeek; недип _дип дип_ Dot aaab');
  assert.equal(normalizeWithEntries('дип', [...entries, entry('5', 'Other', ['дип'])], project).text, 'дип');
  assert.equal(normalizeWithEntries('дип', entries).text, 'дип');
  assert.equal(normalizeWithEntries('🧪дип🧪', entries, project).text, '🧪DeepSeek🧪');
  assert.equal(normalizeWithEntries('𐐨дип𐐨', entries, project).text, '𐐨дип𐐨');
});

test('commands, code, paths, URLs, numbers and negation terms are protected', () => {
  const entries = [entry('1', 'DeepSeek', ['дипсик']), entry('2', 'Positive', ['не']), entry('3', 'Amount', ['123']), entry('4', 'not', ['negative']), entry('5', 'Code', ['symbol'], { kind: 'code_symbol' })];
  const protectedText = 'git commit -m дипсик\n/дипсик\n`дипсик` ```дипсик``` ./дипсик /tmp/дипсик дипсик.js https://дипсик.dev 123 не negative symbol дипсик2';
  assert.equal(normalizeWithEntries(protectedText, entries, project).text, protectedText);
  assert.equal(normalizeWithEntries('не дипсик', entries, project).text, 'не DeepSeek');
});

test('hints contain only confirmed scoped canonicals, with project priority and hard limits', async () => {
  const f = fixture();
  const global = await stage(f.store, [candidate('Global')], { global: true }, 'global'); await confirm(f.store, global.state.entries, 'global-confirm');
  const local = await stage(f.store, [candidate('Local')], project, 'local'); await confirm(f.store, local.state.entries.filter(e => e.scope.projectId), 'local-confirm');
  assert.deepEqual(await f.store.hints({ ...project, maxTerms: 1 }), ['Local']);
  assert.deepEqual(await f.store.hints({ ...project, maxChars: 4 }), []);
  assert.deepEqual(await f.store.hints({ ...project, maxTerms: 0 }), []);
  await assert.rejects(f.store.hints({ maxTerms: 65 }), code('INVALID_HINTS'));
});

test('case-insensitive normalization fixes capitalized variants without counting already-correct spellings', () => {
  const entries = [entry('1', 'DeepSeek', ['дипсик', 'DeepSea']), entry('2', 'Cordis', ['кордис'])];
  const mixed = normalizeWithEntries('Дипсик и DEEPSEA, а также DeepSeek и Кордис', entries, project);
  assert.equal(mixed.text, 'DeepSeek и DeepSeek, а также DeepSeek и Cordis');
  assert.equal(mixed.replacements.length, 3);
  assert.equal(countTerm('Антигравити в чате, антигравити!', 'антигравити'), 2);
  assert.equal(countTerm('неантигравити', 'антигравити'), 0);
});

test('apply merges aliases without reviving rejected terms, moves entries across scopes, and undoes context changes', async () => {
  const f = fixture();
  const first = await f.store.apply({
    expectedRevision: 0, requestId: 'apply-1',
    items: [{ scope: project, canonical: 'Antigravity', aliases: ['антигравити'], kind: 'correction', evidenceStrength: 'audit', status: 'confirmed' }],
    contexts: { global: 'Разработка: DeepSeek Harness, Antigravity' }
  });
  assert.equal(first.summary.added.length, 1);
  assert.equal(first.state.contexts.global.text, 'Разработка: DeepSeek Harness, Antigravity');

  // Merge new alias into existing canonical (case-insensitively)
  const merged = await f.store.apply({
    expectedRevision: 1, requestId: 'apply-2',
    items: [{ scope: project, canonical: 'antigravity', aliases: ['Антигравити', 'антиграв'], kind: 'correction', evidenceStrength: 'audit', status: 'confirmed' }]
  });
  assert.equal(merged.summary.merged.length, 1);
  assert.equal(merged.state.entries.length, 1);
  assert.deepEqual(merged.state.entries[0].aliases, ['антигравити', 'антиграв']);

  // Move to global scope
  const moved = await f.store.move({ expectedRevision: 2, requestId: 'move-1', ids: [merged.state.entries[0].id], scope: { global: true } });
  assert.deepEqual(moved.state.entries[0].scope, { global: true });

  // Reject disables term and subsequent audit apply skips it unless revive: true
  const rejected = await f.store.review({ expectedRevision: 3, requestId: 'rej-1', ids: [moved.state.entries[0].id], status: 'rejected' });
  const skipped = await f.store.apply({
    expectedRevision: 4, requestId: 'apply-3',
    items: [{ scope: project, canonical: 'Antigravity', aliases: ['новое'], kind: 'correction', evidenceStrength: 'audit', status: 'confirmed' }]
  });
  assert.equal(skipped.summary.skipped, 1);
  assert.equal(skipped.state.entries[0].status, 'rejected');

  // Context change can be rolled back cleanly
  const ctxChange = await f.store.apply({ expectedRevision: 5, requestId: 'ctx-1', items: [], contexts: { global: 'Новый контекст' } });
  assert.equal(ctxChange.state.contexts.global.text, 'Новый контекст');
  const undone = await f.store.undo({ expectedRevision: 6, requestId: 'undo-ctx', journalId: ctxChange.journalId });
  assert.equal(undone.state.contexts.global.text, 'Разработка: DeepSeek Harness, Antigravity');
  assert.equal(computeRisk({ ...candidate(), kind: 'uncertain' }), 'high');
});

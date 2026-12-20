import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceService, strictObject } from '../runtime/service.js';

// Every dependency is synthetic/in-memory. Never invoke a real Whisper/model/history service.
const NOW = Date.parse('2026-10-19T12:00:00Z');
const ui = { kind: 'ui' };
const tool = { kind: 'tool', sessionId: 'fixture-session' };
const code = value => error => error.code === value;
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

async function fixture(overrides = {}) {
  let cwd = '/synthetic/project-a', saved, preferences;
  const calls = { health: 0, transcribe: [], histories: [], model: 0, engineDispose: 0 };
  const workspaces = ['a', 'b'].map(letter => ({ id: `workspace-${letter}`, path: `/synthetic/project-${letter}`, title: `Fixture ${letter}`, updatedAt: String(NOW) }));
  const engine = { health: async () => { calls.health++; return { ready: true }; }, transcribe: async (request, signal) => { calls.transcribe.push({ request, signal }); return { text: 'fixture' }; }, dispose: async () => { calls.engineDispose++; }, ...overrides.engine };
  const ctx = {
    sessions: { get: id => id === tool.sessionId ? { id } : null },
    workingDirectory: { get: () => cwd },
    workspaceRegistry: { list: () => workspaces, resolveByPath: async root => workspaces.find(item => item.path === root) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture-only', model: 'never-contacted' }) },
    speechToText: { listProviders: () => [{ id: 'whisper-local', languages: ['ru', 'en', 'auto'] }], resolve() { throw Error('Unexpected provider resolution'); }, transcribe() { throw Error('Unexpected provider execution'); } },
    sessionQuery: {
      async filterSessions(filters, signal) { calls.histories.push({ method: 'sessions', filters, signal }); return [{ header: { id: `synthetic-history-${filters[0].values[0].slice(-1)}`, createdAt: NOW - 1000 } }]; },
      async filterEvents(id, filters) { calls.histories.push({ method: 'events', id, filters }); return [{ sessionId: id, seq: 1, type: 'user/message', text: 'DeepSeek fixture-only vocabulary', time: NOW - 1000 }]; }
    }, ...overrides.ctx
  };
  const api = await createVoiceService(ctx, {
    config: { cliPath: '/synthetic/never-run-whisper', modelPath: '/synthetic/never-read-model', timeoutMs: 1000, maxAudioSeconds: 120 },
    engine, loadState: async () => null, saveState: async value => { saved = structuredClone(value); },
    loadSettings: async () => null, saveSettings: async value => { preferences = structuredClone(value); },
    resolvePath: async root => root, now: () => NOW,
    invokeModel: async () => { calls.model++; return { text: JSON.stringify({ findings: [], terms: [], context: '' }) }; },
    ...overrides.options
  });
  const dispatch = (endpoint, payload, caller = ui, signal = new AbortController().signal) => api.dispatch(`localVoice/${endpoint}`, payload, signal, caller);
  const status = await dispatch('status', { sessionId: tool.sessionId });
  const a = status.currentProject.id, b = status.projects.find(item => item.path.endsWith('-b')).id;
  return { api, dispatch, calls, a, b, cwd: value => { cwd = value; }, saved: () => saved, preferences: () => preferences };
}

async function stage(f, projectId, canonical = 'DeepSeek', aliases = [], id = 'stage-a') {
  const state = await f.api.store.snapshot();
  return f.dispatch('dictionary', { operation: 'stage', projectId, expectedRevision: state.revision, requestId: id, candidates: [{ canonical, aliases, kind: 'term' }] });
}
async function review(f, projectId, ids, requestId = 'review-a') {
  const state = await f.api.store.snapshot();
  return f.dispatch('dictionary', { operation: 'review', projectId, expectedRevision: state.revision, requestId, ids, status: 'confirmed' });
}
async function settleJob(f, id) {
  for (let turn = 0; turn < 30; turn++) {
    const job = await f.dispatch('audit', { operation: 'status', jobId: id });
    if (!['running', 'queued'].includes(job.status)) return job;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('Synthetic job did not settle');
}

test('service import/create/status are cold and never acquire media, read histories or invoke models', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  assert.equal(f.calls.transcribe.length, 0); assert.equal(f.calls.histories.length, 0); assert.equal(f.calls.model, 0);
  const status = await f.dispatch('status', {});
  assert.equal(status.microphoneOnMount, false); assert.equal(status.inference, 'local-cold-cli-per-recording');
  assert.equal(status.currentProject, null); assert.equal(status.settings.hotkey, 'option');
});

test('strict requests reject unknown/prototype/inherited fields before any side effects', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  for (const value of [null, [], Object.create({ sessionId: 'x' }), JSON.parse('{"__proto__":{}}'), { constructor: 'x' }, { sessionId: tool.sessionId, extra: true }]) {
    assert.throws(() => strictObject(value, ['sessionId']), code('voice/invalid-input'));
  }
  await assert.rejects(f.dispatch('status', { inspect: 'histories' }), code('voice/invalid-input'));
  await assert.rejects(f.dispatch('not-real', {}), code('voice/not-found'));
  await assert.rejects(f.dispatch('status', {}, ui, AbortSignal.abort()), /abort/i);
  assert.equal(f.saved(), undefined); assert.equal(f.calls.model, 0); assert.equal(f.calls.histories.length, 0);
});

test('tool cannot approve, move, promote, undo, configure, record, clear journal or audit', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  for (const operation of ['add', 'review', 'move', 'promote', 'context', 'undo']) await assert.rejects(f.dispatch('dictionary', { operation }, tool), code('voice/user-only'));
  for (const endpoint of ['settings', 'transcribe', 'journal']) await assert.rejects(f.dispatch(endpoint, {}, tool), code('voice/user-only'));
  await assert.rejects(f.dispatch('audit', { operation: 'start', scope: 'new', requestId: 'no-tool' }, tool), code('voice/user-only'));
  assert.equal(f.calls.model, 0); assert.equal(f.calls.histories.length, 0); assert.equal(f.calls.transcribe.length, 0);
});

test('tool proposals are session-scoped even when untrusted input asks for another project or global scope', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  const result = await f.dispatch('dictionary', { operation: 'stage', projectId: f.b, global: true, expectedRevision: 0, requestId: 'tool-fixture', candidates: [{ canonical: 'FixtureTerm', aliases: [], kind: 'term' }] }, tool);
  assert.deepEqual(result.scope, { projectId: f.a }); assert.equal(result.entries.length, 1);
  assert.deepEqual(result.entries[0].scope, { projectId: f.a }); assert.equal(result.entries[0].status, 'pending');
  await assert.rejects(f.dispatch('dictionary', { operation: 'stage', expectedRevision: 1, requestId: 'bad-candidate', candidates: [{ canonical: 'Bad', status: 'confirmed' }] }, tool), code('voice/invalid-input'));
});

test('project and tool dictionary views never leak other-project journal deltas or source references', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  await stage(f, f.b, 'OtherProjectPrivateFixture', ['other-secret-fixture'], 'private-b');
  const result = await f.dispatch('dictionary', { operation: 'get' }, tool);
  assert.equal(result.entries.length, 0); assert.equal(result.journal.length, 0);
  assert.ok(!JSON.stringify(result).includes('OtherProjectPrivateFixture'));
  const own = await f.dispatch('dictionary', { operation: 'get', projectId: f.b });
  assert.equal(own.entries.length, 1);
  for (const record of own.journal) assert.ok(!Object.hasOwn(record, 'changes'), 'Journal exposes raw entry snapshots');
});

test('project A cannot review or undo project B journal, and refusal preserves state', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  const staged = await stage(f, f.b, 'ProjectBTerm', [], 'b-term'); const before = await f.api.store.snapshot();
  await assert.rejects(f.dispatch('dictionary', { operation: 'review', projectId: f.a, expectedRevision: before.revision, requestId: 'cross-review', ids: [staged.entries[0].id], status: 'confirmed' }), code('voice/scope'));
  await assert.rejects(f.dispatch('dictionary', { operation: 'undo', projectId: f.a, expectedRevision: before.revision, requestId: 'cross-undo', journalId: staged.journalId }), code('voice/scope'));
  assert.deepEqual(await f.api.store.snapshot(), before);
});

test('same-project user undo works but global scope cannot undo project change', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  const staged = await stage(f, f.a); const state = await f.api.store.snapshot();
  await assert.rejects(f.dispatch('dictionary', { operation: 'undo', global: true, expectedRevision: state.revision, requestId: 'global-undo', journalId: staged.journalId }), code('voice/scope'));
  const undone = await f.dispatch('dictionary', { operation: 'undo', projectId: f.a, expectedRevision: state.revision, requestId: 'own-undo', journalId: staged.journalId });
  assert.equal(undone.entries.length, 0);
});

test('settings use serialized CAS and no settings request starts media or model work', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  const results = await Promise.allSettled([
    f.dispatch('settings', { expectedRevision: 0, language: 'en', hotkey: 'off' }),
    f.dispatch('settings', { expectedRevision: 0, language: 'ru', hotkey: 'option' })
  ]);
  assert.equal(results[0].status, 'fulfilled'); assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.code, 'voice/stale-revision'); assert.equal(f.preferences().revision, 1);
  assert.equal(f.calls.transcribe.length, 0); assert.equal(f.calls.model, 0); assert.equal(f.calls.histories.length, 0);
});

test('expected project mismatch rejects transcription before the injected engine', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  await assert.rejects(f.dispatch('transcribe', { sessionId: tool.sessionId, expectedProjectId: f.b, audioBase64: 'synthetic-not-a-real-wave' }), code('voice/scope-changed'));
  assert.equal(f.calls.transcribe.length, 0);
});

test('a long dictation keeps its verified project after the Host unloads the source session, but never adopts an unknown one', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  const result = await f.dispatch('transcribe', { sessionId: 'unloaded-session', expectedProjectId: f.a, audioBase64: 'synthetic' });
  assert.equal(result.project.id, f.a); assert.equal(f.calls.transcribe.length, 1);
  await assert.rejects(f.dispatch('transcribe', { sessionId: 'unloaded-session', audioBase64: 'synthetic' }), code('voice/scope'));
  await assert.rejects(f.dispatch('transcribe', { sessionId: 'unloaded-session', expectedProjectId: 'unknown-project', audioBase64: 'synthetic' }), code('voice/scope'));
  assert.equal(f.calls.transcribe.length, 1);
});

test('changing project during synthetic transcription discards late engine result', async t => {
  const entered = deferred(), output = deferred();
  const f = await fixture({ engine: { transcribe: async () => { entered.resolve(); return output.promise; } } }); t.after(() => f.api.dispose());
  const pending = f.dispatch('transcribe', { sessionId: tool.sessionId, expectedProjectId: f.a, audioBase64: 'synthetic' });
  await entered.promise; f.cwd('/synthetic/project-b'); output.resolve({ text: 'must not reach another draft' });
  await assert.rejects(pending, code('voice/scope-changed'));
});

test('one transcription uses one vocabulary revision for both hints/prompt and normalization', async t => {
  const entered = deferred(), output = deferred(); let engineRequest;
  const f = await fixture({ engine: { transcribe: async request => { engineRequest = request; entered.resolve(); return output.promise; } } }); t.after(() => f.api.dispose());
  const first = await stage(f, f.a, 'DeepSeek', ['дипсик']); await review(f, f.a, first.entries.map(e => e.id));
  const initial = await f.api.store.snapshot();
  const pending = f.dispatch('transcribe', { sessionId: tool.sessionId, expectedProjectId: f.a, audioBase64: 'synthetic' });
  await entered.promise;
  const second = await stage(f, f.a, 'OpenAI', ['опенай'], 'stage-openai');
  await review(f, f.a, second.entries.filter(e => e.canonical === 'OpenAI').map(e => e.id), 'review-openai');
  output.resolve({ text: 'Дипсик опенай' }); const result = await pending;
  assert.deepEqual(engineRequest.hints, ['DeepSeek']); assert.equal(result.dictionaryRevision, initial.revision);
  assert.equal(result.text, 'DeepSeek опенай'); assert.equal(result.rawText, 'Дипсик опенай');
});

test('audit rejects invalid scope and completes selected sessions cleanly', async t => {
  const f = await fixture(); t.after(() => f.api.dispose());
  await assert.rejects(f.dispatch('audit', { operation: 'start', scope: 'bogus', requestId: 'bad-scope' }), code('voice/invalid-input'));
  await assert.rejects(f.dispatch('audit', { operation: 'start', scope: 'selected', sessionIds: [], requestId: 'empty-sel' }), code('voice/invalid-input'));
  await f.dispatch('audit', { operation: 'start', scope: 'selected', sessionIds: ['synthetic-history-a'], requestId: 'audit-sel' });
  const job = await settleJob(f, 'audit-sel');
  assert.equal(job.status, 'complete', JSON.stringify(job.error));
  assert.equal(f.calls.model, 1);
  assert.equal(job.report.sessions, 1);
  assert.equal((await f.api.store.snapshot()).revision, 0);
});

test('cancelling synthetic audit aborts callback and never mutates vocabulary', async t => {
  const entered = deferred(), output = deferred(); let modelSignal;
  const f = await fixture({ options: { invokeModel: request => { modelSignal = request.signal; entered.resolve(); return output.promise; } } }); t.after(() => f.api.dispose());
  await f.dispatch('audit', { operation: 'start', scope: 'all', requestId: 'cancel-audit' });
  await entered.promise; await f.dispatch('audit', { operation: 'cancel', jobId: 'cancel-audit' });
  const job = await settleJob(f, 'cancel-audit');
  assert.equal(modelSignal.aborted, true); assert.equal(job.status, 'cancelled');
  output.resolve({ text: JSON.stringify({ findings: [{ wrong: ['fixture'], correct: 'DeepSeek', refs: ['s1m1'], confidence: 'high', use: 'replace' }], terms: [], context: 'x' }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.api.store.snapshot()).entries.length, 0);
});

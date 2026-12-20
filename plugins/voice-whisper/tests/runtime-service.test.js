import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTick } from 'node:timers/promises';
import { createVoiceService, strictObject } from '../runtime/service.js';
import { encodeWave } from '../runtime/browser.js';

const signal = () => new AbortController().signal;
async function fixture(overrides = {}) {
  const roots = ['/fixtures/alpha', '/fixtures/beta'];
  const workspaces = roots.map((root, index) => ({ id: `workspace-${index}`, path: root, title: `Project ${index}`, updatedAt: '2026-10-19T00:00:00Z', sessionIds: [`session-${index}`] }));
  const sessions = new Map(roots.map((root, index) => [`session-${index}`, { id: `session-${index}`, cwd: root }]));
  const calls = { transcribe: [], reads: [], settings: [] };
  let persisted = null, persistedLog = null, persistedAudits = null;
  const ctx = {
    sessions: { get: id => sessions.get(id) }, workingDirectory: { get: session => session.cwd },
    workspaceRegistry: { list: () => workspaces, resolveByPath: async root => workspaces.find(w => w.path === root) },
    speechToText: { listProviders: () => [{ id: 'whisper-local', name: 'Whisper', languages: ['ru', 'en', 'auto'] }] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture-provider', model: 'fixture-model' }) },
    llm: {
      listProviders: () => [{ id: 'fixture-provider', name: 'Fixture Provider' }],
      listModels: async () => [{ id: 'fixture-model', name: 'Fixture Model' }]
    },
    sessionQuery: {
      filterSessions: async filters => {
        calls.reads.push(filters);
        const root = filters[0].values[0];
        return [{ header: { id: `history-${roots.indexOf(root)}`, cwd: root, createdAt: Date.now() } }];
      },
      readTitleSnapshots: async ids => ids.map(id => ({ status: 'fulfilled', value: { session: id, title: { title: `Title ${id}` } } })),
      filterEvents: async id => [
        { sessionId: id, seq: 1, type: 'user/message', time: Date.now(), text: 'Добавь кордис в проект' },
        { sessionId: id, seq: 2, type: 'assistant/message', time: Date.now(), text: 'Хорошо, добавляю Cordis в конфигурацию проекта.' }
      ]
    }, ...overrides.ctx
  };
  const engine = {
    health: async () => ({ ready: true }),
    transcribe: async request => { calls.transcribe.push(request); return { text: 'добавь кордис сюда', audioSeconds: 3, inferenceSeconds: 0 }; },
    dispose: async () => {}, ...overrides.engine
  };
  const service = await createVoiceService(ctx, {
    config: { cliPath: '/fixture/whisper', modelPath: '/fixture/model', timeoutMs: 1000, maxAudioSeconds: 120 },
    loadState: async () => persisted, saveState: async state => { persisted = structuredClone(state); },
    loadSettings: async () => null, saveSettings: async settings => calls.settings.push(settings),
    loadLog: async () => persistedLog, saveLog: async value => { persistedLog = structuredClone(value); },
    loadAudits: async () => persistedAudits, saveAudits: async value => { persistedAudits = structuredClone(value); },
    engine, resolvePath: async root => root,
    invokeModel: async ({ messages }) => {
      const data = JSON.parse(messages[1].content.slice(5));
      const refs = data.sessions.map(session => session.messages[0].ref);
      return {
        text: JSON.stringify({
          findings: [{ wrong: ['кордис'], correct: 'Cordis', refs, confidence: 'high', use: 'replace', why: 'assistant uses Cordis' }],
          terms: [],
          context: 'Разработка плагинов на Cordis'
        }),
        usage: { inputTokens: 200, outputTokens: 50 }
      };
    },
    ...overrides.options
  });
  return { service, calls, ctx, sessions };
}

async function addManual(service, projectId, canonical = 'Cordis', aliases = ['кордис']) {
  const state = await service.dispatch('localVoice/dictionary', { operation: 'get', projectId }, signal());
  return service.dispatch('localVoice/dictionary', { operation: 'add', projectId, expectedRevision: state.revision, requestId: `add-${canonical}-${state.revision}`, candidates: [{ canonical, aliases, kind: 'correction' }] }, signal());
}

async function finished(service, id) {
  for (let n = 0; n < 100; n++) {
    const job = await service.dispatch('localVoice/audit', { operation: 'status', jobId: id }, signal());
    if (!['queued', 'running'].includes(job.status)) return job;
    await nextTick();
  }
  throw new Error('Fixture audit job did not settle');
}

test('status/settings load cold with models list and hotkey default without reading history or invoking recognition', async () => {
  const { service, calls } = await fixture();
  const status = await service.status({ sessionId: 'session-0' });
  assert.equal(status.engine.ready, true);
  assert.equal(status.settings.language, 'ru');
  assert.equal(status.settings.hotkey, 'option');
  assert.equal(status.settings.keepDictationLog, true);
  assert.equal(status.models.length, 1);
  assert.equal(status.projects.length, 2);
  assert.equal(calls.reads.length, 0);
  assert.equal(calls.transcribe.length, 0);
  await service.dispose();
});

test('strict requests reject unknown fields and agent cannot change settings or run audit', async () => {
  assert.throws(() => strictObject({ surprise: true }, []), /Unknown/);
  const { service } = await fixture();
  await assert.rejects(service.dispatch('localVoice/settings', { expectedRevision: 0, language: 'en' }, signal(), { kind: 'tool', sessionId: 'session-0' }), /only/);
  await assert.rejects(service.dispatch('localVoice/audit', { operation: 'start', scope: 'new', requestId: 'a1' }, signal(), { kind: 'tool', sessionId: 'session-0' }), /explicit user/);
  await assert.rejects(service.dispatch('localVoice/journal', { operation: 'clear' }, signal(), { kind: 'tool', sessionId: 'session-0' }), /user-only/);
  await service.dispose();
});

test('confirmed terms, context, and previousText build Whisper prompt and log dictations', async () => {
  const { service, calls } = await fixture();
  const current = (await service.status({ sessionId: 'session-0' })).currentProject;
  const audioBase64 = Buffer.from(encodeWave(new Float32Array(160))).toString('base64');

  // Pending term does not affect transcription
  await service.dispatch('localVoice/dictionary', { operation: 'stage', projectId: current.id, expectedRevision: 0, requestId: 'stage-1', candidates: [{ canonical: 'Cordis', aliases: ['кордис'], kind: 'proper_name' }] }, signal());
  let result = await service.dispatch('localVoice/transcribe', { sessionId: 'session-0', expectedProjectId: current.id, audioBase64, dictationId: 'd1', segment: 0 }, signal());
  assert.equal(calls.transcribe[0].prompt, '');
  assert.equal(result.text, 'добавь кордис сюда');

  // Manual add confirms immediately and applies case-insensitively + passes previousText
  await addManual(service, current.id, 'Cordis', ['кордис']);
  result = await service.dispatch('localVoice/transcribe', { sessionId: 'session-0', expectedProjectId: current.id, audioBase64, dictationId: 'd1', segment: 1, previousText: 'хвост предыдущего куска' }, signal());
  assert.ok(calls.transcribe[1].prompt.includes('Cordis'));
  assert.ok(calls.transcribe[1].prompt.includes('хвост предыдущего куска'));
  assert.equal(result.text, 'добавь Cordis сюда');

  // Dictation journal recorded both fragments and replacement hit
  const summary = await service.dispatch('localVoice/journal', { operation: 'summary' }, signal());
  assert.equal(summary.segments, 2);
  assert.equal(summary.total.dictations, 1);
  assert.equal(summary.total.fixes, 1);

  await assert.rejects(service.dispatch('localVoice/transcribe', { sessionId: 'session-0', expectedProjectId: 'different', audioBase64 }, signal()), /changed/);
  await service.dispose();
});

test('audit estimates, applies confident findings + context in one transaction, and rolls back cleanly', async () => {
  const { service } = await fixture();
  const estimate = await service.dispatch('localVoice/audit', { operation: 'estimate', scope: 'all' }, signal());
  assert.equal(estimate.sessions, 2);
  assert.ok(estimate.tokens > 0);

  const started = await service.dispatch('localVoice/audit', { operation: 'start', scope: 'all', requestId: 'audit-1' }, signal());
  const job = await finished(service, started.id);
  assert.equal(job.status, 'complete', JSON.stringify(job));
  assert.equal(job.report.added, 1);
  assert.equal(job.report.confirmed, 1);
  assert.equal(job.report.context, 'Разработка плагинов на Cordis');
  assert.ok(job.report.journalId);

  const dict = await service.dispatch('localVoice/dictionary', { operation: 'get', global: true }, signal());
  assert.equal(dict.entries.length, 1);
  assert.equal(dict.entries[0].canonical, 'Cordis');
  assert.equal(dict.entries[0].status, 'confirmed');
  assert.equal(dict.contexts.global, 'Разработка плагинов на Cordis');

  // Roll back the entire audit with one call
  const rolled = await service.dispatch('localVoice/audit', { operation: 'rollback', auditId: job.report.id, requestId: 'rb-1' }, signal());
  assert.equal(rolled.audit.undone, true);
  const after = await service.dispatch('localVoice/dictionary', { operation: 'get', global: true }, signal());
  assert.equal(after.entries.length, 0);
  assert.equal(after.contexts.global, '');
  await service.dispose();
});

test('settings updates hotkey, keepDictationLog, and auditTokenBudget with validation', async () => {
  const { service } = await fixture();
  const updated = await service.dispatch('localVoice/settings', { expectedRevision: 0, hotkey: 'off', keepDictationLog: false, auditTokenBudget: 150000 }, signal());
  assert.equal(updated.hotkey, 'off');
  assert.equal(updated.keepDictationLog, false);
  assert.equal(updated.auditTokenBudget, 150000);
  await assert.rejects(service.dispatch('localVoice/settings', { expectedRevision: 1, hotkey: 'invalid' }, signal()), /Unknown hotkey/);
  await assert.rejects(service.dispatch('localVoice/settings', { expectedRevision: 1, auditTokenBudget: 10 }, signal()), /Token budget/);
  await service.dispose();
});

test('field transcription never borrows a project, reads chats or appends to the journal', async () => {
  const { service, calls, sessions } = await fixture();
  const project = (await service.status({ sessionId: 'session-0' })).currentProject;
  await addManual(service, project.id);
  sessions.clear();
  const request = { target: 'field', audioBase64: Buffer.from(encodeWave(new Float32Array(160))).toString('base64') };
  const result = await service.dispatch('localVoice/transcribe', request, signal());
  assert.equal(result.target, 'field');
  assert.equal(result.project, undefined);
  assert.equal(result.text, 'добавь кордис сюда');
  assert.equal(calls.transcribe[0].prompt, '');
  assert.equal(calls.reads.length, 0);
  assert.equal((await service.dispatch('localVoice/journal', { operation: 'summary' }, signal())).segments, 0);
  for (const patch of [{ sessionId: 'session-0' }, { expectedProjectId: project.id }, { target: 'other' }]) {
    await assert.rejects(service.dispatch('localVoice/transcribe', { ...request, ...patch }, signal()), /Invalid dictation target/);
  }
  await assert.rejects(service.dispatch('localVoice/transcribe', request, signal(), { kind: 'tool' }), /user initiated/);
  assert.equal(calls.transcribe.length, 1);
});

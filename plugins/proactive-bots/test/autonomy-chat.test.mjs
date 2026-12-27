import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { createProactiveBotsRuntime } from '../index.js';
import { createAssignments } from '../core/autonomy/assignments.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { validateBotManifest } from '../core/domain/schemas.js';

const botId = 'bot_prime';
const question = { botId, id: 'my-question', role: 'user', text: 'Compare the outlines', runId: 'pair' };
const answer = { botId, id: 'the-answer', role: 'assistant', text: 'Both outlines have two parts',
  runId: question.runId, metadata: { beat: 'single', route: 'fixture/test', durationMs: 120 } };
const create = { action: 'create', botId, title: 'Review', objective: 'Compare two outlines', chatDraft: true,
  successCriteria: ['Which sections differ?', 'Provide one revised outline'], cadenceMinutes: 15 };
const select = ({ role, id: messageId }) => ({ role, messageId });
const source = name => readFile(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8');

async function fixture(t) {
  const repository = new MemoryProactiveRepository();
  await repository.saveBot(validateBotManifest({ id: botId, name: 'Test', status: 'active' }));
  const redactor = new RedactionEngine();
  redactor.registerSecret('fixture', 'synthetic-protected-fragment');
  const memoryIngestor = { isHistorySuppressed: () => false };
  const feature = createAssignments({ repository, redactor, memoryIngestor });
  const post = body => feature.handle({ method: 'POST', body });
  const read = row => post({ action: 'excerpt', botId, ...select(row) });
  t.after(async () => { await feature.dispose(); await repository.close(); });
  return { repository, post, read, memoryIngestor };
}

test('only deliberate standalone commands start an editable assignment', async () => {
  const command = runInNewContext((await source('05x-autonomy-chat')) + '\ndotsAssignmentCommand');
  for (const text of ['В работу!', 'поставь это поручением', 'Make this an assignment.', '/assignment', '/поручение']) {
    assert.equal(command(text)?.objective, '', text);
  }
  for (const text of ['в работу?', 'Возьми в работу перевод', 'напиши «в работу»', 'поставь это поручением?',
    'Что значит «поставь это поручением»?', 'поручение: это существительное?', 'поставь поручение в очередь',
    'не поставь это поручением', 'В работу\nСначала уточни', 'How do I make this an assignment?',
    'draft\n/assignment Example', '/assignments', '/project example', '/carry example', '/poll', '/опрос']) {
    assert.equal(command(text), null, text);
  }
  const result = command('Поставь поручение: Проверить заметки завтра\nКритерии готовности:\nЧисла\nИсточники');
  assert.deepEqual({ ...result }, { objective: 'Проверить заметки завтра', criteria: 'Числа\nИсточники' });
  assert.deepEqual({ ...command('/assignment Compare the two plans\nCriteria:\nCosts\nTime') },
    { objective: 'Compare the two plans', criteria: 'Costs\nTime' });
});

test('private, local, imported, partial or suppressed turns cannot seed either side of a draft', async t => {
  const { repository, read, post, memoryIngestor } = await fixture(t);
  for (const change of [
    { metadata: { source: 'telegram' } }, { metadata: { channelId: 'paired' } }, { metadata: { localOnly: true } },
    { metadata: { source: 'deepdive' } }, { metadata: { source: 'surface' } }, { metadata: { tainted: true } },
    { metadata: { source: 'cloud' } }, { metadata: { source: 'carry' } }, { metadata: { beat: 'status' } },
    { metadata: { hidden: true } }, { metadata: { noCarry: true } }, { metadata: { private: true } },
    { metadata: { route: { localOnly: true } } }, { metadata: { streaming: true } }, { metadata: { error: true } },
    { callId: 'session' }, { visualSpec: {} }, { attachments: [{}] }, { lanes: [] }, { dryRun: true },
    ...['не запоминай текст', 'Do not save this', 'synthetic-protected-fragment', '/project_from imported',
      '[Dots · transfer]\nexcerpt\n[/Dots]', 'Text\n/carry sample', '<think>hidden</think>',
      'text <!-- marker -->', 'DeepDive · local excerpt', '~~~dsh-visual\n{}\n~~~',
      'Read /Users/demo/example', 'https://example.invalid/', 'x'.repeat(4001)].map(text => ({ text })),
  ]) {
    for (const role of ['user', 'assistant']) {
      await repository.appendChatMessage({ ...question, ...(role === 'user' ? change : {}) });
      await repository.appendChatMessage({ ...answer, ...(role === 'assistant' ? change : {}) });
      for (const row of [question, answer]) await assert.rejects(read(row), { status: 409 });
    }
    if (change.text) await assert.rejects(post({ ...create, objective: change.text }), { status: 400 });
  }
  await repository.appendChatMessage(question);
  await repository.appendChatMessage(answer);
  await repository.appendChatMessage({ botId, id: 'hidden-update', role: 'assistant', runId: question.runId,
    text: 'wait', metadata: { beat: 'ack', localOnly: true }, createdAt: '2021-01-01T00:00:00Z' });
  for (const row of [question, answer]) await assert.rejects(read(row), { status: 409 });
  await repository.appendChatMessage({ botId, id: 'hidden-update', role: 'assistant', runId: question.runId,
    text: 'wait', metadata: { beat: 'ack' }, createdAt: '2021-01-01T00:00:00Z' });
  assert.equal((await read(answer)).excerpt.text, answer.text);
  memoryIngestor.isHistorySuppressed = () => true;
  for (const row of [question, answer]) await assert.rejects(read(row), { status: 409 });
  assert.deepEqual(await repository.listMissions(), []);
});

test('source identity, suppression and owner revision are rechecked with no silent substitution', async t => {
  const { repository, read, post, memoryIngestor } = await fixture(t);
  await repository.appendChatMessage(answer);
  await assert.rejects(read(answer), { status: 409 });
  await repository.appendChatMessage(question);
  await assert.rejects(read({ ...question, id: answer.id }), { status: 409 });
  const { excerpt } = await read(question);
  assert.deepEqual(Object.keys(excerpt).sort(), ['stamp', 'text']);
  const intent = { ...create, excerpt: { ...select(question), stamp: excerpt.stamp }, objective: excerpt.text + ' in order' };
  await repository.appendChatMessage({ ...question, text: 'New goal' });
  await assert.rejects(post(intent), { status: 409 });
  await repository.appendChatMessage(question);
  memoryIngestor.isHistorySuppressed = () => true;
  await assert.rejects(post(intent), { status: 409 });
  memoryIngestor.isHistorySuppressed = () => false;
  const { mission } = await post(intent);
  assert.equal(mission.status, 'draft');
  assert.equal(mission.nextCheckAt, null);
  assert.doesNotMatch(JSON.stringify(mission), /my-question|the-answer|Both outlines|stamp|excerpt/);
  const action = { missionId: mission.id, expectedRevision: mission.revision };
  await assert.rejects(post({ ...action, action: 'edit', chatDraft: true, title: '/carry imported' }), { status: 400 });
  await assert.rejects(post({ ...action, action: 'edit', chatDraft: true, guidance: 'Do not save this' }), { status: 400 });
  const { mission: edited } = await post({ ...action, action: 'edit', title: 'My edited title' });
  await assert.rejects(post({ ...action, action: 'activate' }), { status: 409 });
  await assert.rejects(post({ ...action, action: 'cancel' }), { status: 409 });
  assert.deepEqual(await repository.getMission(mission.id), edited);
  await repository.appendChatMessage({ ...question, id: 'next', runId: 'later', text: 'New question', createdAt: '2099-01-01T00:00:00Z' });
  await assert.rejects(read(question), { status: 409 });
  const bot = await repository.getBot(botId);
  await repository.saveBot({ ...bot, locality: 'LocalBound' }, { expectedRevision: bot.revision });
  await assert.rejects(read(answer), { status: 409 });
});

test('a late response cannot roll the shared assignment back, revive reset data or drop a new draft', async () => {
  const Store = runInNewContext((await source('04-store')) + '\nDotsClientStore', {
    DEFAULT_TTS_ENGINES: [], DOTS_LANGUAGE_PREF: '', normalizeDotsLanguage: x => x, API: { MISSIONS: '/missions' },
    resolveDotsTranslator: (_, t) => t, clearTimeout,
  });
  const store = new Store({ t: key => key });
  const old = { id: 'first', botId, assignment: {}, status: 'draft', revision: 1 };
  const current = { ...old, status: 'active', revision: 2 };
  const second = { ...old, id: 'second' };
  const put = mission => store.applyFrame({ type: 'mission/updated', payload: { mission } });
  const read = async (rows, advance) => {
    const pending = Promise.withResolvers();
    store.api = () => pending.promise;
    const load = store.loadMissions(botId);
    advance();
    pending.resolve({ missions: rows });
    await load;
  };
  put(old);
  await read([old], () => { put(current); put(second); put(old); });
  assert.deepEqual(Array.from(store.state.missions, m => m.status), ['active', 'draft']);
  await read([current], () => {});
  assert.equal(store.state.missions.length, 1);
  await read([current], () => store.applyFrame({ type: 'onboarding/reset' }));
  assert.equal(store.state.missions.length, 0);
  store.dispose();
});

test('owner HTTP, scheduler and isolated text fallback carry the accepted brief and earlier evidence only', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-assigned-'));
  const inputs = [], controls = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['zai'],
    listModels: () => [{ id: 'glm-5.3-flash', contextWindow: 8192 }],
    prepareCall(options, signal, tune) {
      const defaults = { metadata: { note: 'hidden-host' }, tools: [{ name: 'hidden-tool' }] };
      const config = tune({ ...options, ...defaults }, {});
      controls.push(config);
      return { config: { ...config, ...defaults }, async *stream(body) {
        inputs.push(body);
        const note = inputs.length === 1 ? 'Missing summary section' : 'Added summary to the plan';
        yield { type: 'text-delta', text: JSON.stringify({ outcome: 'submitted', note, refs: [] }) };
        yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 18 } };
        yield { type: 'finish', stopReason: 'stop' };
      } };
    },
  } }, { dataDir }, { dbPath: ':memory:', env: {}, forensicJsonlPath: null,
    fetchImpl: async () => { throw new Error('offline'); } });
  t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const { repository, http, features: { autonomy } } = runtime;
  const post = async body => {
    const response = await http.handleFeature('autonomy', new Request('https://dots.invalid/api/proactive-bots/autonomy', {
      method: 'POST', body: JSON.stringify({ area: 'assignments', ...body }),
    }));
    assert.equal(response.status, 200);
    return response.json();
  };
  await repository.appendChatMessage(question);
  await repository.appendChatMessage(answer);
  const { excerpt } = await post({ action: 'excerpt', botId, ...select(question) });
  const { mission } = await post({ ...create, objective: excerpt.text, guidance: 'Keep both headings',
    excerpt: { ...select(question), stamp: excerpt.stamp }, requestKey: 'chat-review-request' });
  await autonomy.assignments.tick();
  await autonomy.assignments.idle();
  assert.equal(inputs.length, 0);
  assert.equal(mission.status, 'draft');
  for (const role of ['user', 'assistant', 'call_summary']) {
    await repository.appendChatMessage({ botId, role, runId: 'other', text: 'hidden-conversation' });
  }
  const reads = [];
  for (const [owner, key] of [[runtime.memoryIngestor, 'buildPromptMemoryBlock'], [repository, 'getSoul'],
    [repository, 'listChatMessages'], [runtime.features.dive, 'recall'], [runtime.features.trust, 'prompt']]) {
    if (owner?.[key]) owner[key] = async () => { reads.push(key); return null; };
  }
  const move = (item, action) => post({ action, missionId: item.id, expectedRevision: item.revision });
  await move(mission, 'activate');
  await autonomy.assignments.tick();
  await autonomy.assignments.idle();
  const step = await repository.getMission(mission.id);
  assert.equal(step.assignment.lastOutcome, 'submitted');
  await move(step, 'run');
  await autonomy.assignments.idle();
  const review = await repository.getMission(mission.id);
  assert.equal(review.assignment.lastOutcome, 'review');
  assert.equal((await move(review, 'accept')).mission.status, 'completed');
  assert.equal(inputs.length, 2);
  assert.deepEqual(reads, []);
  for (const input of inputs) {
    const request = input.messages[0].content[0].text;
    for (const line of [question.text, ...create.successCriteria, 'Keep both headings']) assert.ok(request.includes(line));
    assert.match(input.system, /bot_access/);
  }
  assert.match(inputs[1].messages[0].content[0].text, /Missing summary section/);
  assert.doesNotMatch(JSON.stringify([...inputs, ...controls]), /hidden-|my-question|Both outlines|<conversation_history>|<recalled_memory_data>/);
});

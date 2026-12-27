import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { contextLimit, estimatedText } from '../core/execution/context-budget.js';

const day = 86_400_000;
const terms = {
  title: 'Выбор печати', objective: 'Сравни две сметы. НДС уже включён.',
  successCriteria: ['Рассчитай первый тираж', 'Сравни с ценой второго тиража 6000 рублей'],
  guidance: 'Укажи рубли, не округляй.', cadenceMinutes: 1440,
};
const ref = 'https://example.org/catalogue/' + 'annual-brochure/'.repeat(20) + 'row-17';
const note = 'Расчёт первого тиража. ' + 'Страница, лист, цена. '.repeat(45) + 'К оплате 5740 рублей.';

async function setup(t, { contextWindow = 8192, maxTokens = 256, budgets = {}, provider = 'zai',
  id = 'glm-5.3-flash', answer = () => ({ outcome: 'submitted', note: 'Готово', refs: [] }) } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-assign-context-'));
  const model = { id, contextWindow, maxTokens };
  const calls = [], reservations = [];
  let now = Date.parse('2026-03-28T07:57Z');
  const clock = () => new Date(now);
  const llm = {
    listProviders: () => [provider], listModels: () => [model],
    prepareCall(config) {
      return { config, async *stream(body) {
        const request = body.messages[0].content[0].text;
        const inputTokens = estimatedText(body.system + '\n' + request) + 96;
        const [header, brief, boundary, observations] = request.split('\n');
        const call = { body, header, brief: JSON.parse(brief), boundary,
          observations: JSON.parse(observations), request, inputTokens, config };
        calls.push(call);
        const value = answer(call);
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        yield { type: 'text-delta', text };
        yield { type: 'usage', usage: { inputTokens, outputTokens: estimatedText(text) } };
        yield { type: 'finish', stopReason: 'stop' };
      } };
    },
  };
  const runtime = await createProactiveBotsRuntime({ llm }, { dataDir }, { dbPath: ':memory:', env: {},
    clock, forensicJsonlPath: null, fetchImpl: async () => { throw new Error('offline'); } });
  t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const { repository, features: { autonomy: { assignments } }, cashGuard } = runtime;
  const original = cashGuard.evaluatePreStep.bind(cashGuard);
  cashGuard.evaluatePreStep = args => { reservations.push(args); return original(args); };
  const bot = await repository.getBot('bot_prime');
  bot.modelRouting.pinnedRoute = { provider, model: id };
  Object.assign(bot.governance.budgets, budgets);
  await repository.saveBot(bot, { expectedRevision: bot.revision });
  await repository.appendChatMessage({ botId: bot.id, role: 'user', text: 'irrelevant-chat.example.org' });
  const post = async body => (await assignments.handle({ method: 'POST', body })).mission;
  return { calls, reservations, repository, cashGuard, model,
    create: changes => post({ action: 'create', botId: bot.id, activate: true, ...terms, ...changes }),
    advance: (days = 1) => { now += day * days; },
    step: async m => { await assignments.tick(); await assignments.idle(); return repository.getMission(m.id); },
  };
}

test('a later criterion can use the conclusion and whole reference of its own long report after a weekend', async t => {
  const f = await setup(t, { maxTokens: 2048, answer: ({ brief, observations }) => {
    if (brief.currentCriterion === 1) return { outcome: 'submitted', note, refs: [ref] };
    const total = /К оплате (\d+)/u.exec(observations[0].evidence)?.[1];
    return total && observations[0].references.includes(ref)
      ? { outcome: 'submitted', note: 'Разница ' + (6000 - Number(total)) + ' рублей.', refs: [] }
      : { outcome: 'blocked', note: 'Не хватает расчёта или ссылки.', refs: [] };
  } });
  const m = await f.create();
  const first = await f.step(m);
  assert.equal(first.assignment.lastOutcome, 'submitted');
  f.advance(3);
  const result = await f.step(m);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].observations[0].evidence, note);
  assert.deepEqual(f.calls[1].observations[0].references, [ref]);
  assert.doesNotMatch(JSON.stringify(f.calls), /irrelevant-chat/);
  assert.equal(result.assignment.lastOutcome, 'review');
  assert.equal(result.steps[1].checkpointNote, 'Разница 260 рублей.');
  assert.equal((await f.repository.listDeliveries()).length, 0);
});

for (const contextWindow of [2048, 4096, 8192, 32768]) {
  test('assignment fits a ' + contextWindow + '-token pinned model, with the same budget at reservation and dispatch', async t => {
    const f = await setup(t, { contextWindow });
    const m = await f.create();
    const first = await f.step(m);
    assert.equal(first.assignment.lastOutcome, 'submitted');
    f.advance();
    assert.equal((await f.step(m)).assignment.lastOutcome, 'review');
    assert.equal(f.calls.length, 2);
    assert.equal(f.reservations.length, 2);
    f.calls.forEach(({ body, brief, config, inputTokens }, index) => {
      assert.equal(config.provider, 'zai');
      assert.equal(config.model, f.model.id);
      assert.equal(brief.objective, terms.objective);
      assert.equal(brief.ownerGuidance, terms.guidance);
      assert.deepEqual(brief.successCriteria, terms.successCriteria);
      assert.equal(brief.currentCriterion, index + 1);
      assert.equal(body.maxTokens, f.model.maxTokens);
      assert.ok(inputTokens + body.maxTokens <= contextLimit(f.model));
      assert.equal(f.reservations[index].inputTokens, inputTokens);
      assert.equal(f.reservations[index].outputTokens, body.maxTokens);
    });
  });
}

test('a tight token budget trims output before invocation, while an oversized brief makes no model call', async t => {
  const f = await setup(t, { maxTokens: 2048, budgets: { maxTokensPerRun: 1500 } });
  const result = await f.step(await f.create({ successCriteria: ['Покажи расчёт'] }));
  assert.equal(result.assignment.lastOutcome, 'review');
  assert.ok(f.calls[0].inputTokens + f.calls[0].body.maxTokens <= 1500);
  const oversized = await f.step(await f.create({ objective: 'Обязательная строка '.repeat(180) }));
  assert.equal(oversized.assignment.lastOutcome, 'budget');
  assert.equal(f.calls.length, 1);
  assert.equal(f.cashGuard._reservations.size, 0);
  assert.equal(oversized.nextCheckAt, null);
});

test('a paid pin within an owner limit is charged only for isolated context, and a tighter cap still stops it', async t => {
  for (const [maxUsdPerRun, expected] of [[0.03, 'submitted'], [0.001, 'budget']]) {
    const f = await setup(t, { provider: 'openai', id: 'gpt-6.3-astra', budgets: { maxUsdPerRun } });
    const result = await f.step(await f.create());
    assert.equal(result.assignment.lastOutcome, expected);
    assert.equal(f.calls.length, expected === 'submitted' ? 1 : 0);
    assert.equal(f.cashGuard._reservations.size, 0);
    assert.ok(result.totalUsdSpent <= maxUsdPerRun);
    if (f.calls.length) assert.ok(result.totalUsdSpent > 0);
  }
});

test('a pinned model too small for the owner brief pauses before cost or dispatch', async t => {
  const f = await setup(t, { contextWindow: 2048 });
  const result = await f.step(await f.create({ objective: 'Обязательная строка '.repeat(180) }));
  assert.equal(result.assignment.lastOutcome, 'context_limit');
  assert.equal(result.status, 'paused');
  assert.equal(f.calls.length, 0);
  assert.equal(f.reservations.length, 0);
});

test('twenty long reports keep current progress intact and bound older observations including escaped JSON', async () => {
  const { checkpointPrompt } = await import('../core/autonomy/assignment-state.js');
  const steps = Array.from({ length: 20 }, (_, i) => ({
    status: i === 9 ? 'in_progress' : 'done',
    checkpointNote: 'Начало ' + i + ' ' + '🪐"\\\n字'.repeat(280) + ' Конец ' + i,
    artifactRefs: Array.from({ length: 5 }, (_, j) => ref + '/' + i + '/' + j),
  }));
  const mission = { ...terms, currentStepIndex: 9, steps, assignment: { guidance: terms.guidance },
    successCriteria: steps.map((_, i) => 'Расчёт ' + i) };
  const full = checkpointPrompt(mission);
  for (const limit of [13_000, 20_000, 28_000]) {
    const prompt = checkpointPrompt(mission, limit);
    assert.ok(Buffer.byteLength(prompt) <= limit);
    const lines = prompt.split('\n');
    assert.ok(Buffer.byteLength(lines[3]) <= 24_000);
    assert.deepEqual(JSON.parse(lines[1]).successCriteria, mission.successCriteria);
    const observations = JSON.parse(lines[3]);
    assert.equal(observations.length, 20);
    assert.equal(observations[9].evidence, steps[9].checkpointNote);
    observations.forEach((row, i) => {
      assert.ok(row.evidence.startsWith('Начало ' + i) && row.evidence.endsWith('Конец ' + i));
      assert.ok(row.evidence.isWellFormed());
      for (const link of row.references) assert.ok(steps[i].artifactRefs.includes(link));
      if (row.references.length < 5 || i !== 9) assert.equal(row.truncated, true);
    });
  }
  assert.ok(Buffer.byteLength(full.split('\n')[3]) <= 24_000);
});

test('invalid model prose consumes its reported budget without becoming a checkpoint or escaping into chat', async t => {
  const marker = 'INVALID-PROSE-SAMPLE';
  const f = await setup(t, { provider: 'openai', id: 'gpt-6.3-astra', answer: () => marker });
  const result = await f.step(await f.create());
  assert.equal(result.assignment.lastOutcome, 'invalid');
  assert.equal(result.steps[0].status, 'pending');
  assert.equal(result.nextCheckAt, null);
  const run = await f.repository.getRun(result.runIds[0]);
  assert.ok(result.totalUsdSpent > 0);
  assert.equal(result.totalUsdSpent, run.metrics.totalUsd);
  assert.ok(!JSON.stringify({ run, result }).includes(marker));
  assert.equal((await f.repository.listChatMessages('bot_prime')).length, 1);
});

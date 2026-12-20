import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DictationLog, buildWhisperPrompt, prepareAuditData, planBatches, verifyBatch, mergeItems, runAudit
} from '../core/index.js';

test('buildWhisperPrompt places context, deduplicated terms, and previous fragment tail within budget', () => {
  const prompt = buildWhisperPrompt({
    contexts: ['Разработка на DeepSeek Harness и Cordis'],
    terms: ['DeepSeek Harness', 'Antigravity', 'Ralph loop', 'Antigravity'],
    previousText: 'Мы обсуждали архитектуру плагина и теперь переходим к следующему шагу.'
  });
  assert.ok(prompt.startsWith('Разработка на DeepSeek Harness и Cordis.'));
  assert.ok(prompt.includes('Antigravity, Ralph loop.'));
  assert.ok(prompt.endsWith('следующему шагу.'));
  assert.ok(prompt.length <= 640);
  assert.equal(buildWhisperPrompt({}), '');
});

test('DictationLog joins multi-segment dictations, computes metrics, prunes expired entries, and clears', async () => {
  let saved = null; let clock = Date.parse('2026-12-06T12:00:00Z');
  const log = new DictationLog({ load: async () => saved, save: async v => { saved = structuredClone(v); }, now: () => clock });
  await log.append({ dictationId: 'd1', segment: 1, sessionId: 's1', projectId: 'p1', seconds: 10, raw: 'вторая часть антигравити', text: 'вторая часть Antigravity', hits: [{ entryId: 'e1', from: 'антигравити', to: 'Antigravity' }] });
  await log.append({ dictationId: 'd1', segment: 0, sessionId: 's1', projectId: 'p1', seconds: 12, raw: 'первая часть дипсик', text: 'первая часть DeepSeek', hits: [{ entryId: 'e2', from: 'дипсик', to: 'DeepSeek' }] });
  const items = await log.dictations();
  assert.equal(items.length, 1);
  assert.equal(items[0].raw, 'первая часть дипсик вторая часть антигравити');
  assert.equal(items[0].seconds, 22);
  const summary = await log.summary(0);
  assert.equal(summary.dictations, 1);
  assert.equal(summary.fixes, 2);
  assert.equal(summary.fixedDictations, 1);

  // Advance clock past 90-day retention and append a fresh item -> old segments pruned
  clock += 91 * 86400000;
  await log.append({ dictationId: 'd2', segment: 0, sessionId: 's2', projectId: 'p1', seconds: 5, raw: 'свежая запись', text: 'свежая запись', hits: [] });
  assert.equal(await log.size(), 1);
  await log.clear();
  assert.equal(await log.size(), 0);
});

test('verifyBatch confirms evidenced high-confidence findings, rejects hallucinations, and respects disabled terms', () => {
  const sessions = [{
    id: 'sess-1', projectId: 'proj-a', projectTitle: 'Harness', title: 'Antigravity setup', createdAt: 1000,
    messages: [
      { role: 'user', text: 'Подключи антигравити и еще какой-то RALP к нашему проекту' },
      { role: 'assistant', text: 'Хорошо, настраиваю Antigravity и Ralph loop в проекте. Также слово тест тест используется обычно.' }
    ]
  }];
  const dictations = [{ dictationId: 'd1', sessionId: 'sess-1', projectId: 'proj-a', raw: 'антигравити и RALP' }];
  const data = prepareAuditData({ sessions, dictations });
  const plan = planBatches(data.sessions, { budget: 50000 });
  const batch = plan.batches[0];
  const verified = verifyBatch({
    findings: [
      { wrong: ['антигравити'], correct: 'Antigravity', refs: ['s1m1', 's1d1'], confidence: 'high', use: 'replace', why: 'assistant uses Antigravity' },
      { wrong: ['RALP'], correct: 'Ralph', refs: ['s1m1'], confidence: 'medium', use: 'replace', why: 'Ralph loop in reply' },
      { wrong: ['несуществующее'], correct: 'FakeTerm', refs: ['s1m1'], confidence: 'high', use: 'replace' },
      { wrong: ['антигравити'], correct: 'DisabledName', refs: ['s1m1'], confidence: 'high', use: 'replace' }
    ],
    terms: [],
    context: 'Разработка плагинов: Antigravity, Ralph loop'
  }, { refs: data.refs, batch, dictionary: [{ canonical: 'DisabledName', aliases: [], status: 'rejected', scope: { global: true } }], projects: [{ id: 'proj-a', title: 'Harness' }] });

  assert.equal(verified.items.length, 2);
  assert.equal(verified.items[0].canonical, 'Antigravity');
  assert.equal(verified.items[0].status, 'confirmed');
  assert.equal(verified.items[1].canonical, 'Ralph');
  assert.equal(verified.items[1].status, 'pending');
  assert.ok(verified.rejected.includes('unsupported_wrong_form'));
  assert.ok(verified.rejected.includes('disabled'));
  assert.equal(verified.context, 'Разработка плагинов: Antigravity, Ralph loop');
});

test('mergeItems promotes terms found across multiple projects to global scope', () => {
  const merged = mergeItems([
    { canonical: 'DeepSeek', aliases: ['DeepSea'], kind: 'correction', status: 'confirmed', projectIds: ['p1'], sessions: ['s1'], quote: '…DeepSea…', why: 'name' },
    { canonical: 'deepseek', aliases: ['дипсик'], kind: 'correction', status: 'pending', projectIds: ['p2'], sessions: ['s2'], quote: '', why: '' }
  ], { auditId: 'a1' });
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].scope, { global: true });
  assert.equal(merged[0].status, 'confirmed');
  assert.deepEqual(merged[0].aliases, ['DeepSea', 'дипсик']);
});

test('runAudit survives one failed batch and merges contexts when multiple batches succeed', async () => {
  const sessions = [1, 2].map(i => ({
    id: `s-${i}`, projectId: `p-${i}`, projectTitle: `Proj ${i}`, title: `Chat ${i}`, createdAt: i * 1000,
    messages: [
      { role: 'user', text: `Проверка дипсик в чате ${i} `.repeat(30) },
      { role: 'assistant', text: `Ответ про DeepSeek в чате ${i} `.repeat(10) }
    ]
  }));
  const data = prepareAuditData({ sessions, dictations: [] });
  const plan = planBatches(data.sessions, { batchTokens: 400, budget: 50000 });
  assert.ok(plan.batches.length >= 2);
  let calls = 0;
  const result = await runAudit({
    data, plan, dictionary: [], projects: [],
    invokeModel: async ({ messages }) => {
      calls++;
      if (messages[0].content.includes('Merge several')) return { text: JSON.stringify({ context: 'Общий контекст: DeepSeek' }), usage: { inputTokens: 10, outputTokens: 5 } };
      const unit = JSON.parse(messages[1].content.slice(5)).sessions[0];
      return {
        text: JSON.stringify({
          findings: [{ wrong: ['дипсик'], correct: 'DeepSeek', refs: [unit.messages[0].ref], confidence: 'high', use: 'replace', why: 'product name' }],
          terms: [], context: `Контекст ${calls}`
        }),
        usage: { inputTokens: 100, outputTokens: 20 }
      };
    }
  });
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.items[0].scope, { global: true });
  assert.equal(result.context, 'Общий контекст: DeepSeek');
  assert.ok(result.usage.inputTokens >= 210);
});

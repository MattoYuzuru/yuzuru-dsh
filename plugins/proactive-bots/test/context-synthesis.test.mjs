import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { boundedFindings, contextLimit, estimatedText } from '../core/execution/context-budget.js';

test('parallel evidence fits as serialized JSON, shares spare capacity and keeps source links whole', () => {
  const rows = Array.from({ length: 3 }, (_, i) => ({
    index: i + 1, title: 'Поток ' + i,
    bodyMarkdown: 'Start ' + 'one\\n""中🧭'.repeat(650) + ' Last-' + i + ' https://example.org/news/' + i,
  }));
  for (const budget of [1050, 2048, 4096, 24000]) {
    const result = boundedFindings(rows, budget);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= budget);
    assert.deepEqual(result.map(row => row.index), [1, 2, 3]);
    result.forEach(({ findings, sourceReferences }, i) => {
      assert.ok(findings.startsWith('Start') && findings.endsWith('Last-' + i));
      assert.ok(findings.isWellFormed());
      assert.doesNotMatch(findings, /\ufffd|https?:/);
      assert.deepEqual(sourceReferences, ['https://example.org/news/' + i]);
    });
  }
  rows[1].bodyMarkdown = 'Short and complete';
  const result = boundedFindings(rows, 1050);
  assert.equal(result[1].findings, rows[1].bodyMarkdown);
  assert.ok(Buffer.byteLength(JSON.stringify(result[0])) > 1050 / 3);
  assert.throws(() => boundedFindings(rows, 48), /Insufficient space/);
});

for (const contextWindow of [2048, 4096, 8192, 32768, 1000000]) {
  test('real admission and prompt boundary for two independent lanes and synthesis at ' + contextWindow, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dots-context-research-'));
    const inputs = [], requested = [];
    const model = { id: 'glm-5.3-flash', contextWindow, maxTokens: 256 };
    const llm = {
      listProviders: () => ['zai'], listModels: () => [model],
      prepareCall(config) {
        requested.push(config.maxTokens);
        return { config, async *stream(body) {
          inputs.push(body);
          const text = body.messages[0].content[0].text;
          const step = /Lane (\d+)/.exec(text)?.[1];
          const answer = step ? 'Finding ' + step + ' ' + 'день '.repeat(48) + ' value-' + step : 'Итог';
          yield { type: 'text-delta', text: answer };
          yield { type: 'usage', usage: { inputTokens: estimatedText(body.system + '\n' + text), outputTokens: estimatedText(answer) } };
          yield { type: 'finish', stopReason: 'stop' };
        } };
      },
    };
    const runtime = await createProactiveBotsRuntime({ llm }, { dataDir }, { dbPath: ':memory:', env: {},
      forensicJsonlPath: null, fetchImpl: async () => { throw new Error('offline'); } });
    t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
    const bot = await runtime.repository.getBot('bot_prime');
    await runtime.repository.appendChatMessage({ botId: bot.id, role: 'user', text: 'outside-marker' });
    bot.modelRouting.pinnedRoute = { provider: 'zai', model: model.id };
    const originalPrompt = 'План работы на два дня';
    const { donePromise } = await runtime.laneManager.launchGroup({ bot, originalPrompt, lanes: ['График', 'Финансы'] });
    const done = await donePromise;
    assert.equal(done.status, 'completed');
    assert.equal(done.synthesisSummary, 'Итог');
    assert.deepEqual(requested, [256, 256, 256]);
    for (const body of inputs) {
      const text = body.messages[0].content[0].text;
      assert.ok(text.includes(originalPrompt));
      assert.doesNotMatch(text, /outside-marker|recalled_memory|conversation_history/);
      assert.equal(body.maxTokens, 256);
      assert.ok(estimatedText(body.system + '\n' + text) + 96 + body.maxTokens <= contextLimit(model));
    }
    const branchText = inputs.slice(0, 2).map(body => body.messages[0].content[0].text);
    for (const text of branchText) assert.notEqual(text.includes('График'), text.includes('Финансы'));
    const synthesis = inputs.at(-1).messages[0].content[0].text;
    const results = JSON.parse(synthesis.split('\n\n').at(-1));
    assert.deepEqual(results.map(r => r.index), [1, 2]);
    assert.ok(results.every(row => row.findings.endsWith('value-' + row.index)));
  });
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelRouter } from '../core/execution/model-router.js';
import { BotRunner } from '../core/execution/bot-runner.js';
import { assembleContext } from '../core/execution/context-budget.js';

async function catalog() {
  const llm = {
    listProviders: () => ['zai'],
    listModels: () => [
      { id: 'fixture-chat', contextWindow: 2048, maxTokens: 192 },
      { id: 'glm-5.3-flash', context_window: 4096, max_output_tokens: 320 },
      { id: 'nested', context: { contextWindow: '3072' }, defaultMaxTokens: '512' },
      { id: 'absent', contextWindow: Infinity, maxTokens: -1 },
      { id: 'glm-5.3' },
    ],
  };
  const router = new ModelRouter({ ctx: { llm } });
  await router.refreshHostCatalog();
  return router;
}

test('host model limits are never rounded up, including for built-ins and aliases', async () => {
  const router = await catalog();
  const limits = id => {
    const row = router.findModel('zai', id);
    return [row.contextWindow, row.maxTokens];
  };
  assert.deepEqual(limits('fixture-chat'), [2048, 192]);
  assert.deepEqual(limits('glm-5.3-flash'), [4096, 320]);
  assert.deepEqual(limits('nested'), [3072, 512]);
  assert.deepEqual(limits('absent'), [128000, 16384]);
  assert.deepEqual(limits('glm-5.3'), [1000000, 131000]);
  const policy = { pinnedRoute: { provider: 'zai', model: 'fixture-chat' } };
  assert.equal(router.resolveRoute({ policy, estimatedContextTokens: 1884 }).selected.model, 'fixture-chat');
  assert.equal(router.resolveRoute({ policy, estimatedContextTokens: 1885 }).selected, null);
});

test('reserve and request respect the catalog and any smaller prepared output allowance', async () => {
  const modelRouter = await catalog();
  const model = modelRouter.findModel('zai', 'fixture-chat');
  const request = '文'.repeat(1400);
  assert.equal(assembleContext({ model, request, reserve: 2048 }).userText, request);
  const seen = [];
  const runner = new BotRunner({ modelRouter, ctx: { llm: {
    prepareCall(config) {
      seen.push(config.maxTokens);
      return { config: { ...config, maxTokens: seen.length === 1 ? 128 : 16384 },
        async *stream(body) { seen.push(body.maxTokens); yield { type: 'text-delta', text: 'Ok.' }; } };
    },
  } } });
  for (const purpose of ['reflex', 'worker']) {
    const route = { provider: 'zai', model: model.id };
    await runner._streamDirectLlm({ route, purpose, maxTokens: 600, userText: 'Short' });
  }
  assert.deepEqual(seen, [192, 128, 192, 192]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, model, provider } from './fixtures/history-host.mjs';

for (const mode of ['direct', 'agent']) {
  test(mode + ' calls refresh reasoning choices only from explicit host capability records', async t => {
    const { runtime } = await fixture(t);
    const runner = runtime.botRunner;
    const choices = () => runtime.modelRouter.listRouteOptions().find(x => x.provider === provider && x.model === model).efforts;
    let metadata, prepared;
    let count = 0;
    runner.ctx.llm.prepareCall = (cfg, _, tune) => {
      count++;
      prepared = tune({ ...cfg }, metadata);
      return { config: prepared, text: 'Ready.' };
    };
    const route = { provider, model, reasoningEffort: 'high' };
    const run = () => mode === 'direct' ? runner._collectDirect({ route, userText: 'Hi', maxTokens: 200 })
      : runner._resolvePreparedAgentOptions(route, undefined, 200);
    assert.deepEqual(choices(), ['off', 'low', 'medium', 'high']);
    metadata = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } };
    await run();
    assert.equal(prepared.reasoningEffort, 'high');
    assert.deepEqual(choices(), ['low', 'high']);
    choices().push('max');
    metadata = undefined;
    await run();
    assert.deepEqual(choices(), ['low', 'high']);
    metadata = { reasoning: { efforts: [] } };
    await run();
    assert.ok(!('reasoningEffort' in prepared));
    assert.deepEqual(choices(), []);
    assert.equal(count, 3);
    assert.equal(route.reasoningEffort, 'high');
  });
}

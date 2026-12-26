import test from 'node:test';
import assert from 'node:assert/strict';
import { BotRunner } from '../core/execution/bot-runner.js';

const route = { provider: 'example', model: 'text-only', reasoningEffort: 'off' };
const request = { route, purpose: 'carry', system: 'Only use the selected text.', userText: 'Weather: clear.', maxTokens: 256 };

test('only allowlisted controls enter the text reader after DSH preparation', async () => {
  const unexpected = { tools: { write: 'placeholder' }, persist: true, extra_headers: { key: 'dummy' },
    extraBody: {}, stop: ['stop'], messages: [{ role: 'user', text: 'outside' }], system: 'outside' };
  let before, after;
  const runner = new BotRunner({ ctx: { llm: {
    prepareCall(options, signal, tune) {
      before = tune({ ...options, ...unexpected }, { reasoning: { efforts: ['off', 'high'] } });
      return { config: { ...before, ...unexpected }, async *stream(body) {
        after = body;
        yield { type: 'text-delta', text: 'Ok.' };
        yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 2 } };
      } };
    },
  } } });
  assert.equal((await runner._streamDirectLlm(request)).text, 'Ok.');
  assert.deepEqual(before, { ...route, maxTokens: 256 });
  assert.deepEqual(after, { ...before, signal: undefined, system: request.system,
    messages: [{ role: 'user', content: [{ type: 'text', text: request.userText }] }] });
  await assert.rejects(runner._streamDirectLlm({ ...request, extraContentBlocks: [{ type: 'image' }] }), { status: 403 });
});

test('reject prepared replacements, tool results and unscoped legacy completions for transfers', async () => {
  for (const prepared of [
    { text: 'out of band' },
    { config: { provider: 'wrong' }, async *stream() { yield { type: 'text-delta', text: 'bad' }; } },
    { async *stream() { yield { type: 'text-delta', text: 'partial' }; yield { type: 'tool-call' }; } },
  ]) {
    const runner = new BotRunner({ ctx: { llm: { prepareCall: () => prepared } } });
    await assert.rejects(runner._streamDirectLlm(request), { status: 403 });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { instantiateTemplate } from '../core/domain/templates.js';
import { createProactiveBotsRuntime } from '../index.js';

async function fixture(t) {
  const calls = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['qwen-token-plan-individual'],
    listModels: () => [{ id: 'qwen3.8-flash' }],
    prepareCall: (config, signal, tune) => ({
      config: tune(config, { reasoning: { efforts: ['off', 'low', 'high'] } }),
      async *stream(body) {
        calls.push(body);
        const reflex = body.system.includes('Dot Two-Beat Mode');
        const text = reflex ? '{"mode":"direct"}\nreply-sample' : '48';
        yield { type: 'text-delta', text };
        yield { type: 'usage', usage: { inputTokens: 700, outputTokens: 16, totalTokens: 716 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  } }, {}, { env: {}, dbPath: ':memory:', forensicJsonlPath: null, fetchImpl: async () => { throw Error('offline'); } });
  t.after(() => runtime.dispose());
  const { repository } = runtime;
  const { manifest, soul } = instantiateTemplate('choice-guide', { language: 'ru', instructionLanguage: 'en',
    brief: 'Include scale unit JUNIPER8.', status: 'active', schedule: 'manual' });
  const bot = await repository.saveBot(manifest);
  await repository.saveSoul(soul);
  const ask = (promptOverride, id = bot.id) => runtime.primeHandlers.bot_trigger_now({
    botId: id, promptOverride,
  }, { _callerContext: { kind: 'http_owner' } });
  return { runtime, repository, calls, ask, bot, soul };
}
const sum = 'Calculate 60 minus 20%. Number only';

test('a saved profile reaches short answers and isolated arithmetic, once, without an extra model call', async t => {
  const { calls, ask, soul } = await fixture(t);
  const chat = await ask('Hello');
  assert.equal(chat.chatMessage.text, 'reply-sample');
  const first = calls[0];
  assert.ok(first.system.includes(soul.rawMarkdown));
  assert.equal(first.system.split('JUNIPER8').length, 2);
  assert.match(first.system, /Start your output with EXACTLY ONE JSON line/);
  assert.doesNotMatch(JSON.stringify(first.messages), /JUNIPER8/);
  const number = await ask(sum);
  assert.equal(number.chatMessage.text, '48');
  assert.equal(calls.length, 2);
  const second = calls[1];
  assert.ok(second.system.includes(soul.rawMarkdown));
  assert.ok(second.system.indexOf('JUNIPER8') < second.system.indexOf('final number only'));
  assert.doesNotMatch(JSON.stringify(second.messages), /JUNIPER8|Hello|reply-sample|recalled_memory|conversation_history/);
  assert.equal(second.tools, undefined);
});

test('same helper, same prefix across questions. Edits replace it on the next turn', async t => {
  const { ask, calls, repository, soul } = await fixture(t);
  await ask(sum);
  await ask('Calculate 120 minus 60%. Number only');
  assert.equal(calls[0].system, calls[1].system);
  const next = await repository.saveSoul({ ...soul, rawMarkdown: 'Short voice. Use JUNIPER9.' });
  assert.equal(next.version, 2);
  await ask(sum);
  assert.doesNotMatch(calls.at(-1).system, /JUNIPER8/);
  assert.match(calls.at(-1).system, /JUNIPER9/);
  await ask('Hi');
  assert.match(calls.at(-1).system, /JUNIPER9/);
  await ask('Привет', 'bot_prime');
  assert.doesNotMatch(calls.at(-1).system, /JUNIPER|Bot Fleet Architect/);
});

test('a specialist profile cannot leak into a history-only read, off-record arithmetic or a receipt', async t => {
  const { runtime, ask, calls, bot } = await fixture(t);
  await ask('Поищи в нашей переписке. Сколько было предметов?');
  assert.match(calls.at(-1).system, /only the supplied chat excerpts/);
  assert.doesNotMatch(calls.at(-1).system, /JUNIPER8/);
  await ask('Без памяти. Сколько останется от 60 после скидки 20%? Только число');
  assert.doesNotMatch(calls.at(-1).system, /JUNIPER8/);
  const receipt = await runtime.botRunner.runChatFastBeat({ bot, prompt: 'Check the website' });
  assert.ok(receipt || calls.at(-1).system.includes('ack_then_deep'));
  assert.doesNotMatch(calls.at(-1).system, /JUNIPER8/);
});

test('the first quick call uses current redacted text, never another profile', async t => {
  const { runtime, repository, soul, ask, calls } = await fixture(t);
  const scrub = runtime.botRunner.redactor.scrubString.bind(runtime.botRunner.redactor);
  runtime.botRunner.redactor.scrubString = text => scrub(text.replaceAll('FIXTURE_ONLY', '[removed]'));
  await repository.saveSoul({ ...soul, rawMarkdown: 'JUNIPER9. Value FIXTURE_ONLY.' });
  await ask('Привет');
  assert.match(calls.at(-1).system, /JUNIPER9/);
  assert.doesNotMatch(JSON.stringify(calls), /FIXTURE_ONLY/);
});

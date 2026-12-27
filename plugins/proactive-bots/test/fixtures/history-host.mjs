import { createProactiveBotsRuntime } from '../../index.js';

export const provider = 'qwen-token-plan-individual';
export const model = 'qwen3.8-flash';

export async function fixture(t, toolAttempt = false) {
  const calls = [];
  const time = { value: '2026-10-24T11:00:00Z' };
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => [provider], listModels: () => [{ id: model }],
    prepareCall: (cfg, _, tune) => ({
      config: { ...tune({ ...cfg, tools: ['host'] }, { reasoning: { efforts: ['off', 'low', 'high'] } }),
        tools: ['host'], cwd: '/host-context' },
      async *stream(body) {
        calls.push(body);
        if (toolAttempt) yield { type: 'tool-call', name: 'test' };
        yield { type: 'text-delta', text: 'Тестовый ответ.' };
        yield { type: 'usage', usage: { inputTokens: 194, outputTokens: 18, totalTokens: 212 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  } }, {}, { clock: () => new Date(time.value), env: {}, dbPath: ':memory:',
    forensicJsonlPath: null, fetchImpl: async () => { throw Error('offline'); } });
  t.after(() => runtime.dispose());
  const botId = 'bot_prime';
  const ask = promptOverride => runtime.primeHandlers.bot_trigger_now({ botId, promptOverride },
    { _callerContext: { kind: 'http_owner' } });
  const bot = await runtime.repository.getBot(botId);
  return { runtime, botId, ask, bot, calls, time };
}

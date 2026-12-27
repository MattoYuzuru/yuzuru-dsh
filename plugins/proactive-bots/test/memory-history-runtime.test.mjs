import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';

for (const twoBeat of [true, false]) {
  test('chat bypasses all history readers on refusals and quoted requests, twoBeat=' + twoBeat, async t => {
    const calls = [];
    const runtime = await createProactiveBotsRuntime({ llm: {
      listProviders: () => ['zai'],
      listModels: () => [{ id: 'glm-5.3-flash' }],
      prepareCall: config => ({ config, async *stream(request) {
        calls.push(request);
        const header = /Two-Beat Mode/.test(request.system) ? '{"mode":"direct"}\n' : '';
        yield { type: 'text-delta', text: header + 'Local test answer.' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } }),
    } }, {}, { env: {}, dbPath: ':memory:', forensicJsonlPath: null,
      fetchImpl: async () => { throw new Error('offline'); } });
    t.after(() => runtime.dispose());
    const bot = await runtime.repository.getBot('bot_prime');
    const ask = async promptOverride => {
      const result = await runtime.botRunner.executeTick({
        bot: { ...bot, chatConfig: { twoBeat } }, triggerKind: 'user_chat', promptOverride,
      });
      assert.equal(result.run.status, 'completed');
      assert.ok(calls.length > 0);
      return JSON.stringify(calls.splice(0));
    };
    await runtime.repository.appendChatMessage({ botId: bot.id, role: 'user', text: 'recent-marker' });
    await runtime.memoryIngestor.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
      runId: 'earlier', userText: 'How do I find the ferry?', assistantText: 'The ferry is next to archive-marker.' });
    let reads = 0;
    for (const [service, method] of [[runtime.repository, 'listChatMessages'],
      [runtime.memoryIngestor, 'buildPromptMemoryBlock'], [runtime.features.dive, 'recall']]) {
      const original = service[method].bind(service);
      service[method] = (...args) => { ++reads; return original(...args); };
    }
    for (const q of [
      'Не поднимай историю, ответь вообще. Где ferry? private-ru',
      'Do not search our chat history for ferry. private-en',
      'Переведи: «Поищи в нашей переписке. Где ferry?»',
      'He said: Look at our previous messages about the ferry.',
    ]) {
      assert.doesNotMatch(await ask(q), /recent-marker|archive-marker/);
      assert.equal(reads, 0, q);
    }
    for (const prefix of ['Поищи в нашей переписке. ', 'Search our chat history. ']) {
      const before = reads;
      const prompt = await ask(prefix + 'Where is the ferry?');
      assert.match(prompt, /archive-marker/);
      assert.match(prompt, /recent-marker/);
      assert.doesNotMatch(prompt, /private-en|private-ru/);
      assert.ok(reads > before);
    }
  });
}

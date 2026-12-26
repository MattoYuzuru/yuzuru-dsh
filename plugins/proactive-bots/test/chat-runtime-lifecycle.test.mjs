import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';

const botId = 'bot_prime';
const question = 'Привет!';
const turn = (bot, promptOverride = question) => ({ bot, promptOverride, triggerKind: 'user_chat' });

async function setup(t, overrides = {}, ctx = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-chat-lifecycle-'));
  let runtime;
  t.after(async () => {
    await runtime?.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  runtime = await createProactiveBotsRuntime(ctx, { dataDir },
    { dbPath: ':memory:', env: {}, forensicJsonlPath: null, ...overrides });
  const events = [];
  runtime.eventBus.subscribe(e => events.push(e));
  const bot = await runtime.repository.getBot(botId);
  return { runtime, bot, events };
}

for (const stage of ['reflex', 'worker']) {
  for (const action of ['unload', 'reset']) {
    test(action + ' invalidates a desktop turn with an uncooperative ' + stage, { timeout: 5000 }, async t => {
      const started = Promise.withResolvers(), release = Promise.withResolvers();
      const hold = async ({ signal }) => {
        started.resolve(signal);
        await release.promise;
        return stage === 'reflex'
          ? '{"mode":"direct"}\nlate-desktop-answer'
          : { summary: 'late-desktop-answer' };
      };
      const { runtime, bot, events } = await setup(t, stage === 'reflex' ? { fastChatInvoker: hold } : { workerInvoker: hold });
      const { botRunner, jobsAnchor, repository, http } = runtime;
      const task = botRunner.executeTick(turn(bot));
      const signal = await started.promise;
      assert.equal(signal.aborted, false);
      try {
        if (action === 'unload') {
          await runtime.dispose();
          await assert.rejects(botRunner.executeTick(turn(bot)), /disposed/);
        } else {
          const response = await http.handleOnboarding(new Request('http://dsh.internal/api/proactive-bots/onboarding',
            { method: 'POST', body: JSON.stringify({ action: 'reset' }) }));
          assert.ok((await response.json()).reset);
          assert.deepEqual(await repository.listChatMessages(botId), []);
        }
        assert.equal(signal.aborted, true);
        assert.equal(botRunner.chatProgress.size, 0);
        assert.equal(jobsAnchor.active.size, 0);
      } finally {
        release.resolve();
      }
      const result = await task;
      assert.ok(result.invalidated || result.run?.status === 'aborted');
      assert.doesNotMatch(JSON.stringify([events, result]), /late-desktop-answer/);
    });
  }
}

test('interrupted assistant text does not enter chat or memory and a later Russian request keeps its original formatting', async t => {
  const calls = [], ingested = [];
  const terminal = [{ type: 'error' }, { type: 'finish', stopReason: 'max_tokens' }, { type: 'finish', finishReason: 'length' }];
  const { runtime, bot, events } = await setup(t, {}, { llm: {
    listProviders: () => ['zai'],
    listModels: () => [{ id: 'glm-5.3-flash' }],
    prepareCall: config => ({ config, async *stream(input) {
      calls.push(input);
      if (calls.length <= terminal.length) {
        yield { type: 'text-delta', text: 'incomplete-output-marker' };
        yield terminal[calls.length - 1];
        return;
      }
      yield { type: 'text-delta', text: '01. Чай\n' };
      yield { type: 'text-delta', text: '02. Кофе ☕' };
      yield { type: 'finish', stopReason: 'completed' };
    } }),
  } });
  runtime.memoryIngestor.ingestTurn = async args => ingested.push(args.assistantText);
  const post = text => runtime.botRunner.executeTick(turn({ ...bot, chatConfig: { twoBeat: false } }, text));
  for (const _ of terminal) {
    const failed = await post('Первый запрос');
    assert.equal(failed.run.status, 'failed');
    assert.equal(failed.envelope, null);
    assert.equal(runtime.botRunner.chatProgress.size, 0);
  }
  const exact = 'Оставь 01 и 02 на местах.\n\n01. Чай\n02. Кофе ☕';
  const reply = await post(exact);
  assert.equal(reply.run.status, 'completed');
  assert.equal(reply.userMessage.text, exact);
  assert.equal(reply.chatMessage.text, '01. Чай\n02. Кофе ☕');
  assert.deepEqual(ingested, [reply.chatMessage.text]);
  assert.ok(calls.at(-1).messages.at(-1).content[0].text.endsWith(exact));
  const rows = await runtime.repository.listChatMessages(botId);
  assert.doesNotMatch(JSON.stringify([calls, events, rows]), /incomplete-output-marker/);
  const assistantErrors = rows.filter(row => row.metadata?.error);
  for (const row of assistantErrors) assert.ok(!calls.at(-1).messages.at(-1).content[0].text.includes(row.text));
  assert.equal(rows.filter(row => row.role === 'assistant' && !row.metadata?.error).length, 1);
});

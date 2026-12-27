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

for (const stage of ['provider', 'child', 'worker']) {
  test(stage + ' terminal failure takes precedence over partial text and a success-like status', async t => {
    let terminal, starts = 0;
    const partial = 'unfinished-answer-marker';
    const result = () => {
      starts++;
      return { status: 'completed', text: partial, summary: partial, ...terminal };
    };
    const ctx = {
      llm: {
        listProviders: () => ['zai'],
        listModels: () => [{ id: 'glm-5.3-flash' }],
        prepareCall: config => ({ config, async *stream() {
          assert.equal(stage, 'provider');
          starts++;
          yield { type: 'text-delta', text: partial };
          yield { type: 'finish', ...terminal };
        } }),
      },
      localMcpScope: { setAgentPolicy() {}, clearAgentPolicy() {} },
    };
    if (stage === 'child') ctx.subagents = { startActivation: () => ({ result: Promise.resolve(result()) }) };
    const { runtime, bot } = await setup(t, stage === 'worker' ? { workerInvoker: result } : {}, ctx);
    const cases = [
      { finishReason: 'content_filter' }, { stopReason: 'timeout' }, { stopReason: 'length' },
      { finishReason: 'length' }, { stopReason: 'max_tokens' }, { stopReason: 'error' },
    ];
    for (const reason of cases) {
      terminal = reason;
      const res = await runtime.botRunner.executeTick(turn({ ...bot, chatConfig: { twoBeat: false } }));
      assert.equal(res.run.status, 'failed', JSON.stringify(reason));
      assert.equal(res.envelope, null);
    }
    assert.equal(starts, cases.length);
    assert.doesNotMatch(JSON.stringify(await runtime.repository.listChatMessages(botId)), /unfinished-answer-marker/);
  });
}

test('a provider exception becomes exactly one safe localized response, in storage, on the bus and in the result', async t => {
  const marker = 'fictional-address-raw-body-32983';
  let problem;
  const { runtime, bot, events } = await setup(t, { workerInvoker: async () => { throw problem; } });
  for (const [options, expected, prompt, words] of [
    [{ status: 429 }, 'rate_limit', 'Привет', /лимит провайдера/],
    [{ status: 401 }, 'provider_auth', 'Привет снова', /Проверьте доступ/],
    [{ status: 503 }, 'provider_unavailable', 'Hello', /service is unavailable/],
    [{ name: 'AbortError' }, 'timeout', 'Вопрос', /не успел прийти/],
    [{ name: 'TimeoutError' }, 'timeout', 'New question', /timed out/],
    [{}, 'response_unavailable', 'Привет', /Проверьте подключение/],
  ]) {
    problem = Object.assign(new Error(marker), options);
    const { run, chatMessage, error } = await runtime.botRunner.executeTick(turn({ ...bot, chatConfig: { twoBeat: false } }, prompt));
    assert.equal(run.status, 'failed');
    assert.equal(run.error, expected);
    assert.equal(error, expected);
    assert.equal(chatMessage?.metadata?.error, true);
    assert.match(chatMessage.text, words);
    const messages = (await runtime.repository.listChatMessages(botId)).filter(m => m.runId === run.id && m.role === 'assistant');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].id, chatMessage.id);
    assert.equal(events.filter(e => e.type === 'chat/message' && e.payload?.id === chatMessage.id).length, 1);
    assert.equal(events.filter(e => e.type === 'run/completed' && e.payload?.run?.id === run.id).length, 1);
    assert.ok(!JSON.stringify({ run, chatMessage, messages, events }).includes(marker));
  }
  assert.equal(runtime.botRunner.responsiveness.snapshot().failed, 6);
});

for (const stage of ['provider', 'child', 'worker']) {
  test(stage + ' treats an Antigravity no-answer notice as a failed response without retrying', async t => {
    const notice = 'Google Antigravity finished this turn without a final answer; see the reasoning trace above.';
    const pin = { provider: 'antigravity', model: 'gemini-helium', reasoningEffort: 'low' };
    let starts = 0, text = notice;
    const completion = () => {
      starts++;
      return { status: 'completed', text, summary: text, usage: { inputTokens: 180, outputTokens: 300 } };
    };
    const ctx = {
      llm: {
        listProviders: () => [pin.provider],
        listModels: () => [{ id: pin.model }],
        prepareCall: config => ({ config, async *stream() {
          yield { type: 'text-delta', text: completion().text };
          yield { type: 'usage', usage: { inputTokens: 180, outputTokens: 300 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        } }),
      },
      localMcpScope: { setAgentPolicy() {}, clearAgentPolicy() {} },
    };
    if (stage === 'child') ctx.subagents = { startActivation: () => ({ result: Promise.resolve(completion()) }) };
    const { runtime, bot, events } = await setup(t, stage === 'worker' ? { workerInvoker: completion } : {}, ctx);
    const ask = () => runtime.botRunner.executeTick(turn({ ...bot, chatConfig: { twoBeat: false },
      modelRouting: { ...bot.modelRouting, pinnedRoute: pin } }));
    const failed = await ask();
    assert.equal(starts, 1);
    assert.equal(failed.run.status, 'failed');
    assert.equal(failed.error, 'incomplete_response');
    assert.ok(!JSON.stringify({ failed, events }).includes(notice));
    text = 'Сообщение об ошибке выглядит так. «' + notice + '»';
    const ok = await ask();
    assert.equal(ok.run.status, 'completed');
    assert.equal(starts, 2);
    assert.ok(ok.chatMessage.text.includes(notice));
  });
}

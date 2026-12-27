import test from 'node:test';
import assert from 'node:assert/strict';
import { instantiateTemplate, listBotTemplates } from '../core/domain/templates.js';
import { PRESET_REPLIES, presetLanguage, presetReplyRule } from '../core/domain/preset-language.js';
import { createProactiveBotsRuntime } from '../index.js';

async function fixture(t, pin = null) {
  const calls = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => [pin?.provider || 'qwen-token-plan-individual'],
    listModels: () => [{ id: pin?.model || 'qwen3.8-flash' }],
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
  const bot = await repository.saveBot(pin ? { ...manifest, modelRouting: { ...manifest.modelRouting, pinnedRoute: pin } } : manifest);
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
  assert.match(first.system, /explicitly selected Russian/);
  assert.equal(first.system.split('JUNIPER8').length, 2);
  assert.match(first.system, /Start your output with EXACTLY ONE JSON line/);
  assert.doesNotMatch(JSON.stringify(first.messages), /JUNIPER8/);
  const number = await ask(sum);
  assert.equal(number.chatMessage.text, '48');
  assert.equal(calls.length, 2);
  const second = calls[1];
  assert.ok(second.system.includes(soul.rawMarkdown));
  assert.match(second.system, /explicitly selected Russian/);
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
  assert.doesNotMatch(calls.at(-1).system, /JUNIPER8|explicitly selected Russian/);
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

test('the language selection follows edits and is independent of the interface locale', () => {
  for (const { id } of listBotTemplates()) {
    for (const language of ['ru', 'en']) for (const instructionLanguage of ['ru', 'en']) {
      const opposite = language === 'ru' ? 'en' : 'ru';
      const other = PRESET_REPLIES[instructionLanguage][opposite];
      const saved = PRESET_REPLIES[instructionLanguage][language];
      const { soul } = instantiateTemplate(id, { language, instructionLanguage, brief: other });
      const md = soul.rawMarkdown;
      assert.equal(presetLanguage(md), language);
      assert.equal(presetLanguage(md.replace(saved, '')), '');
      assert.equal(presetLanguage(md.replace(saved, other)), opposite);
      for (const text of ['> ' + saved, '    ' + saved, '~~~\n' + saved + '\n~~~']) {
        assert.equal(presetLanguage(md.replace(saved, text)), '');
      }
      assert.equal(presetLanguage(md.replace(saved, saved + '\n' + other)), '');
    }
  }
});

test('the regular response path sees the same explicit setting, while a strict JSON contract takes priority', async t => {
  const { runtime, bot, calls } = await fixture(t);
  const ask = promptOverride => runtime.botRunner.executeTick({
    bot: { ...bot, chatConfig: { twoBeat: false } }, promptOverride,
    triggerKind: 'user_chat', directUserRequest: true, trustedUserText: true,
  });
  await ask('Explain the current plan in five steps.');
  assert.match(calls.at(-1).system, /explicitly selected Russian/);
  await ask('Return only JSON.');
  assert.doesNotMatch(calls.at(-1).system, /explicitly selected Russian/);
});

test('a pinned Helium reply repeats only a fixed language choice in the current request', async t => {
  const { ask, calls, repository, soul } = await fixture(t, {
    provider: 'antigravity', model: 'gemini-helium', reasoningEffort: 'low',
  });
  const input = call => call.messages[0].content[0].text;
  const cue = /Ответь полностью на русском/;
  const first = 'Write this note in English: tomorrow at noon.';
  const result = await ask(first);
  assert.equal(result.run.status, 'completed');
  assert.match(input(calls[0]), cue);
  assert.match(input(calls[0]), /явно указан другой язык/);
  assert.doesNotMatch(input(calls[0]), /JUNIPER8/);
  assert.ok(input(calls[0]).includes(first));
  assert.ok(calls[0].system.includes(soul.rawMarkdown));
  for (const prompt of ['Return only JSON.', 'Без памяти. Назови первую букву.']) {
    await ask(prompt);
    assert.doesNotMatch(input(calls.at(-1)), cue);
  }
  await repository.saveSoul({ ...soul, rawMarkdown: soul.rawMarkdown.replace(PRESET_REPLIES.en.ru, '') });
  await ask('Which route is shorter?');
  assert.doesNotMatch(input(calls.at(-1)), cue);
  assert.equal(calls.length, 4);
});

test('an existing poll in a question does not discard the selected writing preferences', async t => {
  const { calls, ask } = await fixture(t);
  await ask('A shop poll is cited as evidence. How well does the evidence support the claim?');
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /JUNIPER8/);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /Ответь полностью на русском/);
});

test('automatic onboarding language follows the owner turn, never a quote, a deleted line or the previous locale', () => {
  const ru = '## Стиль общения\nГовори спокойно и уверенно, без спешки. Отвечай на языке пользователя, русском или английском.';
  const en = "## Tone & Voice\nWarm, grounded, attentive partner without cheesy sycophancy. Bilingual RU/EN matching the user's language.";
  const rule = presetReplyRule(ru);
  assert.match(rule, /current user request/);
  assert.equal(presetReplyRule(en), rule);
  assert.equal(presetLanguage(ru), '');
  assert.equal(presetLanguage(en), '');
  for (const body of [ru, en]) {
    assert.equal(presetReplyRule('~~~\n' + body + '\n~~~'), '');
    assert.equal(presetReplyRule('## Owner preferences\n' + body), '');
    assert.equal(presetReplyRule(body.split('\n')[1]), '');
    assert.equal(presetReplyRule(body.slice(0, -6)), '');
    assert.doesNotMatch(rule, /спешки|sycophancy/);
  }
  assert.match(presetReplyRule('## Response\n' + PRESET_REPLIES.en.en), /explicitly selected English/);
});

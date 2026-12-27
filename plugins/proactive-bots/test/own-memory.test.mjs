import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, provider, model } from './fixtures/history-host.mjs';
import { resolveChatReply, canReuseChatMessage } from '../core/shared/chat-reply.js';
import { memoryRequester } from '../core/memory/route-policy.js';

async function setup(t) {
  const { runtime, calls, time } = await fixture(t);
  const post = async (handler, body, status = 200) => {
    const res = await runtime.http[handler](new Request('http://dsh.internal/', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    const result = await res.json();
    assert.equal(res.status, status, result.error?.message);
    return result;
  };
  const { manifest: bot } = await post('handleTemplates', { templateId: 'learning-guide',
    overrides: { status: 'active', language: 'ru', ownMemoryGrant: 'apr_' + 'a'.repeat(26) } }, 201);
  const botId = bot.id;
  const version = manifest => ({ botId, expectedRevision: manifest.revision, expectedCreatedAt: manifest.createdAt });
  const request = async (manifest = bot, language = 'ru', status = 200) => (await post('handleMemory',
    { action: 'request_own_memory', language, ...version(manifest) }, status)).approval;
  const decide = (approval, decision = 'approved', status = 200) =>
    post('handleApprovals', { decision, approvalId: approval.id }, status);
  const revoke = (manifest, status) => post('handleMemory', { action: 'revoke_own_memory', ...version(manifest) }, status);
  const selection = (fields = { action: 'list' }) => runtime.featureRegistry.invoke('autonomy', {
    method: 'POST', body: { area: 'selection', botId, ...fields }, query: new URLSearchParams({ area: 'selection' }),
  });
  const current = () => runtime.repository.getBot(botId);
  const text = 'Я записался на факультатив по геометрии в субботу утром.';
  const seed = async (manifest, runId, content) => {
    const now = new Date(Date.parse(time.value) - 60_000);
    await runtime.memoryIngestor.ingestTurn({ bot: manifest, source: 'user_chat', trustedUserText: true,
      runId, userText: content, assistantText: 'Другой участник.', now });
    await runtime.repository.appendChatMessage({ botId: manifest.id, runId, role: 'user', text: content, createdAt: now.toISOString() });
  };
  return { runtime, calls, post, bot, botId, request, decide, revoke, selection, current, version, seed, text };
}

test('Study partner keeps notes private until owner approval, uses only its own excerpts and invalidates previews on revoke', async t => {
  const { runtime, calls, post, bot, botId, request, decide, revoke, selection, current, version, seed, text } = await setup(t);
  assert.equal(bot.name, 'Помощник в учёбе');
  assert.equal(bot.ownMemoryGrant, null);
  assert.deepEqual(bot.memoryScope.allowedCompartments, ['PUBLIC', 'INTERNAL']);
  await seed(bot, 'study-1', text);
  await seed(await runtime.repository.getBot('bot_prime'), 'prime-1', 'Моя другая личная запись из основного чата.');
  const content = 'Мой шифр для учебной группы — Клевер.';
  const note = { action: 'add_note', ...version(bot), content };
  const { record } = await post('handleMemory', note, 201);
  assert.equal(record.compartment, 'PERSONAL_PRIVATE');
  assert.equal(record.trustTier, 'T0_USER_EXPLICIT');
  await post('handleMemory', { action: 'pin', targetId: record.id, botId, pinned: true });
  const off = { ok: true, reason: 'personal_memory_off', canRequest: true, items: [] };
  assert.deepEqual(await selection(), off);
  const ask = async (context, promptOverride = 'Привет') => {
    const count = calls.length;
    await runtime.primeHandlers.bot_trigger_now({ botId, promptOverride }, { _callerContext: { kind: context } });
    assert.ok(calls.length > count);
    return JSON.stringify(calls.slice(count));
  };
  assert.doesNotMatch(await ask('http_owner'), /Клевер/);
  const proposal = await request();
  assert.match(proposal.preview, /облачн/);
  assert.equal(proposal.riskTier, 'L3');
  assert.deepEqual(await selection(), off);
  const { bot: enabled, applied } = await decide(proposal);
  assert.equal(applied, true);
  assert.equal(enabled.ownMemoryGrant, proposal.id);
  assert.deepEqual(enabled.memoryScope, bot.memoryScope);
  assert.deepEqual(memoryRequester(enabled), memoryRequester(bot));
  await post('handleMemory', note, 409);
  const preview = await selection();
  assert.deepEqual(preview.items.map(i => i.text), [text]);
  const send = list => selection({ action: 'ask', ticket: list.ticket, ids: [list.items[0].id], question: 'Когда занятие?' });
  await send(preview);
  await runtime.botRunner.drain(2500);
  assert.match(JSON.stringify(calls.at(-1)), /факультатив/);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /Клевер|Другой участник|основного чата/);
  assert.doesNotMatch(await ask('agent_tool'), /Клевер/);
  assert.match(await ask('http_owner'), /Клевер/);
  assert.doesNotMatch(await ask('http_owner', 'Без памяти. Привет'), /Клевер/);
  const previous = await selection();
  const { bot: stopped } = await revoke(enabled);
  assert.equal(stopped.ownMemoryGrant, null);
  assert.ok(runtime.sqliteStore.getBotMemoryRaw(record.id).pinned);
  assert.deepEqual(await selection(), off);
  assert.doesNotMatch(await ask('http_owner'), /Клевер/);
  const saved = await runtime.repository.saveBot(enabled);
  assert.equal(saved.ownMemoryGrant, null, 'a stale settings write must not regrant access');
  await decide(await request(saved));
  assert.notEqual((await current()).ownMemoryGrant, proposal.id);
  await assert.rejects(send(previous));
});

test('neither a copied profile nor a tool call can grant personal memory. Rejected and stale proposals do nothing', async t => {
  const { runtime, bot, botId, request, decide, current, post, version } = await setup(t);
  const caller = { _callerContext: { kind: 'agent_tool', botId: 'bot_prime' } };
  const handlers = runtime.primeHandlers;
  await assert.rejects(handlers.bot_create({ name: 'Another reader',
    memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'] } }, caller));
  await post('handleMemory', { action: 'request_own_memory', language: 'en', ...version(bot), enabled: true }, 400);
  const proposal = await request(bot, 'en');
  assert.match(proposal.preview, /cloud model/);
  await decide(proposal, 'rejected');
  assert.equal((await current()).ownMemoryGrant, null);
  const stale = await request();
  await handlers.bot_update({ botId, patch: { name: 'Updated', ownMemoryGrant: stale.id } }, caller);
  await decide(stale, 'approved', 409);
  assert.equal((await current()).ownMemoryGrant, null);
  const granted = await decide(await request(await current()));
  const clone = await handlers.bot_clone({ sourceBotId: botId, newSlug: 'second-study' }, caller);
  assert.equal(clone.manifest.ownMemoryGrant, null);
  assert.ok(!clone.manifest.memoryScope.allowedCompartments.includes('PERSONAL_PRIVATE'));
  const primeCopy = await handlers.bot_clone({ sourceBotId: 'bot_prime', newSlug: 'another-study' }, caller);
  assert.ok(!primeCopy.manifest.memoryScope.allowedCompartments.includes('PERSONAL_PRIVATE'));
  assert.equal((await current()).ownMemoryGrant, granted.approval.id);
});

test('the narrow grant does not unlock automatic episodes, tool reads, cross-bot notes, private graph or Mac-only notes on cloud', async t => {
  const { runtime, botId, request, decide, seed, text } = await setup(t);
  const { bot } = await decide(await request());
  const note = { botId, layer: 'working_core', title: 'Geometry', pinned: true, content: 'manual note',
    trustTier: 'T0_USER_EXPLICIT', compartment: 'PERSONAL_PRIVATE' };
  const own = runtime.botMemory.upsert(note, { caller: 'user' });
  for (const [i, attrs] of [{ botId: 'bot_prime' }, { syncPolicy: 'mac_only' }, { tainted: true },
    { sourceRunId: 'not-manual' }, { trustTier: 'T1_VERIFIED_LOCAL' }, { compartment: 'SECRET_NO_MEMORY' }]
    .entries()) runtime.botMemory.upsert({ ...note, content: 'hidden ' + i, ...attrs }, { caller: 'user' });
  await seed(bot, 'study-3', text);
  const recall = (ownerNotes, queryText = 'Hello') => runtime.memoryIngestor.buildPromptMemoryBlock({
    bot, route: { provider, model }, queryText, ownerNotes,
  });
  assert.deepEqual((await recall(true)).evidenceIds, [own.id]);
  assert.deepEqual((await recall(false)).evidenceIds, []);
  assert.doesNotMatch((await recall(true, 'Что мы обсуждали по геометрии?')).markdown, /факультатив/);
  assert.equal(runtime.dendrem.canRead(memoryRequester(bot), { compartment: 'PERSONAL_PRIVATE' }), false);
  const records = await runtime.primeHandlers.bot_inspect_memory({ scope: 'bot_memory', botId },
    { _callerContext: { kind: 'agent_tool', botId } });
  assert.equal(records.records.length, 0);
});

test('revoking during model preparation stops the affected request and leaves unrelated jobs running', async t => {
  const { runtime, botId, calls, request, decide, revoke, seed, text, selection } = await setup(t);
  const { bot } = await decide(await request());
  await seed(bot, 'study-4', text);
  const other = new AbortController();
  const unregister = runtime.killSwitch.registerRunController('unrelated', botId, other);
  const llm = runtime.botRunner.ctx.llm;
  const prepareCall = llm.prepareCall;
  let revoked = false;
  llm.prepareCall = async (...args) => {
    const prepared = await prepareCall(...args);
    revoked = (await revoke(bot)).revoked;
    return prepared;
  };
  const { items, ticket } = await selection();
  await selection({ action: 'ask', ticket, ids: [items[0].id], question: 'Когда занятие?' });
  await runtime.botRunner.drain(2500);
  assert.ok(revoked);
  assert.equal(calls.length, 0);
  assert.equal(other.signal.aborted, false);
  unregister();
});

async function echoNotes(t, twoBeat) {
  const harness = await setup(t);
  const { runtime, bot, botId, current, version, request, decide, post, calls } = harness;
  const { record } = await post('handleMemory', { action: 'add_note', ...version(bot),
    content: 'Команда по геометрии называется Клевер.', pinned: true }, 201);
  await runtime.repository.saveBot({ ...bot, chatConfig: { ...bot.chatConfig, twoBeat } });
  await decide(await request(await current()));
  const llm = runtime.botRunner.ctx.llm;
  const prepareCall = llm.prepareCall;
  const turns = { before: null, during: null, ack: false };
  llm.prepareCall = async (...args) => {
    const prepared = await prepareCall(...args);
    await turns.before?.();
    return { ...prepared, async *stream(body) {
      const hasNote = JSON.stringify(body).includes('Клевер');
      const reflex = String(body.system).includes('Dot Two-Beat Mode');
      const answer = hasNote ? 'Ответ из записи Клевер!' : 'Не указано.';
      for await (const chunk of prepared.stream(body)) {
        if (chunk.type !== 'text-delta') yield chunk;
        else {
          await turns.during?.();
          yield { ...chunk, text: reflex && turns.ack
            ? '{"mode":"ack_then_deep","status":"Клевер"}\nУже сверяю Клевер!'
            : (reflex ? '{"mode":"direct"}\n' : '') + answer };
        }
      }
    } };
  };
  const ask = async (promptOverride = 'Как называется моя команда?', kind = 'http_owner') => {
    const n = calls.length;
    await runtime.primeHandlers.bot_trigger_now({ botId, promptOverride }, { _callerContext: { kind } });
    return JSON.stringify(calls.slice(n));
  };
  const forget = () => post('handleMemory', { action: 'forget', botId, targetId: record.id, reason: 'ui_forget' });
  return { ...harness, ask, forget, turns };
}

for (const twoBeat of [false, true]) {
  test('private note replies require freshly matching evidence and never outlive a grant (twoBeat=' + twoBeat + ')', async t => {
    const { ask, revoke, current, request, decide, runtime, botId, forget } = await echoNotes(t, twoBeat);
    const { repository, memoryIngestor } = runtime;
    assert.match(await ask(), /Клевер/);
    const row = (await repository.listChatMessages(botId)).at(-1);
    assert.equal(row.metadata.source, 'profile_note');
    assert.equal(row.metadata.beat, twoBeat ? 'direct' : 'single');
    assert.match(row.metadata.noteStamp, /^[0-9a-f]{64}$/);
    assert.equal(row.text, 'Ответ из записи Клевер!');
    assert.equal((await repository.getRun(row.runId)).summary, 'Profile note reply');
    const scope = (await memoryIngestor.buildPromptMemoryBlock({ bot: await current(), ownerNotes: true,
      queryText: 'Как называется моя команда?', route: { provider, model } })).noteScope;
    assert.ok(canReuseChatMessage(row, botId, memoryIngestor, null, scope));
    for (const patch of [{ text: 'edited' }, { runId: 'stale' }, { role: 'user' },
      { metadata: { ...row.metadata, localOnly: true } }]) {
      assert.equal(canReuseChatMessage({ ...row, ...patch }, botId, memoryIngestor, null, scope), false);
    }
    assert.equal(canReuseChatMessage(row, botId, memoryIngestor, 'telegram', scope), false);
    assert.equal(canReuseChatMessage(row, botId, memoryIngestor), false);
    assert.deepEqual(await repository.listChatMessages(botId, { contextChannel: null }), []);
    await assert.rejects(resolveChatReply(repository, botId, { messageId: row.id, quote: 'Клевер' }));
    const agent = await runtime.primeHandlers.bot_get({ botId, includeChat: true, includeRecentRuns: 20 },
      { _callerContext: { kind: 'agent_tool', botId } });
    assert.doesNotMatch(JSON.stringify(agent), /Клевер/);
    assert.match(await ask('Повтори название моей команды.'), /Ответ из записи Клевер/);
    assert.doesNotMatch(await ask('Назови один цвет.'), /Клевер/);
    assert.doesNotMatch(await ask('Без памяти. Назови команду.'), /Клевер/);
    assert.doesNotMatch(await ask('Напомни мой ответ.', 'agent_tool'), /Клевер/);
    await revoke(await current());
    assert.doesNotMatch(await ask(), /Клевер/);
    await decide(await request(await current()));
    const renewed = await ask();
    assert.match(renewed, /Клевер/);
    assert.doesNotMatch(renewed, /Ответ из записи/);
    await forget();
    assert.doesNotMatch(await ask(), /Клевер/);
    assert.ok((await repository.listChatMessages(botId)).some(m => m.id === row.id));
  });

  for (const when of ['before', 'during']) test('forgetting a note ' + when +
    ' streaming invalidates the response (twoBeat=' + twoBeat + ')', async t => {
    const { ask, turns, forget, runtime, botId, calls } = await echoNotes(t, twoBeat);
    let count = 0;
    turns[when] = async () => {
      turns[when] = null;
      await forget();
      count++;
    };
    await ask().catch(() => null);
    assert.equal(count, 1);
    if (when === 'before') assert.doesNotMatch(JSON.stringify(calls), /Клевер/);
    else assert.match(JSON.stringify(calls), /Клевер/);
    assert.doesNotMatch(JSON.stringify(await runtime.repository.listChatMessages(botId)), /Клевер/);
    assert.doesNotMatch(await ask(), /Клевер/);
  });
}

test('a reflex escalation cannot copy the note into an acknowledgement or a tool worker', async t => {
  const { ask, turns, runtime, botId } = await echoNotes(t, true);
  turns.ack = true;
  const seen = await ask();
  assert.match(seen, /Клевер/);
  const rows = await runtime.repository.listChatMessages(botId);
  assert.equal(rows.at(-1).metadata.source, 'profile_note');
  assert.equal(rows.at(-1).metadata.beat, 'deep');
  assert.doesNotMatch(JSON.stringify(rows.slice(0, -1)), /Клевер/);
  assert.doesNotMatch(await ask('Посмотри погоду в Париже.'), /Клевер/);
});

for (const twoBeat of [false, true]) {
  for (const prompt of [
    'Повтори, пожалуйста.',
    'Repeat that.',
    'Повтори название моей команды по геометрии. Какие слова я просил написать перед ним?',
  ]) test('repeat can reuse the last valid exchange (twoBeat=' + twoBeat + '), ' + prompt, async t => {
    const { ask, revoke, current, runtime, botId } = await echoNotes(t, twoBeat);
    await ask();
    const repeated = await ask(prompt);
    assert.match(repeated, /Ответ из записи Клевер/);
    assert.match(repeated, /Команда по геометрии называется Клевер/);
    assert.match(repeated, /Saved profile note/);
    const reply = (await runtime.repository.listChatMessages(botId)).at(-1);
    assert.equal(reply.metadata.source, 'profile_note');
    await revoke(await current());
    assert.doesNotMatch(await ask(prompt), /Клевер/);
  });

  test('repeat cannot broaden access, follow a different exchange, or cross a forgotten note (' + twoBeat + ')', async t => {
    const { ask, forget } = await echoNotes(t, twoBeat);
    await ask();
    assert.doesNotMatch(await ask('Повтори, пожалуйста. Без памяти.'), /Клевер/);
    await ask();
    assert.doesNotMatch(await ask('Повтори эту строку. Что я просил рассказать о живописи?'), /Клевер/);
    await ask();
    await ask('Назови один цвет.');
    assert.doesNotMatch(await ask('Повтори.'), /Клевер/);
    await ask();
    await forget();
    assert.doesNotMatch(await ask('Повтори.'), /Клевер/);
  });
}

for (const twoBeat of [false, true]) {
  test('explicit note requests get honest missing evidence guidance only when applicable (twoBeat=' + twoBeat + ')', async t => {
    const { ask, forget } = await echoNotes(t, twoBeat);
    const question = 'Как называется моя команда? Только точное название из моей заметки.';
    const absent = /No matching saved profile note/;
    const known = await ask(question);
    assert.match(known, /Клевер/);
    assert.doesNotMatch(known, absent);
    await forget();
    assert.match(await ask(question), absent);
    assert.match(await ask('From my saved notes, what is the name of the team?'), absent);
    for (const other of ['Создай новую заметку про команду.', 'Как называется полярная звезда?',
      'Look in my notes in Apple Notes.', 'Без памяти. ' + question]) {
      assert.doesNotMatch(await ask(other), absent, other);
    }
  });
}

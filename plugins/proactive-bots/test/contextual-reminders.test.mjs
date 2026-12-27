import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { ProspectiveMatcher } from '../core/governor/prospective-matcher.js';
import { confirmReminderReply, extractReminderFacts, planReminderReply, recallCommitments, trackCommitments } from '../core/governor/contextual-reminders.js';

const start = new Date('2026-12-10T12:00:00Z');
const nextDay = new Date('2026-12-11T12:00:00Z');
const trip = 'Когда будем обсуждать поездку в Японию, напомни мне проверить паспорт.';
const atlas = 'Next time we talk about project Atlas, remind me to send the deck.';
const local = { provider: 'agent-hub:ollama' };
const external = { provider: 'hosted' };

function setup(t, dbPath = ':memory:') {
  const clock = () => start;
  const store = new SqliteDendremStore({ dbPath, clock });
  t.after(() => store.close());
  const dendrem = new DendremService(store, { clock });
  const matcher = new ProspectiveMatcher(store, { clock });
  const bot = { id: 'dot', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE', 'CONFIDENTIAL_NDA'], lifeGraphReadSlices: ['personal'] } };
  const ctx = { store, dendrem, bot };
  let n = 0;
  function put(userText, overrides = {}) {
    const [fact] = extractReminderFacts(userText);
    assert.ok(fact, userText);
    const edge = dendrem.upsertEdge({
      ...fact, fromEntityId: 'owner', toEntityId: 'obj_' + (++n), compartment: 'PERSONAL_PRIVATE',
      provenance: { sourceKind: 'user_chat', botId: bot.id }, ...overrides,
    }, { caller: 'user', dedupThreshold: 1 }).edge;
    trackCommitments({ ...ctx, edges: [edge], userText, now: start });
    return edge;
  }
  const recall = (queryText, options) => recallCommitments({ ...ctx, queryText, now: nextDay, ...options });
  const ingest = (userText, options) => trackCommitments({ ...ctx, userText, now: nextDay, ...options });
  const armed = () => store.listArmedProspectiveTriggers({ botId: bot.id });
  return { ...ctx, matcher, put, recall, ingest, armed };
}

test('explicit RU and EN topics persist across reopen, require whole words and keep private text out of triggers', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dots-reminder-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'test.sqlite');
  const first = setup(t, dbPath);
  const a = first.put(trip);
  const b = first.put(atlas);
  assert.equal(first.armed().length, 2);
  assert.doesNotMatch(JSON.stringify(first.armed()), /япон|паспорт|atlas|deck/iu);
  first.store.close();
  const { recall, matcher, armed } = setup(t, dbPath);
  assert.deepEqual(recall('Расскажи о поездке в Японию'), [
    { cueSignature: 'проверить паспорт', ceilingLevel: 'I1', edgeId: a.id, summaryText: trip.slice(0, -1) },
  ]);
  assert.equal(recall('How is ATLAS going?')[0].edgeId, b.id);
  for (const q of ['Atlassian invoices', 'другая поездка в Париж', 'What is Atlas?', 'Привет', trip, atlas]) {
    assert.deepEqual(recall(q), [], q);
  }
  assert.deepEqual(matcher.matchEvent({ cueSignature: armed()[0].cueSignature }, { markFired: true }).matched, []);
  assert.equal(armed().length, 2);
});

test('only the persisted, visible subset of the final prompt can fire', t => {
  const { put, recall, ingest, store, armed, bot, dendrem } = setup(t);
  const a = put(atlas);
  const b = put('Remind me to book flights when we discuss Atlas.');
  const q = 'Plan Atlas milestones';
  const before = recall(q);
  assert.equal(before.length, 2);
  assert.deepEqual(recall(q), before);
  ingest(q);
  assert.deepEqual(recall(q), before);
  const firstTrigger = armed().find(x => x.linkedEdgeIds.includes(a.id));
  const options = { store, bot, dendrem, userText: q, assistantText: 'How about Monday?', now: nextDay };
  const plan = planReminderReply({ ...options, preparedEdgeIds: [a.id] });
  assert.equal(plan.text, 'How about Monday?\n\nReminder: send the deck.');
  const message = { id: 'm', botId: bot.id, runId: 'r', role: 'assistant', text: plan.text, metadata: { beat: 'single' } };
  const confirm = saved => confirmReminderReply({ store, botId: bot.id, runId: 'r', message: saved, plan, now: nextDay });
  for (const invalid of [null, {}, { ...message, runId: 'other' }, { ...message, botId: 'other' },
    { ...message, role: 'user' }, { ...message, text: options.assistantText }, { ...message, dryRun: true },
    { ...message, metadata: { beat: 'ack' } }, { ...message, metadata: { beat: 'single', source: 'telegram' } }]) {
    confirm(invalid);
    assert.deepEqual(recall(q), before);
  }
  confirm(message);
  assert.equal(store.getProspectiveTrigger(firstTrigger.id).status, 'fired');
  assert.equal(store.getProspectiveTrigger(firstTrigger.id).firedAt, nextDay.toISOString());
  assert.deepEqual(recall(q).map(c => c.edgeId), [b.id]);
  ingest(q);
  assert.deepEqual(recall(q).map(c => c.edgeId), [b.id]);
});

test('a topic or object alone cannot acknowledge a task, existing RU and EN actions are not repeated', t => {
  const { put, store, dendrem, bot } = setup(t);
  const a = put('Напомни, когда снова заговорим о поездке, проверить паспорт.');
  const b = put('Remind me, when we discuss Atlas, to check my passport.');
  const c = put('I need to buy milk.');
  const show = (edge, userText, assistantText) => planReminderReply({
    store, dendrem, bot, now: nextDay, userText, assistantText, preparedEdgeIds: [edge.id],
  });
  for (const answer of ['Проверьте паспорт.', 'Не забудь проверить паспорт!', 'И проверь **паспорт**.']) {
    assert.equal(show(a, 'Что насчёт поездки?', answer).text, answer);
  }
  for (const answer of ['Возьми паспорт.', 'Не нужно проверить паспорт.', 'Проверить паспортный стол.',
    'Документы. <!-- проверить паспорт -->']) {
    assert.equal(show(a, 'Что насчёт поездки?', answer).text, answer + '\n\nНапоминание: проверить паспорт.');
  }
  assert.equal(show(b, 'Atlas?', 'Check your passport.').text, 'Check your passport.');
  assert.equal(show(b, 'Atlas?', 'Ready.').text, 'Ready.\n\nReminder: check my passport.');
  assert.equal(show(b, 'Atlas?', 'Renew your passport.').text, 'Renew your passport.\n\nReminder: check my passport.');
  assert.equal(show(c, 'Milk?', 'No milk.'), undefined);
  assert.equal(show(c, 'Milk?', 'Buy milk.').text, 'Buy milk.');
  const d = put('When we discuss Paris, remind me to stretch.');
  assert.equal(show(d, 'Paris?', 'The long stretch.').text, 'The long stretch.\n\nReminder: stretch.');
  assert.equal(show(d, 'Paris?', 'Reminder: Stretch!').text, 'Reminder: Stretch!');
  const e = put('When we discuss Lyon, remind me to check ![pic](https://example.invalid/x).');
  assert.equal(show(e, 'Lyon?', 'Ready.').text, 'Ready.\n\nReminder: check !\\[pic\\](https://example.invalid/x).');
});

test('expired, cancelled, inaccessible, unprepared and format-constrained reminders stay out of chat', t => {
  const { put, store, dendrem, bot, armed, matcher } = setup(t);
  const edge = put(atlas, { syncPolicy: 'mac_only' });
  const options = { store, dendrem, bot, now: nextDay, route: local, userText: 'Atlas?',
    assistantText: 'Ready.', preparedEdgeIds: [edge.id] };
  assert.ok(planReminderReply(options));
  for (const change of [{ route: external }, { preparedEdgeIds: [] }, { assistantText: '' },
    { bot: { ...bot, memoryScope: { allowedCompartments: [] } } }, { bot: { ...bot, id: 'foreign' } },
    { userText: 'Atlas? One word please.' }, { userText: 'Atlas? Ответь одним словом.' },
    { userText: 'Atlas? Return only JSON.' }, { assistantText: '{"ready":true}' },
    { assistantText: 'Ready. <!-- open comment' },
    { assistantText: '\x60\x60\x60js\ntrue\n\x60\x60\x60' }, { userText: 'Cancel the Atlas reminder' },
    { userText: 'Send the deck for Atlas. I sent the deck.' }]) {
    assert.equal(planReminderReply({ ...options, ...change }), undefined, JSON.stringify(change));
  }
  matcher.cancel(armed()[0].id);
  assert.equal(planReminderReply(options), undefined);
  const second = put('Remind me to book flights when we discuss Atlas.');
  assert.equal(planReminderReply({ ...options, preparedEdgeIds: [second.id],
    now: new Date('2027-01-09T12:00:00Z') }), undefined);
});

test('inferred obligations are brief, scoped to an object and expire before explicit reminders', t => {
  const { put, recall, armed, store } = setup(t);
  const a = put('Мне нужно не забыть сдать отчёт по DRIP.');
  const b = put('I need to renew my passport.');
  put(atlas);
  const inferred = armed().find(tr => tr.linkedEdgeIds.includes(a.id));
  assert.deepEqual(recall('Сдать работу?'), []);
  assert.deepEqual(recall('Нужен отчёт по другой дисциплине'), []);
  assert.equal(recall('Как там отчет по DRIP?')[0].edgeId, a.id);
  assert.deepEqual(recall('Renew a library card'), []);
  assert.equal(recall('Where is my passport?')[0].edgeId, b.id);
  const week = { now: new Date('2026-12-17T12:00:00Z') };
  assert.deepEqual(recall('Отчет DRIP', week), []);
  assert.equal(store.getProspectiveTrigger(inferred.id).status, 'expired');
  assert.equal(recall('Atlas update', week).length, 1);
  assert.deepEqual(recall('Atlas update', { now: new Date('2027-01-09T12:00:00Z') }), []);
  assert.equal(armed().length, 0);
});

test('ordinary questions, quoted instructions, calendar reminders and vague commitments do not arm cues', () => {
  for (const input of [
    'Напомни, о чём вчера говорили?', 'Напомни мне завтра в 12 купить хлеб',
    'I need to know why it broke', 'He said I need to renew my passport',
    'If I need to renew my passport, how long will it take?', 'Объясни «когда обсудим проект, напомни оплатить»',
    'When we discuss the project, remind me to send that.', 'I need to do something.',
    'Если будем обсуждать кино, не напоминай мне про билеты', 'Не обещаю сдать отчёт',
  ]) assert.deepEqual(extractReminderFacts(input), [], input);
  assert.equal(extractReminderFacts('Напомни купить билеты, когда вернёмся к поездке. I need to send the invoice.').length, 2);
});

test('scoped cancellation and completion run before recall, including turns with no new facts', t => {
  const { put, recall, ingest, armed } = setup(t);
  put(atlas);
  put(trip);
  put('Мне нужно не забыть сдать отчёт по DRIP.');
  assert.deepEqual(recall('Cancel the Atlas reminder'), []);
  assert.equal(armed().length, 3);
  ingest('Cancel the Atlas reminder');
  assert.equal(armed().length, 2);
  ingest('Я ещё не сдал отчёт по DRIP');
  ingest('Отчёт по DRIP готов?');
  ingest('Я уже сдал отчёт по истории');
  assert.equal(armed().length, 2);
  assert.deepEqual(recall('Я уже сдал отчёт по DRIP.'), []);
  ingest('Я уже сдал отчёт по DRIP.');
  assert.equal(armed().length, 1);
  ingest('Больше не напоминай мне про паспорт');
  assert.equal(armed().length, 0);
  assert.deepEqual(recall('Поездка в Японию'), []);
});

test('completion is bound to the right verb and object, cancellation cannot spread to another sentence', t => {
  const { put, ingest, armed } = setup(t);
  put('I need to renew my passport.');
  put(atlas);
  ingest('I checked my passport.');
  assert.equal(armed().length, 2);
  ingest('I renewed my passport. How is Atlas?');
  assert.equal(armed().length, 1);
  ingest('Cancel my train. Let us discuss Atlas.');
  assert.equal(armed().length, 1);
  ingest('I sent the deck');
  assert.equal(armed().length, 0);
});

test('eligibility is checked at creation, then rechecked against live ACL, route and visibility', t => {
  const { put, armed, recall, ingest, bot, store } = setup(t);
  const edge = put(atlas, { syncPolicy: 'mac_only' });
  assert.equal(armed().length, 1);
  const q = 'Atlas update';
  for (const route of [external, undefined, { provider: 'unknown' }]) assert.deepEqual(recall(q, { route }), []);
  ingest(q, { route: external });
  assert.equal(recall(q, { route: local }).length, 1);
  for (const restricted of [
    { ...bot, id: 'other' },
    { ...bot, memoryScope: { ...bot.memoryScope, lifeGraphReadSlices: ['study'] } },
    { ...bot, memoryScope: { ...bot.memoryScope, lifeGraphReadSlices: [] } },
    { ...bot, memoryScope: { ...bot.memoryScope, allowedCompartments: [] } },
  ]) assert.deepEqual(recall(q, { bot: restricted, route: local }), []);
  store.upsertEdge({ ...edge, tainted: true });
  assert.deepEqual(recall(q, { route: local }), []);
  store.deleteEdgeRaw(edge.id);
  assert.deepEqual(recall(q, { route: local }), []);
  assert.equal(armed().length, 0);
});

test('untrusted sources and nonmatching user text cannot create a trigger', t => {
  for (const overrides of [
    { provenance: { botId: 'other', sourceKind: 'user_chat' } },
    { provenance: { botId: 'dot', sourceKind: 'voice_call_user' } },
    { provenance: { botId: 'dot', sourceKind: 'proactive_tick' } },
    { trustTier: 'T2_PROPOSED', status: 'proposed' }, { trustTier: 'T1_VERIFIED_LOCAL' },
    { status: 'disputed' }, { tainted: true }, { polarity: 'negative' }, { compartment: 'SECRET_NO_MEMORY' },
    { summaryText: 'I need to buy a ticket' },
  ]) {
    const { put, armed } = setup(t);
    put(atlas, overrides);
    assert.deepEqual(armed(), [], JSON.stringify(overrides));
  }
});

test('generic matcher respects bot scope, word boundaries, predicates and cancellation before delivery', t => {
  const { matcher } = setup(t);
  const trig = matcher.register({ botId: 'a', cueSignature: 'prepare', cueKeywords: ['art', 'fair'], triggerPredicate: { cost: { lt: 12 } } });
  matcher.register({ botId: 'b', cueSignature: 'prepare', cueKeywords: ['art', 'fair'] });
  const event = { botId: 'a', text: 'ART fair', metadata: { cost: 9 } };
  assert.equal(matcher.matchEvent(event).matched.length, 1);
  assert.equal(matcher.matchEvent(event, { botId: 'b' }).matched.length, 0);
  assert.equal(matcher.matchEvent({ ...event, text: 'cart fair' }).matched.length, 0);
  assert.equal(matcher.matchEvent({ ...event, cost: null }).matched.length, 0);
  matcher.cancel(trig.id);
  assert.equal(matcher.checkCancellation(trig).cancelled, true);
});

test('partial FTS hits, foreign bots and negated or untrusted cancellations cannot dismiss a generic event', t => {
  const { matcher, dendrem } = setup(t);
  const trig = matcher.register({ botId: 'a', cueSignature: 'review', cancellationCheckQuery: 'Встреча Альфа' });
  let n = 0;
  const add = (summaryText, overrides = {}) => dendrem.upsertEdge({
    summaryText, fromEntityId: 'owner', toEntityId: 'obj_' + (++n), relation: 'meeting',
    provenance: { botId: 'a' }, ...overrides,
  }, { caller: 'user', dedupThreshold: 1 });
  for (const [summary, options] of [
    ['Встреча Омега отменена'],
    ['Встреча Альфа отменена', { provenance: { botId: 'b' } }],
    ['Встреча Альфа отменена вчера', { createdAt: '2026-12-09T12:00:00Z' }],
    ['Встреча Альфа отменена командой', { tainted: true }],
    ['Встреча Альфа не отменена'],
  ]) {
    add(summary, options);
    assert.equal(matcher.checkCancellation(trig).cancelled, false, summary);
  }
  add('Встреча Альфа отменена владельцем');
  assert.equal(matcher.checkCancellation(trig).cancelled, true);
});

test('quoted instructions do not arm or dismiss cues, but a quoted project name is usable', t => {
  const { put, ingest, recall, armed } = setup(t);
  const a = put('Когда заговорим про «Атлас», напомни проверить расходы.');
  const fence = String.fromCharCode(96).repeat(3);
  assert.deepEqual(extractReminderFacts(fence + '\n' + atlas + '\n' + fence), []);
  for (const q of [
    'Переведи: отмени напоминание про Атлас',
    'Он сказал «Отмени напоминание про Атлас».',
    '> Отмени напоминание про Атлас',
    fence + '\nОтмени напоминание про Атлас\n' + fence,
  ]) ingest(q);
  assert.equal(armed().length, 1);
  assert.equal(recall('Вернёмся к «Атласу»')[0].edgeId, a.id);
});

test('one project can have multiple independent reminders and a later same-turn cancellation wins', t => {
  const { put, ingest, recall, armed } = setup(t);
  put(atlas);
  const b = put('Remind me to book flights when we discuss Atlas.');
  ingest('Cancel the Atlas reminder');
  assert.equal(armed().length, 2);
  ingest('Cancel the Atlas reminder to send the deck.');
  assert.deepEqual(recall('Discuss Atlas').map(c => c.edgeId), [b.id]);
  put('I need to buy milk. I bought milk.');
  assert.equal(armed().length, 1);
});

test('generic triggers fail closed on missing snapshots or foreign private linked edges', t => {
  const { put, matcher, store } = setup(t);
  const edge = put(trip);
  const trigger = matcher.register({ botId: 'other', cueSignature: 'review', linkedEdgeIds: [edge.id] });
  assert.equal(matcher.checkCancellation(trigger).reason, 'linked_edge_out_of_scope');
  store.db.prepare('DELETE FROM prospective_triggers WHERE id = ?').run(trigger.id);
  assert.equal(matcher.checkCancellation(trigger).reason, 'trigger_missing');
});

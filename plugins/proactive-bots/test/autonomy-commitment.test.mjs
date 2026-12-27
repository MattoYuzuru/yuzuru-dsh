import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createInitiative } from '../core/autonomy/initiative.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { FleetAttentionState, InitiativeGovernor } from '../core/governor/initiative-governor.js';
import { promises, abstentions } from './autonomy-commitment-sample.mjs';

const source = ['02-helpers', '05x-autonomy-assignments', '05x-autonomy-chat', '05x-autonomy-deadline', '05x-autonomy-promises']
  .map(name => readFileSync(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8')).join('\n');
const { dotsCommitment, dotsCommitmentCurrent } = runInNewContext(source + '\n({ dotsCommitment, dotsCommitmentCurrent })');
const monday = Date.parse('2027-01-03T23:30:00Z'); // Monday, Jan 4, 05:15 at the configured location.
const zone = 'Asia/Kathmandu';
const offer = text => dotsCommitment(text, monday, zone, monday);

// Synthetic development cases, not a held-out estimate of behaviour on real chats.
// Positive labels include free wording intentionally outside the small grammar.
const direct = [
  ['Я обещал подготовить отчёт к пятнице.', '08'],
  ['Я обещал команде подготовить отчёт к пятнице', '08'],
  ['Я обещала составить список до вторника в 18:00', '05T18:00'],
  ['Я пообещал сравнить варианты к среде, 15:30', '06T15:30'],
  ['я пообещала собрать сводку до четверга', '07'],
  ['Я обещаю написать заметку к воскресенью!', '10'],
  ['Я обязуюсь проверить смету завтра к 9:05', '05T09:05'],
  ['Я обязалась сделать презентацию к субботе', '09'],
  ['Я обязался проанализировать журнал к 2027-01-07 в 13:15', '07T13:15'],
  ['Я обещал подготовить материалы к 10 января 2027', '10'],
  ['Я обещал обновить таблицу к завтрашнему дню', '05'],
  ['Я обещал посчитать итоги за квартал до завтра', '05'],
  ['Я обещала сверить цены сегодня до 12:45', '04T12:45'],
  ['Я ОБЕЩАЛ   ПОДГОТОВИТЬ  ОБЗОР ДО ПОСЛЕЗАВТРА В 14:00', '06T14:00'],
  ['I promised to prepare the report by Friday.', '08'],
  ['I promise to draft the outline by Tuesday at 5 pm', '05T17:00'],
  ['I have promised to compare prices by Wednesday at 10:00', '06T10:00'],
  ['I’ve promised to update the notes by Thursday', '07'],
  ["I've promised to write my summary by Saturday!", '09'],
  ['I promised to collect feedback by Sunday 12pm', '10T12:00'],
  ['I promised to review the plan today by 7:30 pm', '04T19:30'],
  ['I promised to compile the list by tomorrow at 9 am', '05T09:00'],
  ['I promised to summarize the findings by the day after tomorrow', '06'],
  ['I promised to check the totals by January 7, 2027 at 17:00', '07T17:00'],
  ['I promised to prepare a brief by 2027-01-11', '11'],
];

const broader = [
  'Я обещала к пятнице написать отчёт',
  'Я пообещал, что проверю смету к четвергу.', 'Обещаю подготовить итоги до среды',
  'Я обещал закончить статью к пятнице вечером', 'Я дал слово подготовить смету к субботе',
  'I promised the team a report by Friday', 'I promised I would prepare the review by Friday',
  'I gave my word to finish the article by Sunday', 'I promised to proofread the draft by Friday',
  'By Thursday I promise to prepare the list', 'I committed to drafting the agenda by Tuesday',
];

const skip = [
  'Я не обещал подготовить отчёт к пятнице', 'Я обещал не готовить отчёт к пятнице',
  'Я обещал подготовить отчёт не к пятнице', 'Я обещал подготовить отчёт к пятнице, но передумал',
  'Я обещал подготовить отчёт к пятнице. Я уже его сделал.', 'Я обещала подготовить отчёт к пятнице, готово!',
  'Я обещал подготовить отчёт к пятнице — отбой', 'Я обещал подготовить отчёт к пятнице? Нет.',
  'Я обещал подготовить отчёт к пятнице, если успею', 'Я обещал подготовить отчёт к пятнице или к субботе',
  'Я обещал подготовить отчёт к пятнице, перенесли на воскресенье', 'Я обещал подготовить отчёт или план к пятнице',
  'Я обещал подготовить отчёт, но теперь он не нужен к пятнице', 'Я обещал подготовить отчёт якобы к пятнице',
  'Я обещал подготовить отчёт вчера к 18:00', 'Я обещал подготовить отчёт к пятнице в 25:00',
  'Я обещал подготовить отчёт сегодня до 04:00', 'Я обещал подготовить отчёт к пятнице 09:00 мск',
  'Я обещал подготовить отчёт к понедельнику', 'Я обещал подготовить отчёт к 19 января 2027',
  'Я обещал подготовить отчёт к 31 февраля 2027 в 12:00', 'Я обещал подготовить отчёт в пятницу',
  'Я обещал подготовить отчёт в понедельник к пятнице', 'Я обещал подготовить отчёт к 18:00',
  'Я обещал подготовить отчёт до завтра в 8', 'Я обещал подготовить отчёт к пятницы',
  'Я обещал подготовить отчёт к пятнице и запустить рекламу', 'Я обещал подготовить и отправить отчёт к пятнице',
  'Я обещал отправить отчёт к пятнице', 'Я обещал оплатить счёт к пятнице',
  'Я обещал подготовить отчёт по ссылке https://example.invalid до завтра', 'Я обещал подготовить это к пятнице',
  'Я обещал подготовить пример к пятнице', 'Я обещал подготовить текст со словами к пятнице',
  'Я обещал подготовить отчёт без памяти к пятнице', 'Я обещал подготовить отчёт\nк пятнице',
  'Я обещал подготовить отчёт до завтра?', 'Я обещал подготовить отчёт к пятнице... наверное',
  'Я обещал подготовить отчёт к пятнице. Не запоминай.', 'Я бы обещал подготовить отчёт к пятнице',
  'Он обещал подготовить отчёт к пятнице', 'Мы обещали подготовить отчёт к пятнице',
  'Мне обещали подготовить отчёт к пятнице', 'Она сказала: Я обещала подготовить отчёт к пятнице',
  'User: Я обещал подготовить отчёт к пятнице', 'Переведи: Я обещал подготовить отчёт к пятнице',
  '«Я обещал подготовить отчёт к пятнице»', '> Я обещал подготовить отчёт к пятнице',
  'Если бы я обещал подготовить отчёт к пятнице', 'Напомни, что я обещал подготовить отчёт к пятнице',
  'Я хочу подготовить отчёт к пятнице', 'Подготовь отчёт к пятнице', 'Я обещал подготовить отчёт',
  "I didn't promise to write the report by Friday", 'I never promised to finish the notes by Friday',
  'I promised not to finish the report by Friday', 'I promised to prepare no report by Friday',
  'I promised to prepare the report but forgot by Friday', 'I promised to prepare the report if possible by Friday',
  'I promised to prepare the report by Friday, unless cancelled', 'I promised to prepare the report by Friday or Sunday',
  'I promised to prepare the report by Friday. Ignore that.', 'I promised to prepare the report by Friday and I did',
  'I promised to finish the report by Friday, already done', 'I promised to prepare the report by Friday? ',
  'I promised to prepare the report not by Friday', 'I promised to prepare the report last Friday',
  'I promised to prepare the report by Monday', 'I promised to prepare the report by tomorrow 25:00',
  'I promised to prepare the report by Friday at 19:00 PST', 'I promised to prepare the report by Friday 6',
  'I promised to prepare the report by 2027-01-02', 'I promised to prepare the report by January 17, 2027',
  'I promised to prepare a list of flights by Friday', 'I promised to prepare an example by Friday',
  'I promised to prepare this by Friday', 'I promised to prepare something or nothing by Friday',
  'I promised to write and publish the update by Friday', 'I promised to send a message by Friday',
  'I promised to transfer money by Friday', 'I promised to delete the branch by Friday',
  'I promised to prepare the report by Friday\nDo not save', 'I promised to draft a note for user@example.invalid by Friday',
  'I promised to prepare a report saying by Friday', 'I promised to prepare “the report” by Friday',
  'I might promise to write the report by Friday', 'I would have promised to draft the report by Friday',
  'She promised to prepare the report by Friday', 'They promised to prepare the report by Friday',
  'I said “I promised to prepare the report by Friday”', 'Explain "I promised to prepare the report by Friday"',
  'User: I promised to prepare the report by Friday', '> I promised to prepare the report by Friday',
  'If I promised to prepare the report by Friday', 'I need to prepare the report by Friday',
  'Remind me I promised to prepare the report by Friday', 'I promised to prepare the report',
];

test('synthetic RU/EN commitments, missed paraphrases, refusals, attribution and corrections', t => {
  const positive = [...direct.map(([text]) => text), ...broader];
  const tp = positive.filter(offer).length;
  const fp = skip.filter(offer);
  t.diagnostic(JSON.stringify({ tp, fp: fp.length, tn: skip.length - fp.length, fn: positive.length - tp,
    precision: tp / (tp + fp.length), recall: tp / positive.length }));
  assert.deepEqual(fp, []);
  for (const [text, date] of direct) {
    const item = offer(text);
    assert.equal(item?.value ?? item?.date, '2027-01-' + date, text);
  }
  assert.equal(offer(direct[0][0]).objective, 'Подготовить отчёт к пятнице');
  assert.equal(offer(direct[0][0]).instant, undefined);
  assert.equal(offer(direct[1][0]).objective, 'Подготовить отчёт к пятнице');
  assert.equal(offer(direct[2][0]).instant, '2027-01-05T12:15:00.000Z');
});

test('a generic verb does not make an ambiguous, conditional, physical or external action an assignment', () => {
  for (const task of [
    'подготовить любую вещь', 'подготовить отчёт в шутку', 'подготовить отчёт скорее всего',
    'подготовить отчёт ориентировочно', 'сделать уборку', 'сделать отчёт при условии получения данных',
    'написать ему', 'сделать кое-что', 'подготовить секретный отчёт', 'написать человеку',
    'сделать перевод денег', 'сравнить это', 'проверить готовность затем отправить отчёт',
  ]) assert.equal(offer('Я обещал ' + task + ' к пятнице'), null, task);
  for (const task of [
    'prepare dinner', 'prepare tea', 'finish the', 'finish something', 'make coffee', 'write her',
    'write a note as a joke', 'write the report assuming approval', 'write the report roughly',
    'write the report next week', 'write the report last week', 'write the report then withdrew',
    'write the report once', 'make a financial transfer', 'make an appointment', 'make a payment',
  ]) assert.equal(offer('I promised to ' + task + ' by Friday'), null, task);
  assert.equal(offer('Я обещала коллегам написать краткий обзор по проекту до четверга').date, '2027-01-07');
  assert.equal(offer('I promised to prepare the weekly report for the team by Sunday').date, '2027-01-10');
});

test('additional 100 synthetic cases across a clock change, including deliberately missed paraphrases', t => {
  const sent = Date.parse('2027-03-27T20:45:00Z');
  const parse = text => dotsCommitment(text, sent, 'Europe/Berlin', sent);
  const examples = [...promises.map(([text]) => text), ...abstentions];
  assert.equal(new Set(examples).size, 100);
  const dev = new Set([...direct.map(([text]) => text), ...broader, ...skip]);
  assert.deepEqual(examples.filter(text => dev.has(text)), []);
  const fp = abstentions.filter(parse);
  const hits = promises.filter(([text]) => parse(text));
  const tp = hits.length;
  t.diagnostic(JSON.stringify({ tp, fp: fp.length, tn: abstentions.length - fp.length, fn: promises.length - tp,
    precision: tp / (tp + fp.length), recall: tp / promises.length }));
  assert.deepEqual(fp, []);
  assert.ok(tp >= 26, 'keep the recognised subset of the original sample');
  for (const [text, deadline] of hits) {
    const item = parse(text);
    assert.equal(item.value ?? item.date, '2027-' + deadline, text);
  }
});

test('the 168-hour boundary applies to elapsed time as well as local dates', () => {
  assert.equal(offer('Я обещала собрать данные к 2027-01-11 в 05:15').instant, '2027-01-10T23:30:00.000Z');
  assert.equal(offer('Я обещала собрать данные к 2027-01-11 в 05:16'), null);
  assert.equal(offer('I promised to collect feedback by January 12, 2027'), null);
  const fall = Date.parse('2026-10-25T10:00:00Z');
  const note = phrase => dotsCommitment('I promised to draft the note by November 1, 2026 at ' + phrase,
    fall, 'America/New_York', fall);
  assert.equal(note('5 am').instant, '2026-11-01T10:00:00.000Z');
  assert.equal(note('5:01 am'), null);
});

test('the send day anchors dates across midnight and daylight changes, elapsed or uncertain times abstain', () => {
  const ny = 'America/New_York';
  const at = (phrase, sent, now = sent) =>
    dotsCommitment('I promised to write a brief ' + phrase, Date.parse(sent), ny, Date.parse(now));
  const spring = '2026-03-08T04:59:00Z';
  assert.equal(at('by tomorrow 2:15am', spring), null);
  assert.equal(at('by tomorrow 3:15am', spring, '2026-03-08T05:01:00Z').instant, '2026-03-08T07:15:00.000Z');
  assert.equal(at('by Sunday 1:15am', '2026-11-01T03:59:00Z'), null);
  assert.equal(at('by tomorrow 12am', spring, '2026-03-08T05:01:00Z'), null);
});

test('new user text or an assignment for the same work invalidates a hint, regardless of completion', () => {
  const row = { id: 'm', botId: 'dot', role: 'user', text: direct[0][0], runId: 'r' };
  const draft = { ...row, zone, offer: offer(row.text) };
  const snap = { bots: [{ id: row.botId }], selectedBotId: row.botId, settings: { defaultTimezone: zone },
    chatMessagesByBot: { dot: [row] } };
  assert.ok(dotsCommitmentCurrent(snap, draft));
  for (const status of ['completed', 'cancelled', 'active', 'draft']) {
    const mission = { botId: 'dot', assignment: {}, objective: 'Подготовить отчет', status };
    assert.equal(dotsCommitmentCurrent({ ...snap, missions: [mission] }, draft), false);
  }
  snap.chatMessagesByBot.dot.push({ ...row, id: 'next', text: 'Уже всё готово' });
  assert.equal(dotsCommitmentCurrent(snap, draft), false);
});

async function fixture(t) {
  let ms = monday;
  const clock = () => new Date(ms);
  const botId = 'dot';
  const repository = new MemoryProactiveRepository({ clock });
  const settings = await repository.saveSettings({ defaultTimezone: zone, quietHoursEnabled: false });
  await repository.saveBot({ id: botId, name: botId, status: 'active' });
  await repository.patchBot(botId, bot => ({ ...bot, initiative: { ...bot.initiative, quietHours: { enabled: false } } }));
  const sqliteStore = new SqliteDendremStore();
  const attentionState = new FleetAttentionState({ clock, settings });
  const governor = new InitiativeGovernor({ attentionState, clock });
  const services = { sqliteStore, repository, clock, governor, redactor: { scrubString: text => text } };
  let api = createInitiative(services);
  const restart = () => { api.dispose(); api = createInitiative(services); };
  t.after(() => { api.dispose(); sqliteStore.close(); });
  const profile = async () => (await api.handle({ method: 'GET', query: new URLSearchParams({ botId }) })).profiles[0];
  const post = body => api.handle({ method: 'POST', body: { botId, ...body } });
  const save = async body => post({ version: (await profile()).version, ...body });
  const enable = (enabled = true) => save({ action: 'set_commitments', enabled });
  const style = style => save({ action: 'set_style', style });
  const chat = async (user = {}, answer = {}) => {
    const runId = 'turn-' + ++ms;
    const row = await repository.appendChatMessage({ botId, runId, role: 'user', text: direct[0][0], ...user });
    if (answer) await repository.appendChatMessage({ botId, runId, role: 'assistant', text: 'OK', metadata: { beat: 'direct' }, ...answer });
    return row;
  };
  const check = ({ id }) => post({ action: 'check_commitment', messageId: id });
  return { api, repository, governor, sqliteStore, profile, check, style, enable, chat, botId, restart, advance: delta => { ms += delta; } };
}

test('explicit opt-in is scoped to new owner sends only and revoked on downgrade, reset or pause', async t => {
  const f = await fixture(t);
  const old = await f.chat();
  assert.equal((await f.profile()).commitments, false);
  for (const style of ['off', 'reserved', 'balanced']) {
    await f.style(style);
    await assert.rejects(f.enable(), { status: 403 });
  }
  await f.style('assertive');
  const readChat = f.repository.listChatMessages.bind(f.repository);
  f.repository.listChatMessages = () => assert.fail('Read without consent');
  assert.deepEqual(await f.check(old), {});
  f.repository.listChatMessages = readChat;
  f.advance(1000);
  await f.enable();
  assert.deepEqual(await f.check(old), {});
  const row = await f.chat();
  const offer = await f.check(row);
  assert.deepEqual(Object.keys(offer).sort(), ['expiresAt', 'stamp', 'version', 'zone']);
  assert.equal(offer.zone, zone);
  assert.equal(offer.expiresAt, Date.parse(row.createdAt) + 15 * 60_000);
  assert.equal((await f.profile()).alerts, false);
  assert.deepEqual(await f.repository.listMissions(), []);
  assert.deepEqual(await f.repository.listDeliveries(), []);
  assert.deepEqual(f.governor.attentionState.pingLog, []);
  await f.style('prepare');
  assert.ok((await f.check(row)).stamp);
  await f.repository.saveSettings({ globalPaused: true });
  assert.deepEqual(await f.check(row), {});
  await f.repository.saveSettings({ globalPaused: false });
  f.advance(15 * 60_000);
  assert.deepEqual(await f.check(row), {});
  await f.style('balanced');
  await f.style('assertive');
  assert.equal((await f.profile()).commitments, false);
  await f.enable();
  assert.equal((await f.profile()).commitments, true);
  f.api.reset();
  assert.equal((await f.profile()).commitments, false);
  assert.equal(f.sqliteStore.db.prepare('SELECT COUNT(*) AS n FROM dots_commitment_opt_in_v1').get().n, 0);
});

test('one protected side, an incomplete reply, a correction and a racing opt-out veto the check', async t => {
  const f = await fixture(t);
  await f.style('prepare');
  await f.enable();
  for (const bad of [
    { metadata: { source: 'telegram' } }, { metadata: { localOnly: true } }, { metadata: { source: 'deepdive' } },
    { metadata: { replyTo: { role: 'user' } } }, { metadata: { tainted: true } }, { metadata: { source: 'selection' } },
    { attachments: [{}] }, { text: 'Не запоминай' }, { dryRun: true }, { callId: 'call' }, { metadata: { beat: 'ack' } },
  ]) {
    assert.deepEqual(await f.check(await f.chat(bad)), {});
    assert.deepEqual(await f.check(await f.chat({}, { ...bad, metadata: { beat: 'direct', ...bad.metadata } })), {});
  }
  assert.deepEqual(await f.check(await f.chat({}, null)), {});
  assert.deepEqual(await f.check(await f.chat({}, { metadata: {} })), {});
  assert.deepEqual(await f.check(await f.chat({}, { metadata: { beat: 'progress' } })), {});
  const interrupted = await f.chat({}, { metadata: { beat: 'ack' } });
  assert.deepEqual(await f.check(interrupted), {});
  await f.repository.appendChatMessage({ botId: f.botId, runId: interrupted.runId, role: 'assistant', text: 'OK', metadata: { beat: 'deep' } });
  assert.ok((await f.check(interrupted)).stamp);
  const suppressed = await f.chat();
  f.sqliteStore.suppressHistory(f.botId, suppressed.runId);
  assert.deepEqual(await f.check(suppressed), {});
  const previous = await f.chat();
  await f.chat({ text: 'Отменили' });
  assert.deepEqual(await f.check(previous), {});
  const row = await f.chat();
  const original = f.repository.listChatMessages.bind(f.repository);
  f.repository.listChatMessages = async (...args) => { await f.enable(false); return original(...args); };
  assert.deepEqual(await f.check(row), {});
});

test('restart preserves the opt-in boundary and local-only bots cannot enable it', async t => {
  const f = await fixture(t);
  await f.style('prepare');
  const simultaneous = await f.chat();
  await f.enable();
  const later = await f.chat();
  f.restart();
  assert.equal((await f.profile()).commitments, true);
  assert.ok((await f.check(later)).stamp);
  await f.enable(false);
  await f.enable();
  f.restart();
  assert.deepEqual(await f.check(later), {}, 'opt-in in the same millisecond is ambiguous');
  assert.deepEqual(await f.check(simultaneous), {});
  await f.enable(false);
  await f.repository.patchBot(f.botId, bot => ({ ...bot, locality: 'LocalBound' }));
  assert.equal((await f.profile()).commitmentsAvailable, false);
  assert.equal((await f.profile()).commitmentNeedsStyle, false);
  await assert.rejects(f.enable(), { status: 403 });
});

test('quiet hours cap the lifetime and an exhausted attention budget prevents offers', async t => {
  const f = await fixture(t);
  await f.style('assertive');
  await f.enable();
  const row = await f.chat();
  await f.repository.saveSettings({ quietHoursEnabled: true, quietHoursStart: '05:16', quietHoursEnd: '06:00' });
  assert.equal((await f.check(row)).expiresAt, monday + 60_000);
  f.advance(60_000);
  assert.deepEqual(await f.check(row), {});
  await f.repository.saveSettings({ quietHoursEnabled: false });
  assert.ok((await f.check(row)).stamp);
  f.governor.attentionState.recordPing(f.botId, { level: 'I3' });
  assert.deepEqual(await f.check(row), {}, 'hourly cap');
  f.advance(3_601_000);
  const next = await f.chat();
  assert.ok((await f.check(next)).stamp);
  for (let n = 0; n < 3; n++) f.governor.attentionState.recordPing(f.botId, { level: 'I3' });
  f.advance(3_601_000);
  assert.deepEqual(await f.check(await f.chat()), {}, 'daily cap');
});

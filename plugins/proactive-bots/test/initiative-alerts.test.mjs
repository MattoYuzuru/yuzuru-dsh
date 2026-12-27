import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { InitiativeGovernor, FleetAttentionState } from '../core/governor/initiative-governor.js';
import { createInitiative } from '../core/autonomy/initiative.js';

const HOUR = 3_600_000;
const MIN = 60_000;
const botId = 'private-dot';
const other = 'second-dot';

async function fixture(t) {
  let ms = Date.parse('2026-03-07T10:00:00Z');
  const clock = () => new Date(ms);
  const iso = (delta = 0) => new Date(ms + delta).toISOString();
  const dir = mkdtempSync(join(tmpdir(), 'dots-alert-'));
  const repository = new MemoryProactiveRepository({ clock });
  const killSwitch = new KillSwitch({ clock });
  const services = { repository, killSwitch, clock, botRunner: { executeTick() { assert.fail('model called'); } } };
  let api;
  const restart = async (keepGovernor = false) => {
    api?.dispose();
    services.sqliteStore?.close();
    services.sqliteStore = new SqliteDendremStore({ dbPath: join(dir, 'local.sqlite') });
    if (!keepGovernor) {
      const attentionState = new FleetAttentionState({ clock, settings: await repository.getSettings() });
      services.governor = new InitiativeGovernor({ attentionState, clock, killSwitch });
    }
    api = createInitiative(services);
    await api.start();
  };
  t.after(() => { api?.dispose(); services.sqliteStore?.close(); rmSync(dir, { recursive: true, force: true }); });
  const changeBot = (patch, id = botId) => repository.patchBot(id, bot => ({
    ...bot, initiative: { ...bot.initiative, ...patch },
  }));
  for (const id of [botId, other]) await repository.saveBot({ id, name: id, status: 'active' });
  await restart();
  const put = (id = 'private-task', patch = {}) => {
    const m = {
      id, botId, title: 'Private work', objective: 'Private objective', successCriteria: ['Private step'],
      steps: [{ status: 'pending', title: 'Private step' }], status: 'active', revision: 1,
      createdAt: iso(-HOUR), updatedAt: iso(), nextCheckAt: iso(HOUR), deadlineAt: iso(5 * HOUR),
      assignment: { version: 1, activatedAt: iso(-HOUR), cadenceMinutes: 60 },
      ...patch,
    };
    repository.missions.set(id, m);
    return m;
  };
  const get = (params = {}) => api.handle({ method: 'GET', query: new URLSearchParams(params) });
  const post = (body, signal) => api.handle({ method: 'POST', body: { botId, ...body }, signal });
  const profile = async (id = botId) => (await get({ botId: id })).profiles[0];
  const set = async (change, id = botId) => post({ botId: id, version: (await profile(id)).version, ...change });
  const enable = async (id = botId, style = 'balanced') => {
    await set({ action: 'set_style', style }, id);
    await set({ action: 'set_alerts', enabled: true }, id);
  };
  const peek = async receipt => (await get({ view: 'alerts', ...(receipt && { receipt }) })).alert ?? null;
  const claim = async (item, signal) => (await post({ action: 'claim_alert', ...item }, signal)).alert;
  return { services, repository, killSwitch, clock, iso, restart, changeBot, put, get, post, profile, set, enable, peek, claim,
    at: value => { ms = Date.parse(value); }, advance: value => { ms += value; },
    get api() { return api; }, get atc() { return services.governor.attentionState; } };
}

test('none of five styles implicitly enables warnings; preview is read-only and claims are single-use', async t => {
  const f = await fixture(t);
  const task = f.put();
  const before = structuredClone(task);
  const botBefore = await f.repository.getBot(botId);
  await assert.rejects(f.set({ action: 'set_alerts', enabled: true }), { status: 403 });
  for (const style of ['reserved', 'balanced', 'assertive', 'prepare', 'off']) {
    await f.set({ action: 'set_style', style });
    assert.equal((await f.profile()).alerts, false);
    assert.deepEqual(await f.get({ view: 'alerts' }), { enabled: false });
  }
  await f.enable();
  await assert.rejects(f.set({ action: 'set_alerts', enabled: 'true' }), { status: 400 });
  const offer = await f.peek();
  assert.equal(offer.reason, 'deadline');
  assert.equal(offer.receipt, undefined);
  assert.deepEqual(await f.peek(), offer);
  assert.equal(f.atc.pingLog.length, 0);
  await assert.rejects(f.claim({ ...offer, botId: other }), { status: 409 });
  await assert.rejects(f.claim({ ...offer, key: 'spoofed' }), { status: 409 });
  await assert.rejects(f.claim({ ...offer, missionId: 'other' }), { status: 409 });
  const claims = await Promise.allSettled([f.claim(offer), f.claim(offer)]);
  assert.equal(claims.filter(c => c.status === 'fulfilled').length, 1);
  assert.equal(claims.find(c => c.status === 'rejected').reason.status, 409);
  const delivered = claims.find(c => c.value).value;
  assert.equal(f.atc.getBotPingsToday(botId), 1);
  assert.equal(f.atc.getGlobalPointsUsed24h(), 1);
  assert.equal(await f.peek(), null);
  assert.deepEqual(await f.peek(delivered.receipt), delivered);
  assert.doesNotMatch(JSON.stringify(delivered), /Private work|Private objective|Private step/i);
  const rows = f.services.sqliteStore.db.prepare('SELECT * FROM dots_initiative_receipts_v1').all();
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /private|second-dot/i);
  assert.deepEqual(task, before);
  assert.deepEqual(await f.repository.getBot(botId), botBefore);
  assert.deepEqual(await f.repository.listChatMessages(botId), []);
  assert.deepEqual(await f.repository.listDeliveries(), []);
  f.advance(15 * MIN);
  assert.equal(await f.peek(delivered.receipt), null);
  f.advance(48 * HOUR);
  assert.equal(await f.peek(), null);
  await f.set({ action: 'set_style', style: 'off' });
  await f.set({ action: 'set_style', style: 'assertive' });
  assert.equal((await f.profile()).alerts, false);
});

test('snooze survives process restart, bounds the next alert and never changes the job schedule', async t => {
  const f = await fixture(t);
  const task = f.put();
  const next = task.nextCheckAt;
  await f.enable();
  const delivered = await f.claim(await f.peek());
  assert.equal(delivered.canSnooze, true);
  await assert.rejects(f.post({ action: 'snooze_alert', ...delivered, receipt: 'fake' }), { status: 409 });
  await f.post({ action: 'snooze_alert', ...delivered });
  await assert.rejects(f.post({ action: 'snooze_alert', ...delivered }), { status: 409 });
  assert.equal(await f.peek(delivered.receipt), null);
  f.advance(2 * HOUR - 1);
  await f.restart();
  assert.equal(f.atc.getGlobalPointsUsed24h(), 1);
  await f.restart(true);
  assert.equal(f.atc.getGlobalPointsUsed24h(), 1);
  assert.equal(await f.peek(), null);
  f.advance(1);
  const second = await f.claim(await f.peek());
  assert.notEqual(second.receipt, delivered.receipt);
  assert.equal(f.atc.getBotPingsToday(botId), 2);
  assert.equal(task.nextCheckAt, next);
  f.advance(2 * HOUR);
  await f.restart();
  assert.equal(await f.peek(), null);
  f.put('new');
  assert.equal(await f.peek(), null);
  await f.enable(other);
  f.put('other-task', { botId: other });
  assert.equal((await f.peek()).botId, other);
});

test('ATC respects downgrades, verification, kill switches, opt-out and quiet hours between preview and claim', async t => {
  const f = await fixture(t);
  const task = f.put();
  await f.enable();
  const candidate = await f.peek();
  const denied = async () => {
    assert.equal(await f.peek(), null);
    await assert.rejects(f.claim(candidate), { status: 409 });
    assert.equal(f.atc.getGlobalPointsUsed24h(), 0);
  };
  f.killSwitch.globalPaused = true;
  await denied();
  f.killSwitch.globalPaused = false;
  f.killSwitch.pausedBots.add(botId);
  await denied();
  f.killSwitch.pausedBots.clear();
  f.atc.globalPaused = true;
  await denied();
  f.atc.globalPaused = false;
  await f.repository.saveSettings({ globalPaused: true });
  await denied();
  await f.repository.saveSettings({ globalPaused: false, dotsEnabled: false });
  await denied();
  await f.repository.saveSettings({ dotsEnabled: true, quietHoursStart: '09:59', quietHoursEnd: '10:01' });
  await denied();
  await f.repository.saveSettings({ quietHoursEnabled: false });
  await f.changeBot({ quietHours: { timezone: 'Asia/Kolkata', startLocal: '15:30', endLocal: '16:00' } });
  await denied();
  await f.changeBot({ quietHours: { enabled: false }, attentionBudget: { maxActivePingsPerDay: 0 } });
  await denied();
  await f.changeBot({ attentionBudget: {}, thresholds: { urgentMinScore: 0.1, urgentMinUrgency: 0 } });
  await denied();
  await f.changeBot({ thresholds: {}, enabled: false });
  await denied();
  await f.changeBot({ enabled: true });
  for (const text of ['не запоминай это', 'off the record', 'without using my memory']) {
    task.assignment.guidance = text;
    await denied();
  }
  task.assignment.guidance = '';
  task.assignment.inFlight = { runId: 'running' };
  await denied();
  task.assignment.inFlight = null;
  await f.repository.patchBot(botId, b => ({ ...b, channels: { ...b.channels, desktopUi: false } }));
  await denied();
  await f.repository.patchBot(botId, b => ({ ...b, channels: { ...b.channels, desktopUi: true } }));
  assert.ok(await f.peek());
  await f.set({ action: 'set_alerts', enabled: false });
  await denied();
});

test('no repeat on passive refresh, hide or restore; explicit reset forgets only local assignment receipts', async t => {
  const f = await fixture(t);
  const task = f.put(undefined, { status: 'stalled', deadlineAt: null });
  await f.enable();
  const first = await f.claim(await f.peek());
  await f.post({ action: 'hide', ...first });
  assert.equal((await f.get({ view: 'today' })).items.length, 0);
  await f.set({ action: 'restore' });
  assert.equal((await f.get({ view: 'today' })).items.length, 1);
  task.revision++;
  task.assignment.latestNote = 'Another note';
  for (let day = 0; day < 21; day++) {
    f.advance(24 * HOUR);
    if (day % 3 === 0) await f.restart();
    assert.equal(await f.peek(), null);
  }
  task.status = 'waiting_external';
  task.steps[0].status = 'done';
  task.revision++;
  await f.claim(await f.peek());
  f.atc.recordPing('unrelated');
  f.atc.recordDeliveryState('unrelated', 'key', 'value', 'topic');
  f.api.reset();
  assert.deepEqual(f.atc.pingLog.map(p => p.botId), ['unrelated']);
  assert.deepEqual([...f.atc.dedupeCache.keys()], ['unrelated:key']);
  assert.equal((await f.profile()).style, 'off');
  assert.equal((await f.profile()).alerts, false);
  await f.restart();
  assert.equal(f.atc.pingLog.length, 0);
  assert.deepEqual(f.services.sqliteStore.db.prepare('SELECT * FROM dots_initiative_receipts_v1').all(), []);
});

test('passive hide and active dismissal cover both sides of a protected overlap without disclosing its existence', async t => {
  const f = await fixture(t);
  const a = f.put('visible');
  f.put('protected', { objective: 'do not remember this' });
  await f.enable(botId, 'assertive');
  const passive = async () => (await f.get({ view: 'today' })).items.find(c => c.missionId === a.id);
  const passiveHint = await passive();
  assert.equal(passiveHint.reason, 'overlap');
  assert.equal((await f.peek()).reason, 'deadline');
  await f.set({ action: 'hide', key: passiveHint.key });
  assert.equal(await f.peek(), null);
  await f.set({ action: 'restore' });
  const first = await f.claim(await f.peek());
  assert.equal(first.reason, 'deadline');
  await assert.rejects(f.post({ action: 'hide_alert', ...first, receipt: 'forged' }), { status: 409 });
  await f.post({ action: 'hide_alert', ...first });
  assert.equal(await passive(), undefined);
  assert.equal(await f.peek(first.receipt), null);
  assert.equal(f.atc.dismissedTopics.size, 1);
  a.status = 'stalled';
  a.revision++;
  f.advance(2 * HOUR);
  await f.restart();
  assert.equal((await passive()).reason, 'blocked');
  assert.equal(await f.peek(), null);
});

test('same-day and overnight quiet hours, fall-back hour, and expiry are checked against real instants', async t => {
  const f = await fixture(t);
  f.at('2026-11-01T05:29:30Z');
  await f.enable();
  await f.repository.saveSettings({ defaultTimezone: 'America/New_York', quietHoursStart: '01:30', quietHoursEnd: '01:55' });
  await f.changeBot({ quietHours: { timezone: 'Asia/Kathmandu', startLocal: '23:45', endLocal: '00:15' } });
  f.put('a');
  const first = await f.claim(await f.peek());
  assert.equal(first.expiresAt, Date.parse('2026-11-01T05:30:00Z'));
  f.advance(30_000);
  assert.equal(await f.peek(first.receipt), null);
  f.put('b');
  f.at('2026-11-01T06:29:59Z');
  assert.ok(await f.peek(), 'repeated local 01:29 is outside quiet hours');
  f.advance(1000);
  assert.equal(await f.peek(), null, 'repeated 01:30 is quiet again');
  f.at('2026-11-01T06:55:00Z');
  assert.ok(await f.peek());
  f.at('2026-11-01T17:59:59Z');
  f.put('c', { deadlineAt: f.iso(31 * MIN), nextCheckAt: f.iso(MIN) });
  const candidate = await f.peek();
  assert.equal(candidate.canSnooze, false);
  f.advance(1000);
  assert.equal(await f.peek(), null, '23:45 in Kathmandu');
  f.advance(30 * MIN);
  const near = await f.claim(await f.peek());
  assert.equal(near.canSnooze, false);
  assert.equal(near.expiresAt, Date.parse('2026-11-01T18:30:59Z'));
  await assert.rejects(f.post({ action: 'snooze_alert', ...near }), { status: 409 });
  f.advance(MIN);
  assert.equal(await f.peek(near.receipt), null);
});

test('preview never reserves ATC. Existing pings and daily spend survive restoration in order', async t => {
  const f = await fixture(t);
  await f.repository.saveSettings({ quietHoursEnabled: false });
  await f.changeBot({ quietHours: { enabled: false } });
  await f.enable();
  f.at('2026-04-04T23:40:00Z');
  f.put('one');
  const candidate = await f.peek();
  f.atc.recordPing(other);
  await assert.rejects(f.claim(candidate), { status: 409 });
  assert.equal(f.atc.pingLog.length, 1);
  f.advance(11 * MIN);
  f.atc.recordPing(botId);
  assert.equal(await f.peek(), null);
  await f.restart();
  const first = await f.claim(await f.peek());
  f.advance(12 * MIN);
  f.atc.recordSpend(botId, 0.1);
  f.atc.recordPing(other);
  const state = f.atc;
  state.pingLog = state.pingLog.filter(p => p.receipt !== first.receipt);
  state.recentTopics.clear();
  await f.restart(true);
  assert.deepEqual(state.pingLog.map(p => p.botId), [botId, other]);
  assert.equal(state.globalSpendUsd, 0.1);
  assert.equal(state.getBotSpendUsd(botId), 0.1);
  assert.equal(state.recentTopics.size, 1);
});

test('kill, disable, pause, complete, dispose, reset or abort while scanning block a racing delivery', async t => {
  for (const action of ['kill', 'disable', 'pause', 'complete', 'dispose', 'reset', 'abort']) {
    await t.test(action, async t => {
      const f = await fixture(t);
      const m = f.put();
      await f.enable();
      const offered = await f.peek();
      const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
      const original = f.repository.listMissions.bind(f.repository);
      f.repository.listMissions = async (...args) => {
        const rows = await original(...args);
        entered.resolve();
        await proceed.promise;
        return rows;
      };
      const ac = new AbortController();
      const pending = f.claim(offered, ac.signal);
      await entered.promise;
      if (action === 'kill') f.killSwitch.globalPaused = true;
      if (action === 'disable') await f.set({ action: 'set_alerts', enabled: false });
      if (action === 'pause') await f.changeBot({ enabled: false });
      if (action === 'complete') { m.revision++; m.status = 'completed'; }
      if (action === 'dispose') f.api.dispose();
      if (action === 'reset') f.api.reset();
      if (action === 'abort') ac.abort();
      proceed.resolve();
      await assert.rejects(pending, action === 'abort' ? { name: 'AbortError' }
        : { status: ['dispose', 'reset'].includes(action) ? 503 : 409 });
      assert.equal(f.atc.pingLog.length, 0);
      assert.equal(f.services.sqliteStore.db.prepare('SELECT count(*) AS n FROM dots_initiative_receipts_v1').get().n, 0);
    });
  }
});

test('180 days of competing tasks: rolling limits include restarts, storage stays bounded and paused hours never consume a point', async t => {
  const f = await fixture(t);
  await f.enable();
  await f.enable(other);
  const receipts = [];
  for (let day = 0; day < 180; day++) {
    // At 10:00, 12:00, 14:00, 16:00 and 18:00. The same wall time next
    // day is still inside the closed rolling window of the existing ATC.
    for (let n = 0; n < 5; n++) {
      const id = 'task-' + day + '-' + n;
      f.repository.missions.clear();
      f.put(id, { botId: n < 2 ? botId : other });
      if (n === 1 && day % 5 === 0) await f.restart();
      if (n === 3 && day % 4 === 0) await f.restart(true);
      const preview = await f.peek();
      if (preview) {
        const notification = await f.claim(preview);
        const at = +f.clock();
        const previous = receipts.filter(row => row.at >= at - 24 * HOUR);
        assert.ok(previous.length < 3);
        assert.ok(previous.filter(r => r.botId === notification.botId).length < 2);
        assert.ok(receipts.length === 0 || (at - receipts.at(-1).at > HOUR));
        assert.equal(await f.peek(), null);
        receipts.push({ at, botId: notification.botId });
      }
      f.advance(2 * HOUR);
    }
    f.advance(4 * HOUR);
    f.put('night-' + day);
    assert.equal(await f.peek(), null);
    f.advance(10 * HOUR);
  }
  assert.ok(receipts.length > 360);
  const counts = f.services.sqliteStore.db.prepare('SELECT count(*) AS n FROM dots_initiative_receipts_v1 GROUP BY bot_key').all();
  assert.equal(counts.length, 2);
  assert.ok(counts.every(row => row.n <= 128));
  assert.ok(counts.some(row => row.n === 128));
  t.diagnostic(JSON.stringify({ days: 180, notifications: receipts.length, rows: counts.map(c => c.n) }));
});

test('one fleet read per preview, no scan when disabled or cooling down, and no alert just for a prepared plan', async t => {
  const f = await fixture(t);
  let lists = 0, soulReads = 0;
  const list = f.repository.listMissions.bind(f.repository);
  f.repository.listMissions = async (...args) => { lists++; return list(...args); };
  f.repository.getSoul = async () => { soulReads++; return null; };
  f.put('future', { deadlineAt: f.iso(6 * HOUR + 1) });
  f.put('plan', { botId: other, deadlineAt: null, steps: [{ status: 'pending' }, { status: 'pending' }] });
  assert.equal(await f.peek(), null);
  assert.equal(lists, 0);
  await f.enable(botId, 'assertive');
  await f.enable(other, 'prepare');
  const before = soulReads;
  assert.equal(await f.peek(), null);
  assert.equal(lists, 1);
  f.advance(1);
  const due = await f.peek();
  assert.equal(due.missionId, 'future');
  assert.equal(lists, 2);
  assert.equal(soulReads, before);
  await f.claim(due);
  assert.equal(lists, 3);
  assert.equal(await f.peek(), null);
  assert.equal(lists, 3);
});

test('disabling and re-enabling does not revive a snoozed retry or re-open a receipt', async t => {
  const f = await fixture(t);
  f.put();
  await f.enable();
  const first = await f.claim(await f.peek());
  await f.post({ action: 'snooze_alert', ...first });
  await f.set({ action: 'set_alerts', enabled: false });
  await f.set({ action: 'set_alerts', enabled: true });
  assert.equal(await f.peek(first.receipt), null);
  await f.restart();
  f.advance(2 * HOUR);
  assert.equal(await f.peek(), null);
});

test('cadence warning uses the last feasible start to decide if two hours is safe', async t => {
  const f = await fixture(t);
  const twoHours = 2 * HOUR;
  const task = f.put('trip', {
    assignment: { version: 1, activatedAt: f.iso(-HOUR), cadenceMinutes: 120 },
    steps: Array.from({ length: 3 }, (_, n) => ({ status: 'pending', title: 'step ' + n })),
    nextCheckAt: f.iso(3 * HOUR), deadlineAt: f.iso(6 * HOUR + MIN),
  });
  await f.enable();
  const offer = await f.peek();
  assert.equal(offer.reason, 'cadence');
  assert.equal(offer.canSnooze, true);
  const alert = await f.claim(offer);
  f.advance(MIN);
  assert.equal(Date.parse(task.deadlineAt) - +f.clock(), twoHours * 3);
  assert.equal((await f.peek(alert.receipt)).canSnooze, false);
  await assert.rejects(f.post({ action: 'snooze_alert', ...alert }), { status: 409 });
  assert.equal((await f.peek(alert.receipt)).receipt, alert.receipt);
});

test('preview trip cannot be snoozed through the last possible start', async t => {
  const f = await fixture(t);
  f.put('trip', {
    assignment: { version: 1, activatedAt: f.iso(-HOUR), cadenceMinutes: 120 },
    steps: Array.from({ length: 3 }, (_, n) => ({ status: 'pending', title: 'step ' + n })),
    deadlineAt: f.iso(4.5 * HOUR),
  });
  await f.enable();
  const alert = await f.claim(await f.peek());
  assert.equal(alert.reason, 'cadence');
  assert.equal(alert.canSnooze, false);
  await assert.rejects(f.post({ action: 'snooze_alert', ...alert }), { status: 409 });
});

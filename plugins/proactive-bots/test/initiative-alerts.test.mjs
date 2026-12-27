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

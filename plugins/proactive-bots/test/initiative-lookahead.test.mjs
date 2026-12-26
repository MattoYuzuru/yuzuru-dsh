import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { InitiativeGovernor } from '../core/governor/initiative-governor.js';
import { assignmentLookahead, prepareAssignment } from '../core/governor/assignment-lookahead.js';
import { createInitiative } from '../core/autonomy/initiative.js';

const now = new Date('2026-03-08T06:00:00Z');
const clock = () => new Date(+now);
const after = hours => new Date(+now + hours * 3_600_000).toISOString();
const botId = 'local_alpha';
function mission(patch = {}) {
  return {
    id: 'm1', revision: 1, createdAt: after(-1), updatedAt: after(-1), botId, title: 'Private project', objective: 'Private objective',
    status: 'active', nextCheckAt: after(1), deadlineAt: after(24),
    assignment: { version: 1, activatedAt: after(-1), cadenceMinutes: 60, ...patch.assignment },
    steps: [{ status: 'pending', title: 'Private step' }],
    ...Object.fromEntries(Object.entries(patch).filter(([k]) => k !== 'assignment')),
  };
}
const look = (style, ...missions) => assignmentLookahead(missions, { botId, style, now });
const pending = n => Array.from({ length: n }, () => ({ status: 'pending' }));

test('five levels, exact deadlines, local plan and isolation across bots', () => {
  const fixtures = [24, 24.001, 72, 72.001, 168, 168.001].map((h, i) => mission({ deadlineAt: after(h), id: 'm' + i }));
  for (const [style, expected] of [['off', 0], ['reserved', 1], ['balanced', 3], ['assertive', 5], ['prepare', 5]]) {
    assert.equal(look(style, ...fixtures).length, expected);
  }
  const twin = mission({ id: 'second', deadlineAt: '2026-03-09T08:00:00+02:00' });
  assert.equal(look('balanced', twin, fixtures[0])[0].reason, 'deadline');
  assert.equal(look('assertive', twin, fixtures[0])[0].concurrent, 2);
  assert.equal(look('assertive', twin, mission({ botId: 'other' }))[0].reason, 'deadline');
  const open = mission({ steps: pending(3), deadlineAt: null });
  assert.deepEqual(look('assertive', open), []);
  assert.equal(look('prepare', open)[0].reason, 'plan');
  assert.equal(prepareAssignment(open).plan[0].beforeAt, null);
  const review = mission({ steps: [{ status: 'done', artifactRefs: ['private'] }], status: 'waiting_external' });
  assert.equal(look('reserved', review)[0].reason, 'review');
  assert.deepEqual(prepareAssignment(review), { plan: [], review: [{ index: 0, references: 1 }] });
});

test('suppresses missing, stale, malformed, inactive and unaccepted work', () => {
  const excluded = [
    null, {}, { ...mission(), assignment: null }, mission({ assignment: { version: 2 } }),
    mission({ assignment: { activatedAt: null } }), mission({ assignment: { pauseUntil: after(1) } }),
    mission({ assignment: { cadenceMinutes: -1 } }), mission({ steps: [null] }), mission({ steps: [] }),
    mission({ deadlineAt: after(0) }), mission({ deadlineAt: '2026-01-01' }), mission({ deadlineAt: 'bad' }),
    mission({ steps: [{ status: 'done' }] }), mission({ botId: 'other' }),
    ...['completed', 'draft', 'cancelled', 'failed', 'paused', 'unknown'].map(status => mission({ status })),
  ];
  assert.deepEqual(look('prepare', ...excluded), []);
  assert.deepEqual(look('__proto__', mission()), []);
  for (const [status, reason] of [['waiting_approval', 'approval'], ['waiting_local_bridge', 'bridge'], ['stalled', 'blocked']]) {
    assert.equal(look('reserved', mission({ status, deadlineAt: null }))[0].reason, reason);
  }
});

test('automatic schedule lower bound matches independent step replay; in-flight work consumes one slot', () => {
  let n = 0;
  for (const cadenceMinutes of [15, 60, 1440, 43200]) {
    for (const minutes of [-30, 0, 150]) {
      for (const steps of [1, 2, 5, 20]) {
        for (const inFlight of [null, { runId: 'running' }]) {
          let last = +now;
          if (!inFlight && minutes > 0) last += minutes * 60_000;
          for (let i = 1; i < steps; i++) last += cadenceMinutes * 60_000;
          for (const delta of [-1, 0, 1, 60_000, cadenceMinutes * 60_000]) {
            if (last + delta <= +now) continue;
            const candidate = mission({ steps: pending(steps), assignment: { cadenceMinutes, inFlight },
              nextCheckAt: inFlight ? null : after(minutes / 60), deadlineAt: new Date(last + delta).toISOString() });
            const [card] = look('balanced', candidate);
            assert.equal(card?.reason === 'cadence', delta <= 0);
            assert.equal(card?.reason === 'tight', delta > 0 && delta < cadenceMinutes * 60_000 && steps > 1);
            if (card?.earliestLastStepAt) assert.equal(Date.parse(card.earliestLastStepAt), last);
            const { plan } = prepareAssignment(candidate);
            assert.equal(Date.parse(plan.at(-1).beforeAt), last + delta);
            for (let i = 1; i < steps; i++) {
              assert.equal(Date.parse(plan[i].beforeAt) - Date.parse(plan[i - 1].beforeAt), cadenceMinutes * 60_000);
            }
            n++;
          }
        }
      }
    }
  }
  assert.equal(n, 440);
});

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dots-initiative-'));
  const repository = new MemoryProactiveRepository({ clock });
  const killSwitch = new KillSwitch({ clock });
  const governor = new InitiativeGovernor({ killSwitch, clock });
  const eventBus = new ProactiveEventBus();
  const open = () => new SqliteDendremStore({ dbPath: join(dir, 'test.sqlite') });
  const services = { repository, killSwitch, governor, eventBus, sqliteStore: open() };
  let api = createInitiative(services);
  t.after(() => { api.dispose(); services.sqliteStore.close(); rmSync(dir, { recursive: true, force: true }); });
  const restart = () => {
    api.dispose();
    services.sqliteStore.close();
    services.sqliteStore = open();
    api = createInitiative(services);
    api.start();
  };
  for (const id of [botId, 'second']) {
    await repository.saveBot({ id, name: id, status: 'active' });
    await repository.saveSoul({ botId: id, identity: 'Private soul', proactivityStyle: 'assertive' });
  }
  // Existing validated storage plus the assignment extension supplied by the
  // separate assignment feature. Avoid depending on the order of integration.
  const store = m => repository.missions.set(m.id, m);
  store(mission());
  api.start();
  const get = (extra = 'view=today') => api.handle({ method: 'GET', query: new URLSearchParams(extra) });
  const post = (body, signal) => api.handle({ method: 'POST', body: { botId, ...body }, signal });
  const version = async () => (await get('botId=' + botId)).profiles[0].version;
  const change = async style => post({ action: 'set_style', style, version: await version() });
  return { get api() { return api; }, services, post, get, store, change, restart, version };
}

test('owner opt-in, permission separation and no model, delivery, notification or assignment writes', async t => {
  const { get, services, change } = await fixture(t);
  const { repository, governor, eventBus } = services;
  const bot = await repository.getBot(botId);
  const original = await repository.getMission('m1');
  const baseline = () => governor.evaluateDecision(bot, null, {
    actionNeeded: true, urgency: 0.8, importance: 0.85, novelty: 0.95, confidence: 0.95,
  });
  const before = baseline();
  assert.equal((await get('botId=' + botId)).profiles[0].suggested, 'assertive');
  assert.deepEqual((await get()).items, []);
  for (const style of ['reserved', 'balanced', 'assertive', 'prepare']) {
    await change(style);
    const data = await get();
    assert.equal(data.items.length, 1);
    assert.equal(Boolean(data.items[0].draft), style === 'prepare');
    assert.doesNotMatch(JSON.stringify(data), /private/i);
    assert.deepEqual((await get('view=today&botId=second')).items, []);
    assert.deepEqual(baseline(), before);
  }
  assert.deepEqual(await repository.getBot(botId), bot);
  assert.deepEqual(await repository.getMission('m1'), original);
  assert.equal((await repository.listSoulVersions(botId)).length, 1);
  assert.deepEqual(await repository.listDeliveries(), []);
  assert.equal(eventBus.currentSeq, 0);
  assert.equal(governor.attentionState.pingLog.length, 0);
  await change('off');
  assert.deepEqual((await get()).items, []);
});

test('state-aware suppression survives restart and ignores routine revisions, reset and restore are durable', async t => {
  const f = await fixture(t);
  await f.change('prepare');
  const { items: [item] } = await f.get();
  const version = await f.version();
  await f.post({ action: 'hide', key: item.key, version });
  await assert.rejects(f.post({ action: 'set_style', style: 'off', version }), { status: 409 });
  f.restart();
  f.store(mission({ revision: 2, assignment: { latestNote: 'Private summary' } }));
  assert.deepEqual((await f.get()).items, []);
  f.store(mission({ revision: 3, steps: pending(2), nextCheckAt: after(23) }));
  assert.equal((await f.get()).items[0].reason, 'cadence');
  await assert.rejects(f.post({ action: 'hide', key: item.key, version: await f.version() }), { status: 409 });
  await f.post({ action: 'restore', version: await f.version() });
  f.store(mission());
  assert.equal((await f.get()).items.length, 1);
  const rows = f.services.sqliteStore.db.prepare('SELECT * FROM dots_initiative_v1').all();
  assert.doesNotMatch(JSON.stringify(rows), /private|local_alpha|m1/i);
  f.api.reset();
  f.restart();
  assert.deepEqual((await f.get()).items, []);
});

test('rechecks pause, prep events, invalidation and aborted writes, including pending reads across reset/disposal', async t => {
  const f = await fixture(t);
  const { repository, killSwitch, eventBus } = f.services;
  let loads = 0;
  const original = repository.getMission.bind(repository);
  repository.getMission = async id => { loads++; return original(id); };
  const publish = async () => {
    eventBus.publish('mission/updated', { mission: mission({ steps: pending(10) }) });
    await new Promise(resolve => setImmediate(resolve));
  };
  await publish();
  assert.equal(loads, 0);
  await f.change('prepare');
  await publish();
  assert.equal(loads, 1);
  assert.equal((await f.get()).items[0].draft.plan.length, 1);
  killSwitch.pausedBots.add(botId);
  await publish();
  assert.equal(loads, 1);
  assert.deepEqual((await f.get()).items, []);
  killSwitch.pausedBots.clear();
  await repository.saveSettings({ globalPaused: true });
  assert.deepEqual((await f.get()).items, []);
  await repository.saveSettings({ globalPaused: false });
  await repository.patchBot(botId, b => ({ ...b, initiative: { ...b.initiative, enabled: false } }));
  assert.deepEqual((await f.get()).items, []);
  const version = await f.version();
  const ac = new AbortController();
  const job = f.post({ action: 'set_style', style: 'reserved', version }, ac.signal);
  ac.abort();
  await assert.rejects(job, { name: 'AbortError' });
  assert.equal(await f.version(), version);
  const stale = f.post({ action: 'restore', version });
  f.api.reset();
  await assert.rejects(stale, { status: 503 });
  const delayed = f.get();
  f.api.dispose();
  await assert.rejects(delayed, { status: 503 });
  await assert.rejects(f.get(), { status: 503 });
  await publish();
  assert.equal(loads, 1);
});

test('rejects malformed or cross-bot mutations and degrades safely without host services', async t => {
  const f = await fixture(t);
  const version = await f.version();
  for (const style of ['toString', '__proto__', 'autonomous', 0, ['assertive'], null]) {
    await assert.rejects(f.post({ action: 'set_style', style, version }), { status: 400 });
  }
  await assert.rejects(f.post({ botId: 'second', action: 'set_style', style: 'prepare', version }), { status: 409 });
  await assert.rejects(f.post({ action: 'run', version }), { status: 400 });
  await assert.rejects(f.post({ botId: 'missing', action: 'restore', version }), { status: 400 });
  const hostless = createInitiative({});
  hostless.start();
  assert.equal((await hostless.handle({ method: 'GET' })).available, false);
  await assert.rejects(hostless.handle({ method: 'POST', body: { botId, action: 'restore' } }), { status: 403 });
  hostless.reset();
  hostless.dispose();
});

test('global cap prioritizes blockers across Dots, pause and desktop preferences suppress events', async t => {
  const f = await fixture(t);
  await f.change('assertive');
  const second = (await f.get('botId=second')).profiles[0];
  await f.post({ action: 'set_style', style: 'reserved', version: second.version, botId: 'second' });
  f.store(mission({ id: 'later', deadlineAt: after(80) }));
  f.store(mission({ id: 'sooner', deadlineAt: after(40) }));
  f.store(mission({ id: 'approval', status: 'waiting_approval', botId: 'second' }));
  assert.deepEqual((await f.get()).items.map(card => card.missionId), ['approval', 'm1', 'sooner']);
  await f.services.repository.patchBot('second', bot => ({ ...bot, channels: { ...bot.channels, desktopUi: false } }));
  assert.deepEqual((await f.get()).items.map(card => card.missionId), ['m1', 'sooner', 'later']);
  f.services.killSwitch.globalPaused = true;
  assert.equal((await f.get()).items.length, 0);
});

test('one writer wins concurrent updates, stale preferences cannot re-enable after reset', async t => {
  const f = await fixture(t);
  const old = await f.version();
  const results = await Promise.allSettled(['prepare', 'off'].map(style => f.post({ action: 'set_style', style, version: old })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  f.api.reset();
  await assert.rejects(f.post({ action: 'set_style', style: 'prepare', version: old }), { status: 409 });
});

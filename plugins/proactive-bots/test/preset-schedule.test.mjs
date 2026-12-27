import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';

// Keep the synthetic host tables across runtime disposal, but never share
// objects across writes. No real DSH profile or model is involved.
function storageDomain() {
  const tables = new Map();
  return { async open() { return {
    table(id) {
      if (!tables.has(id)) tables.set(id, new Map());
      const rows = tables.get(id);
      return {
        get: k => structuredClone(rows.get(k)), keys: () => rows.keys(), entries: () => rows.entries(),
        put: async (k, v) => rows.set(k, structuredClone(v)), delete: async k => rows.delete(k),
      };
    },
    close: async () => {},
  }; } };
}

test('preset schedule updates survive reopening, preserve sibling schedules and never catch up a paused run', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-preset-schedule-'));
  const storage = storageDomain();
  let time = '2026-03-27T06:00:00Z';
  const open = () => createProactiveBotsRuntime({ storageDomain: storage }, {
    dataDir, defaultTimezone: 'Europe/Berlin', skipDefaultPrimeBootstrap: true,
  }, { clock: () => new Date(time), env: {}, forensicJsonlPath: null, fetchImpl: async () => { throw Error('offline'); } });
  let runtime;
  t.after(async () => { await runtime?.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  runtime = await open();
  const post = async (path, body, status = 200) => {
    const req = new Request('https://dots.invalid/api/proactive-bots/' + path, { method: 'POST', body: JSON.stringify(body) });
    const res = await (path === 'templates' ? runtime.http.handleTemplates(req) : runtime.http.handleBots(req));
    assert.equal(res.status, status);
    return res.json();
  };
  const bot = await post('templates', { templateId: 'habit-coach', overrides: {
    name: 'Пробный бот', status: 'active', language: 'ru', schedule: 'weekdays', localTime: '09:00',
    brief: 'Только факты из записей.',
  } }, 201);
  const botId = bot.manifest.id;
  const [day] = bot.triggers;
  assert.equal(day.cron.timezone, 'Europe/Berlin');
  assert.equal(day.cron.exactTime, true);
  let revision = bot.manifest.revision;
  const edit = async (patch, status = 200, expectedRevision = revision) => {
    const res = await post('bots', { action: 'update', botId, patch, expectedRevision }, status);
    if (status === 200) revision = res.manifest.revision;
    return res;
  };
  const [original, secondary] = (await edit({ triggers: [day, {
    name: 'Watch', kind: 'heartbeat', heartbeat: { baseIntervalMs: 900_000 },
    runtimeState: { currentIntervalMs: 7_200_000, consecutiveNoAction: 11 },
    promptTemplate: 'Only use the permitted records.',
  }] })).triggers;
  const change = (patch, ...args) => edit({ triggerPatch: { id: day.id, ...patch } }, ...args);
  await change({ cron: { ...day.cron, expression: 'broken' } }, 400);
  assert.equal((await runtime.repository.getBot(botId)).revision, revision);
  assert.deepEqual(await runtime.repository.getTriggers(botId), [original, secondary]);
  const before = revision;
  const paused = (await change({ enabled: false })).triggers;
  assert.equal(paused[0].enabled, false);
  assert.equal(paused[0].runtimeState.nextFireAt, null);
  assert.deepEqual(paused[1], secondary);
  await change({ enabled: true }, 409, before);
  assert.deepEqual(await runtime.repository.getTriggers(botId), paused);
  time = '2026-03-30T10:00:00Z';
  const resumed = (await change({ enabled: true })).triggers;
  assert.equal(resumed[0].runtimeState.nextFireAt, '2026-03-31T07:00:00.000Z');
  assert.deepEqual(resumed[1], secondary);
  const adjusted = (await edit({ triggerPatch: { id: secondary.id, heartbeat: { baseIntervalMs: 1_800_000 } } })).triggers;
  assert.deepEqual(adjusted[0], resumed[0]);
  const changed = adjusted[1].runtimeState;
  assert.equal(changed.consecutiveNoAction, 0);
  assert.ok(Math.abs(Date.parse(changed.nextFireAt) - Date.parse(time) - 1_800_000) <= 15_000);
  const next = bot.soul.rawMarkdown + '\n\nБез оценок.';
  await edit({ soul: { rawMarkdown: next } });
  await runtime.dispose();
  runtime = await open();
  const result = await runtime.http.handleBots(new Request('https://dots.invalid/api/proactive-bots/bots?botId=' + botId));
  assert.equal(result.status, 200);
  const saved = await result.json();
  assert.equal(saved.manifest.revision, revision);
  assert.equal(saved.soul.rawMarkdown, next);
  assert.equal(saved.soul.version, 2);
  assert.deepEqual(saved.triggers, adjusted);
  assert.deepEqual(saved.recentRuns, []);
});

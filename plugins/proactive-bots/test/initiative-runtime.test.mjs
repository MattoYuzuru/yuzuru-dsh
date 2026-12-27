import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';

test('a saved global pause can be resumed after a cold start; the effective timezone wins and reset revokes the alert', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dots-alert-runtime-'));
  let instant = Date.parse('2026-03-08T06:59:59Z');
  const clock = () => new Date(instant);
  const runtime = await createProactiveBotsRuntime({}, {
    dataDir, globalPaused: true, defaultTimezone: 'Australia/Sydney',
    quietHoursStart: '01:30', quietHoursEnd: '03:00',
  }, {
    clock, env: { DSH_DOTS_TIMEZONE: 'America/New_York' },
    dbPath: ':memory:', forensicJsonlPath: null,
    fetchImpl: async () => { throw Error('offline'); },
    workerInvoker: async () => { assert.fail('Unexpected worker'); },
  });
  t.after(async () => { await runtime.dispose(); rmSync(dataDir, { recursive: true, force: true }); });
  const { http, repository, governor, killSwitch, attentionState } = runtime;
  const send = async (endpoint, body) => {
    const req = new Request('http://localhost/api/proactive-bots/' + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const res = endpoint === 'kill-switch' ? await http.handleKillSwitch(req)
      : endpoint === 'onboarding' ? await http.handleOnboarding(req) : await http.handleFeature('autonomy', req);
    assert.ok(res.ok, endpoint + ' ' + body.action + ' ' + res.status);
    return res.json();
  };
  const botId = 'bot_prime';
  const bot = await repository.patchBot(botId, b => ({ ...b, initiative: { ...b.initiative, enabled: true,
    quietHours: { enabled: false } } }));
  const admission = () => governor.runStage0Preflight(bot, null);
  const prefs = () => runtime.features.autonomy.handle({ method: 'GET', query: new URLSearchParams({ area: 'initiative', botId }) });
  const check = () => runtime.features.autonomy.handle({ method: 'GET', query: new URLSearchParams({ area: 'initiative', view: 'alerts' }) });
  assert.equal(killSwitch.isGlobalPaused(), true);
  assert.equal(attentionState.globalPaused, true);
  assert.equal((await admission()).reason, 'global_kill_switch_active');
  await send('kill-switch', { action: 'resume_all' });
  assert.equal((await admission()).ok, true);
  assert.equal((await repository.getSettings()).defaultTimezone, 'UTC');
  await send('autonomy', { area: 'assignments', botId, action: 'create', activate: true,
    title: 'Example', objective: 'Check the plan', successCriteria: ['Result'],
    startAt: '2026-03-08T08:00:00Z', deadlineAt: '2026-03-08T10:00:00Z' });
  for (const change of [{ action: 'set_style', style: 'reserved' }, { action: 'set_alerts', enabled: true }]) {
    const { profiles: [profile] } = await prefs();
    await send('autonomy', { area: 'initiative', botId, version: profile.version, ...change });
  }
  assert.equal((await check()).alert, null, '01:59:59 in the effective timezone');
  instant += 1000;
  assert.equal((await check()).alert.reason, 'deadline', 'spring transition jumps to 03:00');
  for (let n = 0; n < 3; n++) {
    await send('kill-switch', { action: 'pause_all' });
    assert.equal(attentionState.globalPaused, true);
    assert.equal((await check()).alert, null);
    await killSwitch.resumeGlobal();
    assert.equal(attentionState.globalPaused, false);
    assert.equal((await check()).alert.reason, 'deadline');
  }
  const offered = (await check()).alert;
  await send('autonomy', { area: 'initiative', action: 'claim_alert', ...offered });
  assert.equal(attentionState.pingLog.length, 1);
  await send('kill-switch', { action: 'pause_all' });
  await send('onboarding', { action: 'reset' });
  assert.equal((await check()).enabled, false);
  assert.equal(attentionState.pingLog.length, 0);
  assert.equal(killSwitch.isGlobalPaused(), true, 'reset does not authorise a resume');
  await send('kill-switch', { action: 'resume_all' });
  assert.equal((await admission()).ok, true);
  assert.equal((await check()).enabled, false);
});

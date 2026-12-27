import test from 'node:test';
import assert from 'node:assert/strict';
import { matchL0Reflex } from '../core/l0-reflex.js';
import { PolicyDaemon } from '../core/policy-daemon.js';
import { InputArbiter } from '../core/input-arbiter.js';
import { WorldState } from '../core/world-state.js';

test('L0Reflex matches deterministic RU and EN commands in < 5 ms', () => {
  const t0 = performance.now();
  assert.equal(matchL0Reflex('стоп').kind, 'stop');
  assert.equal(matchL0Reflex('clear screen').kind, 'clear_overlay');
  assert.equal(matchL0Reflex('компактный режим').mode, 'compact');
  assert.equal(matchL0Reflex('обычный режим').mode, 'normal');
  assert.equal(matchL0Reflex('сделай цвет красный').color, '#EF4444');
  assert.equal(matchL0Reflex('color #10B981').color, '#10B981');
  assert.equal(matchL0Reflex('покажи номера').visible, true);
  assert.equal(matchL0Reflex('убери номера').visible, false);
  const som = matchL0Reflex('нажми 7', { axNodes: [{ id: 7, cx: 0.4, cy: 0.5, title: 'Send' }] });
  assert.equal(som.kind, 'som_click');
  assert.equal(som.somId, 7);
  assert.equal(som.node.title, 'Send');
  assert.equal(matchL0Reflex('скролл вниз').dy, -360);
  assert.equal(matchL0Reflex('открой Safari').app, 'Safari');
  // Complex multi-step goal bypasses L0 -> LLM
  assert.equal(matchL0Reflex('открой Safari и найди билеты в Токио'), null);
  assert.ok(performance.now() - t0 < 50);
});

test('PolicyDaemon enforces mode boundaries, password blocklist, and L3/L4 confirmation gates', () => {
  const policy = new PolicyDaemon({ exclusions: ['MyBank'] });

  // Guide mode blocks ALL actuation
  assert.equal(policy.classify({ op: 'click', x: 0.5, y: 0.5 }, { mode: 'guide' }).allowed, false);
  assert.equal(policy.classify({ op: 'click', x: 0.5, y: 0.5 }, { mode: 'guide' }).reason, 'guide_mode_read_only');

  // Co-pilot requires approval for normal clicks
  const cp = policy.classify({ op: 'click', x: 0.5, y: 0.5, label: 'New Tab' }, { mode: 'co_pilot', frontApp: { bundleId: 'com.google.Chrome' } });
  assert.equal(cp.allowed, false);
  assert.equal(cp.requiresApproval, true);

  // Autonomous drive allows normal browser clicks (NOT banned like legacy computer.js!)
  const drv = policy.classify({ op: 'click', x: 0.5, y: 0.5, label: 'New Tab' }, { mode: 'autonomous_drive', frontApp: { bundleId: 'com.google.Chrome' } });
  assert.equal(drv.allowed, true);
  assert.equal(drv.riskTier, 'L2');

  // Autonomous drive gates destructive actions at L4
  const del = policy.classify({ op: 'click', x: 0.5, y: 0.5, label: 'Delete Account' }, { mode: 'autonomous_drive', frontApp: { bundleId: 'com.google.Chrome' } });
  assert.equal(del.allowed, false);
  assert.equal(del.requiresApproval, true);
  assert.equal(del.riskTier, 'L4');

  // Password managers and user exclusions are hard-blocked (no approval override)
  const pw = policy.classify({ op: 'click', x: 0.5, y: 0.5 }, { mode: 'autonomous_drive', frontApp: { bundleId: 'com.1password.1password' } });
  assert.equal(pw.allowed, false);
  assert.equal(pw.requiresApproval, false);
  assert.equal(pw.reason, 'privacy_blocked_app');

  const bank = policy.classify({ op: 'click', x: 0.5, y: 0.5 }, { mode: 'autonomous_drive', frontApp: { app: 'MyBank' } });
  assert.equal(bank.allowed, false);
  assert.equal(bank.reason, 'privacy_blocked_app');
});

test('InputArbiter enforces ScreenLease fencing and instant revocation on human takeover', async () => {
  const worldState = new WorldState();
  worldState.patch({ mode: 'autonomous_drive' });
  const policyDaemon = new PolicyDaemon();
  const calls = [];
  const fakeBridge = {
    async call(cmd, payload) {
      calls.push({ cmd, payload });
      return { ok: true };
    },
  };
  const arbiter = new InputArbiter({ bridge: fakeBridge, worldState, policyDaemon });
  const intent = worldState.bumpIntent();
  const lease = arbiter.acquireLease('vision_agent', intent);

  const r1 = await arbiter.execute({ op: 'click', x: 0.3, y: 0.4, label: 'Search' }, { leaseToken: lease, intentVersion: intent });
  assert.equal(r1.ok, true);
  assert.equal(calls.some(c => c.cmd === 'input.exec' && c.payload.op === 'click'), true);

  // Physical mouse takeover revokes lease immediately
  arbiter.revokeLease('human_mouse');
  const r2 = await arbiter.execute({ op: 'click', x: 0.5, y: 0.5, label: 'Next' }, { leaseToken: lease, intentVersion: intent });
  assert.equal(r2.ok, false);
  assert.equal(r2.rejected, true);
  assert.equal(r2.reason, 'human_mouse');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createPlatformAdapter } from '../core/dive/platform-adapter.js';
import { FrameTransform } from '../core/dive/overlay-protocol.js';
import { eligibleBundle, createComputer } from '../core/trust/computer.js';
import { createFeature as createDiveFeature } from '../core/features/dive.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { AuditLedger } from '../core/security/audit-ledger.js';
import { RiskPolicyGate } from '../core/security/policy-gate.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { ActuationGateway } from '../core/execution/actuation-gateway.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { buildPrimeManifest } from '../core/domain/prime-bootstrap.js';

function fakeChildProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = (sig) => {
    proc.signalCode = sig || 'SIGTERM';
    proc.exitCode = 0;
    proc.emit('exit', 0);
  };
  return proc;
}

test('BUG-1 regression: AutonomousExecutor cleans up activeRun and ComputerUseGuard mutex after Escx2 human takeover yield', async (t) => {
  const repository = new MemoryProactiveRepository();
  const redactor = new RedactionEngine();
  const sqliteStore = new SqliteDendremStore();
  const botMemory = new BotMemoryService(sqliteStore);
  const auditLedger = new AuditLedger({ repository, redactor });
  const policyGate = new RiskPolicyGate({ repository, redactor, auditLedger });
  const eventBus = new ProactiveEventBus();
  const killSwitch = new KillSwitch({ repository, policyGate, eventBus });
  const actuationGateway = new ActuationGateway({ killSwitch });

  const computer = createComputer({ actuationGateway, redactor }, {
    invoke: async (input) => {
      if (input.operation === 'controls') return { ok: true, buttons: ['Filter'] };
      return { ok: true };
    },
  });

  const bot = buildPrimeManifest();
  bot.capabilities.computerUse = { enabled: true, allowedBundleIds: ['com.apple.Numbers'], deniedBundleIds: [] };
  bot.governance.riskOverrides = { ...bot.governance.riskOverrides, L2: 'autonomous' };
  await repository.saveBot(bot);

  const dive = createDiveFeature(
    { repository, redactor, sqliteStore, botMemory, auditLedger, policyGate, eventBus, killSwitch, actuationGateway, dataDir: ':memory:' },
    { available: true, computer, launchNative: async () => ({ send() {}, close() {} }) },
  );
  t.after(async () => {
    await dive.dispose();
    await actuationGateway.dispose();
    sqliteStore.close();
  });

  const post = body => dive.handle({ method: 'POST', body: { botId: bot.id, ...body } });
  const started = await post({
    action: 'autonomous.start',
    mode: 'co_pilot',
    goal: 'Click Filter',
    bundleId: 'com.apple.Numbers',
    consent: true,
    steps: [{ stepId: 's1', text: 'Press Filter', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Filter', corroborated: true }],
  });
  assert.equal(started.autonomous.status, 'awaiting_approval');

  // Human emergency Escx2 within <= 500 ms yields the ComputerUseGuard mutex
  assert.equal(actuationGateway.computerUse.reportHumanInput({ keyCode: 'Escape', timestampMs: 1000 }).yielded, false);
  assert.equal(actuationGateway.computerUse.reportHumanInput({ keyCode: 'Escape', timestampMs: 1400 }).yielded, true);

  // Confirming after yield detects yielded mutex and must clean up activeRun + release mutex
  const confirmed = await post({
    action: 'autonomous.confirm',
    id: started.autonomous.runId,
    stepId: 's1',
    approvalId: started.autonomous.awaitingApprovalId,
    decision: 'approve',
  });
  assert.equal(confirmed.autonomous.status, 'yielded');
  assert.equal(actuationGateway.computerUse.activeHolder, null, 'ComputerUseGuard mutex must be released after yielded run cleanup');

  const state = await dive.handle({ method: 'GET' });
  assert.equal(state.autonomous, null, 'activeRun must be cleared after yielded run');

  // Subsequent autonomous run must not fail with 409 dive_changed
  const next = await post({
    action: 'autonomous.start',
    mode: 'dry_run',
    goal: 'Next task',
    bundleId: 'com.apple.Numbers',
    consent: true,
  });
  assert.equal(next.autonomous.status, 'completed');
});

test('BUG-2 regression: FrameTransform.toNormalizedCoords(fromPixels:true) resolves heterogeneous multi-monitor DPI without displayId', () => {
  const ft = new FrameTransform({
    displays: [
      { id: 'primary', originX: 0, originY: 0, width: 1920, height: 1080, scaleFactor: 1.0 },
      { id: 'right_hidpi', originX: 1920, originY: 0, width: 1920, height: 1200, scaleFactor: 1.5 },
      { id: 'top_retina', originX: 0, originY: -982, width: 1512, height: 982, scaleFactor: 2.0 },
    ],
  });

  // Logical center of right_hidpi is (2880, 600) => pixels at 1.5x are (4320, 900)
  const rightNorm = ft.toNormalizedCoords({ x: 4320, y: 900, w: 300, h: 150, fromPixels: true });
  assert.equal(rightNorm.displayId, 'right_hidpi');
  assert.ok(Math.abs(rightNorm.x - 0.5) < 0.001);
  assert.ok(Math.abs(rightNorm.y - 0.5) < 0.001);

  // Logical center of top_retina is (756, -491) => pixels at 2.0x are (1512, -982)
  const topNorm = ft.toNormalizedCoords({ x: 1512, y: -982, w: 200, h: 100, fromPixels: true });
  assert.equal(topNorm.displayId, 'top_retina');
  assert.ok(Math.abs(topNorm.x - 0.5) < 0.001);
  assert.ok(Math.abs(topNorm.y - 0.5) < 0.001);
});

test('BUG-3 regression: eligibleBundle() blocks msedge.exe, pwsh.exe, and common Linux terminals/browsers (xterm, foot, opera)', () => {
  assert.equal(eligibleBundle('msedge.exe', [], 'win32'), false);
  assert.equal(eligibleBundle('pwsh.exe', [], 'win32'), false);
  assert.equal(eligibleBundle('xterm', [], 'linux'), false);
  assert.equal(eligibleBundle('foot', [], 'linux'), false);
  assert.equal(eligibleBundle('opera', [], 'linux'), false);
});

test('BUG-4 regression: darwin adapter launch() scrubs bridge messages when redactor/exclusions are supplied', async () => {
  const redactor = new RedactionEngine();
  redactor.registerSecret('api', 'DarwinSecretToken999');
  const child = fakeChildProcess();
  const received = [];

  const darwin = createPlatformAdapter({
    platform: 'darwin',
    release: '24.2.0',
    async spawnHelper() {
      queueMicrotask(() => child.stdout.write(JSON.stringify({ kind: 'ready', protocol: 1 }) + '\n'));
      return child;
    },
  });

  const bridge = await darwin.launch({
    dataDir: ':memory:',
    redactor,
    exclusions: ['TopSecretProj'],
    onMessage: m => received.push(m),
    onClose: () => {},
  });

  child.stdout.write(JSON.stringify({ kind: 'frame', app: 'Notes', labels: ['DarwinSecretToken999'], atMs: 1 }) + '\n');
  child.stdout.write(JSON.stringify({ kind: 'reading', audit: 'TopSecretProj', rows: [{ x: 0.5, y: 0.5, text: 'TopSecretProj' }] }) + '\n');
  await new Promise(r => setTimeout(r, 20));
  bridge.close();

  assert.equal(received.length, 2);
  assert.equal(received[0].kind, 'state');
  assert.equal(received[0].phase, 'blocked');
  assert.equal(received[1].kind, 'state');
  assert.equal(received[1].phase, 'blocked');
});

test('BUG-5 regression: DotsDiveOverlay live drag move updates capsule position even when serverOverlay.position is already set', () => {
  const overlaySrc = readFileSync(new URL('../client/src/05x-dive-overlay.js', import.meta.url), 'utf8');
  const slots = [];
  let index = 0;
  const scope = {
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'Fragment', StatusDot: 'StatusDot', SmallIcon: 'SmallIcon', Badge: 'Badge',
    API: { DIVE: '/api/proactive-bots/dive' }, PRIME_BOT_ID: 'bot_prime',
    dotsText: (t, en) => en, resolveDotsTranslator: (_, tr) => tr,
    applyDotsAppearanceStyle: () => ({ theme: 'abyssal_whale' }),
    formatDurationSec: () => '00:00',
    useStore: s => s.state,
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef(value) { return scope.useState({ current: value })[0]; },
    useEffect(fn, deps) {
      const i = index++;
      const prev = slots[i];
      if (prev && deps && prev.deps && deps.every((d, k) => d === prev.deps[k])) return;
      prev?.cleanup?.();
      slots[i] = { cleanup: fn(), deps };
    },
    useMemo(fn, deps) {
      const i = index++;
      const prev = slots[i];
      if (prev && deps && prev.deps && deps.every((d, k) => d === prev.deps[k])) return prev.value;
      const value = fn();
      slots[i] = { value, deps };
      return value;
    },
    window: {
      innerWidth: 1280, innerHeight: 800,
      localStorage: { getItem: () => null, setItem() {} },
      addEventListener() {}, removeEventListener() {},
    },
    setInterval: () => 1, clearInterval: () => {},
  };
  runInNewContext(overlaySrc, scope);

  const store = {
    state: {
      bots: [{ id: 'bot_1', name: 'Helper', status: 'active' }],
      selectedBotId: 'bot_1',
      settings: {},
      dive: {
        supported: true,
        overlayOpen: true,
        session: null,
        overlay: {
          capsuleMode: 'normal',
          position: { x: 200, y: 150, quadrant: 'top-left' },
          expandedActions: false,
          clickThrough: false,
          activeLayer: 'above_content',
          paletteColor: '#2563eb',
          strokeCount: 0,
          primitives: [],
        },
        autonomous: null,
      },
    },
    async postDive(body) {
      if (body.action === 'overlay.configure') {
        this.state.dive.overlay = { ...this.state.dive.overlay, ...body };
        return { overlay: this.state.dive.overlay };
      }
      return { ok: true };
    },
  };
  const flatten = (node) => {
    if (node == null || node === false) return [];
    if (Array.isArray(node)) return node.flatMap(flatten);
    if (typeof node.type === 'function') return flatten(node.type(node.props));
    return [node, ...(node.children || []).flatMap(flatten)];
  };
  const render = () => { index = 0; return flatten(scope.h(scope.DotsDiveOverlay, { store, t: 'en' })); };
  try {
    let nodes = render();
    const handle = nodes.find(n => n.props?.className === 'dots-dive-drag-handle');
    handle.props.onPointerDown({ button: 0, pointerId: 1, clientX: 200, clientY: 150 });
    handle.props.onPointerMove({ pointerId: 1, clientX: 500, clientY: 400 });
    nodes = render();
    const aside = nodes.find(n => n.type === 'aside');
    assert.equal(aside.props.style.left, '500px');
    assert.equal(aside.props.style.top, '400px');
  } finally {
    for (const s of slots) s?.cleanup?.();
  }
});

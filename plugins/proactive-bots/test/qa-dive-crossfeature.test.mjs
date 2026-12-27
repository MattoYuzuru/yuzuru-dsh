import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { createProactiveBotsRuntime } from '../index.js';
import { API_ROUTES } from '../core/transport/http-controller.js';
import { frames } from '../core/transport/follow.js';
import { FrameTransform } from '../core/dive/overlay-protocol.js';
import { capabilities } from '../core/dive/native.js';
import { createPlatformAdapter } from '../core/dive/platform-adapter.js';
import { WIN32_HELPER_SCRIPT } from '../core/dive/adapters/win32.js';
import { LINUX_HELPER_SCRIPT } from '../core/dive/adapters/linux.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { validateBotManifest } from '../core/domain/schemas.js';

const clientJs = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const overlaySrc = readFileSync(new URL('../client/src/05x-dive-overlay.js', import.meta.url), 'utf8');

function fakeChild() {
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

function createFakeCtx() {
  const routes = new Map();
  const services = new Map();
  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  const tools = {
    register() { return () => {}; },
    getAll() { return []; },
  };
  services.set('connection', connection);
  services.set('tools', tools);
  const ctx = {
    connection,
    tools,
    effect() { return () => {}; },
    get(name) { return services.get(name); },
  };
  return {
    ctx,
    async callHttp(routePath, { method = 'GET', body } = {}) {
      const route = routes.get(routePath);
      assert.ok(route, `Route missing: ${routePath}`);
      const req = new Request(`http://dsh.internal${routePath}`, {
        method,
        ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const res = await route.fetch(req);
      return { status: res.status, data: await res.json() };
    },
  };
}

function createVmStore() {
  let loaded;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'Fragment',
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useRef: v => ({ current: v }),
    useEffect() {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore: (_, snap) => snap(),
  };
  const sandbox = {
    window: { __ModuleLoader__: { load: s => { loaded = s; } } },
    navigator: { language: 'en-US' },
    setTimeout, clearTimeout, setInterval, clearInterval,
    structuredClone, encodeURIComponent, URL, Request, Response, Buffer,
  };
  sandbox.globalThis = sandbox;
  runInNewContext(clientJs, sandbox, { filename: 'client.js' });
  const plugin = loaded.factory(() => react);
  return new plugin.DotsClientStore({ fetchImpl: async () => Response.json({ ok: true }) });
}

function mountOverlayWithStore(store) {
  const slots = [];
  let index = 0;
  const storage = new Map();
  const requests = [];

  const scope = {
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'Fragment',
    StatusDot: 'StatusDot',
    SmallIcon: 'SmallIcon',
    Badge: 'Badge',
    API: { DIVE: '/api/proactive-bots/dive' },
    PRIME_BOT_ID: 'bot_prime',
    dotsText: (t, en, ru) => (t === 'ru' || t?.lang === 'ru') ? ru : en,
    resolveDotsTranslator: (_, tr) => tr,
    applyDotsAppearanceStyle: () => ({ theme: 'abyssal_whale' }),
    formatDurationSec: s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`,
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
    ResizeObserver: class { observe() {} disconnect() {} },
    window: {
      innerWidth: 1440,
      innerHeight: 900,
      localStorage: {
        getItem: k => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
      },
      addEventListener() {},
      removeEventListener() {},
    },
    setInterval: () => 1,
    clearInterval: () => {},
  };

  runInNewContext(overlaySrc, scope);

  // Wrap store.postDive to record UI->API requests while preserving store state updates
  const wrappedStore = {
    get state() { return store.state; },
    setDiveOverlayOpen(open) { store.setDiveOverlayOpen(open); },
    async postDive(body) {
      requests.push(structuredClone(body));
      if (body.action === 'overlay.configure') {
        store.applyFrame({ type: 'dive/overlay', payload: { ...store.state.dive.overlay, ...body } });
        return { overlay: store.state.dive.overlay };
      }
      if (body.action === 'overlay.draw') {
        const list = [...(store.state.dive.overlay.primitives || [])];
        if (body.op === 'upsert' && body.primitive) list.push(body.primitive);
        else if (body.op === 'clear') list.length = 0;
        store.applyFrame({
          type: 'dive/overlay',
          payload: { ...store.state.dive.overlay, primitives: list, strokeCount: list.length },
        });
        return { overlay: store.state.dive.overlay };
      }
      return { ok: true };
    },
  };

  function flatten(node) {
    if (node == null || node === false) return [];
    if (Array.isArray(node)) return node.flatMap(flatten);
    if (typeof node.type === 'function') return flatten(node.type(node.props));
    return [node, ...(node.children || []).flatMap(flatten)];
  }
  return {
    requests,
    storage,
    render: () => {
      index = 0;
      return flatten(scope.h(scope.DotsDiveOverlay, { store: wrappedStore, t: 'en' }));
    },
    cleanup: () => {
      for (const s of slots) s?.cleanup?.();
    },
  };
}

test('QA DeepDive Cross-Platform: darwin/win32/linux adapter parity + FrameTransform negative-origin & HiDPI', async () => {
  // 1. Capabilities parity across darwin, win32, linux (Wayland & X11)
  const darwin = capabilities({ platform: 'darwin', release: '24.2.0', arch: 'arm64' });
  const win32 = capabilities({
    platform: 'win32',
    arch: 'x64',
    win32Probe: { powershell: true, display: true, capture: true, ocr: true, winforms: true, overlay: true, uia: true },
  });
  const linuxWayland = capabilities({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
    linuxProbe: { sessionType: 'wayland', portal: true, grim: true, tesseract: true, gtk: true, layerShell: true, ydotool: true },
  });
  for (const cap of [darwin, win32, linuxWayland]) {
    assert.equal(cap.supported, true);
    assert.equal(cap.features.capture, true);
    assert.equal(cap.features.ocr, true);
    assert.equal(cap.features.overlay, true);
    assert.equal(cap.features.drawing, true);
    assert.equal(cap.features.clickThrough, true);
    assert.equal(cap.features.autonomous, true);
  }

  // 2. Win32 & Linux adapter security parity (shell:false, sanitized env, secret redaction)
  const redactor = new RedactionEngine();
  redactor.registerSecret('qa', 'SuperSecretKey999');

  for (const spec of [
    {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ANTHROPIC_API_KEY: 'sk-drop' },
      win32Probe: { powershell: true, display: true, capture: true, ocr: true, winforms: true, overlay: true, uia: true },
      expectedArg0: '-NoProfile',
      expectedScript: WIN32_HELPER_SCRIPT,
    },
    {
      platform: 'linux',
      env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', OPENAI_API_KEY: 'sk-drop' },
      linuxProbe: { sessionType: 'x11', import: true, tesseract: true, xshape: true, xdotool: true, blockOutFromScreencast: false },
      expectedArg0: '-I',
      expectedScript: LINUX_HELPER_SCRIPT,
    },
  ]) {
    let spawnOpts = null;
    const proc = fakeChild();
    const msgs = [];
    const adapter = createPlatformAdapter({
      ...spec,
      async spawnHelper(opts) {
        spawnOpts = opts;
        queueMicrotask(() => proc.stdout.write(JSON.stringify({ kind: 'ready', protocol: 1 }) + '\n'));
        return proc;
      },
    });
    const ac = new AbortController();
    const bridge = await adapter.launch({
      dataDir: ':memory:',
      signal: ac.signal,
      redactor,
      onMessage: m => msgs.push(m),
      onClose: () => {},
    });
    assert.equal(spawnOpts.shell, false);
    assert.equal(spawnOpts.args[0], spec.expectedArg0);
    assert.ok(spawnOpts.args.includes(spec.expectedScript));
    assert.equal(spawnOpts.env.OPENAI_API_KEY, undefined);
    assert.equal(spawnOpts.env.ANTHROPIC_API_KEY, undefined);

    proc.stdout.write(JSON.stringify({ kind: 'frame', app: 'Editor', labels: ['SuperSecretKey999'], atMs: 100 }) + '\n');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(msgs[0].kind, 'state');
    assert.equal(msgs[0].reason, 'private');
    bridge.close();
  }

  // 3. FrameTransform negative-origin multi-monitor + HiDPI mapping
  const ft = new FrameTransform({
    displays: [
      { id: 'ext_left', originX: -2560, originY: -120, width: 2560, height: 1440, scaleFactor: 1 },
      { id: 'main_hidpi', originX: 0, originY: 0, width: 1728, height: 1117, scaleFactor: 2 },
    ],
  });
  const extScreen = ft.toScreenCoords({ x: 0.5, y: 0.5, w: 0.2, h: 0.2, normalized: true, displayId: 'ext_left' });
  assert.equal(extScreen.x, -1280);
  assert.equal(extScreen.y, 600);
  const hidpiNorm = ft.toNormalizedCoords({ x: 1728, y: 1117, w: 345, h: 223, displayId: 'main_hidpi', fromPixels: true });
  assert.equal(hidpiNorm.x, 0.5);
  assert.equal(hidpiNorm.y, 0.5);
});

test('QA DeepDive End-to-End: HTTP dive + RiskPolicyGate L4 stepUpToken + Escx2 takeover + content.interact + follow.js -> 04-store -> 05x-dive-overlay', async (t) => {
  const { ctx, callHttp } = createFakeCtx();
  const performed = [];
  const runtime = await createProactiveBotsRuntime(ctx, { skipDefaultPrimeBootstrap: true }, {
    dbPath: ':memory:',
    forensicJsonlPath: null,
    disableLocalStt: true,
    env: {},
    available: true,
    launchNative: async () => ({ send() {}, close() {} }),
    computer: {
      available: true,
      async perform(bot, req) {
        performed.push(req);
        if (req.operation === 'controls') return { ok: true, buttons: ['Filter', 'Delete', 'Export'] };
        return { ok: true };
      },
    },
  });
  t.after(() => runtime.dispose());

  const bot = validateBotManifest({
    id: 'bot_qa_dive',
    slug: 'qa-dive',
    name: 'QaDive',
    status: 'active',
    locality: 'HybridPreferLocal',
    capabilities: { computerUse: { enabled: true, allowedBundleIds: ['com.apple.Numbers'], deniedBundleIds: [] } },
    governance: { riskOverrides: { L0: 'autonomous', L1: 'autonomous', L2: 'autonomous', L3: 'ask_first', L4: 'ask_first' } },
  });
  await runtime.repository.saveBot(bot);

  // Connect follow.js stream -> 04-store.js -> 05x-dive-overlay.js UI
  const store = createVmStore();
  store.state.bots = [bot];
  store.state.selectedBotId = bot.id;
  store.setDiveOverlayOpen(true);

  const followAc = new AbortController();
  const followIter = frames(runtime.eventBus, async () => ({ bots: [bot] }), followAc.signal);
  const firstFrame = await followIter.next();
  assert.equal(firstFrame.value.type, 'baseline');

  async function drainFrames(count) {
    const out = [];
    for (let i = 0; i < count; i += 1) {
      const { value } = await followIter.next();
      out.push(value);
      store.applyFrame(value);
    }
    return out;
  }

  // 1. Configure overlay + draw via HTTP -> follow.js sanitizes -> store -> 05x-dive-overlay renders
  await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: {
      action: 'overlay.configure',
      botId: bot.id,
      capsuleMode: 'compact',
      position: { x: 240, y: 120, quadrant: 'top-left' },
      expandedActions: true,
      clickThrough: false,
      activeLayer: 'hud_top',
      paletteColor: '#4ADE80',
    },
  });
  await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: {
      action: 'overlay.draw',
      botId: bot.id,
      op: 'upsert',
      layerDepth: 'hud_top',
      style: { color: '#4ADE80', strokeWidth: 4, opacity: 1, variant: 'solid' },
      primitive: { id: 'qa_pen', type: 'pen', points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] },
    },
  });

  const overlayFrames = await drainFrames(2);
  assert.equal(overlayFrames[1].type, 'dive/overlay');
  assert.equal(store.state.dive.overlay.capsuleMode, 'compact');
  assert.equal(store.state.dive.overlay.paletteColor, '#4ADE80');

  const ui = mountOverlayWithStore(store);
  t.after(ui.cleanup);
  let nodes = ui.render();
  const aside = () => ui.render().find(n => n.type === 'aside');
  assert.equal(aside().props['data-capsule-mode'], 'compact');
  assert.equal(aside().props['data-click-through'], 'false');

  // Toggle back to normal via UI, open drawing toolbar, draw on SVG, toggle click-through
  await nodes.find(n => n.type === 'button' && n.props.title === 'Normal mode').props.onClick();
  assert.equal(aside().props['data-capsule-mode'], 'normal');
  nodes = ui.render();
  await nodes.find(n => n.type === 'button' && n.children.includes('Draw')).props.onClick();
  nodes = ui.render();
  const svg = nodes.find(n => n.type === 'svg' && n.props['data-layer'] === 'hud_top');
  assert.equal(svg.props.style.pointerEvents, 'auto');
  svg.props.onPointerDown({ button: 0, pointerId: 9, clientX: 40, clientY: 50, currentTarget: {} });
  svg.props.onPointerMove({ pointerId: 9, clientX: 90, clientY: 110, currentTarget: {} });
  await svg.props.onPointerUp({ pointerId: 9, clientX: 90, clientY: 110, currentTarget: {} });
  assert.equal(ui.requests.at(-1).action, 'overlay.draw');

  // 2. content.interact privacy gating: cloud without cloudConsent denied; sensitive text denied; local grounded passes & sanitizes follow.js
  const deniedCloud = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: { action: 'content.interact', botId: bot.id, mode: 'cloud', region: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 }, prompt: 'Read box' },
  });
  assert.equal(deniedCloud.status, 403);
  assert.equal(deniedCloud.data.error.message, 'dive_denied');

  const ciRes = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: {
      action: 'content.interact',
      botId: bot.id,
      mode: 'local',
      region: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
      prompt: 'Find Filter button',
      ocrRows: [{ x: 0.25, y: 0.25, text: 'Filter' }],
    },
  });
  assert.equal(ciRes.status, 200);
  assert.equal(ciRes.data.localOnly, true);
  const ciFrames = await drainFrames(1);
  assert.doesNotMatch(JSON.stringify(ciFrames), /Find Filter button/);

  // 3. autonomous_drive: safe L2 executes; unsafeTitle ('Delete') pauses at L4 requiring stepUpToken; Escx2 yields immediately
  const driveStart = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: {
      action: 'autonomous.start',
      botId: bot.id,
      mode: 'autonomous_drive',
      goal: 'Filter then Delete row',
      bundleId: 'com.apple.Numbers',
      consent: true,
      steps: [
        { stepId: 's1', text: 'Press Filter', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Filter', corroborated: true },
        { stepId: 's2', text: 'Press Delete', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Delete', corroborated: true },
      ],
    },
  });
  assert.equal(driveStart.status, 200);
  assert.equal(driveStart.data.autonomous.status, 'awaiting_approval');
  assert.equal(driveStart.data.autonomous.reason, 'unsafe_control_title');
  const approvalId = driveStart.data.autonomous.awaitingApprovalId;

  // Missing stepUpToken fails closed!
  const noStepUp = await callHttp(API_ROUTES.APPROVALS, {
    method: 'POST',
    body: { approvalId, decision: 'approved' },
  });
  assert.ok(noStepUp.status === 400 || noStepUp.status === 403);
  assert.notEqual(noStepUp.data.applied, true);

  // Supplying stepUpToken approves and executes s2
  const { stepUpToken } = await runtime.policyGate.issueStepUpChallenge(approvalId);
  const withStepUp = await callHttp(API_ROUTES.APPROVALS, {
    method: 'POST',
    body: { approvalId, decision: 'approved', stepUpToken },
  });
  assert.equal(withStepUp.status, 200);
  assert.equal(withStepUp.data.autonomous.status, 'completed');
  assert.deepEqual(performed.filter(p => p.operation === 'press').map(p => p.label), ['Filter', 'Delete']);

  // Escx2 human takeover yields computerUse mutex immediately
  runtime.actuationGateway.computerUse.acquireInputMutex({ runId: 'qa_hold', botId: bot.id });
  assert.equal(runtime.actuationGateway.computerUse.reportHumanInput({ keyCode: 'Escape', timestampMs: 2000 }).yielded, false);
  assert.equal(runtime.actuationGateway.computerUse.reportHumanInput({ keyCode: 'Escape', timestampMs: 2250 }).yielded, true);

  followAc.abort();
});

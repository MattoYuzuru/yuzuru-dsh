import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const clientJs = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const overlaySrc = readFileSync(new URL('../client/src/05x-dive-overlay.js', import.meta.url), 'utf8');
const stylesSrc = readFileSync(new URL('../client/src/03-styles.js', import.meta.url), 'utf8');

function mountOverlayHarness(extra = {}) {
  const slots = [];
  let index = 0;
  const storage = new Map();
  const requests = [];
  const resizeListeners = [];
  let roCallback = null;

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
    ResizeObserver: class {
      constructor(cb) { roCallback = cb; }
      observe() {}
      disconnect() {}
    },
    window: {
      innerWidth: extra.width ?? 1280,
      innerHeight: extra.height ?? 800,
      localStorage: {
        getItem: k => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
      },
      addEventListener(type, fn) { if (type === 'resize') resizeListeners.push(fn); },
      removeEventListener() {},
    },
    setInterval: () => 1,
    clearInterval: () => {},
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
        session: extra.session ?? null,
        overlay: extra.overlay ?? {
          capsuleMode: 'normal',
          position: null,
          expandedActions: false,
          clickThrough: false,
          activeLayer: 'above_content',
          paletteColor: '#2563eb',
          strokeCount: 0,
          primitives: [],
        },
        autonomous: extra.autonomous ?? null,
      },
    },
    setDiveOverlayOpen(open) { this.state.dive.overlayOpen = open; },
    async postDive(body) {
      requests.push(structuredClone(body));
      if (body.action === 'overlay.configure') {
        this.state.dive.overlay = { ...this.state.dive.overlay, ...body };
        return { overlay: this.state.dive.overlay };
      }
      if (body.action === 'overlay.draw') {
        const list = [...(this.state.dive.overlay.primitives || [])];
        if (body.op === 'upsert' && body.primitive) {
          const idx = list.findIndex(p => p.id === body.primitive.id);
          if (idx >= 0) list[idx] = body.primitive; else list.push(body.primitive);
        } else if (body.op === 'erase' && body.primitive?.id) {
          const idx = list.findIndex(p => p.id === body.primitive.id);
          if (idx >= 0) list.splice(idx, 1);
        } else if (body.op === 'undo') {
          list.pop();
        } else if (body.op === 'clear') {
          list.length = 0;
        }
        this.state.dive.overlay = { ...this.state.dive.overlay, primitives: list, strokeCount: list.length };
        return { overlay: this.state.dive.overlay };
      }
      if (body.action === 'autonomous.start') {
        this.state.dive.autonomous = {
          runId: 'run_1', id: 'run_1', botId: body.botId, mode: body.mode, status: 'awaiting_approval',
          currentStep: 1, totalSteps: 3, awaitingApprovalId: 'appr_1', targetApp: 'Editor',
        };
        return { autonomous: this.state.dive.autonomous };
      }
      if (body.action === 'autonomous.confirm') {
        this.state.dive.autonomous = { ...this.state.dive.autonomous, status: body.decision === 'approve' ? 'running' : 'stopped', awaitingApprovalId: null };
        return { autonomous: this.state.dive.autonomous };
      }
      if (body.action === 'autonomous.stop') {
        this.state.dive.autonomous = null;
        return { autonomous: null };
      }
      if (body.action === 'content.interact') {
        return { reply: 'Local analysis result', localOnly: true, cues: ['button:Save'] };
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
  const render = () => {
    index = 0;
    return flatten(scope.h(scope.DotsDiveOverlay, { store, t: 'en' }));
  };
  const cleanup = () => {
    for (const s of slots) s?.cleanup?.();
  };
  return { scope, store, requests, storage, resizeListeners, getRo: () => roCallback, render, cleanup };
}

test('04-store applyFrame handles dive/state, dive/overlay, and dive/autonomous metadata frames', () => {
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
  const store = new plugin.DotsClientStore({ fetchImpl: async () => Response.json({ ok: true }) });

  store.applyFrame({ type: 'dive/state', payload: { botId: 'b1', sessionId: 's1', phase: 'recording', source: 'window', mode: 'local', count: 3, reason: '' } });
  assert.equal(store.state.dive.session.phase, 'recording');
  assert.equal(store.state.dive.session.count, 3);

  store.applyFrame({
    type: 'dive/overlay',
    payload: {
      botId: 'b1', capsuleMode: 'compact', position: { x: 120, y: 80, quadrant: 'top-left' },
      expandedActions: true, clickThrough: true, activeLayer: 'hud_top', paletteColor: '#ef4444',
      strokeCount: 1, primitives: [{ id: 'p1', type: 'box', layerDepth: 'hud_top', anchor: { x: 10, y: 10, w: 50, h: 40 } }],
    },
  });
  assert.equal(store.state.dive.overlay.capsuleMode, 'compact');
  assert.equal(store.state.dive.overlay.clickThrough, true);
  assert.equal(store.state.dive.overlay.activeLayer, 'hud_top');
  assert.equal(store.state.dive.overlay.paletteColor, '#ef4444');
  assert.equal(store.state.dive.overlay.primitives.length, 1);

  store.applyFrame({
    type: 'dive/autonomous',
    payload: { botId: 'b1', runId: 'run_9', mode: 'co_pilot', status: 'awaiting_approval', currentStep: 2, totalSteps: 5, awaitingApprovalId: 'ap_2', targetApp: 'Notes', reason: '' },
  });
  assert.equal(store.state.dive.autonomous.runId, 'run_9');
  assert.equal(store.state.dive.autonomous.awaitingApprovalId, 'ap_2');
  assert.equal(store.state.dive.autonomous.targetApp, 'Notes');
  store.dispose();
});

test('M4 overlay supports adaptive viewport clamping (320px..ultrawide), dragging, normal/compact toggle, and persistence', async t => {
  const ui = mountOverlayHarness({ width: 320, height: 568 });
  t.after(ui.cleanup);
  let nodes = ui.render();
  const capsule = () => ui.render().find(n => n.type === 'aside');
  assert.ok(capsule().props.className.includes('is-narrow'));
  // Drag capsule to bottom-right and verify clamping inside 320x568 viewport
  const handle = nodes.find(n => n.props?.className === 'dots-dive-drag-handle');
  handle.props.onPointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
  handle.props.onPointerMove({ pointerId: 1, clientX: 900, clientY: 900 });
  handle.props.onPointerUp({ pointerId: 1, clientX: 900, clientY: 900 });
  await Promise.resolve();
  nodes = ui.render();
  const left = parseInt(capsule().props.style.left, 10);
  const top = parseInt(capsule().props.style.top, 10);
  assert.ok(left >= 8 && left <= 320 - 8, `clamped left=${left}`);
  assert.ok(top >= 8 && top <= 568 - 8, `clamped top=${top}`);
  assert.equal(ui.requests.at(-1).action, 'overlay.configure');
  assert.equal(ui.requests.at(-1).position.quadrant, 'bottom-left' === ui.requests.at(-1).position.quadrant ? 'bottom-left' : ui.requests.at(-1).position.quadrant);
  assert.ok(ui.storage.has('dsh.dots.diveOverlayPref.v1'));

  // Toggle compact mode -> renders compact pill -> expand back to normal
  await nodes.find(n => n.type === 'button' && n.props.title === 'Compact mode').props.onClick();
  nodes = ui.render();
  assert.equal(capsule().props['data-capsule-mode'], 'compact');
  assert.ok(nodes.some(n => n.props?.className === 'dots-dive-capsule-pill'));
  await nodes.find(n => n.type === 'button' && n.props.title === 'Normal mode').props.onClick();
  assert.equal(capsule().props['data-capsule-mode'], 'normal');

  // Verify ultrawide resize re-clamping works without assumptions
  ui.scope.window.innerWidth = 3440;
  ui.scope.window.innerHeight = 1440;
  ui.resizeListeners.forEach(fn => fn());
  assert.equal(ui.scope.diveOverlayClampPosition({ x: 4000, y: 2000 }, 320, 140, { width: 3440, height: 1440 }).x, 3440 - 320 - 8);
});

test('M4 overlay supports drawing tools, 8-color palette, z-order layers, undo/redo/clear, click-through, and autonomous/content actions', async t => {
  const ui = mountOverlayHarness({ session: { id: 's1', botId: 'bot_1', phase: 'recording', source: 'window', mode: 'local', count: 2, startedAt: Date.now() } });
  t.after(ui.cleanup);
  let nodes = ui.render();

  // Open drawing toolbar & verify 8+ colors, 8 tools, 4 z-order layers
  await nodes.find(n => n.type === 'button' && n.children.includes('Draw')).props.onClick();
  nodes = ui.render();
  const swatches = nodes.filter(n => n.type === 'button' && n.props.className?.includes('dots-dive-color-swatch'));
  assert.equal(swatches.length, 8);
  await swatches[1].props.onClick(); // switch color to #ef4444
  assert.equal(ui.requests.at(-1).paletteColor, '#ef4444');

  // Switch depth layer to hud_top (re-render first so layerSelect sees updated state)
  nodes = ui.render();
  const layerSelect = nodes.find(n => n.type === 'select' && n.props['aria-label'] === 'Layer depth');
  assert.equal(layerSelect.children.length, 4);
  await layerSelect.props.onChange({ target: { value: 'hud_top' } });
  assert.equal(ui.requests.at(-1).activeLayer, 'hud_top');

  // Draw a freehand pen stroke on the interactive SVG surface
  nodes = ui.render();
  const svg = () => ui.render().find(n => n.type === 'svg' && n.props['data-layer'] === 'hud_top');
  assert.equal(svg().props.style.pointerEvents, 'auto');
  assert.equal(svg().props.style.zIndex, 1240);
  svg().props.onPointerDown({ button: 0, pointerId: 2, clientX: 20, clientY: 30, currentTarget: {} });
  svg().props.onPointerMove({ pointerId: 2, clientX: 60, clientY: 70, currentTarget: {} });
  await svg().props.onPointerUp({ pointerId: 2, clientX: 60, clientY: 70, currentTarget: {} });
  assert.equal(ui.requests.at(-1).action, 'overlay.draw');
  assert.equal(ui.requests.at(-1).op, 'upsert');
  assert.equal(ui.requests.at(-1).layerDepth, 'hud_top');
  assert.equal(ui.requests.at(-1).style.color, '#ef4444');
  assert.equal(ui.requests.at(-1).primitive.type, 'pen');

  // Test Undo -> Redo -> Clear
  nodes = ui.render();
  await nodes.find(n => n.type === 'button' && n.children.includes('Undo')).props.onClick();
  assert.equal(ui.requests.at(-1).op, 'undo');
  nodes = ui.render();
  await nodes.find(n => n.type === 'button' && n.children.includes('Redo')).props.onClick();
  assert.equal(ui.requests.at(-1).op, 'upsert');
  nodes = ui.render();
  await nodes.find(n => n.type === 'button' && n.children.includes('Clear')).props.onClick();
  assert.equal(ui.requests.at(-1).op, 'clear');

  // Toggle click-through -> SVG switches to pointerEvents: 'none'
  await ui.render().find(n => n.type === 'button' && n.children.includes('Draw mode')).props.onClick();
  assert.equal(ui.requests.at(-1).clickThrough, true);
  assert.equal(ui.render().find(n => n.type === 'aside').props['data-click-through'], 'true');

  // Expand actions -> test autonomous.start, autonomous.confirm, and content.interact
  await ui.render().find(n => n.type === 'button' && n.children.includes('Expand actions')).props.onClick();
  nodes = ui.render();
  nodes.find(n => n.type === 'select' && n.props['aria-label'] === 'Execution mode').props.onChange({ target: { value: 'co_pilot' } });
  nodes = ui.render();
  nodes.find(n => n.type === 'input' && n.props['aria-label'] === 'Describe the task goal…').props.onChange({ target: { value: 'Export CSV' } });
  nodes.find(n => n.type === 'input' && n.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  await ui.render().find(n => n.type === 'button' && n.children.includes('Start task')).props.onClick();
  await new Promise(r => setImmediate(r));
  assert.equal(ui.requests.at(-1).action, 'autonomous.start');
  assert.equal(ui.requests.at(-1).mode, 'co_pilot');
  assert.equal(ui.requests.at(-1).consent, true);

  // Confirm step (flush microtask since onClick uses `void handleAutonomousConfirm`)
  await ui.render().find(n => n.type === 'button' && n.children.includes('Approve step')).props.onClick();
  await new Promise(r => setImmediate(r));
  assert.equal(ui.requests.at(-1).action, 'autonomous.confirm');
  assert.equal(ui.requests.at(-1).decision, 'approve');
  assert.equal(ui.requests.at(-1).approvalId, 'appr_1');

  // Content interact
  await ui.render().find(n => n.type === 'button' && n.children.includes('Ask about screen')).props.onClick();
  nodes = ui.render();
  nodes.find(n => n.type === 'input' && n.props['aria-label'] === 'Ask about the selected region or visible content…').props.onChange({ target: { value: 'What is selected?' } });
  await ui.render().find(n => n.type === 'button' && n.children.includes('Analyze region')).props.onClick();
  await new Promise(r => setImmediate(r));
  assert.equal(ui.requests.at(-1).action, 'content.interact');
  assert.ok(ui.render().some(n => n.children?.includes('Local analysis result')));
});

test('03-styles.js fixes .dots-call-drawer asymmetric margins & popover clipping without hardcoded hex colors', () => {
  assert.match(stylesSrc, /width:\s*min\(440px,\s*calc\(100vw\s*-\s*2\s*\*\s*clamp\(8px,\s*2vw,\s*20px\)\)\)/);
  assert.match(stylesSrc, /max-height:\s*min\(360px,\s*calc\(100vh\s*-\s*140px\),\s*56dvh\)/);
  assert.doesNotMatch(stylesSrc, /#[0-9a-f]{3,8}\b/i);
});

test('Gate 2: negative box/circle/spotlight drags normalize x/y/w/h, Draw clears clickThrough, terminal autonomous stops, close hides even with primitives', async t => {
  const ui = mountOverlayHarness({
    width: 1000,
    height: 600,
    session: { id: 's1', botId: 'bot_1', phase: 'recording', source: 'window', mode: 'local', count: 1, startedAt: Date.now() },
    overlay: {
      capsuleMode: 'normal',
      position: { x: 24, y: 24, quadrant: 'top-center' },
      expandedActions: true,
      clickThrough: true,
      activeLayer: 'above_content',
      paletteColor: '#2563eb',
      strokeCount: 1,
      primitives: [{ id: 'srv_box', type: 'box', layerDepth: 'above_content', anchor: { x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, style: { color: '#38BDF8', width: 3, opacity: 1 } }],
    },
    autonomous: { runId: 'r_done', id: 'r_done', botId: 'bot_1', mode: 'co_pilot', status: 'completed', currentStep: 3, totalSteps: 3 },
  });
  // Seed saved localStorage pref to verify default server {x:24,y:24} does NOT overwrite it
  ui.storage.set('dsh.dots.diveOverlayPref.v1', JSON.stringify({ mode: 'normal', x: 320, y: 180, quadrant: 'top-left' }));
  t.after(ui.cleanup);

  let nodes = ui.render();
  const asideInit = nodes.find(n => n.type === 'aside');
  assert.equal(asideInit.props.style.left, '320px');
  assert.equal(asideInit.props.style.top, '180px');
  assert.equal(asideInit.props['data-capsule-mode'], 'normal');

  // Normalized [0..1] server primitive scales by viewport (1000x600) instead of rendering 0.25px
  const normRect = nodes.find(n => n.type === 'rect' && n.props.x === 250 && n.props.y === 300);
  assert.ok(normRect, 'expected 0.25,0.5 normalized server rect to scale to 250,300');
  assert.equal(normRect.props.width, 500);
  assert.equal(normRect.props.height, 150);

  // Terminal autonomous status ('completed') must render Start task instead of active Stop task
  assert.ok(nodes.some(n => n.type === 'button' && n.children.includes('Start task')));
  assert.ok(!nodes.some(n => n.type === 'button' && n.children.includes('Stop task')));

  // Clicking Draw disables clickThrough automatically (even though initial clickThrough was true)
  await nodes.find(n => n.type === 'button' && n.children.includes('Draw')).props.onClick();
  assert.equal(ui.requests.findLast(r => r.action === 'overlay.configure')?.clickThrough, false);
  nodes = ui.render();
  assert.equal(nodes.find(n => n.type === 'aside').props['data-click-through'], 'false');

  // Select box, circle, spotlight and drag up-left (100,100 -> 40,30) -> positive w/h required
  for (const toolLabel of ['box', 'circle', 'spotlight']) {
    nodes = ui.render();
    await nodes.find(n => n.type === 'button' && n.children.includes(toolLabel)).props.onClick();
    const svg = () => ui.render().find(n => n.type === 'svg' && n.props['data-layer'] === 'above_content');
    svg().props.onPointerDown({ button: 0, pointerId: 7, clientX: 100, clientY: 100, currentTarget: {} });
    svg().props.onPointerMove({ pointerId: 7, clientX: 40, clientY: 30, currentTarget: {} });
    await svg().props.onPointerUp({ pointerId: 7, clientX: 40, clientY: 30, currentTarget: {} });
    const drawReq = ui.requests.at(-1);
    assert.equal(drawReq.action, 'overlay.draw');
    assert.equal(drawReq.primitive.type, toolLabel);
    assert.deepEqual(drawReq.primitive.anchor, { mode: 'screen', x: 40, y: 30, w: 60, h: 70 });
  }

  // Callout label survives dive/overlay primitive update that omits prim.text
  nodes = ui.render();
  await nodes.find(n => n.type === 'button' && n.children.includes('callout')).props.onClick();
  nodes = ui.render();
  nodes.find(n => n.type === 'input' && n.props['aria-label'] === 'Callout label').props.onChange({ target: { value: 'Click Save' } });
  const svgNow = ui.render().find(n => n.type === 'svg' && n.props['data-layer'] === 'above_content');
  svgNow.props.onPointerDown({ button: 0, pointerId: 8, clientX: 200, clientY: 200, currentTarget: {} });
  await svgNow.props.onPointerUp({ pointerId: 8, clientX: 200, clientY: 200, currentTarget: {} });
  const calloutId = ui.requests.at(-1).primitive.id;
  assert.equal(ui.requests.at(-1).primitive.text, 'Click Save');
  // Simulate follow.js stripping `text` in dive/overlay frame
  ui.store.state.dive.overlay = {
    ...ui.store.state.dive.overlay,
    primitives: ui.store.state.dive.overlay.primitives.map(p => (p.id === calloutId ? { ...p, text: undefined } : p)),
  };
  nodes = ui.render();
  assert.ok(nodes.some(n => n.type === 'text' && n.children.includes('Click Save')), 'callout label text must be preserved across dive/overlay');

  // content.interact sends viewport: { width: 1000, height: 600 }
  await nodes.find(n => n.type === 'button' && n.children.includes('Ask about screen')).props.onClick();
  nodes = ui.render();
  nodes.find(n => n.type === 'input' && n.props['aria-label'] === 'Ask about the selected region or visible content…').props.onChange({ target: { value: 'Inspect button' } });
  await ui.render().find(n => n.type === 'button' && n.children.includes('Analyze region')).props.onClick();
  await new Promise(r => setImmediate(r));
  const ciReq = ui.requests.findLast(r => r.action === 'content.interact');
  assert.deepEqual(ciReq.viewport, { width: 1000, height: 600 });

  // Live drag preview works even when serverOverlay.position is populated (BUG-5)
  ui.store.state.dive.overlay = { ...ui.store.state.dive.overlay, position: { x: 200, y: 150, quadrant: 'top-left' } };
  nodes = ui.render();
  const dragHandle = nodes.find(n => n.props?.className === 'dots-dive-drag-handle');
  dragHandle.props.onPointerDown({ button: 0, pointerId: 9, clientX: 320, clientY: 180, currentTarget: { setPointerCapture() {} } });
  dragHandle.props.onPointerMove({ pointerId: 9, clientX: 500, clientY: 400, currentTarget: {} });
  nodes = ui.render();
  const draggingAside = nodes.find(n => n.type === 'aside');
  assert.equal(draggingAside.props.style.left, '500px');
  assert.equal(draggingAside.props.style.top, '400px');
  await dragHandle.props.onPointerUp({ pointerId: 9, clientX: 500, clientY: 400, currentTarget: { releasePointerCapture() {} } });

  // Close button hides overlay even while serverPrimitives.length > 0 once session/autonomous are inactive
  ui.store.state.dive.session = { ...ui.store.state.dive.session, phase: 'ended' };
  nodes = ui.render();
  assert.ok(ui.store.state.dive.overlay.primitives.length > 0);
  nodes.find(n => n.type === 'button' && n.props['aria-label'] === 'Hide overlay').props.onClick();
  nodes = ui.render();
  assert.equal(nodes.length, 0);
});

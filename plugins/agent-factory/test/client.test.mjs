import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const clientPath = join(__dirname, '..', 'client.js');
const ruLocalePath = join(__dirname, '..', 'locale', 'ru.json');
const enLocalePath = join(__dirname, '..', 'locale', 'en.json');

function mockRemote() {
  let sinks;
  let closed = false;
  return {
    follow(_ctx, callbacks) {
      assert.equal(sinks, undefined, 'Only one stream per plugin mount');
      sinks = callbacks;
      sinks.baseline({ type: 'baseline', id: 0, payload: {} });
      return () => { closed = true; };
    },
    emit(type, payload, id) { sinks.update({ type, payload, id: Number(id) }); },
    reconnect() { sinks.baseline({ type: 'baseline', id: 0, payload: {} }); },
    get closed() { return closed; },
  };
}

function loadClientModule() {
  let loaded = null;
  const mockReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: init => ({ current: init }),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { loaded = spec; },
      },
      innerWidth: 1280,
      innerHeight: 800,
    },
    globalThis: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    Number,
    String,
    Boolean,
    Promise,
    structuredClone,
    encodeURIComponent,
  };
  sandbox.globalThis = sandbox;
  return { sandbox, mockReact, getLoaded: () => loaded };
}

async function instantiateClientPlugin() {
  const code = await readFile(clientPath, 'utf8');
  const { sandbox, mockReact, getLoaded } = loadClientModule();
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  const spec = getLoaded();
  assert.ok(spec, 'Expected __ModuleLoader__.load to be called');
  assert.equal(spec.id, '@local/dsh-agent-factory');
  const plugin = spec.factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected require: ${id}`);
  });
  return { code, plugin };
}

function rectsOverlap(a, b, pad = 0) {
  return !(
    a.x + a.w + pad <= b.x
    || b.x + b.w + pad <= a.x
    || a.y + a.h + pad <= b.y
    || b.y + b.h + pad <= a.y
  );
}

/** Strict interior check: returns true if open segment (p1, p2) enters rectangle `r` (strictly inside by > 1px). */
function segmentIntersectsRectInterior(p1, p2, r) {
  const eps = 1;
  const left = r.x + eps;
  const right = r.x + r.w - eps;
  const top = r.y + eps;
  const bottom = r.y + r.h - eps;
  const minX = Math.min(p1.x, p2.x);
  const maxX = Math.max(p1.x, p2.x);
  const minY = Math.min(p1.y, p2.y);
  const maxY = Math.max(p1.y, p2.y);
  if (maxX <= left || minX >= right || maxY <= top || minY >= bottom) return false;

  const steps = 40;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const x = p1.x + (p2.x - p1.x) * t;
    const y = p1.y + (p2.y - p1.y) * t;
    if (x > left && x < right && y > top && y < bottom) return true;
  }
  return false;
}

function assertGeometryInvariants(plugin, graph, orientation, label) {
  const layout = plugin.computeGraphLayout(graph, orientation);
  const routed = plugin.computeEdgePaths(layout, graph.edges ?? [], orientation);
  const posList = [...routed.positions.entries()];

  assert.equal(posList.length, graph.nodes.length, `${label} (${orientation}): every node must be positioned`);

  // 1. Zero node-to-node overlaps & zero negative node coordinates
  for (let i = 0; i < posList.length; i++) {
    const [idA, a] = posList[i];
    assert.ok(a.x >= 16, `${label} (${orientation}): node ${idA} x=${a.x} must be >= 16`);
    assert.ok(a.y >= 16, `${label} (${orientation}): node ${idA} y=${a.y} must be >= 16`);
    assert.ok(a.x + a.w <= routed.bounds.width, `${label} (${orientation}): node ${idA} right edge within bounds`);
    assert.ok(a.y + a.h <= routed.bounds.height, `${label} (${orientation}): node ${idA} bottom edge within bounds`);
    for (let j = i + 1; j < posList.length; j++) {
      const [idB, b] = posList[j];
      assert.equal(
        rectsOverlap(a, b, 2),
        false,
        `${label} (${orientation}): nodes ${idA} and ${idB} must not overlap`,
      );
    }
  }

  // 2. Zero ralph-loop self-loop edges in SVG layer
  assert.equal(
    routed.edges.some(e => e.kind === 'ralph-loop' || e.edge.from === e.edge.to),
    false,
    `${label} (${orientation}): ralph-loop / self-loop edges must not be emitted into SVG paths`,
  );

  // 3. Zero negative coordinates on ALL edge points & labels, and zero edge/label collisions with nodes
  assert.ok(routed.bounds.minX >= 16, `${label} (${orientation}): global minX=${routed.bounds.minX} >= 16`);
  assert.ok(routed.bounds.minY >= 16, `${label} (${orientation}): global minY=${routed.bounds.minY} >= 16`);

  const pills = [];
  for (const item of routed.edges) {
    assert.ok(item.d && item.d.startsWith('M '), `${label} (${orientation}): edge ${item.id} has valid SVG path`);
    for (const pt of item.points) {
      assert.ok(pt.x >= 16, `${label} (${orientation}): edge ${item.id} point x=${pt.x} >= 16`);
      assert.ok(pt.y >= 16, `${label} (${orientation}): edge ${item.id} point y=${pt.y} >= 16`);
      assert.ok(pt.x <= routed.bounds.width, `${label} (${orientation}): edge ${item.id} point x within width`);
      assert.ok(pt.y <= routed.bounds.height, `${label} (${orientation}): edge ${item.id} point y within height`);
    }

    // Check every polyline/sampled segment against EVERY node bounding box!
    for (let s = 0; s < item.points.length - 1; s++) {
      const p1 = item.points[s];
      const p2 = item.points[s + 1];
      for (const [nid, rect] of posList) {
        assert.equal(
          segmentIntersectsRectInterior(p1, p2, rect),
          false,
          `${label} (${orientation}): edge ${item.id} (${item.kind}) segment ${s} intersects node ${nid}`,
        );
      }
    }

    // Check label pill bounds are strictly non-negative and never collide with any node
    if (item.labelW > 0) {
      const pill = {
        id: item.id,
        x: item.lx - item.labelW / 2,
        y: item.ly - item.labelH / 2,
        w: item.labelW,
        h: item.labelH,
      };
      assert.ok(pill.x >= 16, `${label} (${orientation}): edge ${item.id} label left=${pill.x} >= 16`);
      assert.ok(pill.y >= 16, `${label} (${orientation}): edge ${item.id} label top=${pill.y} >= 16`);
      assert.ok(pill.x + pill.w <= routed.bounds.width, `${label} (${orientation}): edge ${item.id} label right within width`);
      assert.ok(pill.y + pill.h <= routed.bounds.height, `${label} (${orientation}): edge ${item.id} label bottom within height`);
      if (item.isOuterLane) {
        for (const [nid, rect] of posList) {
          assert.equal(
            rectsOverlap(pill, rect, 2),
            false,
            `${label} (${orientation}): outer-lane edge ${item.id} label overlaps node ${nid}`,
          );
        }
      }
      pills.push(pill);
    }
  }

  // 4. Zero pill-vs-pill overlaps across ALL edge labels!
  for (let i = 0; i < pills.length; i++) {
    for (let j = i + 1; j < pills.length; j++) {
      assert.equal(
        rectsOverlap(pills[i], pills[j], 2),
        false,
        `${label} (${orientation}): label pills "${pills[i].id}" and "${pills[j].id}" must not overlap`,
      );
    }
  }

  // 5. Zero edge-segment-vs-OTHER-pill intersections!
  for (const item of routed.edges) {
    for (const pill of pills) {
      if (pill.id === item.id) continue;
      for (let s = 0; s < item.points.length - 1; s++) {
        assert.equal(
          segmentIntersectsRectInterior(item.points[s], item.points[s + 1], pill),
          false,
          `${label} (${orientation}): edge ${item.id} segment ${s} slices through label pill of ${pill.id}`,
        );
      }
    }
  }

  return { layout, routed };
}

test('client.js registers all DeepSeek Harness slots, rightbar tab, shortcut, locale, and disposes cleanly', async () => {
  const { code, plugin } = await instantiateClientPlugin();

  const sampleGraph = {
    nodes: [
      { id: 'orch', role: 'orchestrator', title: 'Orchestrator' },
      { id: 'b1', role: 'builder', title: 'Builder 1' },
      { id: 'b2', role: 'builder', title: 'Builder 2' },
      { id: 'int', role: 'integrator', title: 'Integrator' },
    ],
    layers: [['orch'], ['b1', 'b2'], ['int']],
    edges: [
      { id: 'e1', from: 'orch', to: 'b1', kind: 'data' },
      { id: 'e2', from: 'orch', to: 'b2', kind: 'data' },
      { id: 'e3', from: 'b1', to: 'int', kind: 'merge' },
      { id: 'e4', from: 'b2', to: 'int', kind: 'merge' },
    ],
  };

  const tb = plugin.computeGraphLayout(sampleGraph, 'TB');
  assert.equal(tb.positions.size, 4);
  const b1tb = tb.positions.get('b1');
  const b2tb = tb.positions.get('b2');
  assert.equal(b1tb.y, b2tb.y, 'Parallel nodes in same TB layer share Y');
  assert.ok(b2tb.x >= b1tb.x + b1tb.w, 'Parallel nodes in TB layout must not overlap horizontally');
  assert.ok(tb.positions.get('int').y > b1tb.y + b1tb.h, 'Downstream layer placed cleanly below');

  const lr = plugin.computeGraphLayout(sampleGraph, 'LR');
  const b1lr = lr.positions.get('b1');
  const b2lr = lr.positions.get('b2');
  assert.equal(b1lr.x, b2lr.x, 'Parallel nodes in same LR layer share X');
  assert.ok(b2lr.y >= b1lr.y + b1lr.h, 'Parallel nodes in LR layout must not overlap vertically');
  assert.ok(lr.positions.get('int').x > b1lr.x + b1lr.w, 'Downstream layer placed cleanly to the right');

  // Verify plugin.apply registers all native DSH UI surfaces cleanly
  const registeredSlots = [];
  const registeredTabs = [];
  const registeredShortcuts = [];
  const locales = [];
  const effects = [];

  const mockCtx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
    },
    locale: {
      register(ns, dicts) { locales.push({ ns, langs: Object.keys(dicts), dicts }); return () => {}; },
      bind: () => key => key,
    },
    slots: {
      inject(_name, fn) { fn(); },
      register(meta, component) { registeredSlots.push({ ...meta, hasComponent: typeof component === 'function' }); },
    },
    sidebarRightTabs: {
      register(tab) { registeredTabs.push(tab); return () => {}; },
    },
    sidebarRight: {
      openTabIn: () => {},
      openTab: () => {},
      commandTarget: () => ({ sessionId: 's1' }),
      openTabFromTarget: () => {},
    },
    layout: { selectPanel: () => {} },
    shortcuts: {
      register(sc) { registeredShortcuts.push(sc); return () => {}; },
    },
    get(k) { return this[k]; },
  };

  plugin.mountFactory(mockCtx, mockRemote().follow);

  const slotNames = registeredSlots.map(s => s.name);
  for (const requiredSlot of [
    'conversation.input.right',
    'shell.overlay',
    'sidebar.right.pane.tab',
    'sidebar.right.pane.tab.title',
    'main',
    'sidebar.panellist',
    'conversation.session.header.utilities',
    'conversation.composer.dock',
    'plugins.bundle.config',
  ]) {
    assert.ok(slotNames.includes(requiredSlot), `Missing expected DSH slot: ${requiredSlot}`);
  }
  assert.equal(registeredTabs.length, 1);
  assert.equal(registeredTabs[0].id, 'agent-factory');
  assert.equal(registeredShortcuts.length, 1);
  assert.equal(registeredShortcuts[0].id, 'agentFactory.open');
  assert.deepEqual(locales[0].langs.sort(), ['en', 'ru']);

  // Verify 100% native DSH token hygiene, zero hardcoded hex colors, zero window.prompt, reduced-motion & darwin clearance
  assert.equal(code.includes('--dsw-alias-text-'), false, 'Client CSS must use --dsw-alias-label-* (never invalid --dsw-alias-text-*)');
  assert.equal(code.includes('window.prompt'), false, 'Client must never call blocking window.prompt()');
  assert.match(code, /\.af-header-trigger\{[^}]*border:0/);
  assert.match(code, /\.af-composer-group\{[^}]*border:0/);
  assert.match(code, /\.af-icon-btn\{[^}]*border:0/);
  assert.match(code, /--dsh-frame-top-clearance/);
  assert.match(code, /prefers-reduced-motion:\s*reduce/);
  assert.match(code, /ResizeObserver/);
  assert.match(code, /settings\.autoHowModelBody/);

  for (const forbiddenHex of ['#06b6d4', '#0891b2', '#a855f7', '#1c1e24', '#3964fe', '#10b981', '#ef4444', '#f59e0b']) {
    assert.equal(code.toLowerCase().includes(forbiddenHex), false, `Forbidden hardcoded hex ${forbiddenHex} found in client.js`);
  }
  assert.equal(/#[0-9a-fA-F]{3,6}\b/.test(code), false, 'client.js must contain ZERO hardcoded hex colors');

  // Clean disposal
  for (const dispose of effects) dispose();
});

test('layout & obstacle-avoiding edge routing invariants hold across 4-node, 6-node parallel, and multi-escalation graphs in LR and TB', async () => {
  const { plugin } = await instantiateClientPlugin();

  // 1. 4-node standard research graph with Ralph loops
  const fourNodeGraph = {
    nodes: [
      { id: 'orch', role: 'orchestrator', title: 'Research Orchestrator' },
      { id: 'r1', role: 'researcher', title: 'Primary Evidence Researcher' },
      { id: 'r2', role: 'researcher', title: 'Counter-Evidence & Risk Researcher' },
      { id: 'syn', role: 'synthesizer', title: 'Final Report Synthesizer' },
    ],
    layers: [['orch'], ['r1', 'r2'], ['syn']],
    edges: [
      { id: 'd1', from: 'orch', to: 'r1', kind: 'data' },
      { id: 'd2', from: 'orch', to: 'r2', kind: 'data' },
      { id: 'd3', from: 'r1', to: 'syn', kind: 'data' },
      { id: 'd4', from: 'r2', to: 'syn', kind: 'data' },
      { id: 'rl1', from: 'r1', to: 'r1', kind: 'ralph-loop', label: '↻ Ralph 0/3' },
      { id: 'rl2', from: 'r2', to: 'r2', kind: 'ralph-loop', label: '↻ Ralph 1/3' },
    ],
  };

  assertGeometryInvariants(plugin, fourNodeGraph, 'LR', '4-node');
  assertGeometryInvariants(plugin, fourNodeGraph, 'TB', '4-node');

  // 2. 6-node parallel graph with skip-layer edge + Ralph loops + blocker & intervention
  const sixNodeGraph = {
    nodes: [
      { id: 'orch', role: 'orchestrator', title: 'Orchestrator' },
      { id: 'b1', role: 'builder', title: 'Auth Service Builder' },
      { id: 'b2', role: 'builder', title: 'Billing Engine Builder' },
      { id: 'b3', role: 'builder', title: 'Webhook Queue Builder' },
      { id: 'int', role: 'integrator', title: 'Worktree Integrator' },
      { id: 'syn', role: 'synthesizer', title: 'Release Summary Synthesizer' },
    ],
    layers: [['orch'], ['b1', 'b2', 'b3'], ['int'], ['syn']],
    edges: [
      { id: 'd1', from: 'orch', to: 'b1', kind: 'data' },
      { id: 'd2', from: 'orch', to: 'b2', kind: 'data' },
      { id: 'd3', from: 'orch', to: 'b3', kind: 'data' },
      { id: 'skip', from: 'orch', to: 'int', kind: 'data', label: 'spec' },
      { id: 'm1', from: 'b1', to: 'int', kind: 'merge' },
      { id: 'm2', from: 'b2', to: 'int', kind: 'merge' },
      { id: 'm3', from: 'b3', to: 'int', kind: 'merge' },
      { id: 'd4', from: 'int', to: 'syn', kind: 'data' },
      { id: 'rl1', from: 'b1', to: 'b1', kind: 'ralph-loop' },
      { id: 'rl2', from: 'b2', to: 'b2', kind: 'ralph-loop' },
      { id: 'blk1', from: 'b2', to: 'orch', kind: 'blocker', label: '! runtime-error', active: true },
      { id: 'int1', from: 'orch', to: 'b2', kind: 'intervention', label: 'kill and respawn', active: true },
    ],
  };

  assertGeometryInvariants(plugin, sixNodeGraph, 'LR', '6-node-parallel');
  assertGeometryInvariants(plugin, sixNodeGraph, 'TB', '6-node-parallel');

  // 3. Heavy multi-escalation stress graph (blockers from top, middle, bottom parallel + downstream; interventions back to each!)
  const escalatedGraph = {
    nodes: [
      { id: 'orch', role: 'orchestrator', title: 'Orchestrator' },
      { id: 'b1', role: 'builder', title: 'Branch 1' },
      { id: 'b2', role: 'builder', title: 'Branch 2' },
      { id: 'b3', role: 'builder', title: 'Branch 3' },
      { id: 'int', role: 'integrator', title: 'Integrator' },
    ],
    layers: [['orch'], ['b1', 'b2', 'b3'], ['int']],
    edges: [
      { id: 'd1', from: 'orch', to: 'b1', kind: 'data' },
      { id: 'd2', from: 'orch', to: 'b2', kind: 'data' },
      { id: 'd3', from: 'orch', to: 'b3', kind: 'data' },
      { id: 'm1', from: 'b1', to: 'int', kind: 'merge' },
      { id: 'm2', from: 'b2', to: 'int', kind: 'merge' },
      { id: 'm3', from: 'b3', to: 'int', kind: 'merge' },
      { id: 'blk-b1', from: 'b1', to: 'orch', kind: 'blocker', label: '! timeout' },
      { id: 'blk-b2', from: 'b2', to: 'orch', kind: 'blocker', label: '! critic-reject' },
      { id: 'blk-b3', from: 'b3', to: 'orch', kind: 'blocker', label: '! quota-limit' },
      { id: 'blk-int', from: 'int', to: 'orch', kind: 'blocker', label: '! merge-conflict' },
      { id: 'iv-b1', from: 'orch', to: 'b1', kind: 'intervention', label: 'reassign route' },
      { id: 'iv-b2', from: 'orch', to: 'b2', kind: 'intervention', label: 'kill and respawn' },
      { id: 'iv-b3', from: 'orch', to: 'b3', kind: 'intervention', label: 'insert scout' },
    ],
  };

  assertGeometryInvariants(plugin, escalatedGraph, 'LR', 'heavy-escalated');
  assertGeometryInvariants(plugin, escalatedGraph, 'TB', 'heavy-escalated');

  // 4. Exact V1 persisted run `af-mxgm3oac-a51cb2` 4-node + 2-blocker + 2-intervention topology in LR & TB
  const realV1RunGraph = {
    nodes: [
      { id: 'orchestrator', role: 'orchestrator', title: 'Research Orchestrator' },
      { id: 'research-primary', role: 'researcher', title: 'Primary Evidence Researcher' },
      { id: 'research-counter', role: 'researcher', title: 'Counter-Evidence & Risk Researcher' },
      { id: 'synthesizer', role: 'synthesizer', title: 'Final Report Synthesizer' },
    ],
    layers: [['orchestrator'], ['research-primary', 'research-counter'], ['synthesizer']],
    edges: [
      { id: 'e1', from: 'orchestrator', to: 'research-primary', kind: 'data' },
      { id: 'e2', from: 'orchestrator', to: 'research-counter', kind: 'data' },
      { id: 'e3', from: 'research-primary', to: 'synthesizer', kind: 'data' },
      { id: 'e4', from: 'research-counter', to: 'synthesizer', kind: 'data' },
      { id: 'rl1', from: 'research-primary', to: 'research-primary', kind: 'ralph-loop', label: '↻ Ralph 0/3' },
      { id: 'rl2', from: 'research-counter', to: 'research-counter', kind: 'ralph-loop', label: '↻ Ralph 0/3' },
      { id: 'blk-primary', from: 'research-primary', to: 'orchestrator', kind: 'blocker', label: '! runtime-error' },
      { id: 'blk-counter', from: 'research-counter', to: 'orchestrator', kind: 'blocker', label: '! runtime-error' },
      { id: 'iv-primary', from: 'orchestrator', to: 'research-primary', kind: 'intervention', label: 'kill and respawn' },
      { id: 'iv-counter', from: 'orchestrator', to: 'research-counter', kind: 'intervention', label: 'kill and respawn' },
    ],
  };

  assertGeometryInvariants(plugin, realV1RunGraph, 'LR', 'af-mxgm3oac-a51cb2');
  assertGeometryInvariants(plugin, realV1RunGraph, 'TB', 'af-mxgm3oac-a51cb2');
});

test('wrapNodeTitle cleanly wraps real stage titles onto 1-2 lines without ugly mid-word truncation', async () => {
  const { plugin } = await instantiateClientPlugin();

  const l1 = [...plugin.wrapNodeTitle('Primary Evidence Researcher', 26, 2)];
  assert.deepEqual(l1, ['Primary Evidence', 'Researcher']);
  assert.equal(l1.join(' '), 'Primary Evidence Researcher');

  const l2 = [...plugin.wrapNodeTitle('Counter-Evidence & Risk Researcher', 26, 2)];
  assert.deepEqual(l2, ['Counter-Evidence & Risk', 'Researcher']);
  assert.equal(l2.join(' '), 'Counter-Evidence & Risk Researcher');

  const l3 = [...plugin.wrapNodeTitle('Research Orchestrator', 26, 2)];
  assert.deepEqual(l3, ['Research Orchestrator']);

  const l4 = [...plugin.wrapNodeTitle('Final Report Synthesizer', 26, 2)];
  assert.deepEqual(l4, ['Final Report Synthesizer']);

  const longTitle = [...plugin.wrapNodeTitle('Distributed Multi-Region Consistency & Schema Migration Verification Specialist', 24, 2)];
  assert.equal(longTitle.length, 2);
  assert.ok(longTitle[0].length <= 24);
  assert.ok(longTitle[1].length <= 24);
  assert.ok(longTitle[1].endsWith('…'));
});

test('computeRevealTimeline orders layers progressively and staggers edges after endpoints', async () => {
  const { plugin } = await instantiateClientPlugin();
  const graph = {
    nodes: [
      { id: 'orch', role: 'orchestrator' },
      { id: 'b1', role: 'builder' },
      { id: 'b2', role: 'builder' },
      { id: 'int', role: 'integrator' },
    ],
    layers: [['orch'], ['b1', 'b2'], ['int']],
    edges: [
      { id: 'e1', from: 'orch', to: 'b1', kind: 'data' },
      { id: 'e2', from: 'orch', to: 'b2', kind: 'data' },
      { id: 'e3', from: 'b1', to: 'int', kind: 'merge' },
      { id: 'e4', from: 'b2', to: 'int', kind: 'merge' },
      { id: 'rl1', from: 'b1', to: 'b1', kind: 'ralph-loop' },
    ],
  };

  const tl = plugin.computeRevealTimeline(graph);
  assert.deepEqual([...tl.orderedNodeIds], ['orch', 'b1', 'b2', 'int']);
  assert.equal(tl.nodeRevealMs.get('orch'), 0);
  assert.ok(tl.nodeRevealMs.get('b1') > tl.nodeRevealMs.get('orch'));
  assert.ok(tl.nodeRevealMs.get('b2') > tl.nodeRevealMs.get('b1'));
  assert.ok(tl.nodeRevealMs.get('int') > tl.nodeRevealMs.get('b2'));
  assert.ok(tl.edgeRevealMs.get('e1') > tl.nodeRevealMs.get('b1'));
  assert.ok(tl.edgeRevealMs.get('e3') > tl.nodeRevealMs.get('int'));
  assert.equal(tl.edgeRevealMs.has('rl1'), false, 'ralph-loop excluded from edge reveal timeline');
});

test('formatEta, computeLiveProgress, collapseRunEvents, and predictAutoRoute behave accurately', async () => {
  const { plugin } = await instantiateClientPlugin();

  // formatEta
  assert.equal(plugin.formatEta(null, 'ru'), '');
  assert.equal(plugin.formatEta(0, 'ru'), '0с');
  assert.equal(plugin.formatEta(0, 'en'), '0s');
  assert.equal(plugin.formatEta(5_000, 'ru'), '<10с');
  assert.equal(plugin.formatEta(190_000, 'ru'), '~3м 10с');
  assert.equal(plugin.formatEta(190_000, 'en'), '~3m 10s');

  const now = 1_700_000_100_000;

  // planning (ticks elapsedMs smoothly, preserves honest backend ETA without fake drift subtraction)
  const planProg = plugin.computeLiveProgress({
    status: 'planning',
    createdAt: now - 12_000,
    updatedAt: now - 2_000,
    planProgress: { stage: 'synthesizing_plan', percent: 65, startedAt: now - 12_000 },
    progress: { progressPercent: 6, estimatedRemainingMs: 90_000, estimatedMinMs: 45_000, estimatedMaxMs: 180_000, confidence: 'calibrating' },
  }, now);
  assert.equal(planProg.percent, 65);
  assert.equal(planProg.elapsedMs, 12_000);
  assert.equal(planProg.estimatedRemainingMs, 90_000);
  assert.equal(planProg.confidence, 'calibrating');

  // running: ticks elapsedMs every 1s, NEVER subtracts client driftMs down to fake 5s!
  const runProg = plugin.computeLiveProgress({
    status: 'running',
    startedAt: now - 45_000,
    updatedAt: now - 55_000,
    graph: {
      nodes: [
        { id: 'o', role: 'orchestrator', status: 'completed' },
        { id: 'n1', role: 'builder', status: 'completed' },
        { id: 'n2', role: 'builder', status: 'running' },
      ],
    },
    progress: {
      progressPercent: 62,
      completedWorkers: 1,
      totalWorkers: 2,
      activeNodes: 1,
      estimatedRemainingMs: 900_000,
      estimatedMinMs: 720_000,
      estimatedMaxMs: 1_080_000,
      confidence: 'medium',
    },
  }, now);
  assert.equal(runProg.percent, 62);
  assert.equal(runProg.elapsedMs, 45_000);
  assert.equal(runProg.estimatedRemainingMs, 900_000, 'Must preserve backend calibrated ETA without blind client drift collapse');
  assert.equal(runProg.estimatedMinMs, 720_000);
  assert.equal(runProg.estimatedMaxMs, 1_080_000);
  assert.equal(runProg.confidence, 'medium');

  // blocked -> no ETA
  const blockedProg = plugin.computeLiveProgress({
    status: 'blocked',
    startedAt: now - 90_000,
    endedAt: now - 10_000,
    progress: { progressPercent: 50, completedWorkers: 1, totalWorkers: 2 },
  }, now);
  assert.equal(blockedProg.percent, 50);
  assert.equal(blockedProg.elapsedMs, 80_000);
  assert.equal(blockedProg.estimatedRemainingMs, null);

  // completed -> 100%, 0 ETA
  const doneProg = plugin.computeLiveProgress({
    status: 'completed',
    startedAt: now - 120_000,
    endedAt: now - 20_000,
    progress: { progressPercent: 100, completedWorkers: 2, totalWorkers: 2 },
  }, now);
  assert.equal(doneProg.percent, 100);
  assert.equal(doneProg.elapsedMs, 100_000);
  assert.equal(doneProg.estimatedRemainingMs, 0);

  // collapseRunEvents deduplicates repeated consecutive entries
  const spam = Array.from({ length: 18 }, (_, i) => ({
    id: `inc-${i}`,
    at: now - i * 1000,
    kind: 'runtime-error',
    nodeId: 'n1',
    message: 'Parent session not found',
  }));
  const collapsed = plugin.collapseRunEvents(spam, []);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].count, 18);

  // predictAutoRoute picks quality-first flagship and skips 0%-capped providers
  const catalog = {
    models: [
      {
        provider: 'p1', id: 'flagship', name: 'Flagship',
        efforts: [{ id: 'medium' }, { id: 'high' }], defaultEffort: 'high',
        benchmarks: { coding: 97, reasoning: 96, review: 96, research: 92, writing: 92, speed: 76, overall: 95 },
        quota: { id: 'p1', status: 'ok', remainingPercent: 60 },
      },
      {
        provider: 'p2', id: 'fast', name: 'Fast',
        efforts: [], defaultEffort: null,
        benchmarks: { coding: 74, reasoning: 73, review: 72, research: 76, writing: 76, speed: 96, overall: 75 },
        quota: { id: 'p2', status: 'ok', remainingPercent: 100 },
      },
    ],
  };
  const pick1 = plugin.predictAutoRoute(catalog, 'builder', { preset: 'balanced' });
  assert.equal(pick1.model.id, 'flagship');
  const pick2 = plugin.predictAutoRoute(catalog, 'builder', {
    preset: 'balanced',
    providerQuotaLimits: { p1: { maxDeltaPercent: 0, window: 'weekly', minRemainingPercent: 10 } },
  });
  assert.equal(pick2.model.id, 'fast', 'Provider blocked via maxDeltaPercent=0 must be skipped by Auto preview');
});

test('100% RU/EN localization key parity across client.js and locale/*.json', async () => {
  const { plugin } = await instantiateClientPlugin();
  const enKeys = Object.keys(plugin.LOCALES.en).sort();
  const ruKeys = Object.keys(plugin.LOCALES.ru).sort();
  assert.deepEqual(enKeys, ruKeys, 'EN and RU dictionaries in client.js must have 100% identical keys');

  for (const k of enKeys) {
    assert.ok(String(plugin.LOCALES.en[k]).trim().length > 0, `Empty EN string for key "${k}"`);
    assert.ok(String(plugin.LOCALES.ru[k]).trim().length > 0, `Empty RU string for key "${k}"`);
  }

  const ruJson = JSON.parse(await readFile(ruLocalePath, 'utf8'));
  const enJson = JSON.parse(await readFile(enLocalePath, 'utf8'));
  assert.ok(ruJson.meta?.title && ruJson.meta?.description);
  assert.ok(enJson.meta?.title && enJson.meta?.description);
  assert.deepEqual(Object.keys(ruJson.meta).sort(), Object.keys(enJson.meta).sort());
});

test('Remote snapshot stream, plan:progress, node:updated, session scoping, and full component smoke render (including null gatePassRate -> "—")', async () => {
  const code = await readFile(clientPath, 'utf8');
  const { sandbox, mockReact, getLoaded } = loadClientModule();

  const stream = mockRemote();

  const sampleRun = {
    id: 'af-v2-test',
    sessionId: 'sess-A',
    objective: 'Research Telegram channels and produce comparison report',
    status: 'blocked',
    qualityPreset: 'balanced',
    approvalMode: 'review',
    limitMode: 'quota',
    budgetUsd: null,
    maxTokens: 0,
    providerQuotaLimits: { codex: { maxDeltaPercent: 25, window: 'weekly', minRemainingPercent: 10 } },
    planProgress: { stage: 'ready', percent: 100, message: 'Plan ready', startedAt: Date.now() - 10_000 },
    planMeta: { usedFallback: true, plannerError: 'timeout', taskDomain: 'research' },
    progress: { progressPercent: 50, completedWorkers: 1, totalWorkers: 2, activeNodes: 0, elapsedMs: 65_000, estimatedRemainingMs: null },
    scorecard: { defectsCaughtByCritic: 2, totalChecks: 0, passedChecks: 0, gatePassRate: null, totalRespawns: 1 },
    telemetry: {
      limitMode: 'quota',
      totalUsd: 0,
      costIncomplete: true,
      buckets: { uncachedInputTokens: 12_000, outputTokens: 4_000, cacheReadTokens: 8_000, cacheWriteTokens: 1_000, totalTokens: 25_000 },
      cacheHitRatio: 0.38,
      quotaUsage: {
        codex: {
          id: 'codex', name: 'Codex', status: 'ok', tone: 'ok', currentPercent: 82, deltaPercent: 4,
          windows: [{ window: 'fiveHour', remainingPercent: 88, nextResetTime: Date.now() + 7_200_000 }],
        },
      },
      byRole: {},
      byRoute: { 'codex:gpt-6.2': { key: 'codex:gpt-6.2', provider: 'codex', model: 'gpt-6.2', reasoningEffort: 'high', invocations: 2, usd: 0, buckets: { uncachedInputTokens: 12_000, outputTokens: 4_000, cacheReadTokens: 8_000, cacheWriteTokens: 1_000, totalTokens: 25_000 } } },
      byNode: { r1: { nodeId: 'r1', durationMs: 30_000, respawns: 0, rejects: 1, usd: 0 } },
      budgetStatus: { state: 'ok', ratio: 0.16, reason: null, mode: 'quota', exceededProviders: [] },
    },
    graph: {
      title: 'Telegram Channel Research',
      version: 1,
      layers: [['orch'], ['r1', 'r2'], ['syn']],
      nodes: [
        { id: 'orch', role: 'orchestrator', title: 'Research Orchestrator', status: 'completed', route: { provider: 'ag', model: 'gemini-4-neon', reasoningEffort: 'high', selectionReason: 'Top reasoning benchmark' }, attempts: [], learnings: [] },
        { id: 'r1', role: 'researcher', title: 'Primary Evidence Researcher', status: 'completed', route: { provider: 'codex', model: 'gpt-6.2', reasoningEffort: 'high' }, ralph: { enabled: true, maxRounds: 3, criticRoute: { provider: 'ag', model: 'gemini-4-neon' } }, attempts: [{ attemptNumber: 1, roundNumber: 1, status: 'passed', startedAt: Date.now() - 40_000, endedAt: Date.now() - 10_000, route: { provider: 'codex', model: 'gpt-6.2' }, checks: [] }], learnings: [] },
        { id: 'r2', role: 'researcher', title: 'Counter-Evidence & Risk Researcher', status: 'blocked', outputSummary: 'Quota exceeded on codex', route: { provider: 'codex', model: 'gpt-6.2', reasoningEffort: 'high' }, ralph: { enabled: true, maxRounds: 3 }, attempts: [], learnings: ['Retry note', 'Retry note'] },
        { id: 'syn', role: 'synthesizer', title: 'Final Report Synthesizer', status: 'pending', route: { provider: 'ag', model: 'gemini-4-neon', reasoningEffort: 'medium' }, attempts: [], learnings: [] },
      ],
      edges: [
        { id: 'e1', from: 'orch', to: 'r1', kind: 'data' },
        { id: 'e2', from: 'orch', to: 'r2', kind: 'data' },
        { id: 'e3', from: 'r1', to: 'syn', kind: 'data' },
        { id: 'e4', from: 'r2', to: 'syn', kind: 'data' },
        { id: 'blk', from: 'r2', to: 'orch', kind: 'blocker', label: '! quota-limit', active: false },
      ],
    },
    incidents: [{ id: 'i1', at: Date.now() - 5000, kind: 'quota-limit-exceeded', nodeId: 'r2', message: 'Quota limit reached' }],
    interventions: [],
    timeline: [{ id: 't1', nodeId: 'r1', label: 'Primary Evidence Researcher', status: 'completed', startedAt: Date.now() - 40_000, endedAt: Date.now() - 10_000 }],
    pendingQuestions: [],
    createdAt: Date.now() - 65_000,
    startedAt: Date.now() - 60_000,
    updatedAt: Date.now() - 1000,
  };

  sandbox.fetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      settings: {
        defaultQualityPreset: 'balanced',
        defaultApprovalMode: 'review',
        defaultLimitMode: 'none',
        defaultBudgetUsd: 25,
        defaultMaxTokens: 0,
        defaultMaxRounds: 6,
        maxParallelNodes: 6,
        worktreeDeliveryMode: 'working-tree',
        autoOpenRightbar: true,
        useWorktreesForParallelCode: true,
        cleanupWorktreesOnFinish: true,
        quotaAwareAutoRouting: true,
        quotaGuardPercent: 15,
        roleRoutes: {},
        providerQuotaLimits: {},
      },
      sessionMode: { armed: true, qualityPreset: 'balanced', approvalMode: 'review', limitMode: 'quota', budgetUsd: 0, useWorktrees: true, roleOverrides: {} },
      catalog: {
        quotaConnected: true,
        quotaProviders: [{ id: 'codex', name: 'Codex', status: 'ok', tone: 'ok', remainingPercent: 82, windows: [{ window: 'fiveHour', remainingPercent: 88 }] }],
        providers: [{ id: 'codex', name: 'Codex', transportKind: 'external-cli', models: [{ provider: 'codex', providerName: 'Codex', id: 'gpt-6.2', name: 'GPT 6.2', transportKind: 'external-cli', efforts: [{ id: 'high', name: 'high' }], defaultEffort: 'high', benchmarks: { coding: 97, research: 92, reasoning: 96, review: 96, writing: 92, speed: 76, overall: 95, tier: 'flagship' }, quota: { id: 'codex', status: 'ok', remainingPercent: 82 } }] }],
        models: [{ provider: 'codex', providerName: 'Codex', id: 'gpt-6.2', name: 'GPT 6.2', transportKind: 'external-cli', efforts: [{ id: 'high', name: 'high' }], defaultEffort: 'high', benchmarks: { coding: 97, research: 92, reasoning: 96, review: 96, writing: 92, speed: 76, overall: 95, tier: 'flagship' }, quota: { id: 'codex', status: 'ok', remainingPercent: 82 } }],
      },
      activeRun: url.includes('sess-B') ? null : sampleRun,
      recentRuns: [{ id: sampleRun.id, title: sampleRun.graph.title, status: sampleRun.status, completedNodes: 2, nodeCount: 4, totalTokens: 25_000, totalUsd: 0, createdAt: sampleRun.createdAt }],
      blueprints: [{ id: 'builtin:research', name: 'Research Synthesis', description: 'Parallel research', builtIn: true }],
    }),
  });

  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  const plugin = getLoaded().factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected require: ${id}`);
  });

  const slots = new Map();
  const effects = [];
  const strictT = (key) => {
    assert.ok(key in plugin.LOCALES.ru, `Missing RU localization key at render time: "${key}"`);
    return plugin.LOCALES.ru[key];
  };

  plugin.mountFactory({
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); },
    locale: { register: () => () => {}, bind: () => strictT },
    slots: {
      inject: (_n, fn) => fn(),
      register: (meta, Component) => { slots.set(`${meta.name}:${meta.id || meta.key || ''}`, { meta, Component }); },
    },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTabIn: () => {}, openTab: () => {} },
    layout: { selectPanel: () => {} },
    shortcuts: { register: () => () => {} },
    get(k) { return this[k]; },
  }, stream.follow);

  // Allow initial loadState() microtask to resolve
  await new Promise(r => setTimeout(r, 15));

  // Patch the initial snapshot with ordered events.
  stream.emit('plan:progress', { runId: 'af-v2-test', stage: 'synthesizing_plan', percent: 72, message: 'Building graph' }, '42');
  stream.emit('node:updated', { runId: 'af-v2-test', nodeId: 'r2', status: 'running', currentPhase: { phase: 'critic', round: 2, maxRounds: 3 } }, '43');

  const studioSlot = slots.get('main:agent-factory-studio');
  const { store } = studioSlot.meta.inject();
  const patchedRun = store.getSnapshot().runsById['af-v2-test'];
  assert.equal(patchedRun.planProgress.percent, 72);
  assert.equal(patchedRun.graph.nodes.find(n => n.id === 'r2').currentPhase.phase, 'critic');
  assert.equal(store.getSnapshot().streamConnected, true);

  // Verify session scoping: FactoryRightTab for unrelated session 'sess-B' MUST NOT display 'sess-A' run!
  const rightSlot = slots.get('sidebar.right.pane.tab:agent-factory');
  const flattenText = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(flattenText).join(' ');
    if (typeof node === 'object') {
      if (typeof node.type === 'function') {
        return flattenText(node.type(node.props ?? {}));
      }
      return flattenText(node.children);
    }
    return '';
  };

  const rightPropsA = { ...rightSlot.meta.inject('sess-A'), t: strictT };
  const textA = flattenText(rightSlot.Component(rightPropsA));
  assert.ok(textA.includes('Telegram Channel Research'), 'Right tab for sess-A must render sess-A run');

  const rightPropsB = { ...rightSlot.meta.inject('sess-B'), t: strictT };
  const textB = flattenText(rightSlot.Component(rightPropsB));
  assert.equal(textB.includes('Telegram Channel Research'), false, 'Right tab for sess-B must NOT bleed sess-A run!');
  assert.ok(textB.includes(plugin.LOCALES.ru['empty.title']), 'Right tab for sess-B should show empty state');

  // Smoke render Studio, Trigger, Header, Dock Pill, Settings, and Toast with strict RU translator
  const studioText = flattenText(studioSlot.Component({ ...studioSlot.meta.inject(), t: strictT }));
  assert.ok(studioText.includes('Telegram Channel Research'));
  assert.ok(studioText.includes(plugin.LOCALES.ru['studio.newRun']));
  assert.equal(studioText.includes('SSE live'), false, 'Cryptic SSE live badge must not be rendered');

  const settingsSlot = slots.get('plugins.bundle.config:@local/dsh-agent-factory');
  const settingsText = flattenText(settingsSlot.Component({ ...settingsSlot.meta.inject(), t: strictT, view: 'full' }));
  assert.ok(settingsText.includes('GPT 6.2') || settingsText.includes(plugin.LOCALES.ru['settings.title']));

  const triggerSlot = slots.get('conversation.input.right:agent-factory-trigger');
  assert.ok(flattenText(triggerSlot.Component({ ...triggerSlot.meta.inject('sess-A'), t: strictT })).includes(plugin.LOCALES.ru.shortTitle));

  const headerSlot = slots.get('conversation.session.header.utilities:agent-factory-header');
  assert.ok(headerSlot.Component({ ...headerSlot.meta.inject('sess-A'), t: strictT }));

  const dockSlot = slots.get('conversation.composer.dock:agent-factory-dock');
  assert.equal(dockSlot.Component({ ...dockSlot.meta.inject('sess-B'), t: strictT }), null);

  stream.reconnect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getSnapshot().runsById['af-v2-test'].planProgress.percent, 100);

  // Verify Dashboard renders "—" (NEVER fake 100%) when gatePassRate is null!
  assert.equal(code.includes('gatePassRate ?? 1'), false, 'Dashboard must NEVER default null gatePassRate to 1 (100%)');

  for (const dispose of effects) dispose();
  assert.equal(stream.closed, true);
});

test('P0/P1/P2 regressions: Rules of Hooks, stable hover viewBox, taskDomain object, V1 gatePassRate, partial recovery, skipped progress, interleaved collapse, and RouteSelector', async () => {
  const { code, plugin } = await instantiateClientPlugin();

  // P0 #1: FactoryDashboard has zero hooks after `if (!run)` early return — verify BOTH structurally AND at runtime!
  const dashBody = code.slice(code.indexOf('function FactoryDashboard('), code.indexOf('function FactoryRunWorkspace('));
  const earlyReturnIdx = dashBody.indexOf('if (!run)');
  assert.ok(earlyReturnIdx > 0, 'Expected early return in FactoryDashboard');
  assert.equal(dashBody.slice(earlyReturnIdx).includes('useMemo('), false, 'No useMemo hooks allowed after early return in FactoryDashboard');
  assert.equal(dashBody.slice(earlyReturnIdx).includes('useState('), false, 'No useState hooks allowed after early return in FactoryDashboard');
  assert.equal(dashBody.slice(earlyReturnIdx).includes('useEffect('), false, 'No useEffect hooks allowed after early return in FactoryDashboard');

  // Runtime hook-count equality check (run === null vs populated V1 run) + V1 gatePassRate='—' + rt.durationMs
  const { sandbox: hookBox, mockReact: hookReact, getLoaded: getHookLoaded } = loadClientModule();
  let memoCalls = 0;
  hookReact.useMemo = (fn) => { memoCalls += 1; return fn(); };
  vm.runInNewContext(code, hookBox, { filename: 'client.js' });
  const hookPlugin = getHookLoaded().factory((id) => {
    if (id === 'react') return hookReact;
    throw new Error(`Unexpected require: ${id}`);
  });
  const ruT = k => hookPlugin.LOCALES.ru[k] ?? k;
  const flatten = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(flatten).join(' ');
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return flatten(node.type(node.props ?? {}));
      return flatten(node.children);
    }
    return '';
  };

  memoCalls = 0;
  hookPlugin.FactoryDashboard({ run: null, catalog: null, liveProgress: { percent: 0, elapsedMs: 0 }, nowTick: 10_000, t: ruT });
  const nullMemoCalls = memoCalls;

  const v1DashRun = {
    id: 'af-mxgm3oac-a51cb2',
    status: 'blocked',
    limitMode: 'none',
    scorecard: { defectsCaughtByCritic: 0, totalChecks: 0, passedChecks: 0, gatePassRate: 1, totalRespawns: 2 },
    telemetry: {
      limitMode: 'none',
      totalUsd: 0,
      buckets: { uncachedInputTokens: 5000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 6000 },
      cacheHitRatio: 0,
      quotaUsage: {},
      byNode: {},
      byRoute: {
        'critic-prov:critic-model': {
          key: 'critic-prov:critic-model',
          provider: 'critic-prov',
          model: 'critic-model',
          reasoningEffort: 'high',
          invocations: 1,
          durationMs: 45_000,
          usd: 0,
          buckets: { uncachedInputTokens: 5000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 6000 },
        },
      },
    },
    graph: {
      nodes: [
        { id: 'r1', role: 'researcher', title: 'R1', status: 'blocked', route: { provider: 'p1', model: 'm1' }, ralph: { enabled: true, criticRoute: { provider: 'critic-prov', model: 'critic-model' } } },
      ],
    },
    incidents: [],
    interventions: [],
    timeline: [],
    createdAt: 1000,
  };
  memoCalls = 0;
  const v1DashText = flatten(hookPlugin.FactoryDashboard({
    run: v1DashRun,
    catalog: { quotaProviders: [] },
    liveProgress: { percent: 0, completedWorkers: 0, totalWorkers: 3, totalNodes: 4, elapsedMs: 60_000, estimatedRemainingMs: null },
    nowTick: 61_000,
    t: ruT,
  }));
  assert.equal(nullMemoCalls, memoCalls, 'FactoryDashboard must invoke the exact same number of useMemo hooks for run=null and run!=null');
  assert.ok(v1DashText.includes('Проверки: —'), 'V1 run with totalChecks=0 & gatePassRate=1 MUST render "—", NOT 100%');
  assert.equal(v1DashText.includes('Проверки: 100%'), false);
  assert.ok(v1DashText.includes('45с'), 'Model Usage table must render rt.durationMs directly for Critic routes');

  // P0 #2: FactoryGraphCanvas computes `routed` over ALL non-ralph edges (never hover-filtered!)
  const canvasBody = code.slice(code.indexOf('function FactoryGraphCanvas('), code.indexOf('function GraphInspector('));
  assert.match(canvasBody, /computeEdgePaths\(baseLayout,\s*allNonRalphEdges,\s*orientation\)/);
  assert.match(canvasBody, /routed\.edges\.filter\(item => visibleEdgeIds\.has\(item\.id\)\)/);

  // P0 #3: PlanningCanvasCard safely handles object `taskDomain` (never renders domain.[object Object])
  const planCardText = flatten(hookPlugin.PlanningCanvasCard({
    run: {
      status: 'planning',
      planProgress: {
        stage: 'synthesizing_plan',
        percent: 60,
        message: 'Designing graph…',
        taskDomain: { primary: 'research', weights: { research: 0.4 } },
        plannerRoute: { provider: 'ag', model: 'gemini-4-neon' },
      },
    },
    liveProgress: { percent: 60, elapsedMs: 12_000, estimatedRemainingMs: 10_000 },
    onStop: () => {},
    stopping: false,
    t: ruT,
  }));
  assert.ok(planCardText.includes('Исследование'), 'Object taskDomain.primary="research" must render localized "Исследование"');
  assert.equal(planCardText.includes('[object Object]'), false, 'PlanningCanvasCard must NEVER render [object Object]');

  // Unknown domain safely omitted
  const badDomainText = flatten(hookPlugin.PlanningCanvasCard({
    run: { status: 'planning', planProgress: { stage: 'loading_catalog', percent: 30, taskDomain: { primary: 'unknown-xyz' } } },
    liveProgress: { percent: 30, elapsedMs: 4_000, estimatedRemainingMs: 15_000 },
    onStop: () => {},
    stopping: false,
    t: ruT,
  }));
  assert.equal(badDomainText.includes('domain.'), false);

  // P1 #4: V1 persisted run with `totalChecks: 0, gatePassRate: 1` renders '—', NOT '100%'
  assert.match(dashBody, /sc\.totalChecks === undefined \|\| sc\.totalChecks > 0/);

  // P1 #6: `partial` run status has recovery actions in Workspace and Inspector
  assert.match(code, /isTerminalRecoverable = \[[^\]]*'partial'[^\]]*\]\.includes\(run\.status\)/);
  assert.match(code, /\['completed', 'partial', 'skipped', 'stopped', 'cancelled', 'blocked', 'failed'\]\.includes\(run\?\.status\)/);

  // P1 #7: `pass` and `error` criticVerdict keys & tones exist in both EN and RU
  assert.equal(plugin.LOCALES.en['status.pass'], 'Passed');
  assert.equal(plugin.LOCALES.ru['status.pass'], 'Принято');
  assert.equal(plugin.LOCALES.en['status.error'], 'Error');
  assert.equal(plugin.LOCALES.ru['status.error'], 'Ошибка');
  assert.match(code, /\bpass:\s*'success'/);
  assert.match(code, /\berror:\s*'error'/);

  // P1 #8 / V5.0: Progressive reveal uses `revealedKeyRef` + `topologyKey` (excludes `graph.version` & `routed.bounds`!)
  assert.match(canvasBody, /revealedKeyRef/);
  assert.match(canvasBody, /\}, \[run\?\.id, topologyKey, prefersReducedMotion\]\);/);

  // P1 #9: Swap model uses `allowAuto: false` and resolves fallback concrete route
  assert.match(code, /allowAuto:\s*false/);

  // P1 #10: Upstream-failure `skipped` node in `af-mxgm3oac-a51cb2` is NOT counted as completed (0 of 3 = 0%)
  const v1BlockedRun = {
    status: 'blocked',
    startedAt: 1000,
    endedAt: 61_000,
    progress: { progressPercent: 33, completedWorkers: 1, totalWorkers: 3 },
    graph: {
      nodes: [
        { id: 'orchestrator', role: 'orchestrator', status: 'completed' },
        { id: 'research-primary', role: 'researcher', status: 'blocked' },
        { id: 'research-counter', role: 'researcher', status: 'blocked' },
        { id: 'synthesizer', role: 'synthesizer', status: 'skipped', outputSummary: 'Skipped because upstream dependency failed' },
      ],
    },
  };
  const v1Prog = plugin.computeLiveProgress(v1BlockedRun, 65_000);
  assert.equal(v1Prog.completedWorkers, 0, 'Failure-skipped worker must NOT count as completed');
  assert.equal(v1Prog.totalWorkers, 3);
  assert.equal(v1Prog.percent, 0, 'af-mxgm3oac-a51cb2 must show 0%, not 33%');

  // Superseded split-by-orchestrator skipped node DOES count as done
  const splitRun = {
    status: 'blocked',
    startedAt: 1000,
    endedAt: 21_000,
    graph: {
      nodes: [
        { id: 'orch', role: 'orchestrator', status: 'completed' },
        { id: 'b1', role: 'builder', status: 'skipped', outputSummary: 'Split by Orchestrator into b1-1, b1-2' },
        { id: 'b1-1', role: 'builder', status: 'completed' },
        { id: 'b1-2', role: 'builder', status: 'blocked' },
      ],
    },
  };
  const splitProg = plugin.computeLiveProgress(splitRun, 25_000);
  assert.equal(splitProg.completedWorkers, 2);
  assert.equal(splitProg.totalWorkers, 3);

  // P1 #11: Inline Limits Editor shows `limit.tokenCapLabel` in `quota` mode too
  const wsBody = code.slice(code.indexOf('function FactoryRunWorkspace('), code.indexOf('function resolveRunForSession('));
  const quotaBlockStart = wsBody.indexOf("limitDraft.limitMode === 'quota'");
  const apiBlockStart = wsBody.indexOf("limitDraft.limitMode === 'api-usd'", quotaBlockStart);
  assert.ok(quotaBlockStart > 0 && apiBlockStart > quotaBlockStart);
  assert.ok(wsBody.slice(quotaBlockStart, apiBlockStart).includes("t('limit.tokenCapLabel')"), 'Quota limits panel must display token cap input');

  // P2 #12: Native non-passive wheel listener & center-anchored zoom
  assert.match(canvasBody, /addEventListener\('wheel',\s*handleWheel,\s*\{\s*passive:\s*false\s*\}\)/);
  assert.match(canvasBody, /Math\.max\(vbW \/ rect\.width,\s*vbH \/ rect\.height\)/);

  // P2 #13: Interleaved burst collapsing across parallel nodes within 5s window + unique keys + run.id filter
  const now = 1_700_000_000_000;
  const interleaved = [];
  for (let i = 0; i < 14; i++) {
    interleaved.push({ id: `inc-a-${i}`, at: now - i * 180, kind: 'runtime-error', nodeId: 'research-primary', message: 'Parent session not found' });
    interleaved.push({ id: `inc-b-${i}`, at: now - i * 180 - 50, kind: 'runtime-error', nodeId: 'research-counter', message: 'Parent session not found' });
  }
  const collapsed = plugin.collapseRunEvents(interleaved, []);
  assert.equal(collapsed.length, 2, '28 interleaved errors across 2 parallel nodes within 5s must collapse into 2 entries');
  assert.equal(collapsed[0].count, 14);
  assert.equal(collapsed[1].count, 14);
  assert.match(wsBody, /e\.payload\?\.runId \?\? e\.payload\?\.run\?\.id/);

  // P2 #14: Model Usage Table uses `rt.durationMs` directly first
  assert.match(dashBody, /Number\.isFinite\(rt\.durationMs\) && rt\.durationMs > 0/);

  // P2 #15: FactoryTabTitle receives sessionId, predictAutoRoute aligns with aliases/quotaAware/minRemainingPercent/effort ladder
  assert.match(code, /name:\s*'sidebar\.right\.pane\.tab\.title'[\s\S]*?inject:\s*sessionId => \(\{\s*store,\s*sessionId\s*\}\)/);
  const catalogAlign = {
    models: [
      {
        provider: 'antigravity', id: 'neon', name: 'Neon',
        efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'medium',
        benchmarks: { coding: 96, reasoning: 97, review: 95, research: 96, writing: 95, speed: 76, overall: 95 },
        quota: { id: 'ag-pool', aliases: ['ag-alias'], status: 'ok', remainingPercent: 18 },
      },
      {
        provider: 'codex', id: 'gpt', name: 'GPT',
        efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high',
        benchmarks: { coding: 93, reasoning: 92, review: 93, research: 89, writing: 89, speed: 82, overall: 91 },
        quota: { id: 'codex', aliases: [], status: 'ok', remainingPercent: 90 },
      },
    ],
  };
  // Alias maxDeltaPercent=0 blocks antigravity
  const pAlias = plugin.predictAutoRoute(catalogAlign, 'architect', {
    preset: 'max',
    providerQuotaLimits: { 'ag-alias': { maxDeltaPercent: 0, window: 'weekly', minRemainingPercent: 10 } },
  });
  assert.equal(pAlias.model.id, 'gpt');
  assert.equal(pAlias.effort, 'high', 'xhigh snaps cleanly down effort ladder to high');

  // Per-provider minRemainingPercent=25 penalizes neon at 18% when quotaAware=true, but NOT when quotaAware=false
  const pFloorOn = plugin.predictAutoRoute(catalogAlign, 'architect', {
    preset: 'max',
    quotaAware: true,
    providerQuotaLimits: { 'ag-pool': { maxDeltaPercent: 100, window: 'weekly', minRemainingPercent: 25 } },
  });
  assert.equal(pFloorOn.model.id, 'gpt');
  const pFloorOff = plugin.predictAutoRoute(catalogAlign, 'architect', {
    preset: 'max',
    quotaAware: false,
    providerQuotaLimits: { 'ag-pool': { maxDeltaPercent: 100, window: 'weekly', minRemainingPercent: 25 } },
  });
  assert.equal(pFloorOff.model.id, 'neon');
});

test('V3 Large-Graph Geometry Invariants: 18-node 7-layer Masterpiece graph in LR & TB + adaptive reveal <= 2.5s', async () => {
  const { plugin } = await instantiateClientPlugin();

  const masterpiece18 = {
    title: '18-Node Masterpiece Skill & Product Factory',
    version: 1,
    nodes: [
      { id: 'orch', role: 'orchestrator', tier: 'meta', title: 'Masterpiece Orchestrator', status: 'completed' },
      { id: 'scout-1', role: 'scout', tier: 'recon', title: 'Access & MCP Recon', status: 'completed' },
      { id: 'scout-2', role: 'scout', tier: 'recon', title: 'Codebase & Checks Scout', status: 'completed' },
      { id: 'lead-res', role: 'lead', tier: 'lead', title: 'Research Lead', status: 'completed' },
      { id: 'lead-eng', role: 'lead', tier: 'lead', title: 'Engineering Lead', status: 'completed' },
      { id: 'res-corpus', role: 'researcher', tier: 'analysis', title: 'Corpus & Metrics Analyst', status: 'completed' },
      { id: 'res-risk', role: 'researcher', tier: 'analysis', title: 'Red-Team Risk Analyst', status: 'completed' },
      { id: 'arch-core', role: 'architect', tier: 'architecture', title: 'Core & Context-Budget Architect', status: 'completed' },
      { id: 'arch-ui', role: 'architect', tier: 'architecture', title: 'Studio UX Architect', status: 'completed' },
      { id: 'bld-1', role: 'builder', tier: 'execution', title: 'Engine Runtime Builder', status: 'running' },
      { id: 'bld-2', role: 'builder', tier: 'execution', title: 'Skill & CLI Builder', status: 'running' },
      { id: 'bld-3', role: 'builder', tier: 'execution', title: 'Studio UI Builder', status: 'completed' },
      { id: 'bld-4', role: 'builder', tier: 'execution', title: 'Artifact Browser Builder', status: 'blocked' },
      { id: 'bench-a2a', role: 'benchmark', tier: 'benchmark', title: 'Live A2A Holdout Lab', status: 'pending' },
      { id: 'bench-cost', role: 'benchmark', tier: 'benchmark', title: 'Context-Rot Profiler', status: 'pending' },
      { id: 'rev-sec', role: 'reviewer', tier: 'review', title: 'Cross-Family Security Reviewer', status: 'pending' },
      { id: 'integrator', role: 'integrator', tier: 'delivery', title: 'Merge & Integration Specialist', status: 'pending' },
      { id: 'synthesizer', role: 'synthesizer', tier: 'delivery', title: 'Final Delivery Judge', status: 'pending' },
    ],
    layers: [
      ['orch'],
      ['scout-1', 'scout-2'],
      ['lead-res', 'lead-eng'],
      ['res-corpus', 'res-risk', 'arch-core', 'arch-ui'],
      ['bld-1', 'bld-2', 'bld-3', 'bld-4'],
      ['bench-a2a', 'bench-cost', 'rev-sec'],
      ['integrator', 'synthesizer'],
    ],
    edges: [
      { id: 'd1', from: 'orch', to: 'scout-1', kind: 'data' },
      { id: 'd2', from: 'orch', to: 'scout-2', kind: 'data' },
      { id: 'd3', from: 'scout-1', to: 'lead-res', kind: 'data' },
      { id: 'd4', from: 'scout-2', to: 'lead-eng', kind: 'data' },
      { id: 'd5', from: 'lead-res', to: 'res-corpus', kind: 'data' },
      { id: 'd6', from: 'lead-res', to: 'res-risk', kind: 'data' },
      { id: 'd7', from: 'lead-eng', to: 'arch-core', kind: 'data' },
      { id: 'd8', from: 'lead-eng', to: 'arch-ui', kind: 'data' },
      { id: 'd9', from: 'res-corpus', to: 'bld-1', kind: 'data' },
      { id: 'd10', from: 'res-risk', to: 'bld-2', kind: 'data' },
      { id: 'd11', from: 'arch-core', to: 'bld-1', kind: 'data' },
      { id: 'd12', from: 'arch-core', to: 'bld-2', kind: 'data' },
      { id: 'd13', from: 'arch-ui', to: 'bld-3', kind: 'data' },
      { id: 'd14', from: 'arch-ui', to: 'bld-4', kind: 'data' },
      { id: 'skip-spec', from: 'scout-1', to: 'rev-sec', kind: 'data', label: 'access-matrix' },
      { id: 'skip-risk', from: 'res-risk', to: 'synthesizer', kind: 'data', label: 'risk-ledger' },
      { id: 'm1', from: 'bld-1', to: 'bench-a2a', kind: 'data' },
      { id: 'm2', from: 'bld-2', to: 'bench-a2a', kind: 'data' },
      { id: 'm3', from: 'bld-3', to: 'bench-cost', kind: 'data' },
      { id: 'm4', from: 'bld-4', to: 'rev-sec', kind: 'data' },
      { id: 'm5', from: 'bench-a2a', to: 'integrator', kind: 'merge' },
      { id: 'm6', from: 'bench-cost', to: 'integrator', kind: 'merge' },
      { id: 'm7', from: 'rev-sec', to: 'synthesizer', kind: 'data' },
      { id: 'rl-1', from: 'bld-1', to: 'bld-1', kind: 'ralph-loop' },
      { id: 'rl-2', from: 'bld-4', to: 'bld-4', kind: 'ralph-loop' },
      { id: 'blk-4', from: 'bld-4', to: 'orch', kind: 'blocker', label: '! quota-limit', active: true },
      { id: 'iv-4', from: 'orch', to: 'bld-4', kind: 'intervention', label: 'route failover', active: true },
    ],
  };

  assertGeometryInvariants(plugin, masterpiece18, 'LR', '18-node-masterpiece');
  assertGeometryInvariants(plugin, masterpiece18, 'TB', '18-node-masterpiece');

  const tl18 = plugin.computeRevealTimeline(masterpiece18);
  assert.equal(tl18.orderedNodeIds.length, 18);
  assert.ok(tl18.totalDurationMs <= 2200, `18-node adaptive reveal ${tl18.totalDurationMs}ms must stay <= 2200ms`);

  // Verify 24-node adaptive reveal also stays <= 2200ms
  const nodes24 = Array.from({ length: 24 }, (_, i) => ({ id: `n${i}`, role: 'builder', title: `Stage ${i}` }));
  const tl24 = plugin.computeRevealTimeline({ nodes: nodes24, layers: [nodes24.map(n => n.id)], edges: [] });
  assert.ok(tl24.totalDurationMs <= 2200, `24-node adaptive reveal ${tl24.totalDurationMs}ms must stay <= 2200ms`);
});

test('V3 renderSafeMarkdown formatting + clickable artifact pills + XSS immunity (zero dangerouslySetInnerHTML)', async () => {
  const { code, plugin } = await instantiateClientPlugin();

  assert.equal(code.includes('dangerouslySetInnerHTML'), false, 'client.js must NEVER use dangerouslySetInnerHTML');

  const clickedFiles = [];
  const md = [
    '## Executive Summary',
    '### Details',
    'Built **verified** pipeline with `artifacts/synthesizer/final-report.md` and inline `npm test`.',
    '- First bullet with **emphasis**',
    '- Second bullet referencing `MEMORY.md`',
    '1. Step one',
    '2. Step two',
    '```js',
    'const x = 42;',
    '```',
    'Malicious payload: <script>alert(1)</script><img src=x onerror=alert(2)>',
  ].join('\n');

  const tree = plugin.renderSafeMarkdown(md, { onFileClick: p => clickedFiles.push(p) });
  assert.ok(tree, 'renderSafeMarkdown must return a React element tree');

  const collectElements = (node, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) {
      for (const item of node) collectElements(item, acc);
      return acc;
    }
    acc.push(node);
    if (node.children) collectElements(node.children, acc);
    return acc;
  };

  const els = collectElements(tree);
  assert.equal(els.some(e => e.type === 'script' || e.type === 'img'), false, 'XSS tags MUST never become real DOM elements');
  assert.equal(els.some(e => e.props?.dangerouslySetInnerHTML), false, 'Rendered tree must never use dangerouslySetInnerHTML');
  assert.ok(els.some(e => e.props?.className === 'af-md-h2'), 'Should render h2 heading');
  assert.ok(els.some(e => e.props?.className === 'af-md-h3'), 'Should render h3 heading');
  assert.ok(els.some(e => e.type === 'ul'), 'Should render unordered list');
  assert.ok(els.some(e => e.type === 'ol'), 'Should render ordered list');
  assert.ok(els.some(e => e.type === 'pre'), 'Should render fenced code block');
  assert.ok(els.some(e => e.type === 'strong'), 'Should render bold emphasis');

  const fileBtns = els.filter(e => e.type === 'button' && e.props?.className === 'af-file-pill');
  assert.equal(fileBtns.length, 2, 'Should detect both artifact file path pills');
  fileBtns[0].props.onClick({ stopPropagation: () => {} });
  fileBtns[1].props.onClick({ stopPropagation: () => {} });
  assert.deepEqual(clickedFiles, ['artifacts/synthesizer/final-report.md', 'MEMORY.md']);
});

test('V3 formatEtaRange, fallback banner rules, post-launch hidden quota editor, morphing controls & inspector width clamp', async () => {
  const { plugin } = await instantiateClientPlugin();
  const ruT = k => plugin.LOCALES.ru[k] ?? k;

  // formatEtaRange
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: 0, confidence: 'high', phaseLabel: 'completed' }, 'ru', 'completed'), null);
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: 60_000, confidence: 'calibrating' }, 'ru', 'running'), 'Оцениваем…');
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: 60_000, confidence: 'calibrating' }, 'en', 'running'), 'Estimating…');
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: null, confidence: 'none' }, 'ru', 'blocked'), null);
  assert.equal(plugin.formatEtaRange(null, 'ru', 'running'), 'Оцениваем…');
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: 900_000, estimatedMinMs: 720_000, estimatedMaxMs: 1_080_000, confidence: 'medium' }, 'ru', 'running'), '~12–18 мин');
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: 900_000, estimatedMinMs: 720_000, estimatedMaxMs: 1_080_000, confidence: 'medium' }, 'en', 'running'), '~12–18m');
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: 5_100_000, estimatedMinMs: 4_200_000, estimatedMaxMs: 6_000_000, confidence: 'low' }, 'ru', 'running'), '~1ч 10м – 1ч 40м');
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: 5_100_000, estimatedMinMs: 4_200_000, estimatedMaxMs: 6_000_000, confidence: 'low' }, 'en', 'running'), '~1h 10m – 1h 40m');
  assert.equal(plugin.formatEtaRange({ estimatedRemainingMs: 15_000, estimatedMinMs: 10_000, estimatedMaxMs: 25_000, confidence: 'high' }, 'ru', 'running'), '<1 мин');

  // Fallback banner visibility rules
  assert.equal(plugin.shouldShowFallbackBanner({ id: 'r1', status: 'planning', planMeta: { usedFallback: true } }), false);
  assert.equal(plugin.shouldShowFallbackBanner({ id: 'r1', status: 'running', planMeta: { usedFallback: true } }), false);
  assert.equal(plugin.shouldShowFallbackBanner({ id: 'r1', status: 'completed', planMeta: { usedFallback: true } }), false);
  assert.equal(plugin.shouldShowFallbackBanner({ id: 'r1', status: 'awaiting-approval', planMeta: { usedFallback: true } }), true);
  assert.equal(plugin.shouldShowFallbackBanner({ id: 'r1', status: 'blocked', planMeta: { usedFallback: true } }), true);
  assert.equal(plugin.shouldShowFallbackBanner({ id: 'r1', status: 'awaiting-approval', planMeta: { usedFallback: true } }, new Set(['r1'])), false);

  // Inspector width clamping
  assert.equal(plugin.clampInspectorWidth(120, 1400), 300);
  assert.equal(plugin.clampInspectorWidth(999, 1400), 680);
  assert.equal(plugin.clampInspectorWidth(480, 1400), 480);
  assert.equal(plugin.clampInspectorWidth(500, 700), 380, 'Narrow container keeps >= 320px for canvas');
  assert.equal(plugin.clampInspectorWidth(Number.NaN, 1400), 400);

  // Render FactoryRunWorkspace across running, paused, completed, awaiting-approval
  const findAll = (node, pred, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) {
      for (const c of node) findAll(c, pred, acc);
      return acc;
    }
    if (typeof node.type === 'function') {
      return findAll(node.type(node.props ?? {}), pred, acc);
    }
    if (pred(node)) acc.push(node);
    if (node.children) findAll(node.children, pred, acc);
    return acc;
  };

  const mockStore = {
    getSnapshot: () => ({ settings: {}, events: [], artifactsByRunId: {}, artifactContentCache: {} }),
    subscribe: () => () => {},
    showToast: () => {},
    runAction: async () => null,
    loadRunArtifacts: async () => null,
    loadArtifactContent: async () => null,
  };
  const baseRun = {
    id: 'run-ui-check',
    shortTitle: 'Тест UI',
    objective: 'Проверка баннера и кнопок',
    limitMode: 'quota',
    planMeta: { usedFallback: true, plannerError: 'timeout' },
    progress: { progressPercent: 40, completedWorkers: 1, totalWorkers: 3, estimatedRemainingMs: 900_000, estimatedMinMs: 720_000, estimatedMaxMs: 1_080_000, confidence: 'medium' },
    graph: { title: 'Test', layers: [['n1']], nodes: [{ id: 'n1', role: 'builder', title: 'Stage 1', status: 'running' }], edges: [] },
    incidents: [],
    interventions: [],
    createdAt: Date.now() - 30_000,
    startedAt: Date.now() - 25_000,
  };

  // Running: NO fallback banner, YES mid-run clickable limits chip (v0.7.0 live update_limits), YES morphing pause & stop icons
  const runningTree = plugin.FactoryRunWorkspace({ run: { ...baseRun, status: 'running' }, catalog: {}, store: mockStore, fullScreen: true, t: ruT });
  assert.equal(findAll(runningTree, n => n.props?.['data-af-fallback-banner'] === 'true').length, 0, 'Running run must hide fallback banner');
  assert.equal(findAll(runningTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('af-chip-btn')).length, 1, 'Running run must expose mid-run clickable limits chip');
  assert.equal(findAll(runningTree, n => n.props?.['data-af-morph'] === 'pause').length, 1, 'Running run must render morphing Pause icon');
  assert.equal(findAll(runningTree, n => n.props?.['data-af-morph'] === 'stop').length, 1, 'Running run must render morphing Stop icon');
  assert.equal(findAll(runningTree, n => n.props?.className?.includes?.('af-resizer')).length, 1, 'FullScreen workspace must render resizable splitter');

  // Paused: morphing button switches to Play!
  const pausedTree = plugin.FactoryRunWorkspace({ run: { ...baseRun, status: 'paused' }, catalog: {}, store: mockStore, fullScreen: true, t: ruT });
  assert.equal(findAll(pausedTree, n => n.props?.['data-af-morph'] === 'play').length, 1, 'Paused run must render morphing Play icon');

  // Completed: NO fallback banner, NO interactive limits button
  const doneTree = plugin.FactoryRunWorkspace({ run: { ...baseRun, status: 'completed', endedAt: Date.now() }, catalog: {}, store: mockStore, fullScreen: true, t: ruT });
  assert.equal(findAll(doneTree, n => n.props?.['data-af-fallback-banner'] === 'true').length, 0, 'Completed run must hide fallback banner');
  assert.equal(findAll(doneTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('af-chip-btn')).length, 0, 'Completed run must hide interactive limits button');

  // Awaiting approval: YES single-row fallback banner + YES interactive limits chip button!
  const reviewTree = plugin.FactoryRunWorkspace({ run: { ...baseRun, status: 'awaiting-approval' }, catalog: {}, store: mockStore, fullScreen: true, t: ruT });
  assert.equal(findAll(reviewTree, n => n.props?.['data-af-fallback-banner'] === 'true').length, 1, 'Awaiting-approval fallback run must show dismissible fallback banner');
  assert.equal(findAll(reviewTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('af-chip-btn')).length, 1, 'Awaiting-approval run must allow configuring limits');
});

test('V3 Store Remote events (route:failover, observer:checkpoint, narrator:updated) + Intake/Artifacts API + full V3 components, 8 templates, Rules of Hooks & synthetic persisted fixture', async () => {
  const code = await readFile(clientPath, 'utf8');
  const { BUILTIN_BLUEPRINTS } = await import('../core/domain/blueprints.js');
  const { sandbox, mockReact, getLoaded } = loadClientModule();

  const stream = mockRemote();

  const fetchCalls = [];
  const sampleV3Run = {
    id: 'af-v3-demo',
    sessionId: 'sess-v3',
    shortTitle: 'AI-скилл Telegram',
    objective: 'Создать и проверить AI-скилл',
    status: 'completed',
    ambitionMode: 'masterpiece',
    qualityPreset: 'balanced',
    approvalMode: 'review',
    limitMode: 'none',
    digest: {
      headline: 'Скилл собран и прошёл holdout-бенчмарки',
      summaryBullets: ['Проверена точность на 40 кейсах', 'Собран `artifacts/synthesizer/final-report.md`'],
      primaryDeliverables: ['artifacts/synthesizer/final-report.md', 'artifacts/builder/SKILL.md'],
      statusNarrative: '6/6 stages completed · 2 deliverable(s)',
    },
    memory: {
      verifiedFacts: ['Средний расход контекста < 1.2K токенов'],
      decisions: ['Использована прогрессивная загрузка карточек'],
      constraintsAndAccess: ['Только черновики — без реальных отправок'],
      producedArtifacts: ['artifacts/synthesizer/final-report.md', 'MEMORY.md'],
      openRisks: [],
    },
    observerCheckpoints: [
      { id: 'obs-1', at: Date.now() - 10_000, trigger: 'layer-completed', layerIndex: 2, action: 'insert_stage', summary: 'Anti-paper-only guard inserted benchmark stage' },
    ],
    graph: {
      title: 'AI Skill Factory',
      version: 1,
      layers: [['orch'], ['b1'], ['syn']],
      nodes: [
        { id: 'orch', role: 'orchestrator', tier: 'meta', title: 'Orchestrator', status: 'completed', attempts: [], learnings: [] },
        {
          id: 'b1', role: 'builder', tier: 'execution', title: 'Skill Implementer', status: 'completed',
          route: { provider: 'codex', model: 'gpt-6.2', reasoningEffort: 'high' },
          humanSummary: {
            headline: 'Реализован SKILL.md и 3 вспомогательных скрипта',
            bullets: ['Пройдены все 12 юнит-тестов', 'Артефакт сохранён в `artifacts/builder/SKILL.md`'],
            deliverables: ['artifacts/builder/SKILL.md'],
            criticSummary: 'Blind critic approved.',
          },
          attempts: [], learnings: [],
        },
        { id: 'syn', role: 'synthesizer', tier: 'delivery', title: 'Delivery Judge', status: 'completed', attempts: [], learnings: [] },
      ],
      edges: [
        { id: 'e1', from: 'orch', to: 'b1', kind: 'data' },
        { id: 'e2', from: 'b1', to: 'syn', kind: 'data' },
      ],
    },
    incidents: [],
    interventions: [],
    timeline: [],
    createdAt: Date.now() - 120_000,
    startedAt: Date.now() - 115_000,
    endedAt: Date.now() - 5_000,
    updatedAt: Date.now() - 5_000,
  };

  sandbox.fetch = async (url, init) => {
    fetchCalls.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
    if (url.startsWith('/api/agent-factory/intake')) {
      const body = JSON.parse(init.body);
      if (body.action === 'finalize') {
        return { ok: true, status: 200, json: async () => ({ ok: true, intakeId: body.intakeId, contract: { intakeId: body.intakeId, ambitionMode: 'masterpiece', deliverables: ['implementation'] } }) };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          intake: {
            intakeId: 'intake-1',
            assistantMessage: 'Задача понятна — настроим **артефакты**.',
            recommendedAmbition: 'masterpiece',
            detectedCapabilities: { gitRepo: true, telegram: true, webSearch: true, shell: true, filesystem: true, testRunners: ['node --test'], mcpServers: ['telegram'], availableModelsCount: 14 },
            controls: [
              { id: 'deliverables', kind: 'multi-select', label: 'Ожидаемые результаты', options: [{ id: 'implementation', label: 'Код', selected: true }, { id: 'benchmarks', label: 'Бенчмарки', selected: true }], value: ['implementation', 'benchmarks'] },
              { id: 'permissions', kind: 'toggles', label: 'Разрешения', items: [{ id: 'draftsOnly', label: 'Только черновики', value: true }], value: { draftsOnly: true } },
              { id: 'reviewRigor', kind: 'segmented', label: 'Жёсткость приёмки', options: [{ id: 'standard', label: 'Стандарт' }, { id: 'adversarial', label: 'Адверсариал' }], value: 'adversarial' },
              { id: 'parallelism', kind: 'slider', label: 'Параллельность', min: 1, max: 12, step: 1, value: 8 },
            ],
            followUpQuestions: ['Какие метрики проверить?'],
            messages: [{ role: 'assistant', text: 'Готовы к настройке **фабрики**.', at: Date.now() }],
          },
        }),
      };
    }
    if (url.startsWith('/api/agent-factory/artifacts?')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          runId: 'af-v3-demo',
          rootDir: '/tmp/.dsh-factory/runs/af-v3-demo',
          exists: true,
          totalFiles: 3,
          totalBytes: 4200,
          primaryEntryPath: 'artifacts/synthesizer/final-report.md',
          categories: {
            primary: [{ relPath: 'artifacts/synthesizer/final-report.md', name: 'final-report.md', sizeBytes: 2100, language: 'markdown', sensitive: false }],
            reusable_tools: [{ relPath: 'artifacts/builder/SKILL.md', name: 'SKILL.md', sizeBytes: 1500, language: 'markdown', sensitive: false }],
            benchmarks: [],
            data_evidence: [],
            meta: [{ relPath: 'MEMORY.md', name: 'MEMORY.md', sizeBytes: 600, language: 'markdown', sensitive: false }],
          },
          files: [
            { relPath: 'artifacts/synthesizer/final-report.md', name: 'final-report.md', sizeBytes: 2100, language: 'markdown', sensitive: false },
            { relPath: 'artifacts/builder/SKILL.md', name: 'SKILL.md', sizeBytes: 1500, language: 'markdown', sensitive: false },
            { relPath: 'MEMORY.md', name: 'MEMORY.md', sizeBytes: 600, language: 'markdown', sensitive: false },
          ],
        }),
      };
    }
    if (url.startsWith('/api/agent-factory/artifact-content?')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          runId: 'af-v3-demo',
          artifact: {
            relPath: 'artifacts/synthesizer/final-report.md',
            absolutePath: '/tmp/.dsh-factory/runs/af-v3-demo/artifacts/synthesizer/final-report.md',
            name: 'final-report.md',
            sizeBytes: 2100,
            truncated: false,
            isBinary: false,
            language: 'markdown',
            category: 'primary',
            sensitive: false,
            content: '## Финальный отчёт\n\n- Всё проверено с `MEMORY.md`',
          },
        }),
      };
    }
    return {
      ok: true, status: 200,
      json: async () => ({
        ok: true,
        settings: {
          defaultQualityPreset: 'balanced',
          defaultApprovalMode: 'review',
          defaultLimitMode: 'none',
          defaultAmbitionMode: 'auto',
          defaultRunTimeoutMs: 172_800_000,
          defaultPlannerTimeoutMs: 900_000,
          enableNarrator: true,
          narratorRoute: null,
          enableFlowObserver: true,
          enableAutoSessionRename: true,
          enableHotFailover: true,
          defaultBudgetUsd: 25,
          defaultMaxTokens: 0,
          defaultMaxRounds: 6,
          maxParallelNodes: 6,
          worktreeDeliveryMode: 'working-tree',
          autoOpenRightbar: true,
          useWorktreesForParallelCode: true,
          cleanupWorktreesOnFinish: true,
          quotaAwareAutoRouting: true,
          quotaGuardPercent: 15,
          roleRoutes: {},
          providerQuotaLimits: {},
        },
        sessionMode: { armed: false, qualityPreset: 'balanced', approvalMode: 'review', ambitionMode: 'auto', roleOverrides: {} },
        catalog: { quotaConnected: false, quotaProviders: [], providers: [], models: [] },
        activeRun: sampleV3Run,
        recentRuns: [{
          id: sampleV3Run.id,
          shortTitle: sampleV3Run.shortTitle,
          title: sampleV3Run.graph.title,
          objective: sampleV3Run.objective,
          status: 'completed',
          ambitionMode: 'masterpiece',
          completedNodes: 3,
          nodeCount: 3,
          totalTokens: 54_000,
          cacheHitRatio: 0.62,
          durationMs: 110_000,
          modelsUsed: ['codex/gpt-6.2'],
          defectsCaught: 2,
          digestHeadline: sampleV3Run.digest.headline,
          primaryArtifactPath: 'artifacts/synthesizer/final-report.md',
          artifactCount: 3,
          reusableAssetCount: 1,
          createdAt: sampleV3Run.createdAt,
        }],
        blueprints: BUILTIN_BLUEPRINTS,
      }),
    };
  };

  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  const plugin = getLoaded().factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected require: ${id}`);
  });

  const strictRuT = (key) => {
    assert.ok(key in plugin.LOCALES.ru, `Missing RU localization key: "${key}"`);
    return plugin.LOCALES.ru[key];
  };
  const strictEnT = (key) => {
    assert.ok(key in plugin.LOCALES.en, `Missing EN localization key: "${key}"`);
    return plugin.LOCALES.en[key];
  };

  const slots = new Map();
  const effects = [];
  const dshOpened = [];
  plugin.mountFactory({
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); },
    locale: { register: () => () => {}, bind: () => strictRuT },
    slots: {
      inject: (_n, fn) => fn(),
      register: (meta, Component) => { slots.set(`${meta.name}:${meta.id || meta.key || ''}`, { meta, Component }); },
    },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTabIn: () => {}, openTab: () => {}, openResourceIn: (sid, addr) => dshOpened.push({ sid, addr }) },
    layout: { selectPanel: () => {} },
    shortcuts: { register: () => () => {} },
    get(k) { return this[k]; },
  }, stream.follow);

  await new Promise(r => setTimeout(r, 15));
  const { store, onOpenInDsh, onSendToChat } = slots.get('main:agent-factory-studio').meta.inject();

  // Exercise V3 Store APIs: Intake start -> reply -> finalize & Artifacts list -> content
  const intakeState = await store.startIntake({ objective: 'Build a skill', ambitionMode: 'auto', lang: 'ru' });
  assert.equal(intakeState.intakeId, 'intake-1');
  const fin = await store.finalizeIntake({ intakeId: 'intake-1', controlValues: intakeState.controlValues, ambitionMode: 'masterpiece' });
  assert.equal(fin.contract.ambitionMode, 'masterpiece');
  const listing = await store.loadRunArtifacts('af-v3-demo');
  assert.equal(listing.primaryEntryPath, 'artifacts/synthesizer/final-report.md');
  const artFile = await store.loadArtifactContent('af-v3-demo', 'artifacts/synthesizer/final-report.md');
  assert.ok(artFile.content.includes('Финальный отчёт'));

  // Exercise V3 Remote events: route:failover, observer:checkpoint, narrator:updated
  stream.emit('route:failover', { runId: 'af-v3-demo', nodeId: 'b1', from: { model: 'gpt-6.2' }, to: { model: 'gemini-4-neon' } }, '101');
  assert.ok(store.getSnapshot().toast?.message?.includes('gemini-4-neon'), 'route:failover must trigger calm localized toast');
  stream.emit('observer:checkpoint', { runId: 'af-v3-demo', checkpoint: { id: 'obs-2', at: Date.now(), action: 'ok', summary: 'Layer 3 healthy' } }, '102');
  assert.equal(store.getSnapshot().runsById['af-v3-demo'].observerCheckpoints.length, 2);
  stream.emit('narrator:updated', { runId: 'af-v3-demo', digest: { headline: 'Обновлённый дайджест', summaryBullets: ['Готово'], primaryDeliverables: [] } }, '103');
  assert.equal(store.getSnapshot().runsById['af-v3-demo'].digest.headline, 'Обновлённый дайджест');

  // Verify openArtifactInDsh calls sidebarRight.openResourceIn with dsh-resource:// URI
  onOpenInDsh(sampleV3Run, 'artifacts/synthesizer/final-report.md');
  assert.equal(dshOpened.length, 1);
  assert.ok(dshOpened[0].addr.startsWith('dsh-resource://file/session/sess-v3/'));

  const flattenText = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(flattenText).join(' ');
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return flattenText(node.type(node.props ?? {}));
      return flattenText(node.children);
    }
    return '';
  };

  // Smoke render Studio (defaults to Launchpad since sampleV3Run is completed, showing latest run pill!)
  const studioText = flattenText(plugin.FactoryStudioPage({ store, onOpenInDsh, onSendToChat, t: strictRuT }));
  assert.ok(studioText.includes(plugin.LOCALES.ru['launchpad.title']), 'Studio must open on Launchpad when no live run is active');
  assert.ok(studioText.includes('AI-скилл Telegram'), 'Launchpad must show subtle Latest Run pill');
  assert.ok(studioText.includes(plugin.LOCALES.ru['ambition.masterpiece']), 'Launchpad must render Ambition cards');

  // Smoke render A2UIIntakePanel (all 4 control kinds + capabilities)
  const intakeText = flattenText(plugin.A2UIIntakePanel({ intake: intakeState, blueprints: BUILTIN_BLUEPRINTS, t: strictRuT }));
  assert.ok(intakeText.includes('Telegram MCP'));
  assert.ok(intakeText.includes('Ожидаемые результаты'));
  assert.ok(intakeText.includes('Разрешения'));
  assert.ok(intakeText.includes('Жёсткость приёмки'));
  assert.ok(intakeText.includes('Параллельность'));
  assert.ok(intakeText.includes(plugin.LOCALES.ru['intake.buildPlan']));

  // Smoke render ArtifactsPanel (spotlight + categories + inline Markdown preview)
  const artText = flattenText(plugin.ArtifactsPanel({ run: sampleV3Run, store, onOpenInDsh, onSendToChat, t: strictRuT }));
  assert.ok(artText.includes(plugin.LOCALES.ru['artifacts.primarySpotlight']));
  assert.ok(artText.includes('final-report.md'));
  assert.ok(artText.includes('Финальный отчёт'));

  // Smoke render FactoryRunsHub (expandable mission dossiers)
  const runsText = flattenText(plugin.FactoryRunsHub({ snap: store.getSnapshot(), store, onOpenInDsh, onSendToChat, t: strictRuT }));
  assert.ok(runsText.includes('AI-скилл Telegram'));
  assert.ok(runsText.includes(plugin.LOCALES.ru['ambition.masterpiece']));

  // Smoke render GraphInspector (null selection -> updated digest from Remote; node selection -> humanSummary; edge selection)
  const liveV3Run = store.getSnapshot().runsById['af-v3-demo'];
  const inspDigestText = flattenText(plugin.GraphInspector({ run: liveV3Run, selected: null, catalog: {}, store, nowTick: Date.now(), t: strictRuT }));
  assert.ok(inspDigestText.includes('Обновлённый дайджест'));
  const inspNodeText = flattenText(plugin.GraphInspector({ run: liveV3Run, selected: { kind: 'node', id: 'b1' }, catalog: {}, store, nowTick: Date.now(), t: strictRuT }));
  assert.ok(inspNodeText.includes('Реализован SKILL.md'));
  const inspEdgeText = flattenText(plugin.GraphInspector({ run: liveV3Run, selected: { kind: 'edge', id: 'e1' }, catalog: {}, store, nowTick: Date.now(), t: strictRuT }));
  assert.ok(inspEdgeText.includes('Skill Implementer'));

  // Smoke render all 8 bilingual templates localization in BOTH RU and EN
  assert.equal(BUILTIN_BLUEPRINTS.length, 8);
  for (const bp of BUILTIN_BLUEPRINTS) {
    const ruBp = plugin.localizeBlueprint(bp, 'ru');
    const enBp = plugin.localizeBlueprint(bp, 'en');
    assert.ok(ruBp.name && ruBp.description && ruBp.bestFor && ruBp.deliverables, `RU localization complete for ${bp.id}`);
    assert.ok(enBp.name && enBp.description && enBp.bestFor && enBp.deliverables, `EN localization complete for ${bp.id}`);
    assert.notEqual(ruBp.name, enBp.name, `RU and EN names should be distinct for ${bp.id}`);
  }

  // Smoke render FactorySettingsPage V3 controls in both RU and EN
  const settingsRu = flattenText(plugin.FactorySettingsPage({ store, t: strictRuT, view: 'full' }));
  assert.ok(settingsRu.includes(plugin.LOCALES.ru['settings.v3Title']));
  assert.ok(settingsRu.includes(plugin.LOCALES.ru['settings.runTimeoutLabel']));
  assert.ok(settingsRu.includes(plugin.LOCALES.ru['settings.plannerTimeoutLabel']));
  assert.ok(settingsRu.includes(plugin.LOCALES.ru['settings.enableNarrator']));
  assert.ok(settingsRu.includes(plugin.LOCALES.ru['settings.enableFlowObserver']));
  assert.ok(settingsRu.includes(plugin.LOCALES.ru['settings.enableHotFailover']));
  const settingsEn = flattenText(plugin.FactorySettingsPage({ store, t: strictEnT, view: 'full' }));
  assert.ok(settingsEn.includes(plugin.LOCALES.en['settings.v3Title']));

  // Rules of Hooks check across null -> populated transitions for V3 components!
  const { sandbox: hBox, mockReact: hReact, getLoaded: getHLoaded } = loadClientModule();
  let hookCount = 0;
  hReact.useState = init => { hookCount += 1; return [typeof init === 'function' ? init() : init, () => {}]; };
  hReact.useEffect = () => { hookCount += 1; };
  hReact.useMemo = fn => { hookCount += 1; return fn(); };
  hReact.useCallback = fn => { hookCount += 1; return fn; };
  hReact.useRef = init => { hookCount += 1; return { current: init }; };
  hReact.useSyncExternalStore = (_s, g) => { hookCount += 1; return g(); };
  vm.runInNewContext(code, hBox, { filename: 'client.js' });
  const hPlugin = getHLoaded().factory(id => (id === 'react' ? hReact : null));

  const checkHookParity = (name, renderNull, renderFull) => {
    hookCount = 0;
    renderNull();
    const cNull = hookCount;
    hookCount = 0;
    renderFull();
    const cFull = hookCount;
    assert.equal(cNull, cFull, `${name}: Rules of Hooks parity violated (${cNull} vs ${cFull})`);
  };

  checkHookParity('A2UIIntakePanel',
    () => hPlugin.A2UIIntakePanel({ intake: null, t: strictRuT }),
    () => hPlugin.A2UIIntakePanel({ intake: intakeState, blueprints: BUILTIN_BLUEPRINTS, t: strictRuT }));
  checkHookParity('ArtifactsPanel',
    () => hPlugin.ArtifactsPanel({ run: null, store, t: strictRuT }),
    () => hPlugin.ArtifactsPanel({ run: sampleV3Run, store, t: strictRuT }));
  checkHookParity('FactoryRunWorkspace',
    () => hPlugin.FactoryRunWorkspace({ run: null, catalog: {}, store, t: strictRuT }),
    () => hPlugin.FactoryRunWorkspace({ run: sampleV3Run, catalog: {}, store, t: strictRuT }));
  checkHookParity('GraphInspector',
    () => hPlugin.GraphInspector({ run: null, selected: null, catalog: {}, store, nowTick: Date.now(), t: strictRuT }),
    () => hPlugin.GraphInspector({ run: sampleV3Run, selected: { kind: 'node', id: 'b1' }, catalog: {}, store, nowTick: Date.now(), t: strictRuT }));

  // Persisted fixture smoke render (synthetic workspace path; never reads the local workstation profile).
  const persistedFixture = {
    id: 'af-fixture-run-1',
    sessionId: 'sess-fixture',
    workspaceRoot: '/Users/example/project',
    artifactsDir: '/Users/example/project/.dsh-factory/runs/af-fixture-run-1/artifacts',
    status: 'completed',
    graph: sampleV3Run.graph,
  };
  const fixtureRendered = flattenText(plugin.FactoryRunWorkspace({ run: persistedFixture, catalog: {}, store, fullScreen: true, t: strictRuT }));
  assert.ok(fixtureRendered.length > 0, 'Persisted fixture run must render cleanly');
  const fixtureDash = flattenText(plugin.FactoryDashboard({ run: persistedFixture, catalog: {}, liveProgress: plugin.computeLiveProgress(persistedFixture), nowTick: Date.now(), t: strictRuT }));
  assert.ok(fixtureDash.length > 0, 'Persisted fixture Dashboard must render cleanly');

  for (const dispose of effects) dispose();
});

test('V3 Blind Review Regressions (P1 #1-#6 & P2 #8-#11)', async () => {
  const { code, plugin } = await instantiateClientPlugin();
  const { BUILTIN_BLUEPRINTS, instantiateBlueprint } = await import('../core/domain/blueprints.js');
  const strictRuT = k => (k === '_lang' ? 'ru' : (plugin.LOCALES.ru[k] ?? k));

  const collectElements = (node, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) {
      for (const item of node) collectElements(item, acc);
      return acc;
    }
    acc.push(node);
    if (node.children) collectElements(node.children, acc);
    return acc;
  };
  const flattenText = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(flattenText).join(' ');
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return flattenText(node.type(node.props ?? {}));
      return flattenText(node.children);
    }
    return '';
  };

  // --- P1 #1: buildDshResourceAddress segment encoding + absolute // form + openArtifactInDsh honest toast ---
  const wsRun = {
    id: 'af-mxhybdx9-0b0d37',
    sessionId: 'sess-ws',
    workspaceRoot: '/Users/example/project',
    artifactsDir: '/Users/example/project/.dsh-factory/runs/af-mxhybdx9-0b0d37/artifacts',
  };
  const wsAddr = plugin.buildDshResourceAddress(wsRun, 'artifacts/synthesizer/отчёт v2:final.md');
  assert.equal(
    wsAddr,
    'dsh-resource://file/session/sess-ws/.dsh-factory/runs/af-mxhybdx9-0b0d37/artifacts/synthesizer/%D0%BE%D1%82%D1%87%D1%91%D1%82%20v2:final.md',
    'Workspace path must encode per segment without %2F, preserve :, and never duplicate /artifacts/artifacts/',
  );
  assert.equal(wsAddr.includes('%2F'), false);
  assert.equal(wsAddr.includes('/artifacts/artifacts/'), false);

  const tmpRun = {
    id: 'af-mxgm3oac-a51cb2',
    sessionId: 'sess-tmp',
    workspaceRoot: null,
    artifactsDir: '/tmp/dsh-factory/runs/af-mxgm3oac-a51cb2/artifacts',
  };
  const tmpAddr = plugin.buildDshResourceAddress(tmpRun, 'LEARNINGS.md');
  assert.equal(
    tmpAddr,
    'dsh-resource://file/session/sess-tmp//tmp/dsh-factory/runs/af-mxgm3oac-a51cb2/LEARNINGS.md',
    'Out-of-workspace /tmp path must use DSH absolute // form',
  );

  const externalAbsAddr = plugin.buildDshResourceAddress(wsRun, '/tmp/export/summary.md — Full summary');
  assert.equal(
    externalAbsAddr,
    'dsh-resource://file/session/sess-ws//tmp/export/summary.md',
    'Absolute path outside workspaceRoot must strip commentary and preserve leading / with //',
  );

  assert.equal(plugin.buildDshResourceAddress({ id: 'af-x', sessionId: null }, 'report.md'), null);

  // Verify openArtifactInDsh honest fallback when sidebarRight is missing vs available
  {
    const { sandbox, mockReact, getLoaded } = loadClientModule();
    sandbox.fetch = async () => ({ ok: true, json: async () => ({ ok: true, recentRuns: [], blueprints: [], catalog: {} }) });
    vm.runInNewContext(code, sandbox, { filename: 'client.js' });
    const p2 = getLoaded().factory(id => (id === 'react' ? mockReact : null));
    let studioProps = null;
    const effects = [];
    const ctxNoSr = {
      slots: {
        inject: (_s, f) => f(),
        register: (cfg) => {
          if (cfg.name === 'main' && typeof cfg.inject === 'function') studioProps = cfg.inject();
          return () => {};
        },
      },
      locale: { register: () => () => {}, bind: () => strictRuT },
      effect: fn => effects.push(fn()),
      get: () => null,
    };
    p2.mountFactory(ctxNoSr, mockRemote().follow);
    let fallbackCalled = false;
    const openedOk = studioProps.onOpenInDsh(wsRun, 'artifacts/synthesizer/final-report.md', () => { fallbackCalled = true; });
    assert.equal(openedOk, false, 'Must return false when sidebarRight is unavailable');
    assert.equal(fallbackCalled, true, 'Must invoke inline fallback when sidebarRight is unavailable');
    assert.equal(studioProps.store.getSnapshot().toast?.tone, 'info', 'Must NOT show fake success toast when sidebarRight is absent');
    for (const d of effects) d();
  }

  // Verify openArtifactInDsh emits exact non-duplicated URIs to sidebarRight.openResourceIn (with and without explicit artifactsDir)
  {
    const { sandbox, mockReact, getLoaded } = loadClientModule();
    sandbox.fetch = async () => ({ ok: true, json: async () => ({ ok: true, recentRuns: [], blueprints: [], catalog: {} }) });
    vm.runInNewContext(code, sandbox, { filename: 'client.js' });
    const p3 = getLoaded().factory(id => (id === 'react' ? mockReact : null));
    let studioProps = null;
    const openedCalls = [];
    const effects = [];
    const ctxWithSr = {
      slots: {
        inject: (_s, f) => f(),
        register: (cfg) => {
          if (cfg.name === 'main' && typeof cfg.inject === 'function') studioProps = cfg.inject();
          return () => {};
        },
      },
      locale: { register: () => () => {}, bind: () => strictRuT },
      effect: fn => effects.push(fn()),
      get: (k) => (k === 'sidebarRight' ? { openResourceIn: (sid, addr) => { openedCalls.push({ sid, addr }); return true; } } : null),
    };
    p3.mountFactory(ctxWithSr, mockRemote().follow);
    assert.equal(studioProps.onOpenInDsh(wsRun, 'artifacts/synthesizer/final-report.md'), true);
    assert.equal(studioProps.onOpenInDsh(wsRun, 'artifacts/synthesizer/final-report.md', null, { rootDir: wsRun.artifactsDir }), true);
    assert.equal(studioProps.onOpenInDsh(tmpRun, 'LEARNINGS.md'), true);
    assert.equal(studioProps.onOpenInDsh(tmpRun, 'LEARNINGS.md', null, { rootDir: tmpRun.artifactsDir }), true);
    assert.equal(openedCalls[0].addr, 'dsh-resource://file/session/sess-ws/.dsh-factory/runs/af-mxhybdx9-0b0d37/artifacts/synthesizer/final-report.md');
    assert.equal(openedCalls[1].addr, 'dsh-resource://file/session/sess-ws/.dsh-factory/runs/af-mxhybdx9-0b0d37/artifacts/synthesizer/final-report.md');
    assert.equal(openedCalls[2].addr, 'dsh-resource://file/session/sess-tmp//tmp/dsh-factory/runs/af-mxgm3oac-a51cb2/LEARNINGS.md');
    assert.equal(openedCalls[3].addr, 'dsh-resource://file/session/sess-tmp//tmp/dsh-factory/runs/af-mxgm3oac-a51cb2/LEARNINGS.md');
    for (const d of effects) d();
  }

  // --- P1 #2: resolveArtifactPathInListing + ArtifactsPanel waiting for listing + FactoryRunsHub files[0] fallback ---
  const demoListing = {
    runId: 'af-1',
    rootDir: '/tmp/dsh-factory/runs/af-1',
    primaryEntryPath: null,
    files: [
      { relPath: 'LEARNINGS.md', name: 'LEARNINGS.md', absolutePath: '/tmp/dsh-factory/runs/af-1/LEARNINGS.md', sizeBytes: 420 },
      { relPath: 'artifacts/synthesizer/final-report.md', name: 'final-report.md', absolutePath: '/tmp/dsh-factory/runs/af-1/artifacts/synthesizer/final-report.md', sizeBytes: 2100 },
    ],
    categories: { primary: [], reusable_tools: [], benchmarks: [], data_evidence: [], meta: [] },
  };
  assert.equal(plugin.resolveArtifactPathInListing('final-report.md — Full synthesis', demoListing), 'artifacts/synthesizer/final-report.md');
  assert.equal(plugin.resolveArtifactPathInListing('`artifacts/synthesizer/final-report.md` (verified)', demoListing), 'artifacts/synthesizer/final-report.md');
  assert.equal(plugin.resolveArtifactPathInListing('/tmp/dsh-factory/runs/af-1/LEARNINGS.md', demoListing), 'LEARNINGS.md');

  // FactoryRunsHub fallback to listing.files[0] when primaryEntryPath is null (e.g. V1 af-mxgm3oac)
  {
    const { sandbox, mockReact, getLoaded } = loadClientModule();
    let expandedState = new Set(['af-1']);
    let updaterInvocations = 0;
    const loadArtifactCalls = [];
    mockReact.useState = (init) => {
      if (typeof init === 'function' && typeof init()?.has === 'function') {
        return [expandedState, (updater) => {
          // Simulate React StrictMode double-invoking the state updater function!
          updaterInvocations += 1;
          expandedState = updater(expandedState);
          updater(new Set());
        }];
      }
      return [typeof init === 'function' ? init() : init, () => {}];
    };
    vm.runInNewContext(code, sandbox, { filename: 'client.js' });
    const pHub = getLoaded().factory(id => (id === 'react' ? mockReact : null));
    const mockStore = {
      loadRunArtifacts: (id) => { loadArtifactCalls.push(id); },
      loadArtifactContent: () => {},
      showToast: () => {},
    };
    const hubSnap = {
      recentRuns: [{ id: 'af-1', title: 'V1 Run', status: 'blocked', nodeCount: 4, completedNodes: 1, totalTokens: 1000 }],
      artifactsByRunId: { 'af-1': { loading: false, error: null, data: demoListing } },
      artifactContentCache: {},
    };
    const hubTree = pHub.FactoryRunsHub({ snap: hubSnap, store: mockStore, t: strictRuT });
    const hubText = flattenText(hubTree);
    assert.ok(hubText.includes('LEARNINGS.md'), 'RunsHub must fall back to listing.files[0] when primaryEntryPath is null');
    assert.equal(hubText.includes(plugin.LOCALES.ru['runs.noArtifactsYet']), false, 'RunsHub must NOT claim no files on disk when listing.files is non-empty');

    // --- P1 #4: toggleExpand pure React updater (side effect outside setExpandedIds) ---
    expandedState = new Set();
    const collapsedTree = pHub.FactoryRunsHub({ snap: hubSnap, store: mockStore, t: strictRuT });
    const expandBtn = collectElements(collapsedTree).find(el => el.type === 'button' && el.props?.className === 'af-run-head');
    assert.ok(expandBtn, 'Expand button must exist');
    expandBtn.props.onClick();
    assert.equal(updaterInvocations, 1);
    assert.deepEqual(loadArtifactCalls, ['af-1'], 'loadRunArtifacts must be called exactly ONCE outside state updater even under StrictMode double-invoke');
  }

  // ArtifactsPanel waits for listing before calling loadArtifactContent for initialRelPath
  {
    const { sandbox, mockReact, getLoaded } = loadClientModule();
    const contentLoads = [];
    const listingLoads = [];
    let stateVals = [];
    let idx = 0;
    mockReact.useState = (init) => {
      const i = idx++;
      if (!(i in stateVals)) stateVals[i] = typeof init === 'function' ? init() : init;
      return [stateVals[i], (v) => { stateVals[i] = typeof v === 'function' ? v(stateVals[i]) : v; }];
    };
    mockReact.useEffect = (fn) => { fn(); };
    vm.runInNewContext(code, sandbox, { filename: 'client.js' });
    const pArt = getLoaded().factory(id => (id === 'react' ? mockReact : null));
    let curSnap = { artifactsByRunId: { 'af-1': { loading: true, error: null, data: null } }, artifactContentCache: {} };
    const artStore = {
      subscribe: () => () => {},
      getSnapshot: () => curSnap,
      loadRunArtifacts: (id) => { listingLoads.push(id); },
      loadArtifactContent: (id, p) => { contentLoads.push([id, p]); },
      showToast: () => {},
    };
    // Render 1: listing still loading -> must NOT fire premature 404 content fetch for raw basename!
    idx = 0;
    pArt.ArtifactsPanel({ run: { id: 'af-1' }, store: artStore, initialRelPath: 'final-report.md — summary', t: strictRuT });
    assert.equal(contentLoads.length, 0, 'Must wait for listing before fetching unresolved initialRelPath');
    // Render 2: listing arrives -> resolves basename to exact relPath and fetches it cleanly!
    curSnap = { artifactsByRunId: { 'af-1': { loading: false, error: null, data: demoListing } }, artifactContentCache: {} };
    idx = 0;
    pArt.ArtifactsPanel({ run: { id: 'af-1' }, store: artStore, initialRelPath: 'final-report.md — summary', t: strictRuT });
    assert.deepEqual(contentLoads, [['af-1', 'artifacts/synthesizer/final-report.md']]);
  }

  // --- P1 #3: Tier header dedicated band vs ALL 8 Masterpiece blueprints (ZERO edge/pill/node collisions!) ---
  const segHitsRect = (p1, p2, rect) => {
    const left = rect.x - rect.w / 2 - 2;
    const right = rect.x + rect.w / 2 + 2;
    const top = rect.y - rect.h / 2 - 2;
    const bottom = rect.y + rect.h / 2 + 2;
    const minX = Math.min(p1.x, p2.x);
    const maxX = Math.max(p1.x, p2.x);
    const minY = Math.min(p1.y, p2.y);
    const maxY = Math.max(p1.y, p2.y);
    if (maxX < left || minX > right || maxY < top || minY > bottom) return false;
    return true;
  };
  let checkedMasterpieceTierCount = 0;
  for (const bp of BUILTIN_BLUEPRINTS) {
    const graph = instantiateBlueprint(bp, { objective: `Masterpiece test for ${bp.id}`, ambitionMode: 'masterpiece' });
    const layout = plugin.computeGraphLayout(graph, 'LR');
    const nonRalph = graph.edges.filter(e => e.kind !== 'ralph-loop' && e.from !== e.to);
    const routed = plugin.computeEdgePaths(layout, nonRalph, 'LR');
    const { bandHeight, headers } = plugin.computeTierHeaders(graph, layout, routed, 'LR', strictRuT);
    if (headers.length > 0) {
      checkedMasterpieceTierCount += 1;
      assert.equal(bandHeight, 28, `${bp.id}: tier header band must be reserved`);
      for (const th of headers) {
        assert.ok(th.y + th.h / 2 <= 0, `${bp.id}: tier header ${th.label} must sit strictly above y=0`);
        for (const [nid, pos] of routed.positions.entries()) {
          assert.ok(pos.y > th.y + th.h / 2 + 4, `${bp.id}: node ${nid} overlaps tier header ${th.label}`);
        }
        for (const e of routed.edges) {
          for (let s = 0; s < e.points.length - 1; s++) {
            assert.equal(segHitsRect(e.points[s], e.points[s + 1], th), false, `${bp.id}: edge ${e.id} seg ${s} crosses tier header ${th.label}`);
          }
          if (e.labelW > 0) {
            const pillTop = e.ly - e.labelH / 2;
            assert.ok(pillTop > th.y + th.h / 2 + 4, `${bp.id}: edge pill ${e.id} overlaps tier header ${th.label}`);
          }
        }
      }
    }
  }
  assert.ok(checkedMasterpieceTierCount >= 6, `Expected >=6 Masterpiece blueprints with LR tier headers, verified ${checkedMasterpieceTierCount}`);

  // --- P1 #5: FactoryLaunchpad async settings hydration (including providerQuotaLimits) & repeatFromRun ---
  {
    const { sandbox, mockReact, getLoaded } = loadClientModule();
    const states = [];
    const refs = [];
    const effects = [];
    let sIdx = 0;
    let rIdx = 0;
    mockReact.useState = (init) => {
      const i = sIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    };
    mockReact.useRef = (init) => {
      const i = rIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    };
    mockReact.useEffect = (fn, deps) => { effects.push({ fn, deps }); };
    vm.runInNewContext(code, sandbox, { filename: 'client.js' });
    const pLp = getLoaded().factory(id => (id === 'react' ? mockReact : null));
    const createdPayloads = [];
    const lpStore = {
      activeSessionId: 'sess-lp',
      runAction: async (body) => { createdPayloads.push(body); return { id: 'af-new' }; },
      showToast: () => {},
    };
    // Render 1: before settings arrive
    sIdx = 0; rIdx = 0; effects.length = 0;
    pLp.FactoryLaunchpad({ store: lpStore, snap: { settings: null, blueprints: [], recentRuns: [], catalog: {} }, t: strictRuT });
    // Render 2: settings arrive with custom quota limits + masterpiece + max preset + auto approval + maxTokens
    const hydratedSettings = {
      defaultAmbitionMode: 'masterpiece',
      defaultQualityPreset: 'max',
      defaultApprovalMode: 'auto',
      defaultLimitMode: 'quota',
      defaultBudgetUsd: 75,
      defaultMaxTokens: 5_000_000,
      providerQuotaLimits: { anthropic: { maxDeltaPercent: 20 } },
    };
    sIdx = 0; rIdx = 0; effects.length = 0;
    pLp.FactoryLaunchpad({ store: lpStore, snap: { settings: hydratedSettings, blueprints: [], recentRuns: [], catalog: {} }, t: strictRuT });
    for (const ef of effects) ef.fn();
    // Render 3: set objective and click "Skip to plan"
    sIdx = 0; rIdx = 0;
    let tree = pLp.FactoryLaunchpad({ store: lpStore, snap: { settings: hydratedSettings, blueprints: [], recentRuns: [], catalog: {} }, t: strictRuT });
    const textarea = collectElements(tree).find(el => el.type === 'textarea');
    textarea.props.onChange({ target: { value: 'Build something great' } });
    sIdx = 0; rIdx = 0;
    tree = pLp.FactoryLaunchpad({ store: lpStore, snap: { settings: hydratedSettings, blueprints: [], recentRuns: [], catalog: {} }, t: strictRuT });
    const skipBtn = collectElements(tree).find(el => el.type === 'button' && flattenText(el).includes(plugin.LOCALES.ru['launchpad.skipToPlan']));
    await skipBtn.props.onClick();
    assert.equal(createdPayloads.length, 1);
    assert.equal(createdPayloads[0].ambitionMode, 'masterpiece');
    assert.equal(createdPayloads[0].qualityPreset, 'max');
    assert.equal(createdPayloads[0].approvalMode, 'auto');
    assert.equal(createdPayloads[0].limitMode, 'quota');
    assert.deepEqual(createdPayloads[0].providerQuotaLimits, { anthropic: { maxDeltaPercent: 20 } });
  }

  // --- P2 #8: Minimap click-to-pan letterboxing math ---
  const mmRect = { left: 100, top: 200, width: 168, height: 104 };
  const mmVb = { x: 0, y: -28, w: 2000, h: 400 };
  // Exact center click must map to exact graph center (1000, -28 + 200 = 172)
  const centerPt = plugin.mapMinimapClickToGraphPoint(100 + 84, 200 + 52, mmRect, mmVb, 5);
  assert.ok(Math.abs(centerPt.gx - 1000) < 0.01 && Math.abs(centerPt.gy - 172) < 0.01, `Center click mismatch: ${JSON.stringify(centerPt)}`);
  // Click in top letterbox bar (above drawn SVG height) must clamp cleanly to vb.y (-28)
  const topLetterboxPt = plugin.mapMinimapClickToGraphPoint(100 + 84, 200 + 6, mmRect, mmVb, 5);
  assert.equal(topLetterboxPt.gy, -28, 'Click in top letterbox must clamp cleanly to vb.y');

  // --- P2 #9: Scoped SVG <clipPath> & <marker> IDs across simultaneous TB & LR canvas instances ---
  {
    const g = instantiateBlueprint(BUILTIN_BLUEPRINTS[0], { objective: 'Scoped SVG IDs test', ambitionMode: 'standard' });
    const runObj = { id: 'af-svg', status: 'running', graph: g };
    const tbTree = plugin.FactoryGraphCanvas({ run: runObj, orientation: 'TB', selected: null, onSelect: () => {}, nowTick: Date.now(), t: strictRuT });
    const lrTree = plugin.FactoryGraphCanvas({ run: runObj, orientation: 'LR', selected: null, onSelect: () => {}, nowTick: Date.now(), t: strictRuT });
    const extractIds = (tree) => {
      const els = collectElements(tree);
      const defs = new Set(els.filter(e => (e.type === 'clipPath' || e.type === 'marker') && e.props?.id).map(e => e.props.id));
      const refs = els.flatMap(e => [e.props?.clipPath, e.props?.markerEnd]).filter(Boolean).map(r => r.replace(/^url\(#|\)$/g, ''));
      return { defs, refs };
    };
    const tbIds = extractIds(tbTree);
    const lrIds = extractIds(lrTree);
    assert.ok(tbIds.defs.size > 0 && lrIds.defs.size > 0);
    for (const id of tbIds.defs) {
      assert.equal(lrIds.defs.has(id), false, `Duplicate SVG def id across TB/LR instances: ${id}`);
    }
    for (const ref of tbIds.refs) assert.ok(tbIds.defs.has(ref), `TB SVG ref ${ref} missing from TB defs`);
    for (const ref of lrIds.refs) assert.ok(lrIds.defs.has(ref), `LR SVG ref ${ref} missing from LR defs`);
  }

  // --- P2 #10: GraphInspector live graph.version bump MUST NOT reset inspTab or hintText ---
  {
    const { sandbox, mockReact, getLoaded } = loadClientModule();
    const states = [];
    const prevDeps = [];
    let sIdx = 0;
    let eIdx = 0;
    mockReact.useState = (init) => {
      const i = sIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    };
    mockReact.useEffect = (fn, deps) => {
      const i = eIdx++;
      const prev = prevDeps[i];
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, k) => !Object.is(d, prev[k]));
      prevDeps[i] = deps;
      if (changed) fn();
    };
    vm.runInNewContext(code, sandbox, { filename: 'client.js' });
    const pInsp = getLoaded().factory(id => (id === 'react' ? mockReact : null));
    const baseRun = {
      id: 'af-gi', status: 'running',
      graph: { version: 1, nodes: [{ id: 'n1', role: 'builder', title: 'Build', status: 'running', objective: 'Do work' }], edges: [] },
      memory: { verifiedFacts: ['Fact 1'], decisions: [], constraintsAndAccess: [], producedArtifacts: [], openRisks: [] },
    };
    sIdx = 0; eIdx = 0;
    pInsp.GraphInspector({ run: baseRun, selected: { kind: 'node', id: 'n1' }, catalog: {}, store: { getSnapshot: () => ({}) }, nowTick: Date.now(), t: strictRuT });
    // User switches to 'memory' tab (states[0]) and starts typing a hint (states[2])
    states[0] = 'memory';
    states[2] = 'Do not overwrite this draft';
    // Live Flow Observer mutates graph.version: 1 -> 2 on the same selected node!
    const bumpedRun = { ...baseRun, graph: { ...baseRun.graph, version: 2 } };
    sIdx = 0; eIdx = 0;
    pInsp.GraphInspector({ run: bumpedRun, selected: { kind: 'node', id: 'n1' }, catalog: {}, store: { getSnapshot: () => ({}) }, nowTick: Date.now(), t: strictRuT });
    assert.equal(states[0], 'memory', 'Live graph.version bump must NEVER kick user out of Память tab');
    assert.equal(states[2], 'Do not overwrite this draft', 'Live graph.version bump must NEVER discard typed hintText');
  }

  // --- P2 #11: A2UIIntakePanel reply error preservation + renderSafeMarkdown #### & nested bold/code + Settings narrator preview ---
  {
    const { sandbox, mockReact, getLoaded } = loadClientModule();
    const states = [];
    let sIdx = 0;
    mockReact.useState = (init) => {
      const i = sIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    };
    vm.runInNewContext(code, sandbox, { filename: 'client.js' });
    const pIn = getLoaded().factory(id => (id === 'react' ? mockReact : null));
    const sampleIntake = { intakeId: 'int-err', messages: [{ role: 'assistant', text: 'Ready' }], controls: [], detectedCapabilities: {} };
    sIdx = 0;
    let tree = pIn.A2UIIntakePanel({ intake: sampleIntake, onReply: async () => false, t: strictRuT });
    const input = collectElements(tree).find(el => (el.type === 'textarea' || el.type === 'input') && String(el.props?.className ?? '').includes('af-input'));
    input.props.onChange({ target: { value: 'Keep my clarification' } });
    sIdx = 0;
    tree = pIn.A2UIIntakePanel({ intake: sampleIntake, onReply: async () => false, t: strictRuT });
    const sendBtn = collectElements(tree).find(el => el.type === 'button' && flattenText(el).includes(plugin.LOCALES.ru['intake.sendReply']));
    await sendBtn.props.onClick();
    assert.equal(states[1], 'Keep my clarification', 'Failed intake reply must preserve replyText');
    sIdx = 0;
    tree = pIn.A2UIIntakePanel({ intake: sampleIntake, onReply: async () => true, t: strictRuT });
    const sendBtnOk = collectElements(tree).find(el => el.type === 'button' && flattenText(el).includes(plugin.LOCALES.ru['intake.sendReply']));
    await sendBtnOk.props.onClick();
    assert.equal(states[1], '', 'Successful intake reply must clear replyText');
  }

  // renderSafeMarkdown #### + nested bold inline code & artifact pill
  {
    const clicked = [];
    const mdTree = plugin.renderSafeMarkdown('#### Sub-heading\nCheck **`SKILL.md`** and **542 `typed` items**.', { onFileClick: p => clicked.push(p) });
    const els = collectElements(mdTree);
    assert.ok(els.some(e => e.props?.className === 'af-md-h3' && flattenText(e) === 'Sub-heading'), '#### heading must render as h3');
    const strongs = els.filter(e => e.type === 'strong');
    assert.equal(strongs.length, 2);
    const pillInsideBold = collectElements(strongs[0]).find(e => e.type === 'button' && e.props?.className === 'af-file-pill');
    assert.ok(pillInsideBold, '**`SKILL.md`** must render clickable artifact pill inside <strong>');
    pillInsideBold.props.onClick({ stopPropagation: () => {} });
    assert.deepEqual(clicked, ['SKILL.md']);
    const codeInsideBold = collectElements(strongs[1]).find(e => e.type === 'code' && e.props?.className === 'af-md-code');
    assert.ok(codeInsideBold && flattenText(codeInsideBold) === 'typed', '**542 `typed` items** must render <code> inside <strong>');
    assert.equal(flattenText(mdTree).includes('`'), false, 'No raw backticks should leak inside bold spans');
  }

  // FactorySettingsPage narrator RouteSelector must not show flagship observer preview, and shows narratorRouteHint
  {
    const mockSettingsStore = {
      subscribe: () => () => {},
      getSnapshot: () => ({
        settings: {
          defaultQualityPreset: 'balanced',
          defaultAmbitionMode: 'auto',
          defaultApprovalMode: 'review',
          defaultLimitMode: 'none',
          enableNarrator: true,
          narratorRoute: null,
          quotaAwareAutoRouting: true,
        },
        catalog: {
          providers: [{ id: 'anthropic', name: 'Anthropic' }],
          models: [{ provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6', benchmarks: { tier: 'neon', reasoning: 98, review: 97, coding: 97, research: 95, writing: 96, speed: 55 } }],
          quotaProviders: [],
        },
      }),
    };
    const settingsTree = plugin.FactorySettingsPage({ store: mockSettingsStore, t: strictRuT, view: 'full' });
    const narratorSection = collectElements(settingsTree).find(el => el.type === 'section' && flattenText(el).includes(plugin.LOCALES.ru['settings.v3Title']));
    assert.ok(narratorSection, 'V3 settings card must render');
    const narratorText = flattenText(narratorSection);
    assert.ok(narratorText.includes(plugin.LOCALES.ru['settings.narratorRouteHint']), 'Must display fast-model narrator auto hint');
    assert.equal(narratorText.includes('Авто выберет:'), false, 'Narrator RouteSelector must NOT show an observer flagship auto preview');
  }
});

test('V5.0 Miro Canvas, Drag Minimap, UI Polish & Lightweight Format Reader / Syntax Highlighter', async () => {
  const { plugin, code } = await instantiateClientPlugin();
  const flattenText = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(flattenText).join('');
    if (typeof node === 'object') return flattenText(node.children ?? node.props?.children);
    return '';
  };
  const collectElements = (node, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const item of node) collectElements(item, out);
      return out;
    }
    if ('type' in node) out.push(node);
    const ch = node.children ?? node.props?.children;
    if (ch !== undefined) collectElements(ch, out);
    return out;
  };
  const strictRuT = (k) => {
    if (k === '_lang') return 'ru';
    assert.ok(Object.prototype.hasOwnProperty.call(plugin.LOCALES.ru, k), `Missing RU i18n key: ${k}`);
    return plugin.LOCALES.ru[k];
  };

  // 1. Miro cursor-anchored zoom invariant: graph point under cursor stays pixel-pinned before & after zoom!
  const vb = { x: 0, y: -40, w: 1200, h: 800 };
  const wrapRect = { left: 100, top: 50, width: 1200, height: 800 };
  const cam0 = { x: 80, y: -35, zoom: 1.25 };
  const pointerX = 100 + 840;
  const pointerY = 50 + 260;
  const cam1 = plugin.applyCursorZoom(cam0, 2.1, pointerX, pointerY, wrapRect, vb);
  const cx = vb.x + vb.w / 2;
  const cy = vb.y + vb.h / 2;
  const vx = vb.x + (pointerX - wrapRect.left);
  const vy = vb.y + (pointerY - wrapRect.top);
  const gxBefore = cx + (vx - cx - cam0.x) / cam0.zoom;
  const gyBefore = cy + (vy - cy - cam0.y) / cam0.zoom;
  const gxAfter = cx + (vx - cx - cam1.x) / cam1.zoom;
  const gyAfter = cy + (vy - cy - cam1.y) / cam1.zoom;
  assert.ok(Math.abs(gxBefore - gxAfter) < 1e-6, `Cursor X drifted during zoom: ${gxBefore} vs ${gxAfter}`);
  assert.ok(Math.abs(gyBefore - gyAfter) < 1e-6, `Cursor Y drifted during zoom: ${gyBefore} vs ${gyAfter}`);

  // 2. Minimap viewport lens respects container aspect ratio and clamps cleanly inside viewBox
  const lensWide = plugin.computeMinimapViewportRect({ x: 0, y: 0, zoom: 2 }, vb, { width: 1600, height: 600 });
  assert.ok(lensWide.w > lensWide.h, 'Wide viewport must produce wide minimap lens');
  assert.ok(lensWide.x >= vb.x && lensWide.y >= vb.y);
  assert.ok(lensWide.x + lensWide.w <= vb.x + vb.w + 0.01);
  assert.ok(lensWide.y + lensWide.h <= vb.y + vb.h + 0.01);

  // 3. Structural invariants: topologyKey excludes graph.version, LiveNodePhaseCaption isolates 1Hz timer,
  //    drag-to-fly minimap handlers exist, flex-shrink:0 guards artifact sidebar, no duplicate launchpad tab,
  //    no duplicate incidents journal in FactoryDashboard, prominent prompt composer!
  const canvasSrc = code.slice(code.indexOf('function FactoryGraphCanvas('), code.indexOf('function GraphInspector('));
  assert.match(canvasSrc, /const topologyKey = nodes\.length > 0 \? `\$\{run\?\.id \?\? ''\}:\$\{nodeSignature\}` : null;/);
  assert.equal(canvasSrc.includes('graph?.version'), false, 'FactoryGraphCanvas must NOT key camera/reveal on graph.version');
  assert.match(canvasSrc, /onPointerDown:\s*onMinimapPointerDown/);
  assert.match(canvasSrc, /onPointerMove:\s*onMinimapPointerMove/);
  assert.match(canvasSrc, /setPointerCapture/);
  assert.match(code, /function LiveNodePhaseCaption\(/);
  assert.match(code, /\.af-details-acc\{[^}]*flex-shrink:0/);
  assert.match(code, /\.af-artifacts-list > \*\{flex-shrink:0\}/);
  assert.match(code, /\.af-prompt-composer\{/);

  const studioSrc = code.slice(code.indexOf('function FactoryStudioPage('), code.indexOf('function SessionHeaderTrigger('));
  assert.ok(studioSrc.length > 200, 'studioSrc slice must locate FactoryStudioPage cleanly');
  assert.equal(studioSrc.includes("{ id: 'launchpad', label: t('tabs.launchpad') }"), false, 'Duplicate launchpad tab must be removed from Studio header tabs');

  const dashSrc = code.slice(code.indexOf('function FactoryDashboard('), code.indexOf('function FactoryRunWorkspace('));
  assert.equal(dashSrc.includes("t('dash.incidents')"), false, 'Duplicate incidents journal must be removed from FactoryDashboard');
  assert.match(dashSrc, /dash\.refreshQuotas/);
  assert.match(dashSrc, /store\.refreshQuotas/);

  // 4. Lightweight RFC-4180 CSV / TSV parser & CsvTableViewer
  const csvSample = 'name,note,score\n"Alice, PhD","Said ""hello""\nline2",98.5\nBob,Simple,91\n';
  const parsedCsv = plugin.parseDelimitedTable(csvSample, ',');
  assert.deepEqual([...parsedCsv.headers], ['name', 'note', 'score']);
  assert.equal(parsedCsv.totalRows, 2);
  assert.equal(parsedCsv.colCount, 3);
  assert.equal(parsedCsv.rows[0][0], 'Alice, PhD');
  assert.equal(parsedCsv.rows[0][1], 'Said "hello"\nline2');
  assert.equal(parsedCsv.rows[1][2], '91');

  const tsvParsed = plugin.parseDelimitedTable('colA\tcolB\n1\t2\n', '\t');
  assert.deepEqual([...tsvParsed.headers], ['colA', 'colB']);
  assert.deepEqual(Array.from(tsvParsed.rows, r => Array.from(r)), [['1', '2']]);

  // 5. JSON / JSONL formatter
  const prettyJson = plugin.formatJsonPreview('{"a":1,"b":[true,null]}', false);
  assert.equal(prettyJson.formatted, true);
  assert.ok(prettyJson.text.includes('\n  "a": 1'));
  const badJson = plugin.formatJsonPreview('{truncated', false);
  assert.equal(badJson.formatted, false);
  assert.equal(badJson.text, '{truncated');
  const prettyJsonl = plugin.formatJsonPreview('{"id":1}\n{"id":2}\n', true);
  assert.equal(prettyJsonl.formatted, true);
  assert.ok(prettyJsonl.text.includes('"id": 2'));

  // 6. Lightweight single-pass Syntax Highlighter (pure React elements, zero raw HTML)
  const pyTokens = plugin.highlightCodeLine('def score(x: int) -> float: # comment', 'python', 'py');
  const pyEls = pyTokens.filter(n => n && typeof n === 'object');
  assert.ok(pyEls.some(e => e.props.className === 'af-tok-kw' && flattenText(e) === 'def'));
  assert.ok(pyEls.some(e => e.props.className === 'af-tok-fn' && flattenText(e) === 'score'));
  assert.ok(pyEls.some(e => e.props.className === 'af-tok-type' && flattenText(e) === 'int'));
  assert.ok(pyEls.some(e => e.props.className === 'af-tok-com' && flattenText(e) === '# comment'));

  const jsonTokens = plugin.highlightCodeLine('  "status": true, "count": 42', 'json', 'jsn');
  const jsonEls = jsonTokens.filter(n => n && typeof n === 'object');
  assert.ok(jsonEls.some(e => e.props.className === 'af-tok-key' && flattenText(e) === '"status"'));
  assert.ok(jsonEls.some(e => e.props.className === 'af-tok-bool' && flattenText(e) === 'true'));
  assert.ok(jsonEls.some(e => e.props.className === 'af-tok-num' && flattenText(e) === '42'));

  // Large payload bypasses line-by-line highlighting cleanly for 60fps performance
  const huge = 'const x = 1;\n'.repeat(15_000);
  const hugeNode = plugin.renderHighlightedCode(huge, 'javascript');
  assert.equal(hugeNode.type, 'pre', 'Oversized code files (>150KB / >3000 lines) must fall back to plain <pre>');

  // 7. Upgraded renderSafeMarkdown: GFM tables, blockquotes, horizontal rules, syntax-highlighted fenced blocks
  const clicked = [];
  const gfm = [
    '# Report',
    '> Note: check `artifacts/scout/summary.md` first.',
    '---',
    '| Metric | File | Value |',
    '| --- | --- | ---: |',
    '| Accuracy | `bench/metrics.json` | **99.2%** |',
    '```python',
    'def run(): return 42',
    '```',
  ].join('\n');
  const gfmTree = plugin.renderSafeMarkdown(gfm, { onFileClick: p => clicked.push(p) });
  const gfmEls = collectElements(gfmTree);
  assert.ok(gfmEls.some(e => e.type === 'blockquote' && e.props?.className === 'af-md-quote'));
  assert.ok(gfmEls.some(e => e.type === 'hr' && e.props?.className === 'af-md-hr'));
  assert.ok(gfmEls.some(e => e.type === 'table' && e.props?.className === 'af-table'));
  assert.ok(gfmEls.some(e => e.type === 'span' && e.props?.className === 'af-tok-kw' && flattenText(e) === 'def'));
  const tablePills = gfmEls.filter(e => e.type === 'button' && e.props?.className === 'af-file-pill');
  assert.equal(tablePills.length, 2, 'Both blockquote & table cell artifact paths must become clickable pills');
  tablePills.forEach(b => b.props.onClick({ stopPropagation: () => {} }));
  assert.deepEqual(clicked, ['artifacts/scout/summary.md', 'bench/metrics.json']);

  // 8. ArtifactsPanel: calm contextual notMaterialized card + CSV Table/Raw toggle + JSON Formatted/Raw toggle
  const makeArtStore = (snap) => ({
    subscribe: () => () => {},
    getSnapshot: () => snap,
    loadRunArtifacts: () => {},
    loadArtifactContent: () => {},
    showToast: () => {},
  });
  const missingSnap = {
    artifactsByRunId: {
      'af-v5': {
        loading: false,
        error: null,
        data: {
          rootDir: '/tmp/af-v5',
          primaryEntryPath: 'MEMORY.md',
          totalFiles: 1,
          totalBytes: 120,
          files: [{ relPath: 'MEMORY.md', name: 'MEMORY.md', sizeBytes: 120, category: 'meta' }],
          categories: { meta: [{ relPath: 'MEMORY.md', name: 'MEMORY.md', sizeBytes: 120 }] },
        },
      },
    },
    artifactContentCache: {
      'af-v5::recon/capability-matrix.json': { loading: false, error: 'Artifact not found: recon/capability-matrix.json', file: null },
    },
  };
  const missingTree = plugin.ArtifactsPanel({
    run: { id: 'af-v5' },
    store: makeArtStore(missingSnap),
    initialRelPath: 'recon/capability-matrix.json',
    t: strictRuT,
  });
  const missingText = flattenText(missingTree);
  assert.ok(missingText.includes(plugin.LOCALES.ru['artifacts.notMaterialized']), 'Missing planned artifact must show calm contextual message');
  assert.ok(missingText.includes(plugin.LOCALES.ru['artifacts.openPrimary']), 'Missing planned artifact card must offer quick switch to primary artifact');
  assert.equal(collectElements(missingTree).some(e => e.props?.className === 'af-badge af-tone-error'), false, 'Not-found planned artifact must NOT render scary red error badge');

  // 9. GraphInspector separates real disk files (clickable .af-file-pill) from unmaterialized planned outputs (.af-file-pill-planned)
  const inspRun = {
    id: 'af-v5-insp',
    status: 'running',
    graph: {
      nodes: [
        {
          id: 'scout-1',
          title: 'Recon Scout',
          role: 'scout',
          status: 'completed',
          handoffArtifacts: ['recon/capability-matrix.json'],
          outputData: { actualArtifacts: ['artifacts/scout-1/deliverable.md'] },
          outputSummary: 'Recon finished',
          attempts: [],
        },
      ],
      edges: [],
    },
  };
  const inspTree = plugin.GraphInspector({
    run: inspRun,
    selected: { kind: 'node', id: 'scout-1' },
    catalog: { providers: [], models: [], quotaProviders: [] },
    onAction: () => {},
    onOpenArtifact: () => {},
    t: strictRuT,
  });
  const inspEls = collectElements(inspTree);
  assert.ok(inspEls.some(e => e.type === 'button' && e.props?.className === 'af-file-pill' && flattenText(e) === 'artifacts/scout-1/deliverable.md'));
  assert.ok(inspEls.some(e => e.type === 'span' && e.props?.className === 'af-file-pill-planned' && flattenText(e) === 'recon/capability-matrix.json'));
});

test('Factory deltas preserve an evolving large graph and reduce serialized run updates', async t => {
  const { FactoryEventBus } = await import('../core/service/event-bus.js');
  const { plugin } = await instantiateClientPlugin();
  const bus = new FactoryEventBus();
  const store = new plugin.FactoryClientStore();
  const run = {
    id: 'bulk', sessionId: 'owner', status: 'running', objective: 'Benchmark',
    graph: {
      title: 'Large fixture',
      nodes: Array.from({ length: 64 }, (_, i) => ({
        id: 'stage-' + i, status: 'waiting', objective: 'Deliver assigned files and verify them',
        dependsOn: i ? ['stage-' + (i - 1)] : [], role: 'builder',
        route: { model: 'fixture', provider: 'local' },
      })),
    },
  };
  let before = 0;
  let after = 0;
  const frames = [];
  const off = bus.subscribe(frame => {
    frames.push(frame);
    after += Buffer.byteLength(JSON.stringify(frame));
    store.onEvent(frame);
  });
  const publish = () => {
    const event = bus.publish('run:updated', { run });
    before += Buffer.byteLength(JSON.stringify(event));
    assert.deepEqual(store.state.runsById.bulk.graph.nodes.map(n => n.status), run.graph.nodes.map(n => n.status));
  };
  publish();
  for (const node of run.graph.nodes) {
    node.status = 'completed';
    publish();
  }
  assert.equal(frames[0].payload.run.graph.nodes[0].status, 'waiting', 'queued frames are immutable snapshots');
  assert.equal(frames[1].payload.graphDelta.changed.length, 1);
  assert.equal(frames[1].payload.run.graph, undefined);
  t.diagnostic('64 nodes / 65 updates, JSON bytes: full=' + before + ' projected=' + after);
  assert.ok(after < before / 2);
  run.graph.nodes.reverse();
  publish();
  assert.ok(frames.at(-1).payload.run.graph);
  let fresh;
  const release = bus.subscribe(event => { fresh = event; });
  publish();
  assert.ok(fresh.payload.run.graph, 'first frame for a new subscriber is self-contained');
  assert.equal(frames.at(-1).payload.graphDelta.changed.length, 0);
  release();
  off();
  assert.equal(bus.listeners.size, 0);
  store.dispose();
});

test('Factory reconnect cancels stale baseline writes and replays concurrent increments once', async () => {
  const { plugin } = await instantiateClientPlugin();
  const responses = [];
  const store = new plugin.FactoryClientStore({
    fetchImpl: () => new Promise(resolve => responses.push(run => resolve({
      ok: true, json: async () => ({ activeRun: run }),
    }))),
  });
  const stream = mockRemote();
  store.start(sinks => stream.follow(null, sinks));
  stream.reconnect();
  assert.equal(responses.length, 2);
  stream.emit('node:updated', { runId: 'r', nodeId: 'a', status: 'completed' }, 1);
  responses[1]({ id: 'r', graph: { nodes: [{ id: 'a', status: 'running' }] } });
  await new Promise(resolve => setImmediate(resolve));
  responses[0]({ id: 'r', graph: { nodes: [{ id: 'a', status: 'stale' }] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.state.runsById.r.graph.nodes[0].status, 'completed');
  store.dispose();
  assert.equal(stream.closed, true);
});

test('Factory store coalesces telemetry per frame, cancels pending paint and deduplicates quotas', async () => {
  const code = await readFile(clientPath, 'utf8');
  const { sandbox, mockReact, getLoaded } = loadClientModule();
  const callbacks = new Map();
  let requests = 0;
  sandbox.requestAnimationFrame = fn => { callbacks.set(1, fn); return 1; };
  sandbox.cancelAnimationFrame = id => callbacks.delete(id);
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  const plugin = getLoaded().factory(id => id === 'react' ? mockReact : null);
  const store = new plugin.FactoryClientStore({
    fetchImpl: async () => { requests++; return { ok: true, json: async () => ({}) }; },
  });
  store.upsertRun({ id: 'r', status: 'running' });
  let paints = 0;
  store.subscribe(() => paints++);
  for (let i = 1; i <= 30; i++) store.onEvent({ type: 'cost:tick', payload: { runId: 'r', totalUsd: i } });
  assert.equal(paints, 0);
  callbacks.get(1)();
  assert.equal(paints, 1);
  assert.equal(store.state.runsById.r.telemetry.totalUsd, 30);
  await Promise.all([store.refreshQuotas('r'), store.refreshQuotas('r')]);
  assert.equal(requests, 1);
  store.onEvent({ type: 'cost:tick', payload: { runId: 'r', totalUsd: 31 } });
  store.dispose();
  assert.equal(callbacks.size, 0);
});

test('late quota, action and state snapshots cannot undo Remote completion or blueprint edits', async () => {
  const { plugin } = await instantiateClientPlugin();
  const requests = [];
  const store = new plugin.FactoryClientStore({
    fetchImpl: () => new Promise(resolve => requests.push(body => resolve({ ok: true, json: async () => body }))),
  });
  const run = { id: 'a', status: 'running', updatedAt: 1, telemetry: { totalUsd: 1 } };
  store.upsertRun(run);
  const quotas = store.refreshQuotas('a');
  const action = store.runAction({ action: 'approve', runId: 'a' });
  const state = store.loadState();
  const done = { ...run, status: 'completed', updatedAt: 2, telemetry: { totalUsd: 2 } };
  store.onEvent({ id: 2, type: 'run:updated', payload: { run: done } });
  store.onEvent({ id: 3, type: 'blueprint:updated', payload: { blueprint: { id: 'b' } } });
  requests[0]({ run });
  requests[1]({ run });
  requests[2]({ activeRun: run, blueprints: [] });
  await Promise.all([quotas, action, state]);
  assert.equal((await action).status, 'completed');
  assert.equal(store.state.runsById.a.status, 'completed');
  assert.equal(store.state.runsById.a.telemetry.totalUsd, 2);
  assert.equal(store.state.blueprints[0].id, 'b');
  assert.equal(requests.length, 3);
  store.dispose();
});

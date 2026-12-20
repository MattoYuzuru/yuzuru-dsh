import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import vm from 'node:vm';
import { createDefinition, StateSchema, CostViewSchema, PROJECTION_KEY } from './index.js';

const near = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} != ${expected}`);

// ---- E2E 1: Real DSH v4 Zstd Session Logs + session_projcache Persistence & Hot Reload ----
test('E2E: real DSH v4 zstd log replay, retry recovery, fork isolation, and zero-invalidation flat-rate hot reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sc-e2e-'));
  try {
    // Build realistic DSH v4 session event stream compressed with real zstd (in temp dir!)
    const events = [
      { seq: 0, type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } } } },
      // Step 1: normal high-cache turn (99% cache hit)
      {
        seq: 1, type: 'assistant/message',
        data: {
          turn: 1, step: 1,
          usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 99000, cacheWriteTokens: 0 },
          stream: [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
          message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } },
        },
      },
      { seq: 2, type: 'step/end', data: { turn: 1, step: 1 } },
      // Step 2: real mid-stream TRANSPORT error with reasoning-chunks -> llm/retry-started -> recovery!
      {
        seq: 3, type: 'assistant/attempt',
        data: {
          turn: 1, step: 2,
          stream: [
            { type: 'chunk', time: 2, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
            { type: 'reasoning-chunks', time0: 3, index: 0, texts: ['Analyzing codebase'], dt: [10] },
            { type: 'chunk', time: 4, chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } } } },
          ],
        },
      },
      { seq: 4, type: 'llm/retry', data: { turn: 1, step: 2, retry: 1 } },
      { seq: 5, type: 'llm/retry-started', data: { turn: 1, step: 2 } },
      {
        seq: 6, type: 'assistant/message',
        data: {
          turn: 1, step: 2,
          usage: { inputTokens: 2000, outputTokens: 1000, cacheReadTokens: 198000, cacheWriteTokens: 0 },
          stream: [{ type: 'chunk', time: 5, chunk: { type: 'finish', reason: { kind: 'stop' } } }],
          message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } },
        },
      },
      { seq: 7, type: 'step/end', data: { turn: 1, step: 2 } },
      { seq: 8, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      // Compaction prune must not affect accumulated cost
      { seq: 9, type: 'compaction/prune', surfaceOp: { op: 'replace', startSeq: 0, endSeq: 5 }, data: {} },
      // Switch to Qwen Token Plan (with cacheWrite!) and Z.AI GLM-5.4 and Antigravity Claude Sonnet 5.5
      { seq: 10, type: 'request/header', data: { header: { config: { provider: 'qwen-token-plan-individual', model: 'qwen4-max' } } } },
      {
        seq: 11, type: 'assistant/message',
        data: {
          turn: 2, step: 1,
          usage: { inputTokens: 500, outputTokens: 1000, cacheReadTokens: 50000, cacheWriteTokens: 10000 },
          stream: [],
          message: { source: { kind: 'model', provider: 'qwen-token-plan-individual', model: 'qwen4-max' } },
        },
      },
      { seq: 12, type: 'request/header', data: { header: { config: { provider: 'zai-54', model: 'glm-5.4' } } } },
      {
        seq: 13, type: 'assistant/message',
        data: {
          turn: 3, step: 1,
          usage: { inputTokens: 10000, outputTokens: 2000, cacheReadTokens: 90000, cacheWriteTokens: 0 },
          stream: [],
          message: { source: { kind: 'model', provider: 'zai-54', model: 'glm-5.4' } },
        },
      },
      // Switch to tiered codex/gpt-6.2-sol crossing >272k threshold
      { seq: 14, type: 'request/header', data: { header: { config: { provider: 'codex', model: 'gpt-6.2-sol' } } } },
      {
        seq: 15, type: 'assistant/message',
        data: {
          turn: 4, step: 1,
          usage: { inputTokens: 3000, outputTokens: 1000, cacheReadTokens: 270000, cacheWriteTokens: 0 },
          stream: [],
          message: { source: { kind: 'model', provider: 'codex', model: 'gpt-6.2-sol' } },
        },
      },
    ];

    const headerLine = JSON.stringify({ version: 4, id: 'e2e-session-1', createdAt: 1796900000000 });
    const rawJsonl = [headerLine, ...events.map(e => JSON.stringify(e))].join('\n') + '\n';
    const zstdPath = join(dir, 'session.v4.jsonl.zstd');
    writeFileSync(zstdPath, zstdCompressSync(Buffer.from(rawJsonl, 'utf8')));

    // Cold read & fold from zstd file
    const decompressed = zstdDecompressSync(readFileSync(zstdPath)).toString('utf8');
    const [hdr, ...logEvents] = decompressed.trim().split('\n').map(l => JSON.parse(l));
    const def1 = createDefinition();
    const state1 = logEvents.reduce(def1.apply, def1.init(hdr, 0));
    StateSchema.parse(state1);
    const view1 = CostViewSchema.parse(def1.wire.view(state1));

    // Retried transport blip did NOT poison totalUsd!
    assert.equal(view1.incomplete, false);
    assert.equal(view1.issues.retriedErrorAttempts, 1);
    assert.equal(view1.issues.erroredAttemptsWithoutUsage, 0);
    assert.equal(view1.unpriced.length, 0);
    assert.notEqual(view1.totalUsd, null);
    assert.ok(view1.cacheHitRatio > 0.96);
    assert.ok(view1.cacheSavingsUsd > 0.5);

    // Persist simulated DSH session_projcache record on disk (exact DSH v7 layout)
    const cachePath = join(dir, 'e2e-session-1.json');
    const cacheDoc = {
      version: 7,
      record: {
        identity: { formatVersion: 4, createdAt: hdr.createdAt },
        rows: { [PROJECTION_KEY]: { ver: def1.stateVersion, seq: 15, val: state1 } },
      },
    };
    writeFileSync(cachePath, JSON.stringify(cacheDoc), 'utf8');

    // Simulate user hot-editing flat-rate override for zai-54/glm-5.4 (input 1.4 -> 2.8)
    const def2 = createDefinition({
      prices: [{ provider: 'zai-54', model: 'glm-5.4', input: 2.8, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
    });
    // Zero cold zstd replay: stateVersion MUST match cached row.ver!
    const storedRow = JSON.parse(readFileSync(cachePath, 'utf8')).record.rows[PROJECTION_KEY];
    assert.equal(storedRow.ver, def2.stateVersion);

    // Simulate DSH viewCheckpoint: parse stored val and call def2.wire.view(val) directly
    const restoredState = def2.stateSchema.parse(storedRow.val);
    const view2 = def2.wire.viewSchema.parse(def2.wire.view(restoredState));
    const zai1 = view1.perRoute.find(r => r.provider === 'zai-54' && r.model === 'glm-5.4');
    const zai2 = view2.perRoute.find(r => r.provider === 'zai-54' && r.model === 'glm-5.4');
    assert.equal(zai1.pricingSource, 'catalog-reference');
    assert.equal(zai2.pricingSource, 'override');
    // 10k uncached input * ($2.80 - $1.40) / 1M = +$0.014 delta applied immediately!
    near(view2.totalUsd - view1.totalUsd, 10000 * 1.4 / 1e6);

    // Verify forked session inherits history cleanly and isolates own cost
    const forkState = logEvents.reduce(def1.apply, def1.init(hdr, 10));
    const forkView = CostViewSchema.parse(def1.wire.view(forkState));
    assert.equal(forkView.inheritedEventCount, 10);
    assert.ok(forkView.own);
    assert.equal(forkView.own.perRoute.length, 3); // qwen4-max, glm-5.4, gpt-6.2-sol (excludes deepseek prefix!)
    assert.equal(forkView.own.issues.retriedErrorAttempts, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- E2E 2: Real @local/dsh-agent-factory Contract Compatibility (Read-Only Import) ----
test('E2E: @local/dsh-agent-factory readChildSessionMetrics & RunCostTracker consume real v1.2.0 wire views cleanly', async (t) => {
  const trackerPath = new URL('../agent-factory/core/execution/cost-tracker.js', import.meta.url);
  if (!existsSync(trackerPath)) {
    t.skip('Sibling agent-factory repository not present');
    return;
  }
  const { readChildSessionMetrics, RunCostTracker, SESSION_COST_PROJECTION_KEY } = await import(trackerPath.href);
  assert.equal(SESSION_COST_PROJECTION_KEY, PROJECTION_KEY);

  const def = createDefinition();
  // Normal + retried error child (should report costComplete: true!)
  const normalState = [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'antigravity', model: 'gemini-4-neon' } } } },
    {
      seq: 1, type: 'assistant/attempt',
      data: {
        turn: 1, step: 1,
        stream: [
          { type: 'reasoning-chunks', texts: ['thinking'], time0: 1, dt: [] },
          { type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind: 'error' } } },
        ],
      },
    },
    { seq: 2, type: 'llm/retry-started', data: { turn: 1, step: 1 } },
    {
      seq: 3, type: 'assistant/message',
      data: {
        turn: 1, step: 1,
        usage: { inputTokens: 10000, outputTokens: 2000, cacheReadTokens: 100000, cacheWriteTokens: 0 },
        stream: [],
        message: { source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
      },
    },
  ].reduce(def.apply, def.init({}, 0));
  const normalView = def.wire.view(normalState);

  // Forked child (inheritedEventCount = 1, only seq >= 1 should be billed by readChildSessionMetrics!)
  const forkedState = [
    { seq: 0, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 1_000_000, outputTokens: 0 }, stream: [], message: { source: { kind: 'model', provider: 'zai-54', model: 'glm-5.4' } } } },
    { seq: 1, type: 'assistant/message', data: { turn: 2, step: 1, usage: { inputTokens: 100_000, outputTokens: 10_000 }, stream: [], message: { source: { kind: 'model', provider: 'zai-54', model: 'glm-5.4' } } } },
  ].reduce(def.apply, def.init({}, 1));
  const forkedView = def.wire.view(forkedState);

  // Incomplete aborted child (should report costComplete: false, knownUsd > 0!)
  const abortedState = [
    { seq: 0, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 50_000, outputTokens: 5_000 }, stream: [], message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } } } },
    { seq: 1, type: 'assistant/message', data: { turn: 2, step: 1, interrupted: true, stream: [] } },
  ].reduce(def.apply, def.init({}, 0));
  const abortedView = def.wire.view(abortedState);

  const viewsById = {
    'child-normal': normalView,
    'child-forked': forkedView,
    'child-aborted': abortedView,
  };

  const mockCtx = {
    get(name) {
      if (name !== 'sessionQuery') return undefined;
      return {
        async observeSession(sessionId) {
          const sc = viewsById[sessionId];
          const src = sc.inheritedEventCount > 0 && sc.own ? sc.own : sc;
          const r0 = src.perRoute[0] ?? { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
          return {
            projections: {
              values: {
                tokenUsage: {
                  uncachedInputTokens: r0.uncachedInputTokens,
                  outputTokens: r0.outputTokens,
                  cacheReadTokens: r0.cacheReadTokens,
                  cacheWriteTokens: r0.cacheWriteTokens,
                },
                [PROJECTION_KEY]: sc,
              },
            },
            [Symbol.dispose]() {},
          };
        },
      };
    },
  };

  const mNormal = await readChildSessionMetrics(mockCtx, 'child-normal');
  assert.equal(mNormal.costComplete, true);
  // gemini-4-neon (ref google/gemini-4-argon): 10k*2 + 2k*10 + 100k*0.1 = 50k / 1M = $0.05
  near(mNormal.costUsd, 0.05);
  assert.equal(mNormal.perRoute.length, 1);

  const mForked = await readChildSessionMetrics(mockCtx, 'child-forked');
  assert.equal(mForked.costComplete, true);
  // Only own usage (100k*1.4 + 10k*4.4)/1M = $0.184 (NOT including inherited 1M!)
  near(mForked.costUsd, 0.184);

  const mAborted = await readChildSessionMetrics(mockCtx, 'child-aborted');
  assert.equal(mAborted.costComplete, false);
  assert.ok(mAborted.costUsd > 0);

  const tracker = new RunCostTracker({ limitMode: 'api-usd', budgetUsd: 10 });
  tracker.record({ nodeId: 'n1', role: 'researcher', route: { provider: 'antigravity', model: 'gemini-4-neon' }, childSessionId: 'child-normal', usage: mNormal.usage, costUsd: mNormal.costUsd, costComplete: mNormal.costComplete });
  const snap = tracker.record({ nodeId: 'n2', role: 'builder', route: { provider: 'zai-54', model: 'glm-5.4' }, childSessionId: 'child-forked', usage: mForked.usage, costUsd: mForked.costUsd, costComplete: mForked.costComplete });
  near(snap.totalUsd, 0.234);
  assert.equal(snap.costIncomplete, false);
});

// ---- E2E 3: Real Client Cordis Lifecycle, Subagent Tree, Shell Overlay & cordisInspect ----
test('E2E: client.js Cordis mount/reload/dispose lifecycle, single head <style>, shell.overlay, and cordisInspect', async () => {
  const clientSource = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

  // Minimal DOM + React hooks/reconciler simulator for real lifecycle verification
  const headChildren = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const fakeDocument = {
    head: {
      appendChild(el) { headChildren.push(el); return el; },
    },
    getElementById(id) { return headChildren.find(el => el.id === id) ?? null; },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        id: '',
        textContent: '',
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        remove() {
          const idx = headChildren.indexOf(el);
          if (idx >= 0) headChildren.splice(idx, 1);
        },
      };
      return el;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  };

  let loadedModule = null;
  let hookState = [];
  let hookIdx = 0;
  let pendingEffects = [];
  let activeCleanups = new Map();

  function createReactHarness() {
    const instances = new Map();
    const React = {
      Fragment: Symbol('Fragment'),
      createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== false && c !== null && c !== undefined) }; },
      useState(init) {
        const i = hookIdx++;
        if (hookState[i] === undefined) hookState[i] = typeof init === 'function' ? init() : init;
        const set = (v) => { hookState[i] = typeof v === 'function' ? v(hookState[i]) : v; };
        return [hookState[i], set];
      },
      useReducer(reducer, init) {
        const i = hookIdx++;
        if (hookState[i] === undefined) hookState[i] = init;
        return [hookState[i], (a) => { hookState[i] = reducer(hookState[i], a); }];
      },
      useRef(init) {
        const i = hookIdx++;
        if (hookState[i] === undefined) hookState[i] = { current: init };
        return hookState[i];
      },
      useMemo(fn, deps) {
        const i = hookIdx++;
        const prev = hookState[i];
        if (!prev || !deps || prev.deps.length !== deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))) {
          hookState[i] = { value: fn(), deps: deps ? [...deps] : null };
        }
        return hookState[i].value;
      },
      useCallback(fn, deps) { return React.useMemo(() => fn, deps); },
      useEffect(fn, deps) {
        const i = hookIdx++;
        const prev = hookState[i];
        const changed = !prev || !deps || prev.deps.length !== deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
        if (changed) {
          hookState[i] = { deps: deps ? [...deps] : null };
          pendingEffects.push({ i, fn });
        }
      },
      useSyncExternalStore(sub, getSnap) {
        React.useEffect(() => sub(() => {}), [sub]);
        return getSnap();
      },
    };
    function render(key, Comp, props, onCommit = null) {
      if (!instances.has(key)) instances.set(key, { state: [], cleanups: new Map() });
      const inst = instances.get(key);
      hookState = inst.state;
      hookIdx = 0;
      pendingEffects = [];
      let tree = Comp(props);
      while (tree && typeof tree.type === 'function') {
        tree = tree.type(tree.props);
      }
      // Real React commits DOM refs BEFORE running passive useEffect callbacks.
      onCommit?.(tree);
      for (const eff of pendingEffects) {
        inst.cleanups.get(eff.i)?.();
        const cleanup = eff.fn();
        if (typeof cleanup === 'function') inst.cleanups.set(eff.i, cleanup);
        else inst.cleanups.delete(eff.i);
      }
      return tree;
    }
    function unmount(key) {
      const inst = instances.get(key);
      if (!inst) return;
      for (const cleanup of inst.cleanups.values()) cleanup();
      instances.delete(key);
    }
    return { React, render, unmount };
  }

  const fakeWindow = {
    innerWidth: 480,
    innerHeight: 640,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
    __ModuleLoader__: {
      load(def) { loadedModule = def; },
    },
  };

  const runClient = vm.runInThisContext(
    `(function(window, document, innerWidth, innerHeight, getComputedStyle) {\n${clientSource}\n})`,
    { filename: 'client.js' },
  );
  runClient(
    fakeWindow,
    fakeDocument,
    fakeWindow.innerWidth,
    fakeWindow.innerHeight,
    () => ({ color: 'rgb(10, 10, 10)', backgroundColor: 'rgba(0, 0, 0, 0)' }),
  );

  assert.ok(loadedModule);
  assert.equal(loadedModule.id, '@yuzuru/dsh-session-cost');
  const { React, render, unmount } = createReactHarness();
  const plugin = loadedModule.factory((mod) => {
    assert.equal(mod, 'react');
    return React;
  });
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'sessions']);

  // Build realistic Cordis mock context with strict inject discipline
  const effects = [];
  const registeredSlots = new Map();
  const registeredLocales = new Map();
  let inspector = null;
  let refreshCalls = [];

  const def = createDefinition();
  const rootView = def.wire.view([
    { seq: 0, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 10000, outputTokens: 1000, cacheReadTokens: 90000, cacheWriteTokens: 0 }, stream: [], message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } } } },
  ].reduce(def.apply, def.init({}, 0)));
  const childView = def.wire.view([
    { seq: 0, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 5000, outputTokens: 500, cacheReadTokens: 45000, cacheWriteTokens: 0 }, stream: [], message: { source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } } } },
  ].reduce(def.apply, def.init({}, 0)));

  const snapState = {
    byId: {
      'summary-child': { id: 'summary-child', running: false, projectionValues: { [PROJECTION_KEY]: childView, subagentCatalog: [] } },
    },
    projectionsBySession: {},
  };
  const listeners = new Set();
  const sessions = {
    list: {
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      getSnapshot: () => snapState,
    },
    async refreshProjections(id) {
      refreshCalls.push(id);
      if (id === 'flaky-child') {
        snapState.projectionsBySession[id] = { state: 'ready', values: { [PROJECTION_KEY]: childView, subagentCatalog: [] } };
      }
    },
  };

  const ctx = {
    locale: {
      register(ns, lang, dict) {
        registeredLocales.set(`${ns}:${lang}`, dict);
        return () => registeredLocales.delete(`${ns}:${lang}`);
      },
    },
    slots: {
      inject(slotName, fn) {
        const dispose = fn();
        effects.push(dispose);
      },
      register(meta, component) {
        registeredSlots.set(meta.name, { meta, component });
        return () => registeredSlots.delete(meta.name);
      },
    },
    sessions,
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
    },
    inject(deps, fn) {
      assert.deepEqual(deps, ['cordisInspect']);
      fn({
        cordisInspect: {
          register(reg) { inspector = reg; return () => { inspector = null; }; },
        },
        effect(e) { const d = e(); if (typeof d === 'function') effects.push(d); },
      });
    },
  };

  plugin.apply(ctx);
  // Single <style> element injected into document.head
  assert.equal(headChildren.length, 1);
  assert.equal(headChildren[0].id, 'dsh-session-cost-styles');
  assert.ok(registeredSlots.has('conversation.composer.dock'));
  assert.ok(registeredSlots.has('shell.overlay'));
  assert.ok(registeredLocales.has('yuzuru-session-cost:en'));
  assert.ok(registeredLocales.has('yuzuru-session-cost:ru'));
  assert.ok(registeredLocales.has('yuzuru-session-cost:zh'));

  const dictEn = registeredLocales.get('yuzuru-session-cost:en');
  const t = (k) => dictEn[k] ?? k;
  const dockComp = registeredSlots.get('conversation.composer.dock').component;
  const overlayComp = registeredSlots.get('shell.overlay').component;

  // Render trigger pill with summary-cached child + flaky child + external child
  const pillProps = {
    sessionId: 'sess-e2e',
    t,
    useProjection: (k) => (k === PROJECTION_KEY ? rootView : [
      { id: 'summary-child', mode: 'continuable' },
      { id: 'flaky-child', mode: 'continuable' },
      { id: 'ext-child', mode: 'external' },
    ]),
  };

  let focused = false;
  const fakeButton = {
    isConnected: true,
    textContent: '',
    getBoundingClientRect: () => ({ x: 400, y: 580, left: 400, top: 580, right: 470, bottom: 604, width: 70, height: 24 }),
    getAttribute: (k) => (k === 'aria-label' ? 'Session cost: ≈ $0.05' : null),
    focus: () => { focused = true; },
  };

  const attachButtonRef = (tree) => {
    if (tree?.props?.ref) {
      tree.props.ref.current = fakeButton;
      fakeButton.textContent = tree.children.filter(c => typeof c === 'string').join('');
    }
  };
  let panelFocused = false;
  const fakePanelEl = { isConnected: true, focus() { panelFocused = true; }, contains: () => false };
  const attachPanelRef = (tree) => {
    const panelNode = tree?.children?.find(c => c?.props?.['data-session-cost-details'] === 'true');
    if (panelNode && typeof panelNode.props.ref === 'function') panelNode.props.ref(fakePanelEl);
  };

  const pillTree = render('pill', dockComp, pillProps, attachButtonRef);
  assert.equal(pillTree.type, 'button');

  // Verify summary-child skipped redundant RPC, while flaky-child triggered refreshProjections
  await new Promise(r => setTimeout(r, 15));
  assert.ok(!refreshCalls.includes('summary-child'));
  assert.ok(refreshCalls.includes('flaky-child'));

  // Re-render pill after flaky-child resolved -> totalUsd should now be non-null even with ext-child!
  const updatedPill = render('pill', dockComp, pillProps, attachButtonRef);
  const labelText = updatedPill.children.filter(c => typeof c === 'string').join('');
  assert.match(labelText, /^≈ \$/);
  assert.ok(!labelText.endsWith('+'), `External child must not taint pill label: ${labelText}`);

  // Open popover via click and render shell.overlay
  updatedPill.props.onClick();
  const overlayTree = render('overlay', overlayComp, { t }, attachPanelRef);
  assert.ok(overlayTree);
  assert.equal(panelFocused, true);
  const panelNode = overlayTree.children.find(c => c?.props?.['data-session-cost-details'] === 'true');
  assert.ok(panelNode);
  // Narrow 480px viewport clamping check
  const leftPx = Number.parseFloat(panelNode.props.style.left);
  const widthPx = Number.parseFloat(panelNode.props.style.width);
  assert.ok(leftPx >= 12 && leftPx + widthPx <= 480 - 12);

  // Verify cordisInspect SessionCost.getStatus while open
  const statusOpen = inspector.query('getStatus', {}, { sessionId: 'sess-e2e' });
  assert.equal(statusOpen.rendered, true);
  assert.equal(statusOpen.open, true);
  assert.equal(statusOpen.detailsRendered, true);

  // Pressing Escape closes popover and restores focus to trigger button
  for (const fn of docListeners.get('keydown') ?? []) {
    fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(focused, true);
  render('overlay', overlayComp, { t }, attachPanelRef);
  const statusClosed = inspector.query('getStatus', {}, { sessionId: 'sess-e2e' });
  assert.equal(statusClosed.open, false);
  assert.equal(statusClosed.detailsRendered, false);

  // Open again, then unmount pill -> must close silently WITHOUT stealing focus!
  focused = false;
  updatedPill.props.onClick();
  render('overlay', overlayComp, { t }, attachPanelRef);
  unmount('pill');
  assert.equal(focused, false);
  assert.equal(render('overlay', overlayComp, { t }), null);

  // Dispose plugin -> cleans up <style>, slots, locales, inspector with zero leaks
  unmount('overlay');
  for (const dispose of effects) dispose?.();
  assert.equal(headChildren.length, 0);
  assert.equal(registeredSlots.size, 0);
  assert.equal(inspector, null);
});

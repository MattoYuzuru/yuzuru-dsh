import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const clientSource = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

function loadClientHelpers() {
  const fn = vm.runInThisContext(
    `(function(window) {\n${clientSource}\nreturn { collectSessionCost, createRefreshScheduler, computePopoverPosition, resolveBandRates };\n})`,
    { filename: 'client.js' },
  );
  return fn({ __ModuleLoader__: { load() {} } });
}

const { collectSessionCost, createRefreshScheduler, computePopoverPosition, resolveBandRates } = loadClientHelpers();

function makeView({
  knownUsd = 1,
  totalUsd = 1,
  cacheSavingsUsd = 0,
  cacheHitRatio = null,
  perRoute = [],
  issues = undefined,
  inheritedEventCount = 0,
  own = undefined,
} = {}) {
  return {
    routes: perRoute,
    incomplete: totalUsd === null && perRoute.every(r => !r.unpriced),
    ...(issues ? { issues } : {}),
    scope: 'session-history',
    inheritedEventCount,
    knownUsd,
    totalUsd,
    cacheSavingsUsd,
    cacheHitRatio,
    unpriced: perRoute.filter(r => r.unpriced),
    perRoute,
    catalog: { source: 'test', asOf: '2026-12-12', useCatalog: true },
    ...(own ? { own } : {}),
  };
}

function makeRoute(overrides = {}) {
  return {
    provider: 'p1',
    model: 'm1',
    name: 'Model 1',
    uncachedInputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 9000,
    cacheWriteTokens: 0,
    bands: [{ threshold: null, uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 9000, cacheWriteTokens: 0 }],
    knownUsd: 0.5,
    totalUsd: 0.5,
    unpriced: false,
    reasons: [],
    missingRates: [],
    cacheSavingsUsd: 0.01,
    cacheHitRatio: 0.9,
    pricingSource: 'catalog',
    referenceTarget: null,
    rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
    ...overrides,
  };
}

test('collectSessionCost skips redundant refreshProjections when summary.projectionValues is already populated', () => {
  const rootView = makeView({ knownUsd: 1, totalUsd: 1, perRoute: [makeRoute({ knownUsd: 1, totalUsd: 1 })] });
  const childView = makeView({ knownUsd: 2, totalUsd: 2, perRoute: [makeRoute({ knownUsd: 2, totalUsd: 2 })] });
  const snapshot = {
    projectionsBySession: {},
    byId: {
      c1: { id: 'c1', running: false, projectionValues: { yuzuruSessionCost: childView, subagentCatalog: [] } },
      c2: { id: 'c2', running: true, projectionValues: { yuzuruSessionCost: childView, subagentCatalog: [] } },
    },
  };
  const result = collectSessionCost(
    'yuzuruSessionCost',
    'root',
    rootView,
    [{ id: 'c1', mode: 'continuable' }, { id: 'c2', mode: 'continuable' }],
    snapshot,
  );
  // c1 is settled via summary -> NOT pending; c2 is still running -> pending
  assert.deepEqual(result.pending, ['c2']);
  assert.equal(result.knownUsd, 5);
  assert.equal(result.root.totalUsd, 1);
  assert.equal(result.subagents.count, 2);
  assert.equal(result.subagents.totalUsd, null);
});

test('collectSessionCost merges route metadata without mutating projections and keeps external subagents non-tainting', () => {
  const parentRoute = makeRoute({
    provider: 'p1', model: 'm1', knownUsd: 1.0, totalUsd: 1.0,
    unpriced: false, reasons: [], missingRates: [], cacheSavingsUsd: 0.25,
    bands: [{ threshold: null, uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 4000, cacheWriteTokens: 0 }],
  });
  const childRoute = makeRoute({
    provider: 'p1', model: 'm1', knownUsd: 0.5, totalUsd: null,
    unpriced: true, reasons: ['missing-or-invalid-rate'], missingRates: ['cacheWrite'], cacheSavingsUsd: 0.15,
    bands: [{ threshold: null, uncachedInputTokens: 500, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 }],
    uncachedInputTokens: 500, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200,
  });
  const beforeParentSnap = JSON.stringify(parentRoute);
  const rootView = makeView({
    knownUsd: 1.0, totalUsd: 1.0, cacheSavingsUsd: 0.25, perRoute: [parentRoute],
    issues: { retriedErrorAttempts: 1, erroredAttemptsWithoutUsage: 0, abortedWithoutUsage: 0, completedWithoutUsage: 0, invalidUsageEvents: 0 },
  });
  const childView = makeView({
    knownUsd: 0.5, totalUsd: null, cacheSavingsUsd: 0.15, perRoute: [childRoute],
    issues: { retriedErrorAttempts: 0, erroredAttemptsWithoutUsage: 0, abortedWithoutUsage: 1, completedWithoutUsage: 0, invalidUsageEvents: 0 },
  });
  const result = collectSessionCost(
    'yuzuruSessionCost',
    'root',
    rootView,
    [{ id: 'c1', mode: 'continuable' }, { id: 'ext1', mode: 'external' }],
    {
      byId: {},
      projectionsBySession: { c1: { state: 'ready', values: { yuzuruSessionCost: childView, subagentCatalog: [] } } },
    },
  );
  // Original projection route must never be mutated
  assert.equal(JSON.stringify(parentRoute), beforeParentSnap);
  assert.equal(result.perRoute.length, 1);
  assert.equal(result.perRoute[0].unpriced, true);
  assert.deepEqual(result.perRoute[0].reasons, ['missing-or-invalid-rate']);
  assert.deepEqual(result.perRoute[0].missingRates, ['cacheWrite']);
  assert.equal(result.perRoute[0].knownUsd, 1.5);
  assert.equal(result.perRoute[0].totalUsd, null);
  assert.ok(Math.abs(result.perRoute[0].cacheSavingsUsd - 0.4) < 1e-12);
  assert.equal(result.issues.retriedErrorAttempts, 1);
  assert.equal(result.issues.abortedWithoutUsage, 1);
  assert.equal(result.external, 1);
  assert.equal(result.localChildren, 1);
  assert.equal(result.unpricedRoutes, 1);
});

test('collectSessionCost handles legacy views without issues and keeps external-only children crisp', () => {
  const rootView = makeView({ knownUsd: 2.5, totalUsd: 2.5, perRoute: [makeRoute({ knownUsd: 2.5, totalUsd: 2.5 })] });
  const result = collectSessionCost(
    'yuzuruSessionCost',
    'root',
    rootView,
    [{ id: 'ext1', mode: 'external' }, { id: 'ext2', mode: 'external' }],
    { byId: {}, projectionsBySession: {} },
  );
  assert.equal(result.totalUsd, 2.5);
  assert.equal(result.external, 2);
  assert.equal(result.localChildren, 0);
  assert.deepEqual(result.issues, {
    retriedErrorAttempts: 0,
    erroredAttemptsWithoutUsage: 0,
    abortedWithoutUsage: 0,
    completedWithoutUsage: 0,
    invalidUsageEvents: 0,
  });
});

test('createRefreshScheduler enforces concurrency 4, respects backoff across re-renders, exhausts after 4 attempts, and disposes cleanly', async () => {
  const timers = new Map();
  let nextTimerId = 1;
  const scheduledDelays = [];
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++;
    scheduledDelays.push(delay);
    timers.set(id, { fn, delay });
    return id;
  };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const fireAllTimers = () => {
    const entries = [...timers.entries()];
    timers.clear();
    for (const [, t] of entries) t.fn();
  };

  let calls = [];
  let ticks = 0;
  const settled = new Set();
  const failAlways = new Set(['dead']);
  const failCount = new Map([['flaky', 2]]);

  const scheduler = createRefreshScheduler({
    concurrency: 4,
    delays: [1000, 3000, 8000],
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    isSettled: (id) => settled.has(id),
    onTick: () => { ticks++; },
    refresh: async (id) => {
      calls.push(id);
      if (failAlways.has(id)) throw new Error('network error');
      const left = failCount.get(id) ?? 0;
      if (left > 0) {
        failCount.set(id, left - 1);
        throw new Error('transient');
      }
      settled.add(id);
    },
  });

  // 1. Schedule 5 items with cap 4: only first 4 start
  scheduler.schedule(['ok1', 'ok2', 'flaky', 'dead', 'queued5']);
  assert.equal(scheduler.stats().running, 4);
  await new Promise(r => setTimeout(r, 10));
  // ok1 & ok2 settled; flaky & dead failed attempt 1 (scheduled 1000ms backoff); ticks bumped so queued5 can drain
  assert.deepEqual(calls.slice(0, 4), ['ok1', 'ok2', 'flaky', 'dead']);
  assert.ok(ticks >= 4);

  // 2. Re-render before backoff timer fires must NOT defeat backoff for flaky/dead, but MUST launch queued5!
  scheduler.schedule(['flaky', 'dead', 'queued5']);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.filter(c => c === 'queued5').length, 1);
  assert.equal(calls.filter(c => c === 'flaky').length, 1);
  assert.equal(calls.filter(c => c === 'dead').length, 1);

  // 3. Fire backoff 1 (1000ms): flaky fails attempt 2 (3000ms), dead fails attempt 2 (3000ms)
  fireAllTimers();
  scheduler.schedule(['flaky', 'dead']);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.filter(c => c === 'flaky').length, 2);
  assert.equal(calls.filter(c => c === 'dead').length, 2);

  // 4. Fire backoff 2 (3000ms): flaky SUCCEEDS on attempt 3; dead fails attempt 3 (8000ms)
  fireAllTimers();
  scheduler.schedule(['flaky', 'dead']);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(settled.has('flaky'), true);
  assert.equal(scheduler.isExhausted('dead'), false);

  // 5. Fire backoff 3 (8000ms): dead fails attempt 4 -> exhausted! (no dead-code delay!)
  fireAllTimers();
  scheduler.schedule(['dead']);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.filter(c => c === 'dead').length, 4);
  assert.equal(scheduler.isExhausted('dead'), true);
  assert.deepEqual(scheduledDelays.filter(d => d === 8000), [8000]);

  // 6a. Synchronous dispose before microtask prevents refresh() from ever running
  let syncDisposedCalled = false;
  const syncScheduler = createRefreshScheduler({
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    isSettled: () => false,
    onTick: () => { throw new Error('must not tick after sync dispose'); },
    refresh: () => { syncDisposedCalled = true; },
  });
  syncScheduler.schedule(['never-start']);
  syncScheduler.dispose();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(syncDisposedCalled, false);
  assert.equal(timers.size, 0);

  // 6b. In-flight refresh settling AFTER dispose leaks zero timers and triggers zero ticks
  let resolveLate;
  const lateScheduler = createRefreshScheduler({
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    isSettled: () => false,
    onTick: () => { throw new Error('must not tick after dispose'); },
    refresh: () => new Promise(r => { resolveLate = r; }),
  });
  lateScheduler.schedule(['slow']);
  await Promise.resolve();
  assert.equal(typeof resolveLate, 'function');
  lateScheduler.dispose();
  resolveLate();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(timers.size, 0);
});

test('computePopoverPosition clamps narrow viewports without right-edge overflow and flips vertically when near top', () => {
  // Narrow 360px pane: effectiveWidth = 336, left = 12, left + width = 348 <= 360 - 12!
  const narrow = computePopoverPosition({ left: 10, right: 80, top: 500, bottom: 524 }, 360, 700, 420);
  assert.equal(narrow.width, 336);
  assert.equal(narrow.left, 12);
  assert.ok(narrow.left + narrow.width <= 360 - 12);
  assert.equal(narrow.placement, 'above');

  // Near top of viewport -> flips below with clamped maxHeight
  const nearTop = computePopoverPosition({ left: 600, right: 680, top: 40, bottom: 64 }, 1000, 300, 420);
  assert.equal(nearTop.placement, 'below');
  assert.ok(nearTop.top >= 72);
  assert.ok(nearTop.maxHeight <= 300 - 64 - 20);
  assert.ok(nearTop.left >= 12 && nearTop.left + nearTop.width <= 1000 - 12);
});

test('resolveBandRates handles flat null/-1 deduplication and protects tiered null bands from showing base tariff', () => {
  const flatRoute = makeRoute({
    rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
    bands: [
      { threshold: null, uncachedInputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { threshold: -1, uncachedInputTokens: 20, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ],
  });
  const flatRows = resolveBandRates(flatRoute);
  assert.equal(flatRows.length, 1);
  assert.equal(flatRows[0].isBase, true);

  const tieredRoute = makeRoute({
    rates: {
      input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5,
      tiers: [
        { inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
        { inputTokensAbove: 100000, input: 3, output: 12, cacheRead: 0.15, cacheWrite: 3 },
      ],
    },
    bands: [
      { threshold: 272000, uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { threshold: null, uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { threshold: -1, uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { threshold: 100000, uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ],
  });
  const tieredRows = resolveBandRates(tieredRoute);
  assert.deepEqual(tieredRows.map(r => r.key), ['base', '100000', '272000']);

  // Tiered route with ONLY unclassified threshold:null must NOT render base tariff!
  const unclassifiedTiered = makeRoute({
    rates: tieredRoute.rates,
    bands: [{ threshold: null, uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }],
  });
  assert.deepEqual(resolveBandRates(unclassifiedTiered), []);
});

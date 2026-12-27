import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, foldUsage, viewUsage, priceUsage } from './accounting.js';

const usage = (inputTokens = 100, outputTokens = 20, cacheReadTokens = 30, cacheWriteTokens = 40) =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
const chunk = value => ({ type: 'chunk', time: 1000, chunk: value });
const streamUsage = value => chunk({ type: 'usage', usage: value });
const header = (provider = 'p1', model = 'm1') => ({
  type: 'request/header', data: { header: { config: { provider, model } }, reason: 'change' },
});
const attempt = (sample, turn = 1, step = 1, stream = []) => ({
  type: 'assistant/attempt', data: { turn, step, stream: sample === undefined ? stream : [...stream, streamUsage(sample)] },
});
const message = (sample, turn = 1, step = 1, source, stream = []) => ({
  type: 'assistant/message', data: { turn, step, stream,
    ...(sample === undefined ? {} : { usage: sample }),
    ...(source === undefined ? {} : { message: { source: { kind: 'model', ...source } } }),
  },
});
const retry = (turn = 1, step = 1) => ({ type: 'llm/retry-started', data: { turn, step } });
const end = (turn = 1, step = 1) => ({ type: 'step/end', data: { turn, step } });
const flat = () => ({ input: 2, output: 4, cacheRead: 1, cacheWrite: 3 });
const tiered = () => ({ input: 1, output: 2, cacheRead: 0.1, cacheWrite: 3,
  tiers: [{ inputTokensAbove: 100, input: 10, output: 20, cacheRead: 1, cacheWrite: 30 }] });
const fold = (events, resolver, state = initialState()) => events.reduce((s, e) => foldUsage(s, e, resolver), state);
const row = (state, provider = 'p1', model = 'm1') => viewUsage(state).routes.find(r => r.provider === provider && r.model === model);
const counters = value => Object.fromEntries(['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].map(k => [k, value[k]]));
const expected = (input, output, read, write) => ({ uncachedInputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write });
const near = (actual, expectedValue) => assert.ok(Math.abs(actual - expectedValue) < 1e-12, `${actual} != ${expectedValue}`);
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

const emptyIssues = () => ({
  retriedErrorAttempts: 0,
  erroredAttemptsWithoutUsage: 0,
  abortedWithoutUsage: 0,
  completedWithoutUsage: 0,
  invalidUsageEvents: 0,
});

test('initial view is stable, empty, JSON and explicit about inherited-history scope', () => {
  const state = initialState({ config: { provider: 'p1', model: 'm1' } }, 12);
  assert.equal(viewUsage(state), viewUsage(state));
  assert.deepEqual(viewUsage(state), {
    routes: [],
    incomplete: false,
    issues: emptyIssues(),
    scope: 'session-history',
    inheritedEventCount: 12,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  const priced = priceUsage(viewUsage(state), flat);
  assert.equal(priced.totalUsd, 0);
  assert.equal(priced.cacheSavingsUsd, 0);
  assert.equal(priced.cacheHitRatio, null);
});

test('raw input already excludes cache traffic; all four buckets are independent', () => {
  const state = fold([header(), message(usage())], flat);
  assert.deepEqual(counters(row(state)), expected(100, 20, 30, 40));
  const priced = priceUsage(viewUsage(state), flat);
  near(priced.totalUsd, (100 * 2 + 20 * 4 + 30 + 40 * 3) / 1e6);
  assert.equal(priced.unpriced.length, 0);
});

test('message data.usage wins, otherwise last compact usage chunk wins', () => {
  const stream = [streamUsage(usage(1, 1)), streamUsage(usage(2, 2))];
  const direct = fold([header(), message(usage(3, 3), 1, 1, undefined, stream)]);
  assert.equal(row(direct).uncachedInputTokens, 3);
  const fallback = fold([header(), message(undefined, 1, 1, undefined, stream)]);
  assert.equal(row(fallback).uncachedInputTokens, 2);
  const attempted = fold([header(), attempt(undefined, 1, 1, stream)]);
  assert.equal(row(attempted).outputTokens, 2);
});

test('assistant/attempt ignores a noncanonical data.usage field', () => {
  const event = attempt(usage(4, 5));
  event.data.usage = usage(1000, 1000);
  assert.equal(row(fold([header(), event])).uncachedInputTokens, 4);
});

test('settlement replacement uses signed deltas, not additive totals', () => {
  let state = fold([header(), attempt(usage(100, 50, 60, 70))], flat);
  state = foldUsage(state, message(usage(10, 5, 6, 7)), flat);
  assert.deepEqual(counters(row(state)), expected(10, 5, 6, 7));
  assert.equal(foldUsage(state, message(usage(10, 5, 6, 7)), flat), state);
});

test('matching retry closes replacement slot; each retried attempt is additive', () => {
  const state = fold([
    header(), attempt(usage(10, 1, 0, 0)), retry(),
    attempt(usage(20, 2, 0, 0)), message(usage(25, 3, 0, 0)),
  ], flat);
  assert.deepEqual(counters(row(state)), expected(35, 4, 0, 0));
});

test('wrong retry coordinates do not reset replacement slot', () => {
  const first = fold([header(), attempt(usage(10, 1, 0, 0))]);
  assert.equal(foldUsage(first, retry(9, 9)), first);
  const state = foldUsage(first, message(usage(20, 2, 0, 0)));
  assert.equal(row(state).uncachedInputTokens, 20);
});

test('multiple steps and turns add; request header route persists without repeated snapshots', () => {
  const state = fold([header(), message(usage(1, 2, 0, 0)), end(),
    message(usage(3, 4, 0, 0), 1, 2), message(usage(5, 6, 0, 0), 2, 1)]);
  assert.deepEqual(counters(row(state)), expected(9, 12, 0, 0));
});

test('mixed providers/models never merge even with identical model names', () => {
  const state = fold([
    header('p1', 'same'), message(usage(10, 1, 0, 0)),
    header('p2', 'same'), message(usage(20, 2, 0, 0), 1, 2),
    header('p2', 'other'), message(usage(30, 3, 0, 0), 1, 3),
  ]);
  assert.equal(viewUsage(state).routes.length, 3);
  assert.equal(row(state, 'p1', 'same').uncachedInputTokens, 10);
  assert.equal(row(state, 'p2', 'same').uncachedInputTokens, 20);
  assert.equal(row(state, 'p2', 'other').uncachedInputTokens, 30);
});

test('an isolated message attributes one event to its exact source, not stale header', () => {
  const state = fold([header('wrong', 'stale'), message(usage(), 1, 1, { provider: 'actual', model: 'exact' })]);
  assert.equal(viewUsage(state).routes.length, 1);
  assert.deepEqual(counters(row(state, 'actual', 'exact')), expected(100, 20, 30, 40));
  const alone = fold([message(usage(), 1, 1, { provider: 'actual', model: 'exact' })]);
  assert.equal(viewUsage(alone).incomplete, false);
  assert.ok(row(alone, 'actual', 'exact'));
});

test('header switch cannot move a previous sample; exact settlement can correct its route', () => {
  const first = fold([header('p1', 'old'), attempt(usage(100, 50, 0, 0))], flat);
  const switched = foldUsage(first, header('p2', 'new'), flat);
  assert.equal(viewUsage(switched), viewUsage(first));
  const fallback = foldUsage(switched, message(usage(10, 5, 0, 0)), flat);
  assert.ok(row(fallback, 'p1', 'old'));
  assert.equal(row(fallback, 'p2', 'new'), undefined);
  const corrected = foldUsage(switched, message(usage(10, 5, 0, 0), 1, 1, { provider: 'p2', model: 'new' }), flat);
  assert.equal(row(corrected, 'p1', 'old'), undefined);
  assert.deepEqual(counters(row(corrected, 'p2', 'new')), expected(10, 5, 0, 0));
});

test('retry after model switch keeps both attempts on their own routes', () => {
  const state = fold([header('p1', 'old'), attempt(usage(10, 1, 0, 0)),
    header('p2', 'new'), retry(), message(usage(20, 2, 0, 0))], flat);
  assert.equal(row(state, 'p1', 'old').uncachedInputTokens, 10);
  assert.equal(row(state, 'p2', 'new').uncachedInputTokens, 20);
});

test('invalid usage is quarantined without NaN, negatives, fractions or unsafe counts', () => {
  const invalid = [NaN, Infinity, -1, -0, 0.5, Number.MAX_SAFE_INTEGER + 1, '12', null];
  for (const value of invalid) {
    const state = fold([header(), message(usage(value))]);
    assert.equal(viewUsage(state).routes.length, 0);
    assert.equal(viewUsage(state).incomplete, true);
    assert.equal(priceUsage(viewUsage(state), flat).totalUsd, null);
    assert.doesNotThrow(() => JSON.stringify(state));
  }
  for (const bad of [null, {}, { inputTokens: 1 }, usage(1, undefined, 0, null)]) {
    const state = fold([header(), message(bad)]);
    assert.equal(viewUsage(state).incomplete, true);
  }
});

test('optional cache counts default to zero, not missing input/output', () => {
  const state = fold([header(), message({ inputTokens: 5, outputTokens: 2 })]);
  assert.deepEqual(counters(row(state)), expected(5, 2, 0, 0));
  assert.equal(viewUsage(state).incomplete, false);
});

test('malformed preferred usage cannot fall back to a different stream sample', () => {
  const state = fold([header(), message(null, 1, 1, undefined, [streamUsage(usage())])]);
  assert.equal(viewUsage(state).incomplete, true);
  assert.equal(viewUsage(state).routes.length, 0);
});

test('invalid replacement retains known counts and can be repaired in the same slot', () => {
  let state = fold([header(), attempt(usage(10, 2, 0, 0))]);
  state = foldUsage(state, message(usage(-1, 3, 0, 0)));
  assert.equal(viewUsage(state).incomplete, true);
  assert.equal(row(state).uncachedInputTokens, 10);
  state = foldUsage(state, message(usage(5, 1, 0, 0)));
  assert.equal(viewUsage(state).incomplete, false);
  assert.equal(row(state).uncachedInputTokens, 5);
});

test('missing durable completion is provisional until replacement, then sticky at a boundary', () => {
  const missing = fold([header(), message(undefined)]);
  assert.equal(viewUsage(missing).incomplete, true);
  const repaired = foldUsage(missing, message(usage()));
  assert.equal(viewUsage(repaired).incomplete, false);
  for (const boundary of [retry(), end(), { type: 'turn/end', data: { turn: 1 } }, message(usage(), 1, 2)]) {
    const closed = foldUsage(missing, boundary);
    const later = foldUsage(closed, message(usage(), 2, 2));
    assert.equal(viewUsage(later).incomplete, true);
  }
});

test('empty failing/aborted attempts and pre-request lifecycle do not invent missing completion', () => {
  const baseline = fold([header()]);
  for (const event of [
    { type: 'step/start', data: { turn: 1, step: 1 } }, end(),
    attempt(undefined),
    attempt(undefined, 1, 1, [chunk({ type: 'finish', reason: { kind: 'error' } })]),
    attempt(undefined, 1, 1, [chunk({ type: 'finish', reason: { kind: 'aborted' } })]),
  ]) assert.equal(foldUsage(baseline, event), baseline);
  assert.equal(viewUsage(baseline).incomplete, false);
});

test('generated attempt or successful finish without usage marks incomplete, later final repairs it', () => {
  for (const stream of [
    [chunk({ type: 'text-delta', text: 'hello' })],
    [{ type: 'text-chunks', texts: ['hello'], time0: 1, dt: [] }],
    [chunk({ type: 'finish', reason: { kind: 'stop' } })],
  ]) {
    const state = fold([header(), attempt(undefined, 1, 1, stream)]);
    assert.equal(viewUsage(state).incomplete, true);
    assert.equal(viewUsage(foldUsage(state, message(usage()))).incomplete, false);
  }
});

test('malformed compact streams never throw and remain explicitly incomplete', () => {
  for (const stream of [null, [null], [{ type: 'text-chunks', texts: 'bad' }],
    [{ type: 'tool-call-chunks', args: {} }], [{ type: 'chunk', chunk: null }]]) {
    let state;
    assert.doesNotThrow(() => { state = fold([header(), attempt(undefined, 1, 1, stream)]); });
    assert.equal(viewUsage(state).incomplete, true);
  }
});

test('unknown route is explicit, may be repaired, and cannot resolve to a free route', () => {
  let calls = 0;
  const resolver = () => { calls++; return flat(); };
  const state = fold([message(usage())], resolver);
  assert.equal(calls, 0);
  assert.equal(viewUsage(state).routes[0].provider, null);
  assert.equal(viewUsage(state).incomplete, true);
  const priced = priceUsage(viewUsage(state), resolver);
  assert.equal(priced.totalUsd, null);
  assert.equal(priced.unpriced[0].reasons[0], 'unknown-route');
  const corrected = foldUsage(state, message(usage(), 1, 1, { provider: 'p1', model: 'm1' }), resolver);
  assert.equal(viewUsage(corrected).routes.length, 1);
  assert.equal(viewUsage(corrected).incomplete, false);
});

test('missing/invalid headers clear route instead of silently reusing a stale model', () => {
  const state = fold([header(), { type: 'request/header', data: { header: {} } }, message(usage())]);
  assert.equal(viewUsage(state).routes[0].model, null);
  assert.equal(row(state), undefined);
});

test('unknown tariffs produce known subtotal plus null total, never zero total', () => {
  const state = fold([header(), message(usage()), header('p2', 'm2'), message(usage(), 1, 2)]);
  const resolver = provider => provider === 'p1' ? flat() : undefined;
  const result = priceUsage(viewUsage(state), resolver);
  near(result.knownUsd, 0.00043);
  assert.equal(result.totalUsd, null);
  assert.equal(result.unpriced.length, 1);
  assert.equal(result.unpriced[0].provider, 'p2');
  assert.equal(result.perRoute[0].totalUsd, result.knownUsd);
});

test('rates are finite nonnegative USD/M; optional fields require zero corresponding usage', () => {
  const state = fold([header(), message(usage(10, 20, 0, 0))]);
  near(priceUsage(viewUsage(state), () => ({ input: 1, output: 2 })).totalUsd, 0.00005);
  assert.equal(priceUsage(viewUsage(state), () => ({ input: 0, output: 0 })).totalUsd, 0);
  for (const bad of [undefined, null, -1, NaN, Infinity, '2']) {
    const result = priceUsage(viewUsage(state), () => ({ input: 1, output: bad }));
    assert.equal(result.totalUsd, null);
    near(result.knownUsd, 0.00001);
    assert.deepEqual(result.unpriced[0].missingRates, ['output']);
  }
  assert.equal(priceUsage(viewUsage(state), () => ({ input: 1, output: 2, cacheRead: -1 })).totalUsd, null);
  const caches = fold([header(), message(usage(10, 20, 1, 0))]);
  assert.equal(priceUsage(viewUsage(caches), () => ({ input: 1, output: 2 })).totalUsd, null);
});

test('throwing resolver and overflowing monetary rates are unpriced, not fatal', () => {
  const state = fold([header(), message(usage())], () => { throw Error('offline'); });
  assert.equal(priceUsage(viewUsage(state), () => { throw Error('offline'); }).totalUsd, null);
  const large = fold([header(), message(usage(Number.MAX_SAFE_INTEGER, 0, 0, 0))]);
  assert.equal(priceUsage(viewUsage(large), () => ({ input: Number.MAX_VALUE })).totalUsd, null);
});

test('safe token aggregate overflow keeps previous values and permanently flags lost usage', () => {
  const state = fold([header(), message(usage(Number.MAX_SAFE_INTEGER, 0, 0, 0)), end(), message(usage(1, 0, 0, 0), 1, 2)]);
  assert.equal(row(state).uncachedInputTokens, Number.MAX_SAFE_INTEGER);
  assert.equal(viewUsage(state).incomplete, true);
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
});

test('ignored events and equal samples retain identity; bookkeeping retains view identity', () => {
  const state = fold([header(), message(usage())], flat);
  for (const event of [null, {}, { type: 'model/selection', data: { provider: 'wrong', model: 'wrong' } },
    { type: 'compaction/summary', data: {} }, { type: 'compaction/end', data: {} },
    { type: 'agent/assistant-stream', data: { usage: usage() } }, header(), message(usage())]) {
    assert.equal(foldUsage(state, event, flat), state);
  }
  assert.equal(viewUsage(foldUsage(state, retry(), flat)), viewUsage(state));
  assert.equal(viewUsage(foldUsage(state, header('p2', 'm2'), flat)), viewUsage(state));
});

test('pure fold and pricing never mutate frozen state, events, catalog or view', () => {
  const catalog = freeze(tiered());
  const resolver = () => catalog;
  const before = freeze(fold([header(), attempt(usage(150, 10, 0, 0))], resolver));
  const snapshot = JSON.stringify(before);
  const event = freeze(message(usage(50, 5, 0, 0), 1, 1, { provider: 'p2', model: 'm2' }));
  const next = foldUsage(before, event, resolver);
  freeze(next);
  assert.doesNotThrow(() => priceUsage(viewUsage(next), resolver));
  assert.equal(JSON.stringify(before), snapshot);
  assert.equal(row(before).uncachedInputTokens, 150);
  assert.equal(row(next, 'p2', 'm2').uncachedInputTokens, 50);
});

test('cold replay and resumed JSON checkpoints equal a continuous fold across compaction', () => {
  const events = [header(), attempt(usage(150, 10, 0, 0)), retry(),
    header('p2', 'm2'), attempt(usage(50, 5, 0, 0)),
    { type: 'compaction/prune', surfaceOp: { op: 'replace', startSeq: 0, endSeq: 3 }, data: {} },
    message(usage(25, 3, 0, 0)), end(), message(usage(101, 4, 0, 0), 2, 1)];
  const continuous = fold(events, tiered, initialState(undefined, 4));
  const checkpoint = JSON.parse(JSON.stringify(fold(events.slice(0, 5), tiered, initialState(undefined, 4))));
  const resumed = fold(events.slice(5), tiered, checkpoint);
  assert.deepEqual(resumed, continuous);
  assert.deepEqual(fold(events, tiered, initialState(undefined, 4)), continuous);
  assert.deepEqual(priceUsage(viewUsage(resumed), tiered), priceUsage(viewUsage(continuous), tiered));
});

test('per-request tier classification uses prompt + both caches, strict greater-than threshold', () => {
  const state = fold([
    header(), message(usage(40, 1, 30, 30)), end(),
    message(usage(41, 1, 30, 30), 1, 2),
  ], tiered);
  const bands = row(state).bands;
  assert.deepEqual(bands.map(b => b.threshold), [-1, 100]);
  const result = priceUsage(viewUsage(state), tiered);
  near(result.totalUsd, (40 + 2 + 3 + 90 + 410 + 20 + 30 + 900) / 1e6);
});

test('sum of small requests is not incorrectly priced at a large-request tier', () => {
  const state = fold([header(), message(usage(60, 1, 0, 0)), end(), message(usage(60, 1, 0, 0), 1, 2)], tiered);
  assert.equal(row(state).uncachedInputTokens, 120);
  assert.deepEqual(row(state).bands.map(b => b.threshold), [-1]);
  near(priceUsage(viewUsage(state), tiered).totalUsd, 124 / 1e6);
});

test('replacement across tariff bands subtracts the prior band, then retries add independently', () => {
  const state = fold([header(), attempt(usage(150, 5, 0, 0)),
    message(usage(50, 2, 0, 0)), retry(), message(usage(101, 3, 0, 0))], tiered);
  assert.deepEqual(row(state).bands.map(b => [b.threshold, b.uncachedInputTokens]), [[-1, 50], [100, 101]]);
  near(priceUsage(viewUsage(state), tiered).totalUsd, (50 + 4 + 1010 + 60) / 1e6);
});

test('tier lookup picks greatest matching threshold regardless of order', () => {
  const resolver = () => ({ ...flat(), tiers: [
    { inputTokensAbove: 200, input: 30, output: 0 },
    { inputTokensAbove: 100, input: 10, output: 0 },
  ] });
  const state = fold([header(), message(usage(250, 0, 0, 0))], resolver);
  assert.equal(row(state).bands[0].threshold, 200);
  near(priceUsage(viewUsage(state), resolver).totalUsd, 250 * 30 / 1e6);
});

test('missing classification cannot silently price later-discovered tiered tariffs', () => {
  const state = fold([header(), message(usage(150, 0, 0, 0))]);
  assert.equal(row(state).bands[0].threshold, null);
  const result = priceUsage(viewUsage(state), tiered);
  assert.equal(result.totalUsd, null);
  assert.deepEqual(result.unpriced[0].reasons, ['unclassified-tier']);
  assert.notEqual(priceUsage(viewUsage(state), flat).totalUsd, null);
});

test('malformed tier thresholds and unknown saved bands never fall back to base rate', () => {
  for (const tiers of [null, [{ inputTokensAbove: -1 }], [{ inputTokensAbove: NaN }],
    [{ inputTokensAbove: 1 }, { inputTokensAbove: 1 }]]) {
    const resolver = () => ({ ...flat(), tiers });
    const state = fold([header(), message(usage())], resolver);
    assert.equal(priceUsage(viewUsage(state), resolver).totalUsd, null);
  }
  const state = fold([header(), message(usage(150, 1, 0, 0))], tiered);
  const result = priceUsage(viewUsage(state), flat);
  assert.equal(result.totalUsd, null);
  assert.deepEqual(result.unpriced[0].reasons, ['unknown-tier']);
});

test('zero-token unknown routes do not invent spending or require a tariff', () => {
  const state = fold([message(usage(0, 0, 0, 0))]);
  assert.equal(viewUsage(state).incomplete, false);
  assert.deepEqual(viewUsage(state).routes, []);
  assert.equal(priceUsage(viewUsage(state), () => undefined).totalUsd, 0);
});

test('a missing sample does not pin a route before any usage has been measured', () => {
  const state = fold([message(undefined), header(), message(usage())]);
  assert.equal(viewUsage(state).incomplete, false);
  assert.ok(row(state));
});

test('overflow rejection preserves the accounted unclassified band for later signed repair', () => {
  const before = fold([header(), message(usage(Number.MAX_SAFE_INTEGER - 1, 0, 0, 0)),
    end(), attempt(usage(1, 0, 0, 0), 1, 2)]);
  const rejected = foldUsage(before, message(usage(2, 0, 0, 0), 1, 2), flat);
  assert.equal(viewUsage(rejected).incomplete, true);
  assert.equal(rejected.last.threshold, null);
  const repaired = foldUsage(rejected, message(usage(0, 0, 0, 0), 1, 2), flat);
  assert.equal(viewUsage(repaired).incomplete, false);
  assert.equal(row(repaired).uncachedInputTokens, Number.MAX_SAFE_INTEGER - 1);
});

test('projection size is bounded by routes and tariff bands, not event count', () => {
  let state = fold([header()], tiered);
  for (let step = 1; step <= 1000; step++) {
    state = foldUsage(state, message(usage(step % 2 ? 50 : 150, 1, 0, 0), 1, step), tiered);
  }
  assert.equal(viewUsage(state).routes.length, 1);
  assert.equal(row(state).bands.length, 2);
  assert.ok(JSON.stringify(state).length < 1500);
});

// ---- v1.2.0 Granular Issues, Retry Recovery, Flat-Band Determinism & Cache Telemetry ----

test('retried mid-stream transport error recovers cleanly without poisoning incomplete/totalUsd', () => {
  const failedAttempt = attempt(undefined, 2, 15, [
    chunk({ type: 'block-start', index: 0, blockType: 'reasoning' }),
    { type: 'reasoning-chunks', texts: ['checking'], time0: 1000, dt: [] },
    chunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'disconnect' } } }),
  ]);
  const s1 = fold([header(), failedAttempt], flat);
  assert.equal(viewUsage(s1).incomplete, true);
  assert.equal(viewUsage(s1).issues.erroredAttemptsWithoutUsage, 1);

  // Mid-retry (before retry settles): still provisionally incomplete (never false-complete if log ends here!)
  const s2 = foldUsage(s1, retry(2, 15), flat);
  assert.equal(viewUsage(s2).incomplete, true);
  assert.equal(viewUsage(s2).issues.retriedErrorAttempts, 1);
  assert.equal(viewUsage(s2).issues.erroredAttemptsWithoutUsage, 1);
  assert.equal(priceUsage(viewUsage(s2), flat).totalUsd, null);

  // Checkpoint roundtrip mid-retry preserves exact recovery semantics
  const restored = JSON.parse(JSON.stringify(s2));
  const s3 = foldUsage(restored, message(usage(100, 20, 300, 0), 2, 15), flat);
  assert.equal(viewUsage(s3).incomplete, false);
  assert.deepEqual(viewUsage(s3).issues, {
    retriedErrorAttempts: 1,
    erroredAttemptsWithoutUsage: 0,
    abortedWithoutUsage: 0,
    completedWithoutUsage: 0,
    invalidUsageEvents: 0,
  });
  const priced = priceUsage(viewUsage(s3), flat);
  assert.notEqual(priced.totalUsd, null);
  near(priced.totalUsd, (100 * 2 + 20 * 4 + 300 * 1) / 1e6);
});

test('multiple consecutive retried transport errors recover on final attempt without double counting', () => {
  const errAttempt = attempt(undefined, 1, 5, [
    { type: 'reasoning-chunks', texts: ['partial'], time0: 1, dt: [] },
    chunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT' } } }),
  ]);
  const state = fold([
    header(),
    errAttempt, retry(1, 5),
    errAttempt, retry(1, 5),
    message(usage(50, 10, 0, 0), 1, 5),
    end(1, 5),
  ], flat);
  assert.equal(viewUsage(state).incomplete, false);
  assert.equal(viewUsage(state).issues.retriedErrorAttempts, 2);
  assert.equal(viewUsage(state).issues.erroredAttemptsWithoutUsage, 0);
});

test('consecutive failed attempts ending in step/end count exactly 1 retried + 1 terminal (no double counting)', () => {
  const errAttempt = attempt(undefined, 1, 3, [
    { type: 'reasoning-chunks', texts: ['partial'], time0: 1, dt: [] },
    chunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT' } } }),
  ]);
  const state = fold([header(), errAttempt, retry(1, 3), errAttempt, end(1, 3)], flat);
  assert.equal(viewUsage(state).incomplete, true);
  assert.deepEqual(viewUsage(state).issues, {
    retriedErrorAttempts: 1,
    erroredAttemptsWithoutUsage: 1,
    abortedWithoutUsage: 0,
    completedWithoutUsage: 0,
    invalidUsageEvents: 0,
  });
});

test('retried error followed by user abort counts 1 retried + 1 abort without double counting erroredAttempts', () => {
  const errAttempt = attempt(undefined, 1, 3, [
    { type: 'reasoning-chunks', texts: ['partial'], time0: 1, dt: [] },
    chunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT' } } }),
  ]);
  const abortedMsg = {
    type: 'assistant/message',
    data: { turn: 1, step: 3, interrupted: true, stream: [{ type: 'text-chunks', texts: ['hi'], time0: 2, dt: [] }] },
  };
  const state = fold([header(), errAttempt, retry(1, 3), abortedMsg, end(1, 3)], flat);
  assert.equal(viewUsage(state).incomplete, true);
  assert.deepEqual(viewUsage(state).issues, {
    retriedErrorAttempts: 1,
    erroredAttemptsWithoutUsage: 0,
    abortedWithoutUsage: 1,
    completedWithoutUsage: 0,
    invalidUsageEvents: 0,
  });
});

test('exhausted retry where 2nd attempt fails empty materializes erroredAttemptsWithoutUsage on step/end, turn/end, or next slot', () => {
  const errAttempt = attempt(undefined, 1, 1, [
    { type: 'reasoning-chunks', texts: ['partial'], time0: 1, dt: [] },
    chunk({ type: 'finish', reason: { kind: 'error' } }),
  ]);
  const emptyErr = attempt(undefined, 1, 1, [chunk({ type: 'finish', reason: { kind: 'error' } })]);
  for (const closing of [end(1, 1), { type: 'turn/end', data: { turn: 1 } }, message(usage(10, 5, 0, 0), 1, 2)]) {
    const state = fold([header(), errAttempt, retry(1, 1), emptyErr, closing], flat);
    assert.equal(viewUsage(state).incomplete, true);
    assert.equal(viewUsage(state).issues.retriedErrorAttempts, 1);
    assert.equal(viewUsage(state).issues.erroredAttemptsWithoutUsage, 1);
  }
});

test('interrupted message, unretried error attempt, completed stop without usage, and repeated invalid events classify accurately', () => {
  const aborted = fold([
    header(),
    { type: 'assistant/message', data: { turn: 1, step: 1, interrupted: true, stream: [] } },
    end(1, 1),
  ], flat);
  assert.equal(viewUsage(aborted).incomplete, true);
  assert.equal(viewUsage(aborted).issues.abortedWithoutUsage, 1);

  const externalStop = fold([
    header(),
    message(undefined, 1, 1, { provider: 'antigravity', model: 'claude-opus-5-5' }, [chunk({ type: 'finish', reason: { kind: 'stop' } })]),
    end(1, 1),
  ], flat);
  assert.equal(viewUsage(externalStop).incomplete, true);
  assert.equal(viewUsage(externalStop).issues.completedWithoutUsage, 1);

  // Repeated invalid turn/step events must keep incrementing invalidUsageEvents (no short-circuit)
  const bad1 = fold([header(), { type: 'assistant/message', data: { turn: -1, step: 1 } }], flat);
  const bad2 = foldUsage(bad1, { type: 'assistant/message', data: { turn: 'bad', step: 1 } }, flat);
  assert.equal(viewUsage(bad2).issues.invalidUsageEvents, 2);

  // llm/retry-started NEVER forgives malformed attempt usage
  const badAttempt = fold([header(), attempt(usage(-5, 1, 0, 0), 1, 1), retry(1, 1), message(usage(10, 5, 0, 0), 1, 1)], flat);
  assert.equal(viewUsage(badAttempt).incomplete, true);
  assert.equal(viewUsage(badAttempt).issues.invalidUsageEvents, 1);
  assert.equal(viewUsage(badAttempt).issues.retriedErrorAttempts, 0);
});

test('same-slot issue transition without usage is not dropped by identity short-circuit', () => {
  const errAttempt = attempt(undefined, 1, 1, [
    { type: 'reasoning-chunks', texts: ['hi'], time0: 1, dt: [] },
    chunk({ type: 'finish', reason: { kind: 'error' } }),
  ]);
  const s1 = fold([header(), errAttempt], flat);
  assert.equal(viewUsage(s1).issues.erroredAttemptsWithoutUsage, 1);
  const s2 = foldUsage(s1, { type: 'assistant/message', data: { turn: 1, step: 1, interrupted: true, stream: [] } }, flat);
  assert.equal(viewUsage(s2).issues.erroredAttemptsWithoutUsage, 0);
  assert.equal(viewUsage(s2).issues.abortedWithoutUsage, 1);
});

test('flat routes always use threshold null so checkpoint resume matches cold replay across flat-rate additions', () => {
  const events = [header('p1', 'flat-m'), message(usage(100, 20, 30, 0), 1, 1), end(1, 1), message(usage(200, 40, 60, 0), 1, 2)];
  // Fold event 1-2 with NO tariff, then checkpoint, then resume event 3 with flat tariff
  const half = fold(events.slice(0, 3), () => undefined);
  assert.deepEqual(row(half, 'p1', 'flat-m').bands.map(b => b.threshold), [null]);
  const resumed = fold(events.slice(3), flat, JSON.parse(JSON.stringify(half)));
  const cold = fold(events, flat);
  assert.deepEqual(resumed, cold);
  assert.equal(row(resumed, 'p1', 'flat-m').bands.length, 1);
  assert.equal(row(resumed, 'p1', 'flat-m').bands[0].threshold, null);
});

test('cache hit ratio and per-band cacheSavingsUsd compute accurately with safe clamping and no false missingRates', () => {
  // Tiered route: base input=1, cacheRead=0.1 (save 0.9/M); >100 input=10, cacheRead=1 (save 9/M)
  const state = fold([
    header(),
    message(usage(20, 5, 80, 0), 1, 1),   // input total = 100 -> base band (-1), save = 80 * 0.9 / 1e6
    end(1, 1),
    message(usage(50, 5, 200, 0), 1, 2),  // input total = 250 -> tier >100, save = 200 * 9 / 1e6
  ], tiered);
  const priced = priceUsage(viewUsage(state), tiered);
  near(priced.cacheSavingsUsd, (80 * 0.9 + 200 * 9) / 1e6);
  near(priced.cacheHitRatio, 280 / 350);
  near(priced.perRoute[0].cacheSavingsUsd, priced.cacheSavingsUsd);
  near(priced.perRoute[0].cacheHitRatio, 280 / 350);

  // cacheReadRate > inputRate clamps savings to 0
  const inverted = priceUsage(viewUsage(fold([header(), message(usage(10, 5, 100, 0))], flat)), () => ({ input: 1, output: 2, cacheRead: 3 }));
  assert.equal(inverted.cacheSavingsUsd, 0);

  // Zero uncached input with omitted input rate yields 0 savings without adding 'input' to missingRates
  const noInputRate = priceUsage(viewUsage(fold([header(), message(usage(0, 10, 1000, 0))])), () => ({ output: 2, cacheRead: 0.1 }));
  assert.notEqual(noInputRate.totalUsd, null);
  assert.equal(noInputRate.cacheSavingsUsd, 0);
  assert.deepEqual(noInputRate.perRoute[0].missingRates, []);
});

test('bills separate Gemini & Antigravity ACP reasoningTokens without double-counting OpenAI/Codex/DeepSeek outputTokens', () => {
  // Gemini API: outputTokens (candidates) excludes reasoningTokens (thoughts); totalTokens = input + cacheRead + output + reasoning
  const gemState = fold([
    header('google', 'gemini-4-neon'),
    message({ inputTokens: 700_000, outputTokens: 200_000, cacheReadTokens: 300_000, reasoningTokens: 100_000, totalTokens: 1_300_000 }),
  ], () => ({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 }));
  assert.equal(row(gemState, 'google', 'gemini-4-neon').reasoningTokens, 100_000);
  near(priceUsage(viewUsage(gemState), () => ({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 })).totalUsd, 4.43);

  // Antigravity ACP Gemini without totalTokens: bills thoughtTokens separately
  const agyGem = fold([
    header('antigravity', 'gemini-4-neon'),
    message({ inputTokens: 1_000_000, outputTokens: 100_000, reasoningTokens: 50_000 }),
  ]);
  assert.equal(row(agyGem, 'antigravity', 'gemini-4-neon').reasoningTokens, 50_000);
  near(priceUsage(viewUsage(agyGem), () => ({ input: 2, output: 10, reasoning: 12 })).totalUsd, 2 + 1 + 0.6);

  // Codex / OpenAI: reasoningTokens is already inside outputTokens (totalTokens === input + cacheRead + output) -> NOT double-counted!
  const codexState = fold([
    header('codex', 'gpt-6.2-sol'),
    message({ inputTokens: 600_000, outputTokens: 300_000, cacheReadTokens: 400_000, reasoningTokens: 100_000, totalTokens: 1_300_000 }),
  ]);
  assert.equal(row(codexState, 'codex', 'gpt-6.2-sol').reasoningTokens, 0);
  near(priceUsage(viewUsage(codexState), () => ({ input: 2, output: 10, cacheRead: 0.1 })).totalUsd, 1.2 + 3.0 + 0.04);

  // Antigravity Claude without totalTokens: reasoning already folded in outputTokens -> NOT double-counted
  const agyClaude = fold([
    header('antigravity', 'claude-opus-5-5'),
    message({ inputTokens: 100_000, outputTokens: 50_000, reasoningTokens: 20_000 }),
  ]);
  assert.equal(row(agyClaude, 'antigravity', 'claude-opus-5-5').reasoningTokens, 0);

  // Invalid reasoningTokens is quarantined cleanly
  const badReas = fold([header('google', 'gemini-4-neon'), message({ inputTokens: 10, outputTokens: 5, reasoningTokens: -1 })]);
  assert.equal(viewUsage(badReas).incomplete, true);
  assert.equal(viewUsage(badReas).issues.invalidUsageEvents, 1);
});

test('classifyStream rejects non-string deltas/names and malformed blocks without throwing', () => {
  const malformedStreams = [
    [chunk({ type: 'text-delta', text: 123 })],
    [chunk({ type: 'reasoning-delta', text: { bad: true } })],
    [chunk({ type: 'tool-call-delta', name: 42 })],
    [chunk({ type: 'tool-call-delta', argumentsDelta: ['x'] })],
    [{ type: 'tool-call-chunks', name: { bad: 1 }, args: ['{}'] }],
    [chunk({ type: 'block-end', block: 'not-an-object' })],
    [chunk({ type: 'block-end', block: { type: 'text', text: 999 } })],
  ];
  for (const stream of malformedStreams) {
    let state;
    assert.doesNotThrow(() => { state = fold([header(), attempt(undefined, 1, 1, stream)]); });
    assert.equal(viewUsage(state).incomplete, true);
    assert.equal(viewUsage(state).issues.invalidUsageEvents, 1);
  }
});

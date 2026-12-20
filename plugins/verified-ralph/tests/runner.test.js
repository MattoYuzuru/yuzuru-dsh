import test from 'node:test';
import assert from 'node:assert/strict';
import { runVerifiedRalph } from '../runner.js';

const policy = { maxRounds: 3, maxWallTimeMs: 2000, maxDelegatedTokens: 10_000 };
const input = { objective: 'Repair the bug', criteria: 'Target test passes' };
const snap = (digest, changed = true) => ({ revision: 'fixed', digest, changed, reviewText: 'patch contents' });
const controller = new AbortController();
const work = { status: 'complete', summary: 'Changed implementation' };
const checks = passed => [{ name: 'test', passed }];
const pass = digest => ({ digest, verdict: 'pass', findings: [] });
const finding = { path: 'src.js', line: 42, evidence: 'Empty input produces the wrong return value' };
const reject = digest => ({ digest, verdict: 'changes-requested', findings: [finding] });

function fixture({ snapshots, approvals, results }) {
  const calls = [];
  let id = 0;
  return {
    calls,
    snapshot: async () => {
      assert.ok(snapshots.length, 'unexpected snapshot');
      return snapshots.shift();
    },
    check: async () => {
      calls.push({ kind: 'test' });
      return approvals.shift();
    },
    activate: async (kind, prompt) => {
      calls.push({ kind, prompt });
      return { id: String(++id), result: results.shift(), tokens: 120 };
    },
  };
}

test('independent reviewer can reject a green patch and force a fresh round', async () => {
  const one = snap('first'), two = snap('second');
  const f = fixture({ snapshots: [snap('base', false), one, one, one, two, two, two],
    approvals: [checks(true), checks(true)], results: [work, reject('first'), work, pass('second')] });
  const result = await runVerifiedRalph(f, input, policy, controller.signal);
  assert.equal(result.status, 'verified-complete');
  assert.deepEqual(f.calls.map(x => x.kind), ['worker', 'test', 'reviewer', 'worker', 'test', 'reviewer']);
  assert.equal(new Set(result.rounds.flatMap(x => [x.worker, x.reviewer])).size, 4);
  assert.match(f.calls[3].prompt, /Empty input produces the wrong return value/);
  assert.doesNotMatch(f.calls[2].prompt, /Changed implementation/);
  assert.equal(result.rounds[1].patch, 'second');
  assert.equal(result.meteredDelegatedTokens, 480);
});

test('green reviewer cannot override failed tests or sign a previously reviewed patch', async () => {
  const a = snap('first');
  const f = fixture({ snapshots: [snap('base', false), a, a, a, a], approvals: [checks(false)], results: [work, pass('first'), work] });
  const result = await runVerifiedRalph(f, input, policy, controller.signal);
  assert.equal(result.status, 'stagnated');
  assert.equal(result.rounds[0].checks[0].passed, false);
  assert.equal(result.rounds[1].reviewer, undefined);
});

test('detects mutation before acceptance while checking or reviewing', async () => {
  const a = snap('first'), changed = snap('changed');
  for (const [snapshots, results] of [
    [[snap('base', false), a, changed], [work]],
    [[snap('base', false), a, a, changed], [work, pass('first')]],
  ]) {
    const f = fixture({ snapshots, approvals: [checks(true)], results });
    assert.equal((await runVerifiedRalph(f, input, policy, controller.signal)).status, 'workspace-changed');
  }
});

test('invalid reviewer digest, dirty worktree and explicit limits do not pass', async () => {
  const a = snap('first');
  const stale = fixture({ snapshots: [snap('base', false), a, a], approvals: [checks(true)], results: [work, pass('other')] });
  await assert.rejects(runVerifiedRalph(stale, input, policy, controller.signal), /stale reviewer/);
  const dirty = fixture({ snapshots: [a], approvals: [], results: [] });
  assert.equal((await runVerifiedRalph(dirty, input, policy, controller.signal)).status, 'blocked');
  assert.deepEqual(dirty.calls, []);
  await assert.rejects(runVerifiedRalph(dirty, { ...input, maxRounds: 4 }, policy, controller.signal), /deployment limit/);
});

test('reaches exact round limit and aborts active stage on deadline', async () => {
  const a = snap('first');
  const f = fixture({ snapshots: [snap('base', false), a, a, a], approvals: [checks(true)], results: [work, reject('first')] });
  const limited = await runVerifiedRalph(f, { ...input, maxRounds: 1 }, policy, controller.signal);
  assert.equal(limited.status, 'round-limit');
  const timed = await runVerifiedRalph({
    snapshot: async () => snap('base', false),
    async activate(_kind, _prompt, _schema, signal) {
      const keepAlive = setTimeout(() => {}, 250);
      try {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      } finally { clearTimeout(keepAlive); }
    },
  }, input, { ...policy, maxWallTimeMs: 15 }, controller.signal);
  assert.equal(timed.status, 'time-limit');
});

test('a budget overrun or missing usage prevents starting the next child', async () => {
  for (const [tokens, status] of [[121, 'token-limit'], [null, 'usage-unavailable']]) {
    let activations = 0;
    const result = await runVerifiedRalph({
      snapshot: async () => snap('base', false),
      async activate() { activations++; return { id: 'one', result: work, tokens }; },
    }, { ...input, maxDelegatedTokens: 120 }, policy, controller.signal);
    assert.equal(result.status, status);
    assert.equal(activations, 1);
  }
});

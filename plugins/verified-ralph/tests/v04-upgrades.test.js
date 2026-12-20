import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectWorkspaceChecks, gitRoot, snapshot } from '../workspace.js';
import { runVerifiedRalph } from '../runner.js';
import { extractOutputTail, prepareAgentOptions, resolveOutputBudget } from '../helpers.js';

test('v0.4 snapshot handles >80 untracked files and >96KB diffs without crashing, preserving full digest and manifest', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'verified-ralph-large-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  await writeFile(join(cwd, 'README.md'), 'init\n');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Init');

  const signal = new AbortController().signal;
  const root = await gitRoot(cwd, signal);

  // Create 95 files totaling ~190 KB (>80 files and >96 KB old hard ceilings)
  for (let i = 0; i < 95; i++) {
    await writeFile(join(cwd, `file-${String(i).padStart(3, '0')}.txt`), `line-${i}\n`.repeat(250));
  }

  const snap1 = await snapshot(root, signal, { reviewExcerptBytes: 16_384 });
  assert.equal(snap1.changed, true);
  assert.equal(snap1.truncated, true);
  assert.equal(snap1.fileManifest.length, 95);
  assert.ok(snap1.totalBytes > 120_000);
  assert.match(snap1.reviewText, /Review excerpt truncated/);

  // Modifying the last file (outside inline excerpt) MUST still change SHA-256 digest!
  await writeFile(join(cwd, 'file-094.txt'), 'mutated-tail-file\n');
  const snap2 = await snapshot(root, signal, { reviewExcerptBytes: 16_384 });
  assert.notEqual(snap2.digest, snap1.digest);
});

test('v0.4 detectWorkspaceChecks discovers package.json test/lint/typecheck scripts', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'verified-ralph-detect-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    name: 'demo',
    scripts: { test: 'node --test', lint: 'eslint .', typecheck: 'tsc --noEmit' },
  }));
  const checks = await detectWorkspaceChecks(cwd);
  assert.deepEqual(checks.map(c => c.name), ['npm test', 'npm run typecheck', 'npm run lint']);
});

test('v0.4 allowDirtyBaseline permits starting on WIP trees while detecting stagnation and forwarding check logs', async () => {
  const base = { revision: 'abc', digest: 'base-dirty', changed: true, dirty: true, reviewText: 'wip', fileManifest: [{ path: 'wip.js', kind: 'tracked', status: 'M' }] };
  const r1 = { revision: 'abc', digest: 'round-1', changed: true, dirty: false, reviewText: 'fix-1', fileManifest: [{ path: 'a.js', kind: 'tracked', status: 'M' }] };
  const r2 = { revision: 'abc', digest: 'round-2', changed: true, dirty: false, reviewText: 'fix-2', fileManifest: [{ path: 'a.js', kind: 'tracked', status: 'M' }] };
  const snaps = [base, r1, r1, r1, r2, r2, r2];
  const checkRuns = [
    [{ name: 'npm test', passed: false, exitCode: 1, outputTail: 'AssertionError: expected 42 got 41 at src/calc.js:18' }],
    [{ name: 'npm test', passed: true, exitCode: 0 }],
  ];
  const prompts = [];
  const replies = [
    { status: 'complete', summary: 'First attempt' },
    { digest: 'round-1', verdict: 'changes-requested', findings: [{ path: 'src/calc.js', line: 18, evidence: 'Test failed: expected 42 got 41' }] },
    { status: 'complete', summary: 'Fixed off-by-one' },
    { digest: 'round-2', verdict: 'pass', findings: [] },
  ];
  let seq = 0;
  const result = await runVerifiedRalph(
    {
      snapshot: async () => snaps.shift(),
      check: async () => checkRuns.shift(),
      activate: async (kind, prompt) => {
        prompts.push({ kind, prompt });
        return { id: `child-${++seq}`, result: replies.shift(), tokens: 200 };
      },
    },
    { objective: 'Fix calc', criteria: 'npm test passes' },
    { maxRounds: 3, maxWallTimeMs: 5000, maxDelegatedTokens: 10_000, allowDirtyBaseline: true },
    new AbortController().signal,
  );
  assert.equal(result.status, 'verified-complete');
  // Reviewer in round 1 saw the failure outputTail
  assert.match(prompts[1].prompt, /AssertionError: expected 42 got 41/);
  // Fresh worker in round 2 saw the failure outputTail directly
  assert.match(prompts[2].prompt, /AssertionError: expected 42 got 41/);
});

test('v0.4 dynamic output token scaling, prepareAgentOptions, and check output tail extraction', async () => {
  assert.equal(resolveOutputBudget('high', 0, { maxTokens: 65_536 }), 24_576);
  assert.equal(resolveOutputBudget('xhigh', 0, { maxTokens: 65_536 }), 32_768);
  assert.equal(resolveOutputBudget('max', 0, { maxTokens: 32_000 }), 32_000);
  assert.equal(resolveOutputBudget('low', 4096, { maxTokens: 65_536 }), 4096);

  const mockCtx = {
    llm: {
      async prepareCall(cfg, _sig, selector) {
        const next = selector(cfg, {
          maxTokens: 65_536,
          reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }] },
        });
        return { config: next };
      },
    },
  };
  const opts = await prepareAgentOptions(
    mockCtx,
    { agentOptions: { provider: 'zai-54', model: 'glm-5.4' } },
    'reviewer',
    {
      reviewerProvider: 'codex',
      reviewerModel: 'gpt-6.2',
      reviewerReasoningEffort: 'xhigh',
      reviewerOutputTokens: 0,
    },
    new AbortController().signal,
  );
  assert.deepEqual(opts, {
    provider: 'codex',
    model: 'gpt-6.2',
    reasoningEffort: 'xhigh',
    maxTokens: 32_768,
  });

  const longErr = 'X'.repeat(300) + 'TAIL_FAILURE_MARKER';
  const tail = extractOutputTail({ stdout: 'ok\n', stderr: longErr }, 80);
  assert.match(tail, /TAIL_FAILURE_MARKER$/);
  assert.match(tail, /^\.\.\.\[truncated\]/);
});

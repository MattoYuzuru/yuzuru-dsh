import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkWhitespaceDelta,
  createBaselineContext,
  gitRoot,
  hasGitAncestor,
  rollbackToBaseline,
  snapshot,
} from '../workspace.js';
import { runVerifiedRalph } from '../runner.js';

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function commitAll(cwd, msg = 'init') {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', 'commit', '-qm', msg);
}

async function runScenario(name, fn) {
  const start = Date.now();
  const dir = await mkdtemp(join(tmpdir(), `ralph-e2e-${name.replace(/[^a-z0-9]/gi, '-')}-`));
  try {
    await fn(dir);
    console.log(`PASS [${Date.now() - start}ms] ${name}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const signal = new AbortController().signal;

// 1. allowDirtyBaseline: false strictly blocks unstaged tracked, staged, AND untracked dirtiness
await runScenario('allowDirtyBaseline=false blocks tracked, staged, and untracked dirty states', async (repo) => {
  git(repo, 'init', '-q');
  await writeFile(join(repo, 'a.txt'), 'clean\n');
  commitAll(repo);

  for (const [label, mutate] of [
    ['unstaged tracked', () => writeFile(join(repo, 'a.txt'), 'dirty\n')],
    ['staged edit', async () => { await writeFile(join(repo, 'a.txt'), 'staged\n'); git(repo, 'add', 'a.txt'); }],
    ['untracked file', () => writeFile(join(repo, 'untracked.txt'), 'wip\n')],
  ]) {
    await mutate();
    const ctx = await createBaselineContext(repo, signal);
    try {
      let returnedBase = false;
      const res = await runVerifiedRalph({
        snapshot: (sig) => {
          if (!returnedBase) { returnedBase = true; return Promise.resolve(ctx.baselineSnapshot); }
          return snapshot(repo, sig, { baseline: ctx });
        },
        check: async () => [{ name: 'test', passed: true }],
        activate: async () => { throw new Error(`should not spawn worker for ${label}`); },
      }, { objective: 'Do work', criteria: 'Clean' }, { maxRounds: 1, maxWallTimeMs: 5000, maxDelegatedTokens: 5000, allowDirtyBaseline: false }, signal);
      assert.equal(res.status, 'blocked', `expected blocked for ${label}`);
      assert.match(res.detail, /clean Git worktree/i);
    } finally {
      await ctx.dispose();
    }
    git(repo, 'reset', '--hard', '-q', 'HEAD');
    git(repo, 'clean', '-fdq');
  }
});

// 2. Dirty baseline delta diffing: hides unrelated WIP & pre-existing binary, ignores WIP whitespace, catches WIP wipe
await runScenario('dirty baseline delta isolates worker changes, preserves untouched binary, and catches WIP revert', async (repo) => {
  git(repo, 'init', '-q');
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src/app.js'), 'export const x = 1;\n');
  await writeFile(join(repo, 'wip.txt'), 'original\n');
  commitAll(repo);

  // Pre-existing dirty WIP with trailing whitespace + pre-existing untouched binary PNG
  await writeFile(join(repo, 'wip.txt'), 'user uncommitted WIP with trailing spaces   \n');
  await writeFile(join(repo, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

  const ctx = await createBaselineContext(repo, signal);
  try {
    assert.equal(ctx.baselineSnapshot.dirty, true);
    assert.ok(ctx.dirtyFiles.includes('wip.txt'));

    // Worker edits ONLY src/app.js cleanly
    await writeFile(join(repo, 'src/app.js'), 'export const x = 2;\n');
    const snap = await snapshot(repo, signal, { baseline: ctx, allowBinary: false });
    assert.equal(snap.changed, true);
    assert.deepEqual(snap.fileManifest.map(f => f.path), ['src/app.js']);
    assert.match(snap.reviewText, /\+export const x = 2;/);
    assert.doesNotMatch(snap.reviewText, /user uncommitted WIP/);
    assert.doesNotMatch(snap.reviewText, /logo\.png/);

    // Whitespace check on delta PASSES despite trailing spaces in wip.txt!
    const wsOk = await checkWhitespaceDelta(ctx, snap, signal);
    assert.equal(wsOk.passed, true);

    // Worker introduces trailing spaces in src/app.js -> delta whitespace check CATCHES it!
    await writeFile(join(repo, 'src/app.js'), 'export const x = 2;   \n');
    const snapBadWs = await snapshot(repo, signal, { baseline: ctx, allowBinary: false });
    const wsBad = await checkWhitespaceDelta(ctx, snapBadWs, signal);
    assert.equal(wsBad.passed, false);
    assert.match(wsBad.outputTail, /trailing whitespace/i);

    // Worker reverts wip.txt back to HEAD -> delta diff CATCHES the WIP wipe!
    await writeFile(join(repo, 'src/app.js'), 'export const x = 2;\n');
    await writeFile(join(repo, 'wip.txt'), 'original\n');
    const snapWipe = await snapshot(repo, signal, { baseline: ctx, allowBinary: false });
    assert.ok(snapWipe.fileManifest.some(f => f.path === 'wip.txt'));
    assert.match(snapWipe.reviewText, /-user uncommitted WIP/);

    // Real git status untouched (logo.png still untracked, nothing staged in real .git/index!)
    const stagedFiles = git(repo, 'diff', '--cached', '--name-only').trim();
    assert.equal(stagedFiles, '');
  } finally {
    await ctx.dispose();
  }
});

// 3. Unborn Git repository (0 commits, no HEAD)
await runScenario('unborn Git repository runs full Ralph round cleanly', async (repo) => {
  git(repo, 'init', '-q');
  await writeFile(join(repo, 'seed.txt'), 'unborn seed   \n');

  const ctx = await createBaselineContext(repo, signal);
  try {
    assert.equal(ctx.revision, 'UNBORN');
    let returnedBase = false;
    const res = await runVerifiedRalph({
      snapshot: (sig) => {
        if (!returnedBase) { returnedBase = true; return Promise.resolve(ctx.baselineSnapshot); }
        return snapshot(repo, sig, { baseline: ctx });
      },
      check: async (sig, cur) => [await checkWhitespaceDelta(ctx, cur, sig), { name: 'custom', passed: true }],
      activate: async (kind, prompt) => {
        if (kind === 'worker') {
          await writeFile(join(repo, 'hello.js'), 'export const hi = "world";\n');
          return { id: 'w1', tokens: 100, result: { status: 'complete', summary: 'Created hello.js' } };
        }
        const digest = /Patch digest to echo exactly: ([a-f0-9]{64})/.exec(prompt)?.[1];
        assert.ok(digest);
        assert.match(prompt, /hello\.js/);
        return { id: 'r1', tokens: 80, result: { digest, verdict: 'pass', findings: [] } };
      },
    }, { objective: 'Add hello.js', criteria: 'Clean file' }, { maxRounds: 1, maxWallTimeMs: 10_000, maxDelegatedTokens: 5000, allowDirtyBaseline: true }, signal);

    assert.equal(res.status, 'verified-complete');
    assert.equal(res.rounds[0].checks[0].passed, true);
  } finally {
    await ctx.dispose();
  }
});

// 4. Linked Git worktree (`git worktree add`)
await runScenario('linked Git worktree supports hasGitAncestor, gitRoot, delta snapshot, whitespace, and rollback', async (base) => {
  const mainRepo = join(base, 'main');
  const wt = join(base, 'wt');
  await mkdir(mainRepo);
  git(mainRepo, 'init', '-q');
  await writeFile(join(mainRepo, 'file.txt'), 'v1\n');
  commitAll(mainRepo);
  git(mainRepo, 'worktree', 'add', '-q', wt, '-b', 'wt-e2e');

  assert.equal(hasGitAncestor(wt), true);
  const root = await gitRoot(wt, signal);
  const ctx = await createBaselineContext(root, signal);
  try {
    await writeFile(join(wt, 'file.txt'), 'v2\n');
    await writeFile(join(wt, 'added.txt'), 'new\n');
    const snap = await snapshot(root, signal, { baseline: ctx });
    assert.equal(snap.changed, true);
    assert.equal((await checkWhitespaceDelta(ctx, snap, signal)).passed, true);

    const rb = await rollbackToBaseline(ctx);
    assert.equal(rb.rolledBack, true);
    assert.equal(await readFile(join(wt, 'file.txt'), 'utf8'), 'v1\n');
    await assert.rejects(stat(join(wt, 'added.txt')));
  } finally {
    await ctx.dispose();
  }
});

// 5. Symlinks: internal dir symlink + dangling internal symlink allowed; escape & dangling escape rejected
await runScenario('symlinks allow internal and dangling-internal links while rejecting escapes', async (repo) => {
  git(repo, 'init', '-q');
  await mkdir(join(repo, 'real'));
  await writeFile(join(repo, 'real/inside.txt'), 'ok\n');
  commitAll(repo);

  // Internal symlink + dangling internal symlink
  await symlink('real/inside.txt', join(repo, 'link-ok'));
  await symlink('future-file.txt', join(repo, 'link-dangling-ok'));
  const snapOk = await snapshot(repo, signal);
  assert.equal(snapOk.changed, true);
  assert.ok(snapOk.fileManifest.some(f => f.path === 'link-ok'));
  assert.ok(snapOk.fileManifest.some(f => f.path === 'link-dangling-ok'));

  // Escape symlink to /etc/hosts -> REJECTED!
  await symlink('/etc/hosts', join(repo, 'link-escape'));
  await assert.rejects(snapshot(repo, signal), /outside the worktree/);
  await rm(join(repo, 'link-escape'));

  // Dangling escape symlink -> REJECTED!
  await symlink('../../../definitely-outside-ralph-target', join(repo, 'link-dangling-escape'));
  await assert.rejects(snapshot(repo, signal), /outside the worktree/);
});

// 6. Unmerged merge-conflict index fails cleanly
await runScenario('unmerged Git merge conflict fails cleanly with actionable error', async (repo) => {
  git(repo, 'init', '-q');
  await writeFile(join(repo, 'conflict.txt'), 'base\n');
  commitAll(repo, 'base');
  git(repo, 'checkout', '-qb', 'branch-b');
  await writeFile(join(repo, 'conflict.txt'), 'branch-b\n');
  commitAll(repo, 'b');
  git(repo, 'checkout', '-q', '-');
  await writeFile(join(repo, 'conflict.txt'), 'main-change\n');
  commitAll(repo, 'main');
  try {
    git(repo, 'merge', 'branch-b');
  } catch {
    // Expected merge conflict
  }
  await assert.rejects(createBaselineContext(repo, signal), /Resolve Git merge conflicts/);
});

// 7. Ephemeral test artifacts during check() cause zero crash / zero false workspace-changed;
//    src/coverage/report.js with literal 'GIT binary patch' text is NOT ignored and NOT misclassified as binary!
await runScenario('test artifacts ignored safely while src/coverage/report.js with literal binary-patch text passes', async (repo) => {
  git(repo, 'init', '-q');
  await writeFile(join(repo, 'README.md'), 'init\n');
  commitAll(repo);

  const ctx = await createBaselineContext(repo, signal);
  try {
    let returnedBase = false;
    const res = await runVerifiedRalph({
      snapshot: (sig) => {
        if (!returnedBase) { returnedBase = true; return Promise.resolve(ctx.baselineSnapshot); }
        return snapshot(repo, sig, { baseline: ctx, allowBinary: false });
      },
      check: async (sig, cur) => {
        // Simulate pytest + coverage creating binary .pyc & cache dirs DURING check execution!
        await mkdir(join(repo, '.pytest_cache', 'v'), { recursive: true });
        await writeFile(join(repo, '.pytest_cache/v/nodeids'), '[]\n');
        await mkdir(join(repo, 'pkg', '__pycache__'), { recursive: true });
        await writeFile(join(repo, 'pkg/__pycache__/mod.cpython-312.pyc'), Buffer.from([0x00, 0x0d, 0x0a, 0x00]));
        await mkdir(join(repo, 'coverage'), { recursive: true });
        await writeFile(join(repo, 'coverage/lcov.info'), 'TN:\n');
        return [await checkWhitespaceDelta(ctx, cur, sig), { name: 'pytest-sim', passed: true }];
      },
      activate: async (kind, prompt) => {
        if (kind === 'worker') {
          await mkdir(join(repo, 'src', 'coverage'), { recursive: true });
          await writeFile(
            join(repo, 'src/coverage/report.js'),
            'export const marker = "GIT binary patch\\nSubproject commit 1234";\n',
          );
          return { id: 'w1', tokens: 100, result: { status: 'complete', summary: 'Added report.js' } };
        }
        const digest = /Patch digest to echo exactly: ([a-f0-9]{64})/.exec(prompt)?.[1];
        assert.match(prompt, /src\/coverage\/report\.js/);
        return { id: 'r1', tokens: 80, result: { digest, verdict: 'pass', findings: [] } };
      },
    }, { objective: 'Add coverage report', criteria: 'Passes' }, { maxRounds: 1, maxWallTimeMs: 10_000, maxDelegatedTokens: 5000, allowDirtyBaseline: true }, signal);

    assert.equal(res.status, 'verified-complete');
  } finally {
    await ctx.dispose();
  }
});

// 8. Safe rollbackOnFailure: restores dirty WIP, handles binary + file<->dir swap, works on time-limit, SKIPS on workspace-changed!
await runScenario('rollbackOnFailure restores dirty WIP + binary + file/dir swaps on failure/timeout and skips on workspace-changed', async (repo) => {
  git(repo, 'init', '-q');
  await writeFile(join(repo, 'wip.txt'), 'committed\n');
  await writeFile(join(repo, 'swap'), 'original-file-content\n');
  commitAll(repo);
  await writeFile(join(repo, 'wip.txt'), 'pre-run-dirty-wip\n');

  // Subcase A: max-tokens failure with worker-added binary + file->dir swap -> rolled back cleanly!
  const ctxA = await createBaselineContext(repo, signal);
  try {
    let returnedBase = false;
    const resA = await runVerifiedRalph({
      snapshot: (sig) => {
        if (!returnedBase) { returnedBase = true; return Promise.resolve(ctxA.baselineSnapshot); }
        return snapshot(repo, sig, { baseline: ctxA, allowBinary: false });
      },
      check: async () => [{ name: 'test', passed: true }],
      activate: async () => {
        await writeFile(join(repo, 'wip.txt'), 'worker-corrupted-wip\n');
        await mkdir(join(repo, 'added/nested'), { recursive: true });
        await writeFile(join(repo, 'added/nested/bin.dat'), Buffer.from([0, 1, 2, 3, 255]));
        // File -> directory swap!
        await rm(join(repo, 'swap'));
        await mkdir(join(repo, 'swap'));
        await writeFile(join(repo, 'swap/inside.txt'), 'dir-now\n');
        return { id: 'w-mt', stopReason: 'max-tokens', tokens: 200 };
      },
      rollback: () => rollbackToBaseline(ctxA),
    }, { objective: 'Work', criteria: 'Done', rollbackOnFailure: true }, { maxRounds: 1, maxWallTimeMs: 5000, maxDelegatedTokens: 5000, allowDirtyBaseline: true, maxTokensRetries: 0 }, signal);

    assert.equal(resA.status, 'max-tokens');
    assert.equal(resA.rolledBack, true);
    assert.equal(await readFile(join(repo, 'wip.txt'), 'utf8'), 'pre-run-dirty-wip\n');
    assert.equal(await readFile(join(repo, 'swap'), 'utf8'), 'original-file-content\n');
    await assert.rejects(stat(join(repo, 'added')));
  } finally {
    await ctxA.dispose();
  }

  // Subcase B: time-limit runs rollback under fresh timeout signal (NOT the expired deadline!)
  const ctxB = await createBaselineContext(repo, signal);
  try {
    let returnedBase = false;
    const resB = await runVerifiedRalph({
      snapshot: (sig) => {
        if (!returnedBase) { returnedBase = true; return Promise.resolve(ctxB.baselineSnapshot); }
        return snapshot(repo, sig, { baseline: ctxB });
      },
      check: async () => [{ name: 'test', passed: true }],
      activate: async (_k, _p, _s, sig) => {
        await writeFile(join(repo, 'wip.txt'), 'partial-before-timeout\n');
        const keepAlive = setTimeout(() => {}, 2000);
        try {
          await new Promise((_, reject) => sig.addEventListener('abort', () => reject(sig.reason), { once: true }));
        } finally {
          clearTimeout(keepAlive);
        }
      },
      rollback: () => rollbackToBaseline(ctxB),
    }, { objective: 'Work', criteria: 'Done', rollbackOnFailure: true }, { maxRounds: 1, maxWallTimeMs: 100, maxDelegatedTokens: 5000, allowDirtyBaseline: true }, signal);

    assert.equal(resB.status, 'time-limit');
    assert.equal(resB.rolledBack, true);
    assert.equal(await readFile(join(repo, 'wip.txt'), 'utf8'), 'pre-run-dirty-wip\n');
  } finally {
    await ctxB.dispose();
  }

  // Subcase C: workspace-changed (concurrent user edit during check) MUST SKIP rollback!
  const ctxC = await createBaselineContext(repo, signal);
  try {
    let returnedBase = false;
    const resC = await runVerifiedRalph({
      snapshot: (sig) => {
        if (!returnedBase) { returnedBase = true; return Promise.resolve(ctxC.baselineSnapshot); }
        return snapshot(repo, sig, { baseline: ctxC });
      },
      check: async () => {
        await writeFile(join(repo, 'user-concurrent.txt'), 'precious user edit\n');
        return [{ name: 'test', passed: true }];
      },
      activate: async () => {
        await writeFile(join(repo, 'wip.txt'), 'worker-edit\n');
        return { id: 'w1', tokens: 100, result: { status: 'complete', summary: 'Edited' } };
      },
      rollback: () => rollbackToBaseline(ctxC),
    }, { objective: 'Work', criteria: 'Done', rollbackOnFailure: true }, { maxRounds: 1, maxWallTimeMs: 5000, maxDelegatedTokens: 5000, allowDirtyBaseline: true }, signal);

    assert.equal(resC.status, 'workspace-changed');
    assert.equal(resC.rolledBack, false);
    assert.equal(resC.rollbackSkipped, 'workspace-changed');
    assert.equal(await readFile(join(repo, 'user-concurrent.txt'), 'utf8'), 'precious user edit\n');
  } finally {
    await ctxC.dispose();
  }

  // Subcase D: HEAD moved directly -> rollbackToBaseline itself skips with 'head-changed'!
  const ctxD = await createBaselineContext(repo, signal);
  try {
    await writeFile(join(repo, 'extra.txt'), 'new commit\n');
    commitAll(repo, 'moved-head');
    const rbD = await rollbackToBaseline(ctxD);
    assert.equal(rbD.rolledBack, false);
    assert.equal(rbD.rollbackSkipped, 'head-changed');
  } finally {
    await ctxD.dispose();
  }
});

// 9. Racy-git regression: same-length edit within same second as commit stays stable across second boundary!
await runScenario('racy-git same-length rapid edit remains stable across 1s boundary', async (repo) => {
  git(repo, 'init', '-q');
  await writeFile(join(repo, 'app.txt'), 'v0\n');
  commitAll(repo);

  const ctx = await createBaselineContext(repo, signal);
  try {
    await writeFile(join(repo, 'app.txt'), 'v1\n');
    const s1 = await snapshot(repo, signal, { baseline: ctx });
    await new Promise(r => setTimeout(r, 1100));
    const s2 = await snapshot(repo, signal, { baseline: ctx });
    assert.equal(s1.changed, true);
    assert.equal(s1.digest, s2.digest);
    assert.equal(s1.worktreeTree, s2.worktreeTree);
  } finally {
    await ctx.dispose();
  }
});

console.log('ALL 9 REAL E2E SCENARIOS PASSED!');

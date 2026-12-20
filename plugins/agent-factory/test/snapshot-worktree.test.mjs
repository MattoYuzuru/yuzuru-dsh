import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectRepoChecks, snapshotArtifactWorkspace, snapshotGitWorkspace } from '../core/workspace/snapshot.js';
import { WorktreeManager } from '../core/workspace/worktree-manager.js';
import { runChecks } from '../core/workspace/check-runner.js';

function initGitRepo(cwd) {
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'init');
  return git;
}

test('WorktreeManager runs parallel isolated branches, merges cleanly, delivers to working tree, and cleans up', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'af-wt-clean-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  await writeFile(join(repo, 'index.js'), 'export const version = 1;\n');
  git('add', 'index.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');

  const signal = new AbortController().signal;
  const manager = new WorktreeManager(repo, 'run-clean-1');
  await manager.initialize(signal);

  const [wtA, wtB] = await Promise.all([
    manager.createBranchWorktree('builder-a', signal),
    manager.createBranchWorktree('builder-b', signal),
  ]);

  // Parallel writes in isolated worktrees
  await writeFile(join(wtA.dir, 'auth.js'), 'export function auth() { return true; }\n');
  await writeFile(join(wtB.dir, 'queue.js'), 'export function enqueue(x) { return x; }\n');

  await manager.commitBranchWorktree('builder-a', 'Add auth', signal);
  await manager.commitBranchWorktree('builder-b', 'Add queue', signal);

  const prep = await manager.prepareIntegrationWorktree(['builder-a', 'builder-b'], signal);
  assert.equal(prep.clean, true);
  assert.equal(prep.conflicts.length, 0);
  assert.deepEqual(prep.mergedBranches, ['builder-a', 'builder-b']);

  const snap = await snapshotGitWorkspace(prep.integrationDir, signal);
  assert.equal(snap.changed, true);
  assert.equal(snap.fileManifest.length, 2);

  const delivered = await manager.deliverIntegration({ mode: 'working-tree' }, signal);
  assert.equal(delivered.applied, true);

  // Target workspace now has both new files as uncommitted working edits
  assert.match(await readFile(join(repo, 'auth.js'), 'utf8'), /export function auth/);
  assert.match(await readFile(join(repo, 'queue.js'), 'utf8'), /export function enqueue/);

  await manager.cleanup(signal);
  const worktrees = git('worktree', 'list', '--porcelain').toString('utf8');
  assert.equal(worktrees.includes('builder-a'), false);
  assert.equal(worktrees.includes('_integration'), false);
});

test('WorktreeManager detects real merge conflicts, provides conflictBundle, and finishes after Integrator resolves', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'af-wt-conflict-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  await writeFile(join(repo, 'config.js'), 'export const routes = [\n  "/health",\n];\n');
  git('add', 'config.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');

  const signal = new AbortController().signal;
  const manager = new WorktreeManager(repo, 'run-conflict-1');
  await manager.initialize(signal);

  const wtA = await manager.createBranchWorktree('builder-auth', signal);
  const wtB = await manager.createBranchWorktree('builder-jobs', signal);

  // Both branches modify the same lines of config.js -> deterministic 3-way conflict
  await writeFile(join(wtA.dir, 'config.js'), 'export const routes = [\n  "/health",\n  "/auth",\n];\n');
  await writeFile(join(wtB.dir, 'config.js'), 'export const routes = [\n  "/health",\n  "/jobs",\n];\n');

  await manager.commitBranchWorktree('builder-auth', 'Add auth route', signal);
  await manager.commitBranchWorktree('builder-jobs', 'Add jobs route', signal);

  const prep = await manager.prepareIntegrationWorktree(['builder-auth', 'builder-jobs'], signal);
  assert.equal(prep.clean, false);
  assert.equal(prep.conflicts.length, 1);
  assert.equal(prep.conflicts[0].files[0].path, 'config.js');
  assert.match(prep.conflicts[0].files[0].excerpt, /<<<<<<<|=======|>>>>>>>/);

  // Simulate Integrator resolving the conflict cleanly inside integrationDir
  await writeFile(
    join(prep.integrationDir, 'config.js'),
    'export const routes = [\n  "/health",\n  "/auth",\n  "/jobs",\n];\n',
  );
  await manager.normalizeIntegrationAgainstBase(signal);

  const delivered = await manager.deliverIntegration({ mode: 'branch', branchSlug: 'merged-feature' }, signal);
  assert.equal(delivered.mode, 'branch');
  assert.equal(delivered.branch, 'factory/merged-feature');
  const branchFile = git('show', 'factory/merged-feature:config.js').toString('utf8');
  assert.match(branchFile, /"\/auth"/);
  assert.match(branchFile, /"\/jobs"/);

  await manager.cleanup(signal);
});

test('Artifact Workspace snapshot + deterministic JS validators verify non-code outputs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-artifact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sources = join(dir, 'sources');
  const artifacts = join(dir, 'artifacts');
  await mkdir(sources, { recursive: true });
  await mkdir(artifacts, { recursive: true });

  await writeFile(join(sources, 'spec-a.md'), '# Spec A\nLatency SLO: 150ms\nMax retries: 5\n');
  await writeFile(join(artifacts, 'audit.json'), JSON.stringify({
    status: 'audited',
    contradictions: [{ id: 'C1', source: 'spec-a.md:2', detail: 'SLO mismatch' }],
  }, null, 2));
  await writeFile(join(artifacts, 'report.md'), 'Found discrepancy at spec-a.md:2 and spec-a.md:3.\n');

  const signal = new AbortController().signal;
  const snap1 = await snapshotArtifactWorkspace(artifacts, signal);
  assert.equal(snap1.kind, 'artifact');
  assert.equal(snap1.fileManifest.length, 2);

  const results = await runChecks([
    { kind: 'required-files', name: 'Required deliverables', files: ['audit.json', 'report.md'] },
    {
      kind: 'json-schema',
      name: 'Audit JSON schema',
      target: 'audit.json',
      schema: {
        type: 'object',
        required: ['status', 'contradictions'],
        properties: {
          status: { type: 'string', enum: ['audited'] },
          contradictions: { type: 'array', minItems: 1 },
        },
      },
    },
    { kind: 'citation-check', name: 'Verifiable source citations', target: 'report.md', minMatches: 2 },
  ], { cwd: artifacts, sourceRoot: sources, signal });

  assert.equal(results.length, 3);
  assert.ok(results.every(r => r.passed), `Unexpected failure: ${JSON.stringify(results)}`);

  // Invalid line citation must fail deterministically!
  await writeFile(join(artifacts, 'report.md'), 'Bogus citation at spec-a.md:999.\n');
  const badCite = await runChecks([
    { kind: 'citation-check', name: 'Verifiable source citations', target: 'report.md', minMatches: 1 },
  ], { cwd: artifacts, sourceRoot: sources, signal });
  assert.equal(badCite[0].passed, false);
  assert.match(badCite[0].outputTail, /out of range/);

  // Digest changes when artifact changes
  const snap2 = await snapshotArtifactWorkspace(artifacts, signal);
  assert.notEqual(snap2.digest, snap1.digest);

  // Repo check auto-detection
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const detected = await detectRepoChecks(dir);
  assert.equal(detected.length, 1);
  assert.equal(detected[0].command, 'npm test');
});

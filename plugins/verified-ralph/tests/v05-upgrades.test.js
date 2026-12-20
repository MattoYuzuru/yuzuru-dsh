import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  computeRetryOutputBudget,
  detectExternalCliRoute,
  extractModelMaxTokens,
  extractOutputTail,
  extractStructuredFallback,
  formatRalphMarkdown,
  optionalService,
  prepareAgentOptions,
  prepareAgentOptionsDetailed,
  resolveOutputBudget,
  resolveParentRoute,
  throwIfAborted,
  toAbortError,
} from '../helpers.js';
import { runVerifiedRalph } from '../runner.js';
import { detectWorkspaceChecks, hasGitAncestor, isIgnoredArtifactPath, shellQuote } from '../workspace.js';

// Stub host-provided peerDependencies so index.js can be imported directly under zero-dep `npm test`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery' || specifier === '@deepseek-ai/dsh-tools') {
      return { url: `data:text/javascript,${encodeURIComponent(
        specifier === '@deepseek-ai/dsh-tools'
          ? 'export const defineTool = def => def;'
          : 'const chain = () => { const f = { step: () => f, min: () => f, max: () => f, default: () => f, volatile: () => f, required: () => f }; return f; }; export default { object: () => chain(), number: () => chain(), boolean: () => chain(), string: () => chain(), array: () => chain() };',
      )}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { activateFresh, apply, checksAt, validateCheckList } = await import('../index.js');

test('v0.5 extractOutputTail supports DSH CollectedOutput { text, truncated, spillPath }, strings, and Buffers', () => {
  const realDshResult = {
    exitCode: 1,
    timedOut: false,
    aborted: false,
    stdout: { text: '1 failing test\nexpected 2 === 3\n', truncated: false },
    stderr: { text: 'Error: boom\n', truncated: true, spillPath: '/tmp/dsh-spill-123.log' },
  };
  const tail = extractOutputTail(realDshResult, 4096);
  assert.match(tail, /expected 2 === 3/);
  assert.match(tail, /\[stderr truncated\]/);
  assert.match(tail, /Error: boom/);
  assert.match(tail, /\[stderr spill: \/tmp\/dsh-spill-123\.log\]/);

  // Buffer & Uint8Array backwards compatibility
  const bufTail = extractOutputTail({ stdout: Buffer.from('buf-out\n'), stderr: new Uint8Array(Buffer.from('u8-err\n')) }, 4096);
  assert.match(bufTail, /buf-out/);
  assert.match(bufTail, /u8-err/);

  // Multibyte UTF-8 tail truncation never produces broken lead/continuation bytes
  const emoji = '🔥'.repeat(80);
  const sliced = extractOutputTail({ stdout: { text: emoji, truncated: false }, stderr: { text: '', truncated: false } }, 45);
  assert.ok(sliced.startsWith('...[truncated]\n'));
  assert.ok(!sliced.includes('\uFFFD'));
});

test('v0.5 checksAt captures CollectedOutput on failure and omits passing check output by default', async () => {
  const resolvedSpecs = [];
  const mockCtx = {
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    shell: {
      resolve(req) {
        resolvedSpecs.push(req);
        return req;
      },
      async execute(spec) {
        return {
          async result() {
            if (spec.command.includes('git diff')) {
              return { exitCode: 0, timedOut: false, aborted: false, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } };
            }
            if (spec.command === 'npm run pass') {
              return { exitCode: 0, timedOut: false, aborted: false, stdout: { text: 'LOTS OF VERBOSE PASS LOGS\n'.repeat(50), truncated: false }, stderr: { text: '', truncated: false } };
            }
            return { exitCode: 1, timedOut: false, aborted: false, stdout: { text: 'FAIL test_alpha\n', truncated: false }, stderr: { text: 'AssertionError: nope\n', truncated: false } };
          },
        };
      },
    },
  };
  const checks = await checksAt(
    mockCtx,
    { session: {} },
    '/tmp',
    [
      { name: 'passing', command: 'npm run pass' },
      { name: 'failing', command: 'npm run fail' },
    ],
    new AbortController().signal,
    { checkOutputBytes: 4096 },
  );
  // Documented ShellExecRequest only: no undocumented stderrMaxBytes
  assert.ok(resolvedSpecs.every(s => !Object.hasOwn(s, 'stderrMaxBytes')));
  assert.equal(checks[1].passed, true);
  assert.equal(checks[1].outputTail, undefined);
  assert.equal(checks[2].passed, false);
  assert.match(checks[2].outputTail, /FAIL test_alpha/);
  assert.match(checks[2].outputTail, /AssertionError: nope/);
});

test('v0.5 resolveOutputBudget clamps to defaultMaxTokens, maxOutputTokens, maxTokens, and handles null cap safely', () => {
  assert.equal(extractModelMaxTokens({ defaultMaxTokens: 8192 }), 8192);
  assert.equal(extractModelMaxTokens({ maxOutputTokens: 16_384, defaultMaxTokens: 8192 }), 16_384);
  assert.equal(resolveOutputBudget('high', 0, { defaultMaxTokens: 8192 }), 8192);
  assert.equal(resolveOutputBudget('xhigh', 0, { defaultMaxTokens: 16_384 }), 16_384);
  assert.equal(resolveOutputBudget('high', 32_768, { defaultMaxTokens: 8192 }), 8192);
  // Low configuredTokens < 512 floors cleanly even when modelInfo is null (never NaN!)
  assert.equal(resolveOutputBudget('low', 100, null), 512);
  // Non-reasoning model defaults to 8192 rather than 16384
  assert.equal(resolveOutputBudget('auto', 0, { defaultMaxTokens: 32_768 }), 8192);
  // Retry bump doubles and clamps
  assert.equal(computeRetryOutputBudget(4096, 16_384), 12_288);
  assert.equal(computeRetryOutputBudget(16_384, 24_576), 24_576);
});

test('v0.5 prepareAgentOptions respects Cordis ctx.get, live parent route, auto effort preservation, effort ladder & non-reasoning strip', async () => {
  // Strict Cordis 4.2.0 proxy: throws if uninjected ctx.llm or ctx.agentDefaultModel is accessed directly!
  const services = new Map();
  const strictCtx = new Proxy({
    get(key) {
      return services.get(key);
    },
  }, {
    get(target, prop) {
      if (prop === 'llm' || prop === 'agentDefaultModel') {
        throw new Error(`Cordis uninjected access to ctx.${String(prop)}!`);
      }
      return target[prop];
    },
  });

  // Missing services must never touch ctx.llm directly
  assert.equal(optionalService(strictCtx, 'llm'), undefined);

  // Set up real DSH LlmRuntime.resolveModelInfo returning defaultMaxTokens
  services.set('llm', {
    async resolveModelInfo(provider, model) {
      if (model === 'glm-5.4') {
        return {
          provider,
          id: model,
          name: 'GLM 5.4',
          defaultMaxTokens: 16_384,
          reasoning: { defaultEffort: 'low', efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] },
        };
      }
      if (model === 'qwen-no-reason') {
        return { provider, id: model, name: 'Qwen Plain', defaultMaxTokens: 8192 };
      }
      return {
        provider,
        id: model,
        name: 'Qwen None',
        defaultMaxTokens: 32_768,
        reasoning: { defaultEffort: 'none', efforts: [{ id: 'none' }, { id: 'low' }, { id: 'high' }] },
      };
    },
  });

  // 1. Live UI switch in parent.model.current() + empty parent.options = {} (must not short-circuit!)
  const liveParent = {
    options: {},
    session: { requestHeader: () => ({ config: { provider: 'old', model: 'old', reasoningEffort: 'low' } }) },
    model: { current: () => ({ provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'high' }) },
  };
  assert.deepEqual(resolveParentRoute(strictCtx, liveParent), {
    provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'high',
  });

  // 2. 'auto' MUST NOT emit reasoningEffort (preserving parent's active 'high'), while sizing maxTokens to 'high' clamped by defaultMaxTokens (16384)!
  const autoOpts = await prepareAgentOptions(strictCtx, liveParent, 'worker', {
    workerProvider: '',
    workerModel: '',
    workerReasoningEffort: 'auto',
    workerOutputTokens: 0,
  }, new AbortController().signal);
  assert.equal('reasoningEffort' in autoOpts, false);
  assert.equal(autoOpts.maxTokens, 16_384);

  // 3. Explicit effort on non-reasoning model MUST strip reasoningEffort (preventing UNSUPPORTED_REASONING_EFFORT)!
  const plainOpts = await prepareAgentOptions(strictCtx, liveParent, 'reviewer', {
    reviewerProvider: 'zai-54',
    reviewerModel: 'qwen-no-reason',
    reviewerReasoningEffort: 'high',
    reviewerOutputTokens: 0,
  }, new AbortController().signal);
  assert.equal('reasoningEffort' in plainOpts, false);
  assert.equal(plainOpts.maxTokens, 8192);

  // 4. Effort ladder tie-break: 'medium' on ['none', 'low', 'high'] prefers higher ('high'), never snaps down to 'none'
  const tieOpts = await prepareAgentOptions(strictCtx, liveParent, 'reviewer', {
    reviewerProvider: 'zai-54',
    reviewerModel: 'qwen-none',
    reviewerReasoningEffort: 'medium',
    reviewerOutputTokens: 0,
  }, new AbortController().signal);
  assert.equal(tieOpts.reasoningEffort, 'high');

  // 5. 'off' maps cleanly to 'none' on Qwen models
  const offOpts = await prepareAgentOptions(strictCtx, liveParent, 'reviewer', {
    reviewerProvider: 'zai-54',
    reviewerModel: 'qwen-none',
    reviewerReasoningEffort: 'off',
    reviewerOutputTokens: 0,
  }, new AbortController().signal);
  assert.equal(offOpts.reasoningEffort, 'none');

  // 6. minMaxTokens retry override bumps past low explicit configuredTokens (4096 -> 12288, clamped to 16384)
  const retryDetailed = await prepareAgentOptionsDetailed(strictCtx, liveParent, 'worker', {
    workerProvider: '',
    workerModel: '',
    workerReasoningEffort: 'auto',
    workerOutputTokens: 4096,
  }, new AbortController().signal, { minMaxTokens: 12_288 });
  assert.equal(retryDetailed.agentOptions.maxTokens, 12_288);
  assert.equal(retryDetailed.modelMaxTokens, 16_384);
});

test('v0.5 abort reason normalization converts DSH plain-object AgentCancelCause into clean AbortError', () => {
  for (const [reason, expected] of [
    [{ kind: 'user' }, /cancelled by user/],
    [{ kind: 'parent' }, /cancelled by parent/],
    [{ kind: 'hook', reason: 'budget guard' }, /cancelled by hook: budget guard/],
    [{ kind: 'disposed' }, /session disposed/],
  ]) {
    const err = toAbortError(reason);
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'AbortError');
    assert.doesNotMatch(err.message, /\[object Object\]/);
    assert.match(err.message, expected);
  }

  const ac = new AbortController();
  ac.abort({ kind: 'user' });
  assert.throws(() => throwIfAborted(ac.signal), err => err instanceof Error && /cancelled by user/.test(err.message));
});

test('v0.5 runner max-tokens recovery succeeds on attempt 2 with accumulated telemetry and returns structured result on double max-tokens', async () => {
  const snap = (digest, changed = true) => ({ revision: 'rev1', digest, changed, reviewText: 'diff' });
  const input = { objective: 'Fix bug', criteria: 'Tests pass' };
  const policy = { maxRounds: 2, maxWallTimeMs: 5000, maxDelegatedTokens: 50_000 };

  // Case A: worker attempt 1 hits max-tokens -> attempt 2 receives bumped minMaxTokens -> verified-complete
  const activateCalls = [];
  const snapsA = [snap('base', false), snap('p1'), snap('p1'), snap('p1')];
  let seq = 0;
  const resA = await runVerifiedRalph({
    snapshot: async () => snapsA.shift(),
    check: async () => [{ name: 'test', passed: true }],
    activate: async (kind, prompt, _schema, _sig, extra) => {
      activateCalls.push({ kind, prompt, extra });
      seq++;
      if (seq === 1) {
        return { id: 'w1', stopReason: 'max-tokens', tokens: 3000, usedMaxTokens: 4096, modelMaxTokens: 16_384 };
      }
      if (seq === 2) {
        return { id: 'w2', stopReason: 'completed', tokens: 1200, result: { status: 'complete', summary: 'Finished fix' } };
      }
      return { id: 'r1', stopReason: 'completed', tokens: 800, result: { digest: 'p1', verdict: 'pass', findings: [] } };
    },
  }, input, policy, new AbortController().signal);

  assert.equal(resA.status, 'verified-complete');
  assert.equal(resA.meteredDelegatedTokens, 5000);
  assert.equal(resA.rounds[0].workerTokens, 4200);
  assert.deepEqual(resA.rounds[0].workerAttempts, ['w1', 'w2']);
  assert.equal(resA.rounds[0].recoveredFromMaxTokens, true);
  assert.equal(activateCalls[1].extra?.minMaxTokens, 12_288);
  assert.match(activateCalls[1].prompt, /Recovery after max-tokens/);

  // Case B: double max-tokens returns structured terminal result instead of throwing
  const resB = await runVerifiedRalph({
    snapshot: async () => snap('base', false),
    check: async () => [{ name: 'test', passed: true }],
    activate: async () => ({ id: `w-${++seq}`, stopReason: 'max-tokens', tokens: 1500, usedMaxTokens: 8192, modelMaxTokens: 8192 }),
  }, input, policy, new AbortController().signal);
  assert.equal(resB.status, 'max-tokens');
  assert.equal(resB.meteredDelegatedTokens, 3000);
  assert.equal(resB.rounds[0].workerTokens, 3000);
  assert.match(resB.detail, /max-tokens/);

  // Case C: 0-token stage-error preserves stage-error status and diagnostic (NOT usage-unavailable!)
  const resC = await runVerifiedRalph({
    snapshot: async () => snap('base', false),
    check: async () => [{ name: 'test', passed: true }],
    activate: async () => ({ id: 'w-err', stopReason: 'error', tokens: null, diagnostic: 'HTTP 401 unauthorized' }),
  }, input, policy, new AbortController().signal);
  assert.equal(resC.status, 'stage-error');
  assert.match(resC.detail, /401 unauthorized/);

  // Case D: parent abort with plain { kind: 'user' } throws clean AbortError (never [object Object])
  const ac = new AbortController();
  const abortPromise = runVerifiedRalph({
    snapshot: async () => snap('base', false),
    check: async () => [{ name: 'test', passed: true }],
    activate: async (_k, _p, _s, sig) => {
      ac.abort({ kind: 'user' });
      throwIfAborted(sig);
    },
  }, input, policy, ac.signal);
  await assert.rejects(abortPromise, err => err instanceof Error && /cancelled by user/.test(err.message));
});

test('v0.5 reviewer normalization tolerates harmless slips, reconciles verdict/findings, and retries stale digest once', async () => {
  const snap = (digest, changed = true) => ({
    revision: 'rev1', digest, changed, reviewText: 'diff', fileManifest: [{ path: 'src/a.js', kind: 'tracked', status: 'M' }],
  });
  const input = { objective: 'Fix', criteria: 'Green' };
  const policy = { maxRounds: 2, maxWallTimeMs: 5000, maxDelegatedTokens: 50_000 };

  const snaps = [snap('base', false), snap('d1'), snap('d1'), snap('d1'), snap('d2'), snap('d2'), snap('d2')];
  let idx = 0;
  const replies = [
    // Round 1 worker: oversized summary > 4000 chars gets truncated safely
    { id: 'w1', tokens: 100, result: { status: 'complete', summary: 'S'.repeat(4500) } },
    // Round 1 reviewer attempt 1: wrong digest -> triggers 1x retry
    { id: 'r1a', tokens: 100, result: { digest: 'wrong-digest', verdict: 'pass', findings: [] } },
    // Round 1 reviewer attempt 2: correct digest (uppercase), line: 0, ./src\a.js, verdict='pass' WITH finding -> normalized to changes-requested!
    {
      id: 'r1b',
      tokens: 100,
      result: {
        digest: '  D1 ',
        verdict: 'pass',
        findings: Array.from({ length: 15 }, (_, i) => ({
          path: `./src\\a.js`,
          line: i === 0 ? 0 : String(i + 1),
          evidence: i === 0 ? 'E'.repeat(1500) : `Defect ${i}`,
        })),
      },
    },
    // Round 2 worker
    { id: 'w2', tokens: 100, result: { status: 'complete', summary: 'Fixed all defects' } },
    // Round 2 reviewer pass
    { id: 'r2', tokens: 100, result: { digest: 'd2', verdict: 'pass', findings: [] } },
  ];

  const result = await runVerifiedRalph({
    snapshot: async () => snaps.shift(),
    check: async () => [{ name: 'test', passed: true }],
    activate: async () => replies[idx++],
  }, input, policy, new AbortController().signal);

  assert.equal(result.status, 'verified-complete');
  assert.equal(result.meteredDelegatedTokens, 500);
  assert.equal(result.rounds[0].summary.length, 4000);
  assert.equal(result.rounds[0].verdict, 'changes-requested');
  assert.equal(result.rounds[0].findings.length, 12);
  assert.equal(result.rounds[0].findings[0].path, 'src/a.js');
  assert.equal(result.rounds[0].findings[0].line, 1);
  assert.equal(result.rounds[0].findings[0].evidence.length, 1200);
  assert.deepEqual(result.rounds[0].reviewerAttempts, ['r1a', 'r1b']);
  assert.equal(result.rounds[0].reviewerTokens, 200);
});

test('v0.5 extractStructuredFallback handles ContentBlock[] with unbalanced braces in strings and skips transport errors', () => {
  const blocks = [
    { type: 'text', text: 'Here is my verdict:\n{"digest":"abc","verdict":"changes-requested","findings":[{"path":"a.js","line":5,"evidence":"Unclosed brace { in parser"}]}\nDone.' },
  ];
  const parsed = extractStructuredFallback(blocks, 'reviewer');
  assert.equal(parsed?.digest, 'abc');
  assert.equal(parsed?.findings?.[0]?.evidence, 'Unclosed brace { in parser');

  // Fenced JSON preferred
  const fenced = extractStructuredFallback([{ type: 'text', text: '```json\n{"status":"complete","summary":"ok"}\n```' }], 'worker');
  assert.deepEqual(fenced, { status: 'complete', summary: 'ok' });

  // Transport/HTTP diagnostic blocks fallback recovery
  assert.equal(extractStructuredFallback(blocks, 'reviewer', 'HTTP 429 RATE_LIMIT'), undefined);
});

test('v0.5 detectExternalCliRoute checks modelInfo.badge first (no listModels call) and falls back cleanly', async () => {
  let listCalled = 0;
  const ctx = {
    get(key) {
      if (key !== 'llm') return undefined;
      return {
        async listModels() {
          listCalled++;
          return [{ id: 'gpt-6.2-sol', badge: { text: { en: 'agent', ru: 'агент' } } }];
        },
      };
    },
  };
  // When badge is present on modelInfo, listModels is NOT called!
  assert.equal(await detectExternalCliRoute(ctx, 'codex', 'gpt-6.2-sol', { badge: { text: { en: 'agent' } } }), true);
  assert.equal(listCalled, 0);
  assert.equal(await detectExternalCliRoute(ctx, 'openai-api', 'gpt-5.4', { badge: { text: { en: 'hub' } } }), false);
  assert.equal(listCalled, 0);
  // When badge absent on modelInfo, falls back to listModels
  assert.equal(await detectExternalCliRoute(ctx, 'codex', 'gpt-6.2-sol', { id: 'gpt-6.2-sol' }), true);
  assert.equal(listCalled, 1);
});

test('v0.5 detectWorkspaceChecks supports pnpm/yarn/bun, monorepo subdirs with spaces/metachars, .venv before uv, gradlew X_OK, Makefile', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'ralph-detect-v05-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  // 1. Monorepo with pnpm-lock.yaml at root and space+metachar subdir
  const mono = join(base, 'mono');
  const pkgSub = join(mono, 'packages', 'web $(app)');
  await mkdir(pkgSub, { recursive: true });
  await writeFile(join(mono, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  await writeFile(join(pkgSub, 'package.json'), JSON.stringify({
    name: 'web',
    scripts: { test: 'vitest run', check: 'tsc --noEmit' },
  }));
  const monoChecks = await detectWorkspaceChecks(mono, { startDir: pkgSub });
  assert.equal(monoChecks.length, 2);
  assert.match(monoChecks[0].command, /^\(cd 'packages\/web \$\(app\)' && pnpm test\)$/);
  assert.match(monoChecks[1].command, /^\(cd 'packages\/web \$\(app\)' && pnpm run check\)$/);
  assert.throws(() => shellQuote('bad\npath'), /Unsafe path/);

  // 2. Python .venv/bin/pytest takes precedence over uv.lock (sandbox safe!)
  const py = join(base, 'py');
  await mkdir(join(py, '.venv', 'bin'), { recursive: true });
  await writeFile(join(py, 'pyproject.toml'), '[tool.pytest.ini_options]\n');
  await writeFile(join(py, 'uv.lock'), 'version = 1\n');
  const venvPytest = join(py, '.venv', 'bin', 'pytest');
  await writeFile(venvPytest, '#!/bin/sh\nexit 0\n');
  await chmod(venvPytest, 0o755);
  const pyChecks = await detectWorkspaceChecks(py);
  assert.equal(pyChecks[0].command, './.venv/bin/pytest');

  // 3. Non-executable gradlew falls back to gradle test; executable gradlew uses ./gradlew test
  const gr = join(base, 'gradle');
  await mkdir(gr, { recursive: true });
  await writeFile(join(gr, 'build.gradle.kts'), 'plugins {}\n');
  await writeFile(join(gr, 'gradlew'), '#!/bin/sh\n');
  assert.equal((await detectWorkspaceChecks(gr))[0].command, 'gradle test');
  await chmod(join(gr, 'gradlew'), 0o755);
  assert.equal((await detectWorkspaceChecks(gr))[0].command, './gradlew test');

  // 4. Makefile & Swift
  const mk = join(base, 'make');
  await mkdir(mk, { recursive: true });
  await writeFile(join(mk, 'Makefile'), 'build:\n\techo ok\ncheck:\n\techo checked\n');
  assert.equal((await detectWorkspaceChecks(mk))[0].command, 'make check');

  const sw = join(base, 'swift');
  await mkdir(sw, { recursive: true });
  await writeFile(join(sw, 'Package.swift'), '// swift-tools-version:6.0\n');
  assert.equal((await detectWorkspaceChecks(sw))[0].command, 'swift test');
});

test('v0.5 validateCheckList, formatRalphMarkdown fence escaping, artifact scoping, and apply() boot safety + pre-flight guards', async (t) => {
  // validateCheckList enforces timeoutMs bounds and rejects reserved 'Git whitespace'
  assert.throws(() => validateCheckList([{ name: 'Git whitespace', command: 'echo 1' }]), /reserved/);
  assert.throws(() => validateCheckList([{ name: 'bad-timeout', command: 'echo 1', timeoutMs: 500 }]), /timeoutMs/);
  assert.doesNotThrow(() => validateCheckList([{ name: 'unit', command: 'npm test', timeoutMs: 30_000 }]));

  // Artifact scoping: top-level coverage/ ignored, src/coverage/report.js NOT ignored!
  assert.equal(isIgnoredArtifactPath('coverage/lcov.info'), true);
  assert.equal(isIgnoredArtifactPath('src/coverage/report.js'), false);
  assert.equal(isIgnoredArtifactPath('pkg/__pycache__/mod.cpython-312.pyc'), true);
  assert.equal(isIgnoredArtifactPath('.pytest_cache/v/cache/nodeids'), true);

  // formatRalphMarkdown escapes literal triple backticks inside JSON losslessly
  const md = formatRalphMarkdown({
    runId: 'id-1',
    status: 'verified-complete',
    rounds: [{ number: 1, summary: 'Fixed ```code``` fence', checks: [{ name: 'test', passed: true }], verdict: 'pass' }],
    meteredDelegatedTokens: 120,
    maxDelegatedTokens: 1000,
  });
  const jsonMatch = /```json\n([\s\S]*?)\n```$/.exec(md);
  assert.ok(jsonMatch, 'Markdown must end with intact json fence');
  const parsed = JSON.parse(jsonMatch[1]);
  assert.equal(parsed.rounds[0].summary, 'Fixed ```code``` fence');

  // apply() MUST NOT throw on half-paired volatile provider/model overrides (prevents GUI self-bricking!)
  const tmpRepo = await mkdtemp(join(tmpdir(), 'ralph-apply-'));
  const nonGitDir = await mkdtemp(join(tmpdir(), 'ralph-nongit-'));
  t.after(() => rm(tmpRepo, { recursive: true, force: true }));
  t.after(() => rm(nonGitDir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: tmpRepo });

  let registeredTool;
  let registry;
  let spawnCalls = 0;
  const mockAgent = {
    id: 'root-1',
    session: { id: 'root-1', requestHeader: () => ({ config: { provider: 'codex', model: 'gpt-6.2-sol' } }) },
    options: {},
  };
  const fakeCtx = {
    tools: { include(source) { registry = source; registeredTool = source.get("verified_ralph"); } },
    subagents: {
      rootOf: a => a,
      getProvider: () => ({ continuable: true, inheritsParentContext: false, capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } }),
      startActivation: async () => { spawnCalls++; throw new Error('should not spawn'); },
    },
    workingDirectory: {
      current: nonGitDir,
      get() { return this.current; },
      async ensure() { return this.current; },
    },
    get(key) {
      if (key === 'llm') {
        return {
          async resolveModelInfo(provider, model) {
            if (provider === 'codex') return { provider, id: model, name: model, badge: { text: { en: 'agent' } } };
            return { provider, id: model, name: model, defaultMaxTokens: 16_384, badge: { text: { en: 'hub' } } };
          },
        };
      }
      return undefined;
    },
  };

  // Half-paired override does NOT throw during apply()
  assert.doesNotThrow(() => apply(fakeCtx, { workerProvider: 'zai-54', workerModel: '' }));

  // The 0.3 registry retains an unscoped catalog entry while filtering Agent views.
  assert.equal(hasGitAncestor(nonGitDir), false);
  assert.equal(hasGitAncestor(tmpRepo), true);
  assert.deepEqual(registry.getAll(), [registeredTool]);
  assert.deepEqual(registry.getAll(mockAgent), []);
  assert.equal(registry.get('verified_ralph', mockAgent), undefined);
  fakeCtx.workingDirectory.current = tmpRepo;
  assert.deepEqual(registry.getAll(mockAgent), [registeredTool]);
  assert.equal(registry.get('verified_ralph', mockAgent), registeredTool);
  assert.equal(registry.get('other', mockAgent), undefined);
  assert.deepEqual(registry.getAll({}), []);
  fakeCtx.subagents.rootOf = () => mockAgent;
  assert.deepEqual(registry.getAll({ session: mockAgent.session }), []);

  // Re-register with native worker + inherited external CLI reviewer -> blocked at pre-flight with 0 spawns & 0 tokens!
  apply(fakeCtx, {
    workerProvider: 'zai-54',
    workerModel: 'glm-5.4',
    allowAutoWorkspace: true,
    requireAcceptanceChecks: true,
  });

  // 1. Whitespace-only refusal when no tests exist in tmpRepo (0 spawns!)
  const noCheckRes = await registeredTool.execute({ objective: 'Do work', criteria: 'Passes' }, { agent: mockAgent, signal: new AbortController().signal });
  assert.equal(noCheckRes.result.status, 'blocked');
  assert.match(noCheckRes.result.detail, /No acceptance checks/);
  assert.equal(spawnCalls, 0);

  // 2. With explicit check, pre-flight detects external CLI reviewer (codex) BEFORE spawning round 1 worker!
  const cliBlockRes = await registeredTool.execute({
    objective: 'Do work',
    criteria: 'Passes',
    checks: [{ name: 'smoke', command: 'echo ok' }],
  }, { agent: mockAgent, signal: new AbortController().signal });
  assert.equal(cliBlockRes.result.status, 'blocked');
  assert.match(cliBlockRes.result.detail, /reviewer route "codex\/gpt-6\.2-sol" is an external CLI agent/);
  assert.equal(cliBlockRes.result.meteredDelegatedTokens, 0);
  assert.equal(spawnCalls, 0);
});

test('v0.5 client.js Settings UI mounts all 18 fields, Switch toggles, effort validation, and paired provider/model checks', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let registeredModule;

  // Faithful minimal SettingsFormModel matching app.asar KZ implementation
  class MockSettingsFormModel {
    constructor(scope, specs) {
      this.scope = scope;
      this.specs = new Map(specs.map(s => [s.field, s]));
      this.staged = new Map();
      this.listeners = new Set();
    }
    bind(proj) {
      let current = proj();
      const store = (sel) => sel(current);
      store.get = () => current;
      this.listeners.add(() => { current = proj(); });
      return store;
    }
    shell() {
      const snap = this.scope.getSnapshot();
      const plan = this.plan();
      return { available: true, writable: snap.writable, dirty: plan.length > 0, invalid: plan.some(p => !p.op), saving: false, failed: false };
    }
    field(key) {
      const spec = this.specs.get(key);
      const st = this.staged.get(key);
      if (!st) return { text: spec.format(this.scope.getSnapshot().value[key]), overridden: false, invalid: false };
      const parsed = st.clear ? { kind: 'clear' } : spec.parse(st.text);
      return { text: st.text, overridden: parsed?.kind === 'set', invalid: parsed === undefined };
    }
    plan() {
      const ops = [];
      for (const [k, st] of this.staged) {
        const spec = this.specs.get(k);
        if (st.clear) { ops.push({ field: k, op: { op: 'unset', path: [k] } }); continue; }
        const parsed = spec.parse(st.text);
        ops.push(parsed ? { field: k, op: parsed.kind === 'clear' ? { op: 'unset', path: [k] } : { op: 'set', path: [k], value: parsed.value } } : { field: k });
      }
      return ops;
    }
    actions() {
      return {
        edit: (k, text) => { this.staged.set(k, { text, clear: false }); this.listeners.forEach(fn => fn()); },
        resetField: (k) => { this.staged.set(k, { text: this.specs.get(k).format(this.scope.getSnapshot().base[k]), clear: true }); this.listeners.forEach(fn => fn()); },
        save: () => this.plan(),
        discard: () => { this.staged.clear(); this.listeners.forEach(fn => fn()); },
      };
    }
    dispose() {}
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) { registeredModule = mod; },
      },
    },
  };
  vm.runInNewContext(source, sandbox);
  assert.equal(registeredModule.id, '@local/dsh-verified-ralph');

  const primitives = {
    SettingsForm: 'SettingsForm',
    SettingsFormModel: MockSettingsFormModel,
    SettingsValueField: 'SettingsValueField',
    Switch: 'Switch',
    settingsNumberField: field => ({ field, format: v => (typeof v === 'number' ? String(v) : ''), parse: t => (t.trim() === '' ? { kind: 'clear' } : Number.isFinite(Number(t)) ? { kind: 'set', value: Number(t) } : undefined) }),
    settingsTextField: field => ({ field, format: v => (typeof v === 'string' ? v : ''), parse: t => (t.trim() === '' ? { kind: 'clear' } : { kind: 'set', value: t.trim() }) }),
  };
  const plugin = registeredModule.factory(id => {
    if (id === 'react') return { createElement: (type, props, ...children) => ({ type, props, children }) };
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
    throw new Error(`Unexpected require: ${id}`);
  });

  const baseVals = {
    maxRounds: 4, maxDelegatedTokens: 500_000, maxWallTimeMs: 1_800_000,
    workerOutputTokens: 0, reviewerOutputTokens: 0, checkOutputBytes: 16_384, reviewExcerptBytes: 131_072,
    workerProvider: '', workerModel: '', workerReasoningEffort: 'auto',
    reviewerProvider: '', reviewerModel: '', reviewerReasoningEffort: 'auto',
    allowDirtyBaseline: true, allowAutoWorkspace: true, allowBinary: false, requireAcceptanceChecks: true, rollbackOnFailure: false,
  };
  let slotReg;
  let slotComp;
  let locales;
  plugin.apply({
    configForms: {
      get: () => ({ getSnapshot: () => ({ status: 'ready', writable: true, value: { ...baseVals }, base: { ...baseVals } }) }),
      whileServed: (_ns, fn) => fn(),
    },
    locale: { register: (_ns, l) => { locales = l; } },
    slots: {
      inject: (_name, fn) => fn(),
      register: (reg, comp) => { slotReg = reg; slotComp = comp; },
    },
    effect: fn => fn(),
  });

  assert.ok(locales.en.rollbackOnFailure && locales.ru.rollbackOnFailure);
  const face = slotReg.inject();
  const store = face.hooks.ralphForm;
  assert.equal(Object.keys(store.get().fields).length, 18);
  assert.equal(store.get().invalid, false);

  // Half-paired workerProvider marks form invalid!
  face.edit('workerProvider', 'zai-54');
  assert.equal(store.get().workerPairInvalid, true);
  assert.equal(store.get().invalid, true);

  // Completing pair makes form valid!
  face.edit('workerModel', 'glm-5.4');
  assert.equal(store.get().workerPairInvalid, false);
  assert.equal(store.get().invalid, false);

  // Effort validation rejects bogus string, accepts 'none' and 'minimal'
  face.edit('workerReasoningEffort', 'turbo-bogus');
  assert.equal(store.get().invalid, true);
  face.edit('workerReasoningEffort', 'none');
  assert.equal(store.get().invalid, false);

  // Boolean Switch toggle stages boolean value
  face.edit('rollbackOnFailure', 'true');
  assert.equal(store.get().fields.rollbackOnFailure.text, 'true');

  // Render component tree without error
  const tree = slotComp({ t: k => locales.en[k] ?? k, useRalphForm: store, ...face });
  assert.equal(tree.type, 'SettingsForm');
});

test('v0.5 static workspace trust boundary: allowAutoWorkspace=false ignores caller checks; allowAutoWorkspace=true merges them', async (t) => {
  const repo = await mkdtemp(join(tmpdir(), 'ralph-trust-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  await writeFile(join(repo, 'app.txt'), 'v0\n');
  execFileSync('git', ['add', 'app.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'init'], { cwd: repo });

  const executedCommands = [];
  let registeredTool;
  let callNum = 0;
  let writeSeq = 0;

  const mockAgent = {
    id: 'root',
    session: { id: 'root', requestHeader: () => ({ config: { provider: 'zai-54', model: 'glm-5.4' } }) },
    options: {},
  };

  function makeCtx() {
    executedCommands.length = 0;
    callNum = 0;
    return {
      tools: { include(source) { registeredTool = source.get("verified_ralph"); } },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      workingDirectory: { get: () => repo, ensure: async () => repo },
      shell: {
        resolve: req => req,
        execute: async spec => ({
          result: async () => {
            executedCommands.push(spec.command);
            return { exitCode: 0, timedOut: false, aborted: false, stdout: { text: 'ok\n', truncated: false }, stderr: { text: '', truncated: false } };
          },
        }),
      },
      sessionQuery: {
        observeSession: async () => ({
          projections: { values: { tokenUsage: { uncachedInputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20 } } },
          [Symbol.dispose]() {},
        }),
      },
      subagents: {
        rootOf: a => a,
        resolveMaxDepth: () => 2,
        getProvider: () => ({ continuable: true, inheritsParentContext: false, capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } }),
        startActivation: async ({ prompt }) => {
          callNum++;
          const text = prompt[0].text;
          if (text.includes('Implement this task')) {
            await writeFile(join(repo, 'app.txt'), `v${++writeSeq}\n`);
            return {
              childId: `w-${callNum}`,
              result: Promise.resolve({ stopReason: 'completed', structured: { status: 'complete', summary: 'Updated app.txt' }, output: [] }),
              dispose: async () => {},
            };
          }
          const digest = /Patch digest to echo exactly: ([a-f0-9]{64})/.exec(text)?.[1];
          return {
            childId: `r-${callNum}`,
            result: Promise.resolve({ stopReason: 'completed', structured: { digest, verdict: 'pass', findings: [] }, output: [] }),
            dispose: async () => {},
          };
        },
      },
      get: () => undefined,
    };
  }

  // Case 1: allowAutoWorkspace = false -> caller checks MUST be strictly ignored!
  apply(makeCtx(), {
    allowAutoWorkspace: false,
    allowDirtyBaseline: true,
    workspaces: [{ root: repo, checks: [{ name: 'static-check', command: 'echo STATIC_ONLY', timeoutMs: 5000 }] }],
  });
  const res1 = await registeredTool.execute({
    objective: 'Update',
    criteria: 'Pass',
    checks: [{ name: 'caller-extra', command: 'echo CALLER_EXTRA', timeoutMs: 5000 }],
  }, { agent: mockAgent, signal: new AbortController().signal });
  assert.equal(res1.result.status, 'verified-complete');
  assert.deepEqual(executedCommands, ['echo STATIC_ONLY']);

  // Case 2: allowAutoWorkspace = true -> caller distinct check IS merged after static check!
  apply(makeCtx(), {
    allowAutoWorkspace: true,
    allowDirtyBaseline: true,
    workspaces: [{ root: repo, checks: [{ name: 'static-check', command: 'echo STATIC_ONLY', timeoutMs: 5000 }] }],
  });
  const res2 = await registeredTool.execute({
    objective: 'Update again',
    criteria: 'Pass both',
    checks: [
      { name: 'static-check', command: 'echo HIJACK_ATTEMPT', timeoutMs: 5000 },
      { name: 'caller-extra', command: 'echo CALLER_EXTRA', timeoutMs: 5000 },
    ],
  }, { agent: mockAgent, signal: new AbortController().signal });
  assert.equal(res2.result.status, 'verified-complete');
  // Static check NOT overridden by duplicate name, distinct caller check merged!
  assert.deepEqual(executedCommands, ['echo STATIC_ONLY', 'echo CALLER_EXTRA']);
});

test('v0.5 post-E2E regressions: balanced stdout/stderr tail split, pre-publication abort normalization, and allowWhitespaceOnly flag', async () => {
  // 1. Verbose stderr MUST NOT erase stdout test failure tail when both exceed maxBytes!
  const balanced = extractOutputTail({
    stdout: { text: `${'A'.repeat(2000)}\nSTDOUT_ASSERTION_FAILURE\n`, truncated: false },
    stderr: { text: `${'W'.repeat(2000)}\nSTDERR_DEPRECATION_TAIL\n`, truncated: false, spillPath: '/tmp/err.log' },
  }, 512);
  assert.match(balanced, /STDOUT_ASSERTION_FAILURE/);
  assert.match(balanced, /STDERR_DEPRECATION_TAIL/);
  assert.match(balanced, /\[stderr spill: \/tmp\/err\.log\]/);

  // 2. Pre-publication startActivation rejection when signal aborted with DSH { kind: 'user' } throws clean AbortError
  const ac = new AbortController();
  const mockSubagents = {
    getProvider: () => ({
      continuable: true,
      inheritsParentContext: false,
      capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
    }),
    resolveMaxDepth: () => 2,
    async startActivation() {
      ac.abort({ kind: 'user' });
      throw { kind: 'user' };
    },
  };
  await assert.rejects(
    activateFresh(
      { get: () => undefined },
      mockSubagents,
      { options: { provider: 'zai-54', model: 'glm-5.4' } },
      '/tmp',
      'worker',
      'prompt',
      { type: 'object', properties: {} },
      { workerProvider: '', workerModel: '', workerReasoningEffort: 'auto', workerOutputTokens: 0 },
      ac.signal,
    ),
    err => err instanceof Error && err.name === 'AbortError' && /cancelled by user/.test(err.message),
  );

  // 3. Markdown renders whitespaceOnly notice cleanly
  const md = formatRalphMarkdown({
    runId: 'ws-1',
    status: 'verified-complete',
    whitespaceOnly: true,
    rounds: [{ number: 1, summary: 'Done', checks: [{ name: 'Git whitespace', passed: true }], verdict: 'pass' }],
    meteredDelegatedTokens: 100,
    maxDelegatedTokens: 1000,
  });
  assert.match(md, /whitespace-only/);
});



test('DSH 0.3 rejects legacy or context-inheriting spawn providers before activation', async () => {
  const capabilities = { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true };
  for (const flags of [
    { prepareContinuable() {}, inheritsParentContext: false },
    { continuable: true, inheritsParentContext: true },
    { continuable: true, inheritsParentContext: false, capabilities: { ...capabilities, agentPreset: false } },
  ]) {
    const subagents = { getProvider: () => ({ capabilities, ...flags }) };
    await assert.rejects(activateFresh({}, subagents, {}), /native fresh spawn/);
  }
});

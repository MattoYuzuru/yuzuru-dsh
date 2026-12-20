import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const cli = process.env.FACTORY_DSH_CLI ?? 'dsh';
assert.ok(process.argv[2], 'Pass the packed @local/dsh-agent-factory .tgz bundle path');
const bundle = resolve(process.argv[2]);
const temp = await realpath(await mkdtemp(join(tmpdir(), 'dsh-factory-native-')));
const cwd = join(temp, 'repo');
const dshHome = join(temp, 'harness');
const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  TMPDIR: tmpdir(),
  DSH_HOME: dshHome,
  FACTORY_FIXTURE_API_KEY: 'synthetic-only',
  ...(process.env.FACTORY_FIXTURE_DEBUG ? { FACTORY_FIXTURE_DEBUG: process.env.FACTORY_FIXTURE_DEBUG } : {}),
};

const requests = [];
let failure;
let authRuns = 0;
let authReviews = 0;
let queueRuns = 0;
let integratorRuns = 0;
let narratorCalls = 0;
let observerCalls = 0;

function respond(res, n, action) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  const tool = action.tool;
  const common = { id: `chatcmpl-af-${n}`, object: 'chat.completion.chunk', created: 1, model: 'factory-fixture' };
  const send = row => res.write(`data: ${JSON.stringify({ ...common, ...row })}\n\n`);
  const delta = tool === undefined
    ? { role: 'assistant', content: action.text }
    : {
        role: 'assistant',
        tool_calls: [{ index: 0, id: `call_af_${n}`, type: 'function', function: { name: tool, arguments: JSON.stringify(action.args) } }],
      };
  send({ choices: [{ index: 0, delta, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] });
  send({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } });
  res.end('data: [DONE]\n\n');
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    const tools = new Set((body.tools ?? []).map(t => t.function?.name));
    const history = JSON.stringify(body.messages);
    const n = requests.push({ tools: [...tools] });
    const output = 'structured_output';
    const isRoot = tools.has('factory_orchestrate');

    if (isRoot) {
      if (body.messages.some(m => m.role === 'tool')) {
        const last = body.messages.filter(m => m.role === 'tool').at(-1).content;
        const parsed = JSON.parse(last);
        assert.equal(parsed.status, 'completed', `Factory did not complete cleanly: ${last.slice(0, 1500)}`);
        respond(res, n, { text: 'NATIVE_FACTORY_COMPLETE' });
        return;
      }
      respond(res, n, {
        tool: 'factory_orchestrate',
        args: {
          objective: 'Build auth.js and queue.js in parallel worktrees and integrate into index.js',
          criteria: ['authOk and queueOk are both true and exported from index.js'],
          approvalMode: 'auto',
          useWorktrees: true,
        },
      });
      return;
    }

    // 0b. V3 Direct-LLM calls (NarratorService & FlowObserver — zero tools, zero child sessions!)
    if (tools.size === 0) {
      if (history.includes('Flow Observer') || history.includes('insert_stage')) {
        observerCalls++;
        respond(res, n, { text: JSON.stringify({ action: 'ok', summary: 'All stages on track' }) });
        return;
      }
      narratorCalls++;
      if (history.includes('session title') || history.includes('concise title')) {
        respond(res, n, { text: 'Auth & Queue Parallel Factory' });
        return;
      }
      if (history.includes('verifiedFacts') || history.includes('summaryBullets')) {
        respond(res, n, { text: JSON.stringify({ headline: 'Parallel auth & queue verified', summaryBullets: ['Both branches passed blind review'], primaryDeliverables: ['index.js'], statusNarrative: 'On track', verifiedFacts: ['authOk and queueOk verified'], decisions: ['Isolated worktrees'], constraintsAndAccess: [], producedArtifacts: ['auth.js', 'queue.js', 'index.js'], openRisks: [] }) });
        return;
      }
      respond(res, n, { text: JSON.stringify({ headline: 'Stage completed cleanly', bullets: ['Verified outputs produced'], deliverables: ['auth.js'], criticSummary: 'Passed blind review' }) });
      return;
    }

    // 1. Phase-0 Meta-Orchestrator Graph Synthesis
    if (history.includes('You are the Meta-Orchestrator of DeepSeek Agent Factory')) {
      assert.ok(tools.has(output));
      assert.equal(tools.has('write'), false, 'Orchestrator planner must be read-only');
      respond(res, n, {
        tool: output,
        args: {
          title: 'Native Smoke Parallel Factory',
          summary: 'Two isolated worktree builders + dedicated Integrator',
          workspaceKind: 'git',
          rationale: 'Orthogonal auth and queue modules benefit from parallel worktrees',
          nodes: [
            { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Supervise', acceptanceCriteria: [], dependsOn: [], isolation: 'none', ralphEnabled: false },
            { id: 'builder-auth', title: 'Auth Builder', role: 'builder', objective: 'Create auth.js exporting authOk=true', acceptanceCriteria: ['auth.js exports authOk = true'], dependsOn: ['orchestrator'], isolation: 'git-worktree', ralphEnabled: true, ralphMaxRounds: 3, criticRoleLabel: 'Auth Critic' },
            { id: 'builder-queue', title: 'Queue Builder', role: 'builder', objective: 'Create queue.js exporting queueOk=true', acceptanceCriteria: ['queue.js exports queueOk = true'], dependsOn: ['orchestrator'], isolation: 'git-worktree', ralphEnabled: true, ralphMaxRounds: 2, criticRoleLabel: 'Queue Critic' },
            { id: 'integrator', title: 'Merge Integrator', role: 'integrator', objective: 'Merge branches and create index.js importing both', acceptanceCriteria: ['index.js re-exports authOk and queueOk'], dependsOn: ['builder-auth', 'builder-queue'], isolation: 'none', ralphEnabled: true, ralphMaxRounds: 2, criticRoleLabel: 'Integration Judge' },
          ],
        },
      });
      return;
    }

    // 2. Independent Blind Critics (read-only isolation verified!)
    if (history.includes('independent read-only critic in a FRESH context')) {
      assert.deepEqual([...tools].sort(), ['glob', 'grep', 'read', output].sort());
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(history)?.[1];
      assert.ok(digest, 'Critic prompt missing SHA-256 snapshot digest');
      if (history.includes('Target Node: Auth Builder') && authReviews++ === 0) {
        respond(res, n, {
          tool: output,
          args: {
            digest,
            verdict: 'changes-requested',
            summary: 'authOk is false on first pass',
            findings: [{ severity: 'blocking', path: 'auth.js', line: 1, evidence: 'authOk is false', suggestion: 'Set authOk = true' }],
          },
        });
        return;
      }
      respond(res, n, { tool: output, args: { digest, verdict: 'pass', summary: 'Verified clean', findings: [] } });
      return;
    }

    // 3. Auth Builder (2 Ralph rounds inside isolated worktree)
    if (tools.has('write') && history.includes('Auth Builder') && !history.includes('independent read-only critic') && !history.includes('DEDICATED MERGE')) {
      const toolResults = body.messages.filter(m => m.role === 'tool').length;
      if (toolResults === 0) {
        const val = authRuns++ === 0 ? 'false' : 'true';
        if (val === 'true') assert.ok(history.includes('authOk is false'), 'Fresh round 2 must receive critic finding');
        respond(res, n, { tool: 'write', args: { file_path: 'auth.js', content: `export const authOk = ${val};\n` } });
      } else {
        respond(res, n, { tool: output, args: { status: 'complete', summary: 'Wrote auth.js', keyOutputs: ['auth.js'], blockerReason: '' } });
      }
      return;
    }

    // 4. Queue Builder (parallel isolated worktree)
    if (tools.has('write') && history.includes('Queue Builder') && !history.includes('independent read-only critic') && !history.includes('DEDICATED MERGE')) {
      const toolResults = body.messages.filter(m => m.role === 'tool').length;
      if (toolResults === 0) {
        queueRuns++;
        respond(res, n, { tool: 'write', args: { file_path: 'queue.js', content: 'export const queueOk = true;\n' } });
      } else {
        respond(res, n, { tool: output, args: { status: 'complete', summary: 'Wrote queue.js', keyOutputs: ['queue.js'], blockerReason: '' } });
      }
      return;
    }

    // 5. Dedicated Merge & Integration Specialist
    if (history.includes('DEDICATED MERGE & INTEGRATION SPECIALIST BRIEF')) {
      const toolResults = body.messages.filter(m => m.role === 'tool').length;
      if (toolResults === 0) {
        integratorRuns++;
        respond(res, n, { tool: 'write', args: { file_path: 'index.js', content: "export { authOk } from './auth.js';\nexport { queueOk } from './queue.js';\n" } });
      } else {
        respond(res, n, { tool: output, args: { status: 'complete', summary: 'Integrated auth & queue cleanly', keyOutputs: ['index.js'], blockerReason: '' } });
      }
      return;
    }

    // 6. Root session handling factory_orchestrate tool result
    if (body.messages.some(m => m.role === 'tool')) {
      const last = body.messages.filter(m => m.role === 'tool').at(-1).content;
      const parsed = JSON.parse(last);
      assert.equal(parsed.status, 'completed', `Factory did not complete cleanly: ${last.slice(0, 1500)}`);
      respond(res, n, { text: 'NATIVE_FACTORY_COMPLETE' });
      return;
    }

    // 0. Root turn launches factory_orchestrate in auto mode
    assert.ok(tools.has('factory_orchestrate'), `Missing factory_orchestrate tool: ${JSON.stringify([...tools])}`);
    respond(res, n, {
      tool: 'factory_orchestrate',
      args: {
        objective: 'Build auth.js and queue.js in parallel worktrees and integrate into index.js',
        criteria: ['authOk and queueOk are both true and exported from index.js'],
        approvalMode: 'auto',
        useWorktrees: true,
      },
    });
  } catch (error) {
    failure ??= error;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }));
  }
});

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await mkdir(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'smoke-app', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
  git('add', 'package.json');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Init');

  const host = (await execute(cli, ['--version'], { cwd, env })).stdout.trim();
  assert.match(host, /^0\.3\.0(?:-rc\.\d+)?$/, `Unsupported DSH host version: ${host}`);
  await execute(cli, ['plugin', '--profile', 'headless', 'add', '--ignore-scripts', `file:${bundle}`], { cwd, env, timeout: 25_000 });
  const overlay = [
    { id: 'agent-default-model', config: { provider: 'factory-fixture', model: 'factory-fixture' } },
    { id: 'llm-pi-ai', config: { providers: {
      'factory-fixture': {
        displayName: 'Local fixture',
        api: 'openai-completions',
        baseURL: `http://127.0.0.1:${server.address().port}/v1`,
        apiKeyEnv: 'FACTORY_FIXTURE_API_KEY',
        models: [{ id: 'factory-fixture', name: 'Local fixture', contextWindow: 65_536, maxTokens: 16_384 }],
      },
    } } },
    { id: 'session-title-llm', disabled: true },
  ];
  const overlayPath = join(temp, 'fixture.yml');
  await writeFile(overlayPath, JSON.stringify(overlay));

  const run = await execute(
    cli,
    ['headless', '--patch', overlayPath, '--json', '--permission-mode', 'workspace-write', 'Run factory_orchestrate for this task.'],
    { cwd, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (failure) throw failure;
  assert.match(run.stdout, /NATIVE_FACTORY_COMPLETE/);
  assert.equal(authRuns, 2);
  assert.equal(queueRuns, 1);
  assert.equal(integratorRuns, 1);
  assert.match(await readFile(join(cwd, 'auth.js'), 'utf8'), /authOk = true/);
  assert.match(await readFile(join(cwd, 'queue.js'), 'utf8'), /queueOk = true/);
  assert.match(await readFile(join(cwd, 'index.js'), 'utf8'), /from '\.\/auth\.js'/);

  // Verify Web profile boots cleanly with @local/dsh-agent-factory client bundle loaded
  await execute(cli, ['plugin', '--profile', 'web', 'add', '--ignore-scripts', `file:${bundle}`], { cwd, env, timeout: 25_000 });
  const webOverlay = join(temp, 'web-fixture.yml');
  await writeFile(webOverlay, JSON.stringify(overlay));
  const web = spawn(cli, ['web', '--patch', webOverlay, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let webOut = '';
  web.stdout.on('data', d => { webOut = (webOut + d).slice(-4096); });
  web.stderr.resume();
  const closed = once(web, 'close');
  try {
    const deadline = AbortSignal.timeout(15_000);
    let url;
    while (!url) {
      deadline.throwIfAborted();
      assert.equal(web.exitCode, null, 'Web process exited early');
      url = /https?:\/\/127\.0\.0\.1:\d+/.exec(webOut)?.[0];
      if (!url) await new Promise(r => setTimeout(r, 50));
    }
    const resp = await fetch(url, { signal: deadline });
    assert.equal(resp.status, 401);
    await resp.body?.cancel();
  } finally {
    web.kill();
    await closed;
  }

  const pkgJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(JSON.stringify({
    host,
    bundle: `${pkgJson.name}@${pkgJson.version}`,
    requests: requests.length,
    authRalphRounds: authRuns,
    queueParallelBranch: queueRuns,
    dedicatedIntegratorRuns: integratorRuns,
    narratorDirectCalls: narratorCalls,
    observerDirectCalls: observerCalls,
    webBoot: true,
    status: 'completed',
  }));
} catch (error) {
  if (process.env.FACTORY_FIXTURE_DEBUG === '1') {
    console.error((error.stderr ?? '').slice(-6000));
    console.error((error.stdout ?? '').slice(-9000));
  }
  throw failure ?? new Error(`Native factory smoke failed after ${requests.length} requests: ${String(error.message).slice(0, 1200)}`);
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(temp, { recursive: true, force: true });
}

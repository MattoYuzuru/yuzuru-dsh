import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const cli = process.env.RALPH_DSH_CLI
  ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
assert.ok(process.argv[2], 'Pass the packed bundle path');
const bundle = resolve(process.argv[2]);
const temp = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ralph-native-')));
const cwd = join(temp, 'repo');
const dshHome = join(temp, 'harness');
const env = { HOME: temp, PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir(), DSH_HOME: dshHome, RALPH_FIXTURE_API_KEY: 'synthetic-only' };
const requests = [];
let failure;
let workerAttempts = 0;
let workerCompleted = 0;
let reviewer = 0;
let observedMaxTokens = [];

function respond(res, n, action) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  const tool = action.tool;
  const finishReason = action.finishReason ?? (tool ? 'tool_calls' : 'stop');
  const common = { id: `chatcmpl-fixture-${n}`, object: 'chat.completion.chunk', created: 1, model: 'ralph-fixture' };
  const send = row => res.write(`data: ${JSON.stringify({ ...common, ...row })}\n\n`);
  const delta = tool === undefined ? { role: 'assistant', content: action.text ?? '' } : {
    role: 'assistant',
    tool_calls: [{ index: 0, id: `call_fixture_${n}`, type: 'function', function: { name: tool, arguments: JSON.stringify(action.args) } }],
  };
  send({ choices: [{ index: 0, delta, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
  send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
  res.end('data: [DONE]\n\n');
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let text = '';
    for await (const data of req) text += data;
    const body = JSON.parse(text);
    const tools = new Set((body.tools ?? []).map(tool => tool.function?.name));
    const history = JSON.stringify(body.messages);
    const maxTok = body.max_tokens ?? body.max_completion_tokens;
    if (typeof maxTok === 'number') {
      observedMaxTokens.push(maxTok);
      assert.ok(maxTok <= 8192, `max_tokens ${maxTok} exceeded model defaultMaxTokens 8192!`);
    }
    const n = requests.push({ tools: [...tools], maxTokens: maxTok });
    const output = 'structured_output';

    if (history.includes('Independently review this code change')) {
      assert.deepEqual([...tools].sort(), ['glob', 'grep', 'read', output].sort());
      assert.equal(history.includes('Changed by worker stage'), false);
      // Verify reviewer received AGENTS.md via ralph-reviewer-instructions!
      assert.ok(history.includes('RALPH_AGENT_INSTRUCTIONS_MARKER_V05'), 'reviewer missing AGENTS.md instructions');
      const digest = /Patch digest to echo exactly: ([a-f0-9]{64})/.exec(history)?.[1];
      assert.ok(digest);
      assert.ok(history.includes('Acceptance fixture'));

      if (reviewer === 0) {
        // Round 1 check intentionally failed -> reviewer MUST receive real CollectedOutput stdout AND stderr!
        assert.ok(history.includes('STDOUT_FAIL_MARKER_V05'), 'reviewer missing failed check stdout from CollectedOutput');
        assert.ok(history.includes('STDERR_FAIL_MARKER_V05'), 'reviewer missing failed check stderr from CollectedOutput');
        reviewer++;
        respond(res, n, {
          tool: output,
          args: {
            digest,
            verdict: 'changes-requested',
            findings: [{ path: 'app.txt', line: 1, evidence: 'Acceptance fixture failed on c1.' }],
          },
        });
      } else {
        // Round 2 check passed -> verbose passing stdout MUST be omitted to save reviewer tokens!
        assert.equal(history.includes('VERBOSE_PASS_NOISE_SHOULD_BE_OMITTED'), false, 'passing check output should be omitted');
        reviewer++;
        respond(res, n, { tool: output, args: { digest, verdict: 'pass', findings: [] } });
      }
    } else if (history.includes('Implement this task in the shared Git worktree')) {
      assert.ok(tools.has(output), `missing structured output: ${JSON.stringify([...tools])}`);
      assert.equal(tools.has('verified_ralph') || tools.has('subagent') || tools.has('run_code'), false);
      const toolResults = body.messages.filter(m => m.role === 'tool');
      const results = toolResults.length;
      if (results > 0) {
        const last = JSON.stringify(toolResults.at(-1).content);
        assert.ok(!/Error:|sandbox:|\[error\]|not found/i.test(last), `worker tool failed: ${last.slice(0, 400)}`);
      }

      // First worker activation hits max-tokens (finish_reason: 'length') -> triggers bounded recovery!
      if (workerAttempts === 0) {
        workerAttempts++;
        respond(res, n, { text: 'Partial truncated thinking before structured_output...', finishReason: 'length' });
        return;
      }

      if (results === 0) {
        if (workerCompleted === 0) {
          assert.ok(history.includes('Recovery after max-tokens'), 'recovery worker missing max-tokens recovery prompt');
        } else {
          // Round 2 fresh worker MUST receive failed check stdout & stderr from Round 1!
          assert.ok(history.includes('STDOUT_FAIL_MARKER_V05'), 'round 2 worker missing failed check stdout');
          assert.ok(history.includes('STDERR_FAIL_MARKER_V05'), 'round 2 worker missing failed check stderr');
        }
        respond(res, n, { tool: 'read', args: { file_path: 'app.txt' } });
      } else if (results === 1) {
        const content = workerCompleted === 0 ? 'c1\n' : 'c2\n';
        respond(res, n, { tool: 'write', args: { file_path: 'app.txt', content } });
      } else {
        workerAttempts++;
        workerCompleted++;
        respond(res, n, { tool: output, args: { status: 'complete', summary: 'Changed by worker stage' } });
      }
    } else if (body.messages.some(m => m.role === 'tool')) {
      const last = body.messages.filter(m => m.role === 'tool').at(-1).content;
      assert.ok(last.includes('### Verified Ralph'), 'root did not receive readable Markdown summary');
      assert.ok(last.includes('verified-complete'), 'root did not receive verified completion');
      const jsonMatch = /```json\n([\s\S]*?)\n```/.exec(last);
      assert.ok(jsonMatch, 'root Markdown missing embedded JSON block');
      const result = JSON.parse(jsonMatch[1]);
      assert.equal(result.status, 'verified-complete');
      assert.equal(result.rounds.length, 2);
      assert.equal(result.rounds[0].recoveredFromMaxTokens, true);
      assert.equal(result.rounds[0].workerAttempts?.length, 2);
      assert.deepEqual(result.rounds.map(round => round.verdict), ['changes-requested', 'pass']);
      assert.equal(result.rounds[0].checks[1].passed, false);
      assert.match(result.rounds[0].checks[1].outputTail, /STDOUT_FAIL_MARKER_V05/);
      assert.match(result.rounds[0].checks[1].outputTail, /STDERR_FAIL_MARKER_V05/);
      assert.ok(result.rounds[1].checks.every(check => check.passed));
      assert.equal(result.rounds[1].checks[1].outputTail, undefined);
      assert.ok(result.meteredDelegatedTokens > 0);
      const summed = result.rounds.reduce((sum, r) => sum + (r.workerTokens ?? 0) + (r.reviewerTokens ?? 0), 0);
      assert.equal(summed, result.meteredDelegatedTokens, 'round tokens must sum to meteredDelegatedTokens');
      respond(res, n, { text: 'NATIVE_RALPH_COMPLETE' });
    } else {
      assert.ok(tools.has('verified_ralph'), `missing root tool: ${JSON.stringify([...tools])}`);
      respond(res, n, {
        tool: 'verified_ralph',
        args: {
          objective: 'Update app.txt to c2',
          criteria: 'Acceptance fixture passes and reviewer accepts',
          maxRounds: 2,
        },
      });
    }
  } catch (error) {
    failure ??= error;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Fixture assertion failed: ${error?.message ?? error}` } }));
  }
});

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await mkdir(cwd);
  const runGit = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  runGit('init', '-q');
  await writeFile(join(cwd, 'AGENTS.md'), '# Project Rules\nRALPH_AGENT_INSTRUCTIONS_MARKER_V05\n');
  await writeFile(join(cwd, 'app.txt'), 'original\n');
  runGit('add', 'AGENTS.md', 'app.txt');
  runGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
  // Also leave dirty pre-existing WIP with trailing spaces to verify delta dirty-baseline inside real DSH!
  await writeFile(join(cwd, 'unrelated-wip.txt'), 'dirty wip with trailing spaces   \n');

  await execute(cli, ['plugin', '--profile', 'headless', 'add', '--ignore-scripts', `file:${bundle}`], {
    cwd, env, timeout: 25_000,
  });
  const checkCmd = 'if grep -q "^c2$" app.txt; then echo VERBOSE_PASS_NOISE_SHOULD_BE_OMITTED; exit 0; else echo STDOUT_FAIL_MARKER_V05; echo STDERR_FAIL_MARKER_V05 >&2; exit 1; fi';
  const overlay = [
    { insert: [{ id: 'ralph-test-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry',
      config: { default: 'verified-ralph-worker' } }] },
    { id: 'agent-default-model', config: { provider: 'ralph-fixture', model: 'ralph-fixture' } },
    { id: 'llm-pi-ai', config: { providers: {
      'ralph-fixture': { displayName: 'Local fixture', api: 'openai-completions',
        baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'RALPH_FIXTURE_API_KEY',
        models: [{ id: 'ralph-fixture', name: 'Local fixture', contextWindow: 65_536, maxTokens: 8192 }] },
    } } },
    { id: 'verified-ralph', config: {
      maxWallTimeMs: 45_000,
      allowDirtyBaseline: true,
      workerOutputTokens: 0,
      reviewerOutputTokens: 0,
      workspaces: [
        { root: cwd, checks: [{ name: 'Acceptance fixture', command: checkCmd, timeoutMs: 5000 }] },
      ],
    } },
    { id: 'session-title-llm', disabled: true },
  ];
  const overlayPath = join(temp, 'fixture.yml');
  await writeFile(overlayPath, JSON.stringify(overlay));
  const run = await execute(cli, ['headless', '--patch', overlayPath, '--json', '--permission-mode', 'workspace-write',
    'Explicitly run verified_ralph for the fixture task.'], { cwd, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  if (failure) throw failure;
  assert.match(run.stdout, /NATIVE_RALPH_COMPLETE/);
  assert.match(run.stdout, /verified-complete/);
  assert.equal(await readFile(join(cwd, 'app.txt'), 'utf8'), 'c2\n');
  assert.equal(await readFile(join(cwd, 'unrelated-wip.txt'), 'utf8'), 'dirty wip with trailing spaces   \n');
  assert.equal(workerCompleted, 2);
  assert.equal(reviewer, 2);
  assert.ok(observedMaxTokens.length > 0 && observedMaxTokens.every(v => v <= 8192));

  await execute(cli, ['plugin', '--profile', 'web', 'add', '--ignore-scripts', `file:${bundle}`], {
    cwd, env, timeout: 25_000,
  });
  const webOverlay = join(temp, 'web-fixture.yml');
  await writeFile(webOverlay, JSON.stringify(overlay.slice(1)));
  const web = spawn(cli, ['web', '--patch', webOverlay, '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let webOutput = '';
  web.stdout.on('data', data => { webOutput = (webOutput + data).slice(-4096); });
  web.stderr.resume();
  const closed = once(web, 'close');
  try {
    const deadline = AbortSignal.timeout(12_000);
    let url;
    while (!url) {
      deadline.throwIfAborted();
      assert.equal(web.exitCode, null, 'Web process exited before announcing a listener');
      url = /https?:\/\/127\.0\.0\.1:\d+/.exec(webOutput)?.[0];
      if (!url) await new Promise(resolve => setTimeout(resolve, 50));
    }
    const response = await fetch(url, { signal: deadline });
    assert.equal(response.status, 401);
    await response.body?.cancel();
  } finally {
    web.kill();
    await closed;
  }
  console.log(JSON.stringify({
    host: '0.3.0-rc.1',
    requests: requests.length,
    workerCompleted,
    reviewers: reviewer,
    reviewerReadOnly: true,
    reviewerAgentInstructions: true,
    collectedOutputStdoutStderr: true,
    maxTokensClamped: true,
    maxTokensRecovery: true,
    dirtyBaselinePreserved: true,
    markdownAndJsonOutput: true,
    webBoot: true,
    status: 'verified-complete',
  }));
} catch (error) {
  if (process.env.RALPH_FIXTURE_DEBUG === '1') {
    console.error((error.stderr ?? '').slice(-6000));
    console.error((error.stdout ?? '').slice(-9000));
  }
  throw failure ?? new Error(`Native smoke failed after ${requests.length} requests: ${String(error.message).slice(0, 1000)}`);
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(temp, { recursive: true, force: true });
}

// Isolated web profile. The composer route only checks model file metadata.
// No access to microphone, user settings, or model providers.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const cli = process.env.DSH_TEST_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const bundle = resolve(process.argv[2]);
const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-voice-test-')));
const env = { HOME: cwd, DSH_HOME: join(cwd, 'profile'), PATH: process.env.PATH, TMPDIR: tmpdir() };
let web;
try {
  execFileSync(cli, ['plugin', '--profile', 'web', 'add', '--ignore-scripts', 'file:' + bundle],
    { cwd, env, timeout: 30000, stdio: 'ignore' });
  // The speech registry is opt-in in a freshly initialized Web profile.
  const path = join(env.DSH_HOME, 'profiles/web/package.json');
  const profile = JSON.parse(await readFile(path, 'utf8'));
  const bundles = profile.dsh.profile.bundles;
  const speech = '@deepseek-ai/dsh-experimental-voice-input-bundle';
  if (!bundles.includes(speech)) bundles.splice(bundles.indexOf('@local/dsh-voice-whisper'), 0, speech);
  await writeFile(path, JSON.stringify(profile));
  web = spawn(cli, ['web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  web.stdout.on('data', chunk => { output = (output + chunk).slice(-4096); });
  const signal = AbortSignal.timeout(20000);
  let url;
  while (!(url = output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S+)\s/)?.[1])) {
    signal.throwIfAborted();
    assert.equal(web.exitCode, null, 'web did not start');
    await sleep(50);
  }
  const login = await fetch(url, { signal, redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const origin = new URL(url).origin;
  const method = 'localVoice/status';
  const response = await fetch(origin + '/api/' + method, {
    method: 'POST', signal, headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', method, rpcId: 'voice-smoke', payload: { mode: 'composer' } }),
  });
  assert.equal(response.status, 200);
  const reply = await response.json();
  assert.equal(reply.rpcId, 'voice-smoke');
  assert.equal(reply.result.ok, true);
  assert.equal(reply.result.value.audio.sampleRate, 16000);
  assert.equal(typeof reply.result.value.engine.ready, 'boolean');
  console.log('PASS: authenticated Voice Whisper composer status, 16 kHz, no microphone or model loading');
} finally {
  if (web && web.exitCode === null && !web.signalCode) {
    const done = once(web, 'close');
    web.kill();
    await done;
  }
  await rm(cwd, { force: true, recursive: true });
}

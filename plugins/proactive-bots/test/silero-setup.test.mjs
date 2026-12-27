import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setupSilero, supportsSileroSetup } from '../core/voice-call/tts/silero-setup.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const moduleURL = new URL('../core/voice-call/tts/silero-setup.js', import.meta.url);
const lock = new URL('silero-macos-arm64.lock', moduleURL);
const script = 'scripts/setup-silero.mjs';

async function temporary(t) {
  const home = await mkdtemp(join(tmpdir(), 'dots-setup-'));
  t.after(() => rm(home, { recursive:true, force:true }));
  return home;
}

test('installer is packaged, explicit, personal and limited to compatible native Apple Silicon', async t => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json')));
  assert.equal(pkg.scripts['setup:silero'], 'node ' + script);
  for (const path of ['core', 'docs', script]) assert.ok(pkg.files.includes(path));
  assert.equal(createHash('sha256').update(await readFile(lock)).digest('hex'),
    '016a8091c332417ffa661a81f8a15b37945fae2c4a87209ee126f1b804081269');
  assert.equal(supportsSileroSetup('darwin', 'arm64', '23.0.0'), true);
  for (const args of [['darwin', 'x64', '23'], ['darwin', 'arm64', '22.9.9'], ['linux', 'arm64', '27']]) {
    assert.equal(supportsSileroSetup(...args), false);
  }
  for (const personal of [undefined, 'true', false, 1]) await assert.rejects(setupSilero({ personal }), /^Error: consent$/);
  const home = await temporary(t);
  for (const args of [[], ['--help'], ['--personal', '--path=/tmp'], ['--personal=yes'], ['--personal', '--personal']]) {
    const child = spawnSync(process.execPath, [script, ...args], { cwd:root, env:{ HOME:home }, encoding:'utf8', timeout:5000 });
    assert.equal(child.status, args[0] === '--help' ? 0 : 2);
    assert.match(child.stdout, /CC BY-NC-SA 4\.0/);
    assert.match(child.stdout, /личного некоммерческого/);
    assert.match(child.stdout, /personal, non-commercial/);
    assert.doesNotMatch(child.stdout, /--path/);
  }
  assert.deepEqual(await readdir(home), []);
});

// Only the isolated subprocess sees the simulated Mac, uv and HTTPS endpoint.
// The installer, files, flags, cleanup and rejection decisions are real.
async function simulate() {
  const { default:assert } = await import('node:assert/strict');
  const { default:fs } = await import('node:fs/promises');
  const { default:os } = await import('node:os');
  const { default:https } = await import('node:https');
  const { default:processes } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { EventEmitter } = await import('node:events');
  const { Readable } = await import('node:stream');
  const { join } = await import('node:path');
  const { HOME:home, CASE:name, MODULE:module } = process.env;
  const parent = join(home, '.local/share/dsh-proactive-bots');
  const target = join(parent, 'silero-ru-v5.6');
  const install = join(home, '.local/share/uv/python');
  const uv = '/opt/homebrew/bin/uv';
  const base = join(install, 'cpython-3.13.15-macos-aarch64-none/bin');
  const executable = join(base, 'python3.13');
  await fs.mkdir(base, { recursive:true, mode:0o700 });
  await fs.writeFile(executable, '', { mode:0o700 });
  const { lstat, realpath } = fs;
  fs.lstat = (p, ...args) => lstat(p === uv ? executable : p, ...args);
  fs.realpath = (p, ...args) => p === uv ? Promise.resolve(p) : realpath(p, ...args);
  os.release = () => '23.4.0';
  Object.defineProperty(process, 'platform', { value:'darwin' });
  Object.defineProperty(process, 'arch', { value:'arm64' });
  const calls = [];
  processes.spawn = (bin, args, options) => {
    const child = new EventEmitter();
    calls.push({ bin, args, options });
    setImmediate(async () => {
      if (args.includes('venv')) {
        await fs.mkdir(join(options.cwd, 'pack/venv/bin'), { recursive:true });
        await fs.symlink(executable, join(options.cwd, 'pack/venv/bin/python3'));
      }
      child.emit('close', name === 'wheels' && args.includes('pip') ? 1 : 0);
    });
    return child;
  };
  let requests = 0;
  https.get = (url, options, done) => {
    requests++;
    const req = new EventEmitter();
    req.setTimeout = () => {};
    setImmediate(() => {
      assert.equal(url, 'https://models.silero.ai/models/tts/ru/v5_6_ru.pt');
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.agent, false);
      const response = Readable.from([Buffer.from('truncated')]);
      response.statusCode = name === 'redirect' ? 302 : 200;
      response.headers = name === 'length' ? { 'content-length':'147664411' } : {};
      done(response);
    });
    return req;
  };
  syncBuiltinESMExports();
  const { setupSilero } = await import(module);
  const controller = new AbortController();
  const progress = step => {
    if (name === 'cancel' && step === 'venv') controller.abort();
  };
  const expected = { existing:'exists', symlink:'directory', lock:'lock', linkLock:'lock',
    cancel:'cancelled', wheels:'wheels' }[name] ?? 'download';
  await assert.rejects(setupSilero({ personal:true, signal:controller.signal, progress }), { message:expected });
  const contents = await fs.readdir(parent).catch(() => []);
  assert.deepEqual(contents, name === 'existing' ? ['silero-ru-v5.6'] : []);
  if (name === 'existing') assert.equal(await fs.readFile(join(target, 'marker'), 'utf8'), 'keep');
  if (expected !== 'wheels' && expected !== 'download') assert.equal(calls.length, 0);
  assert.equal(requests, expected === 'download' ? 1 : 0);
  if (calls.length) {
    for (const { options } of calls) {
      assert.equal(options.shell, false);
      assert.equal(options.stdio, 'ignore');
      assert.ok(options.timeout > 0);
      assert.equal(options.env.HOME, join(options.cwd, 'tmp'));
      assert.deepEqual(Object.keys(options.env).sort(), ['HOME','LANG','PATH','TMPDIR',
        'UV_HTTP_RETRIES','UV_HTTP_TIMEOUT','UV_PYTHON_INSTALL_DIR']);
    }
    const [venv, pip] = calls.filter(c => c.bin === uv);
    assert.deepEqual(venv.args.slice(0, 8), ['--no-python-downloads', '--no-config', 'venv', '--no-project',
      '--python', '3.13', '--relocatable', '--managed-python']);
    for (const option of ['--require-hashes', '--only-binary=:all:', '--no-cache', '--no-config',
      '--no-python-downloads', 'https://pypi.org/simple']) assert.ok(pip.args.includes(option));
  }
}

test('failed setup cannot follow links, replace a destination or leave a partial pack', async t => {
  for (const name of ['existing', 'symlink', 'lock', 'linkLock', 'cancel', 'wheels', 'redirect', 'length', 'short']) {
    const home = await temporary(t);
    const parent = join(home, '.local/share/dsh-proactive-bots');
    const target = join(parent, 'silero-ru-v5.6');
    let module = moduleURL.href;
    if (name === 'existing') {
      await mkdir(target, { recursive:true });
      await writeFile(join(target, 'marker'), 'keep');
    } else if (name === 'symlink') {
      await mkdir(join(home, '.local/share'), { recursive:true });
      await mkdir(join(home, 'elsewhere'));
      await symlink(join(home, 'elsewhere'), parent);
    } else if (name === 'lock' || name === 'linkLock') {
      module = join(home, 'setup.mjs');
      await writeFile(module, await readFile(moduleURL));
      const dest = join(home, 'silero-macos-arm64.lock');
      if (name === 'linkLock') await symlink(fileURLToPath(lock), dest);
      else {
        const corrupt = await readFile(lock);
        corrupt[0] ^= 1;
        await writeFile(dest, corrupt);
      }
    }
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', 'await (' + simulate + ')()'], {
      env:{ HOME:home, MODULE:module, CASE:name, UV_DEFAULT_INDEX:'unused', PYTHONPATH:'unused' },
      encoding:'utf8', timeout:10000,
    });
    assert.equal(child.status, 0, name + ' ' + child.stderr);
  }
});

test('bilingual setup hint is reachable from Auto when Silero is disabled and never installs on render', async () => {
  const source = await readFile(join(root, 'client/src/05x-voice-choice.js'), 'utf8');
  const render = runInNewContext(source + '\nDotsVoiceChoice', {
    useState:value => [value, () => {}], useEffect:() => {}, useRef:() => ({}), detectLocaleLang:t => t,
    dotsText:(t, en, ru) => t === 'ru' ? ru : en,
    h:(name, props, ...children) => ({ name, props, children }),
  });
  const tree = (configured, t, inCall = false) => JSON.stringify(render({ engineId:'auto',
    engines:[{ id:'local-silero-v5', configured }], t, inCall }));
  assert.match(tree(false, 'ru'), /Как установить русские голоса/);
  assert.match(tree(false, 'en'), /Set up Russian voices/);
  assert.match(tree(false, 'ru'), /node scripts\/setup-silero\.mjs --personal/);
  assert.doesNotMatch(tree(true, 'ru'), /--personal/);
  assert.doesNotMatch(tree(false, 'ru', true), /--personal/);
});

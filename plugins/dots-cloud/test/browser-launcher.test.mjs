import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runBrowserSession } from '../scripts/browser-session.mjs'

const primary = {
  botId: 'bot_one', url: 'https://portal.example.org/home', profile: 'example',
  port: 9311, accountMarker: 'Synthetic account label',
}
const executable = '/opt/google/chrome/chrome'
const publicDns = [{ address: '93.184.216.34', family: 4 }]

// Only local throwaway files are real. Even executable discovery, UID and signal delivery are simulated.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'dots-session-')))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const file = path.join(root, 'sessions.json')
  const directory = path.join(root, 'dots-browser-example')
  const write = (...sessions) => fs.writeFileSync(file, JSON.stringify({ sessions }), { mode: 0o600 })
  write(primary)
  const calls = []
  const signals = new EventEmitter()
  const virtual = new Set([executable, '/opt/google/chrome', '/opt/google', '/opt', '/'])
  const io = {
    ...fs,
    lstatSync(candidate, options) {
      if (virtual.has(candidate)) return {
        uid: 0, mode: 0o755, isFile: () => candidate === executable, isDirectory: () => candidate !== executable,
      }
      assert.ok(candidate === root || candidate.startsWith(root + '/'))
      const info = fs.lstatSync(candidate, options)
      if (info) info.uid = 1500
      return info
    },
    fstatSync(fd) { const result = fs.fstatSync(fd); result.uid = 1500; return result },
    accessSync(binary, mode) { assert.equal(binary, executable); assert.equal(mode, fs.constants.X_OK) },
  }
  const opts = {
    platform: 'linux', uid: 1500, signals, io,
    env: { DISPLAY: ':2', DSH_DOTS_BROWSER_SESSIONS_FILE: file, HOME: '/not-the-browser',
      PATH: '/forbidden', LD_PRELOAD: '/forbidden', CHROME_FLAGS: '--no-sandbox',
      DSH_DOTS_AUTH_FILE: '/forbidden', HTTPS_PROXY: '/forbidden', XAUTHORITY: '/forbidden' },
    async dnsLookup(host) { assert.equal(host, 'portal.example.org'); return publicDns },
    spawnImpl(binary, args, options) {
      calls.push({ binary, args, options })
      const child = new EventEmitter()
      queueMicrotask(() => child.emit('close', 0))
      return child
    },
  }
  const run = (mode = 'signin', profile = 'example', args = []) => runBrowserSession([mode, profile, ...args], opts)
  return { root, file, directory, write, calls, opts, run }
}

test('operator sign-in and local serving use the same private profile and distinct launch options', async t => {
  const f = fixture(t)
  await assert.rejects(() => f.run('serve'), /signin first/)
  f.write(primary, { ...primary, url: 'https://portal.example.org/settings' })
  await f.run()
  assert.equal(fs.statSync(f.directory).mode & 0o777, 0o700)
  await f.run('serve')
  assert.equal(f.calls.length, 2)
  const [signin, serve] = f.calls
  for (const { binary, args, options } of f.calls) {
    assert.equal(binary, executable)
    assert.equal(options.stdio, 'ignore')
    assert.equal(options.shell, false)
    assert.equal(options.detached, false)
    assert.equal(options.cwd, f.directory)
    assert.ok(args.includes('--user-data-dir=' + f.directory))
    for (const flag of ['--disable-sync', '--disable-background-networking', '--no-proxy-server', '--disable-quic', '--disable-extensions']) {
      assert.ok(args.includes(flag))
    }
    assert.ok(!JSON.stringify({ options, args }).includes(primary.accountMarker))
    assert.ok(!args.some(s => /no-sandbox|ignore-certificate|remote-allow-origins|disable-web-security/.test(s)))
    assert.ok(!JSON.stringify(options).includes('/forbidden'))
  }
  const env = { HOME: f.directory, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' }
  assert.deepEqual(signin.options.env, { ...env, DISPLAY: ':2' })
  assert.equal(signin.args.at(-1), primary.url)
  assert.ok(!signin.args.some(s => /debugging|headless|enable-automation/.test(s)))
  assert.deepEqual(serve.options.env, env)
  assert.equal(serve.args.at(-1), 'about:blank')
  assert.ok(!serve.args.includes(primary.url))
  for (const flag of ['--enable-automation', '--headless=new', '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=9311', '--host-resolver-rules=MAP portal.example.org 93.184.216.34, MAP * ~NOTFOUND']) {
    assert.ok(serve.args.includes(flag))
  }
  assert.deepEqual(f.opts.signals.eventNames(), [])
})

test('no startup with a remote display, root, extra arguments, unknown profile or writable binaries', async t => {
  const f = fixture(t)
  await assert.rejects(() => f.run('serve', '../other'))
  await assert.rejects(() => f.run('signin', 'other'))
  await assert.rejects(() => f.run('signin', 'example', ['--no-sandbox']))
  await assert.rejects(() => f.run('attach'))
  f.opts.uid = 0
  await assert.rejects(() => f.run(), /non-root/)
  f.opts.uid = 1500
  f.opts.env.DISPLAY = 'other.example.org:9'
  await assert.rejects(() => f.run(), /desktop/)
  f.opts.env.WAYLAND_DISPLAY = 'wayland-0'
  const original = f.opts.io.lstatSync
  f.opts.io.lstatSync = (p, ...args) => p === '/opt/google' ? { ...original(p), mode: 0o777 } : original(p, ...args)
  await assert.rejects(() => f.run(), /system-wide/)
  assert.equal(f.calls.length, 0)
  f.opts.io.lstatSync = original
  await f.run()
  assert.equal(f.calls[0].options.env.XDG_RUNTIME_DIR, '/run/user/1500')
  assert.equal(f.calls[0].options.env.DISPLAY, undefined)
})

test('reject ambiguous ownership and invalid addresses, ports and account labels', async t => {
  const f = fixture(t)
  for (const change of [{ profile: '../your-profile' }, { port: 1023 }, { port: 65536 }, { port: '9311' },
    { botId: '' }, { accountMarker: 'ab' }, { accountMarker: 'hidden\nmarker' }, { flags: ['--foo'] }]) {
    f.write({ ...primary, ...change })
    await assert.rejects(() => f.run())
  }
  for (const url of ['http://portal.example.org/', 'https://127.0.0.1/', 'https://portal.example.org:9443/',
    'https://user@portal.example.org/', 'https://portal.example.org/a?user=1', 'https://portal.example.org/#test',
    'https://portal.example.org/%23value', 'https://portal.example.org/%0a', 'https://portal.example.org/login',
    'https://portal.example.org/../a', 'https://*.example.org/', 'https://example.org/a%2520b']) {
    f.write({ ...primary, url })
    await assert.rejects(() => f.run())
  }
  for (const change of [{}, { profile: 'second' }, { url: 'https://portal.example.org/other', botId: 'bot_two' },
    { url: 'https://other.example.org/home' }, { url: 'https://portal.example.org/other', port: 9312 }]) {
    f.write(primary, { ...primary, ...change })
    await assert.rejects(() => f.run())
  }
  assert.equal(f.calls.length, 0)
})

test('unsafe config and profile files, including dangling symlinks, never permit a launch', async t => {
  const f = fixture(t)
  fs.chmodSync(f.file, 0o640)
  await assert.rejects(() => f.run())
  fs.chmodSync(f.file, 0o600)
  const alias = f.file + '.alias'
  fs.renameSync(f.file, alias)
  fs.symlinkSync(alias, f.file)
  await assert.rejects(() => f.run())
  fs.unlinkSync(f.file)
  fs.linkSync(alias, f.file)
  await assert.rejects(() => f.run())
  fs.unlinkSync(alias)
  fs.symlinkSync(f.root, f.directory)
  await assert.rejects(() => f.run())
  fs.unlinkSync(f.directory)
  fs.mkdirSync(f.directory, { mode: 0o700 })
  fs.chmodSync(f.directory, 0o755)
  await assert.rejects(() => f.run('serve'))
  fs.chmodSync(f.directory, 0o700)
  fs.symlinkSync('not-present', path.join(f.directory, 'SingletonLock'))
  await assert.rejects(() => f.run('serve'), /busy/)
  assert.equal(f.calls.length, 0)
})

test('fresh DNS checks fail closed on mixed answers, missing IPv4 or changed policy', async t => {
  const f = fixture(t)
  for (const answers of [[], [...publicDns, '10.0.0.1'], ['2606:4700:4700::1111'], ['127.0.0.1']]) {
    f.opts.dnsLookup = async () => answers
    await assert.rejects(() => f.run(), /IPv4/)
  }
  f.opts.dnsLookup = async () => { f.write({ ...primary, botId: 'bot_two' }); return publicDns }
  await assert.rejects(() => f.run(), /policy changed/)
  assert.equal(f.calls.length, 0)
})

test('a concurrent launcher is denied and termination only reaches the owned child', async t => {
  const f = fixture(t)
  const started = Promise.withResolvers()
  const child = new EventEmitter()
  const delivered = []
  child.kill = signal => { delivered.push(signal); child.emit('close', null) }
  f.opts.spawnImpl = () => { started.resolve(); return child }
  const live = f.run()
  await started.promise
  await assert.rejects(() => f.run('serve'), /busy/)
  f.opts.signals.emit('SIGTERM')
  await live
  assert.deepEqual(delivered, ['SIGTERM'])
  assert.deepEqual(f.opts.signals.eventNames(), [])
  assert.equal(fs.existsSync(path.join(f.directory, '.dots-launcher-lock')), false)
})

test('subprocess and malformed config errors never expose raw diagnostics', async t => {
  const f = fixture(t)
  f.opts.spawnImpl = () => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('error', new Error(primary.accountMarker)))
    return child
  }
  await assert.rejects(() => f.run(), error => !String(error).includes(primary.accountMarker))
  assert.equal(fs.existsSync(path.join(f.directory, '.dots-launcher-lock')), false)
  fs.writeFileSync(f.file, JSON.stringify(primary) + primary.accountMarker)
  await assert.rejects(() => f.run(), error => !String(error).includes(primary.accountMarker))
})

test('optional controls stay in the private policy, never in the browser arguments or environment', async t => {
  const f = fixture(t)
  const click = { action: 'click', label: 'Next week' }
  const fill = { action: 'fill', label: 'Find course' }
  f.write({ ...primary, controls: [click, fill] })
  await f.run()
  await f.run('serve')
  assert.ok(![click, fill].some(item => JSON.stringify(f.calls).includes(item.label)))
  for (const controls of [null, {}, [click, click], [null], [{ ...click, action: 'submit' }],
    [{ ...fill, value: 'extra' }], Array.from({ length: 9 }, (_, i) => ({ ...click, label: 'Week ' + i }))]) {
    f.write({ ...primary, controls })
    await assert.rejects(() => f.run())
  }
  assert.equal(f.calls.length, 2)
})

function doctorFixture(t, render) {
  const f = fixture(t)
  const directories = []
  const launches = []
  f.opts.io.mkdtempSync = prefix => {
    assert.equal(prefix, '/tmp/dots-browser-check-')
    const dir = fs.mkdtempSync(path.join(f.root, 'offline-'))
    directories.push(dir)
    return dir
  }
  f.opts.dnsLookup = async () => assert.fail('offline check contacted DNS')
  f.opts.spawnImpl = (binary, args, options) => {
    launches.push({ binary, args, options })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    queueMicrotask(() => render(child))
    return child
  }
  const checkClean = () => {
    assert.ok(directories.every(dir => !fs.existsSync(dir)))
    assert.equal(fs.existsSync(f.directory), false)
    assert.deepEqual(f.opts.signals.eventNames(), [])
  }
  return { ...f, launches, checkClean, doctor: () => runBrowserSession(['doctor'], f.opts) }
}

test('doctor uses an ephemeral profile without a policy, network request, desktop or debugging port', async t => {
  const f = doctorFixture(t, child => {
    child.stdout.emit('data', '<html><body><main>DotsOff')
    child.stdout.emit('data', 'lineCheck</main></body></html>')
    child.emit('close', 0)
  })
  fs.unlinkSync(f.file)
  for (let i = 0; i < 2; i++) {
    assert.match(await f.doctor(), /rendered an offline page/)
    f.checkClean()
  }
  assert.notEqual(f.launches[0].options.cwd, f.launches[1].options.cwd)
  const { binary, args, options } = f.launches[0]
  assert.equal(binary, executable)
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe'])
  assert.deepEqual(options.env, { HOME: options.cwd, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' })
  for (const arg of ['--headless=new','--dump-dom','--no-proxy-server','--disable-sync',
    '--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND','--user-data-dir=' + options.cwd]) {
    assert.ok(args.includes(arg))
  }
  assert.ok(args.at(-1).startsWith('data:text/html,'))
  assert.ok(!args.some(a => /debugging|(?:https?:\/\/)|sandbox|disable-web-security|certificate/.test(a)))
  await assert.rejects(runBrowserSession(['doctor','extra'], f.opts), /Usage/)
  await assert.rejects(runBrowserSession(['doctor'], { ...f.opts, uid: 0 }), /non-root/)
  await assert.rejects(runBrowserSession(['doctor'], { ...f.opts, platform: 'darwin' }), /Linux/)
  assert.equal(f.launches.length, 2)
})

test('doctor classifies split diagnostics without including browser output or accepting blank pages', async t => {
  for (const [parts, exit, expected] of [
    [['No usa','ble sandbox!'], 1, 'sandbox_unavailable'],
    [['Failed to move to new namespace'], 1, 'sandbox_unavailable'],
    [['The SUID sandbox helper binary was found, but is not configured correctly.'], 1, 'sandbox_unavailable'],
    [['error while loading shared libraries'], 1, 'missing_library'],
    [['unexpected error'], 1, 'render_failed'],
    [[], 0, 'render_failed'],
  ]) {
    const f = doctorFixture(t, child => {
      child.stdout.emit('data', primary.accountMarker)
      child.stderr.emit('data', primary.accountMarker)
      for (const text of parts) child.stderr.emit('data', text)
      child.emit('close', exit)
    })
    await assert.rejects(f.doctor, error => error.message.startsWith('[' + expected + ']') &&
      !error.message.includes(primary.accountMarker))
    f.checkClean()
  }
})

test('doctor stops its own process on cancellation and cleans up after failed starts', async t => {
  const f = doctorFixture(t, child => {
    child.kill = signal => { assert.equal(signal, 'SIGTERM'); child.emit('close', null) }
    f.opts.signals.emit('SIGTERM')
  })
  await assert.rejects(f.doctor, /check_interrupted/)
  f.checkClean()
  const g = doctorFixture(t, child => child.emit('error', new Error(primary.accountMarker)))
  await assert.rejects(g.doctor, error => error.message.includes('launch_failed') && !error.message.includes(primary.accountMarker))
  g.checkClean()
})

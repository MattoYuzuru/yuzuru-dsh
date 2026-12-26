import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { createProactiveBotsRuntime } from '../index.js';
import { BrowserAuthManager } from '../core/execution/browser-auth-manager.js';
import { ManagedChrome } from '../core/execution/managed-chrome.js';
import { SealedSiteVault } from '../core/security/sealed-site-vault.js';

const domain = 'portal.example.test';
const url = 'https://' + domain;
const start = { action: 'open_managed_chrome' };
const stop = { action: 'close_managed_chrome' };

function simulated(options = {}) {
  const processes = [];
  const spawnImpl = (binary, args, opts) => {
    const child = new EventEmitter();
    child.stdio = [null, null, null, new PassThrough(), new PassThrough()];
    const calls = [], killed = [];
    child.kill = signal => { killed.push(signal); child.emit('exit'); };
    const emit = msg => {
      const buf = Buffer.from(JSON.stringify(msg) + '\0');
      const split = Math.max(1, buf.indexOf('Ч') + 1);
      child.stdio[4].write(buf.subarray(0, split));
      child.stdio[4].write(buf.subarray(split));
    };
    processes.push({ binary, args, opts, child, calls, killed, emit });
    child.stdio[3].on('data', data => {
      assert.equal(data.at(-1), 0);
      const { id, method, params, sessionId } = JSON.parse(data.subarray(0, -1));
      calls.push({ method, params });
      const reply = result => emit({ id, sessionId, result });
      queueMicrotask(() => {
        switch (method) {
          case 'Browser.getVersion':
            if (options.stall) return;
            if (options.malformed) return child.stdio[4].write('broken\0');
            return reply({ product: 'Chrome/134' });
          case 'Browser.close': if (!options.hang) child.emit('exit'); return;
          case 'Target.createTarget': return reply({ targetId: 'target-' + id });
          case 'Target.attachToTarget': return reply({ sessionId: 'session-' + id });
          case 'Target.getTargetInfo': return reply({ targetInfo: { url } });
          case 'Target.createBrowserContext': return reply({ browserContextId: 'isolated' });
          case 'Network.getCookies': return reply({ cookies: [{ name: 'session', domain, value: 'sample' }] });
          case 'Page.navigate': {
            const request = { requestId: 'main', resourceType: 'Document', request: { url, method: 'GET' } };
            const pause = params => emit({ sessionId, method: 'Fetch.requestPaused', params });
            pause(request);
            pause({ ...request, responseStatusCode: 200, responseHeaders: [{ name: 'content-type', value: 'text/html' }] });
            return reply({ frameId: 'frame' });
          }
          case 'Page.getFrameTree': return reply({ frameTree: { frame: { id: 'frame', url } } });
          case 'Page.createIsolatedWorld': return reply({ executionContextId: 7 });
          case 'Runtime.callFunctionOn': return reply({ result: { value: { title: 'Docs', text: 'Чтение', controls: [] } } });
          case 'stall': return;
          default: return reply({});
        }
      });
    });
    return child;
  };
  const managed = new ManagedChrome({ available: () => options.available !== false, spawnImpl });
  return { managed, processes };
}

async function setup(t) {
  const { managed, processes } = simulated();
  const tools = new Map();
  const sealedVault = new SealedSiteVault();
  const browserAuth = new BrowserAuthManager({ sealedVault, managedChrome: managed, fetchImpl: async () => { throw Error('unexpected network'); } });
  const ctx = { tools: { register(spec) { tools.set(spec.name, spec); return () => {}; } } };
  const runtime = await createProactiveBotsRuntime(ctx, {}, { env: {}, browserAuth, sealedVault });
  t.after(() => runtime.dispose());
  runtime.http.services.browserLookup = async () => [{ address: '93.184.216.34' }];
  const agent = { agent: { id: 'test-agent' } };
  runtime.agentBotRegistry.set(agent.agent.id, 'bot_prime');
  const tool = (name, args) => tools.get(name).execute(args, agent);
  const owner = async (body, type = 'application/json') => {
    const req = new Request('https://owner.test', body ? {
      method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body),
    } : {});
    return (await runtime.http.handleVault(req)).json();
  };
  return { managed, processes, owner, tool, runtime, browserAuth, sealedVault };
}

test('owner only, fixed executable, private profile, pipes and lifecycle isolated from configuration', async t => {
  const { managed, browserAuth, owner, tool, processes, runtime } = await setup(t);
  assert.deepEqual((await owner()).configured.chrome, { available: true, running: false });
  assert.equal((await owner({ ...start, path: '/unexpected' })).ok, false);
  assert.equal((await owner(start, 'text/plain')).ok, false);
  await assert.rejects(() => tool('bot_site_auth', { domain, ...start }));
  await assert.rejects(() => tool('bot_browser', { url, ...start }));
  assert.equal(processes.length, 0);
  browserAuth.configure({ cdpUrl: 'http://127.0.0.1:9123' });
  assert.equal((await owner(start)).result.ok, false);
  assert.equal((await owner(stop)).result.ok, false);
  assert.equal(processes.length, 0);
  browserAuth.configure({ cdpUrl: '', agentChromeBin: '/unexpected' });
  assert.equal((await owner(start)).result.ok, true);
  assert.equal((await owner(start)).result.ok, false);
  assert.equal(processes.length, 1);
  const { binary, opts, args } = processes[0];
  assert.equal(binary, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.equal(statSync(opts.cwd).mode & 0o777, 0o700);
  assert.deepEqual(opts.env, { HOME: opts.cwd, TMPDIR: opts.cwd, PATH: '/usr/bin:/bin' });
  assert.deepEqual(opts.stdio, ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']);
  assert.equal(opts.shell, false);
  assert.ok(args.includes('--user-data-dir=' + opts.cwd));
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(!args.some(a => a.includes('debugging-port') || a.includes('unexpected')));
  assert.equal(args.at(-1), 'about:blank');
  const endpoint = browserAuth.activeEndpoint;
  browserAuth.configure({ cdpUrl: '', ssoAllowlist: {}, agentChromeBin: '/another' });
  assert.equal(browserAuth.activeEndpoint, endpoint);
  assert.equal(browserAuth.cdpUrl, '');
  assert.equal(JSON.stringify(await owner()).includes(endpoint), false);
  await runtime.dispose();
  assert.equal(managed.current, null);
  assert.equal(existsSync(opts.cwd), false);
});

test('manual sign-in and approved reads use the same child, grants expire but saved entries survive', async t => {
  const { owner, tool, processes, browserAuth, sealedVault } = await setup(t);
  sealedVault.saveSiteSecret({ domain, username: randomUUID(), password: randomUUID() });
  assert.equal((await owner(start)).result.ok, true);
  const first = browserAuth.activeEndpoint;
  assert.equal((await owner({ action: 'hitl_login', domain })).result.launched, true);
  assert.equal((await owner({ action: 'sync_session', domain })).status.authenticated, true);
  assert.equal((await owner({ action: 'site_access', domain, botId: 'bot_prime', scope: 'read' })).access.scope, 'read');
  const read = await tool('bot_browser', { url, authenticated: true });
  assert.equal(read.text, 'Чтение');
  assert.equal(processes[0].calls.some(c => c.method === 'Target.createBrowserContext'), false);
  assert.equal((await tool('bot_browser', { url })).text, 'Чтение');
  assert.ok(processes[0].calls.some(c => c.method === 'Target.disposeBrowserContext'));
  assert.equal((await owner(stop)).result.ok, true);
  assert.ok(!existsSync(processes[0].opts.cwd));
  assert.equal(sealedVault.getSitePublic(domain).hasSecret, true);
  assert.equal(sealedVault.getSitePublic(domain).sessionActive, false);
  assert.deepEqual(sealedVault.siteAccess(domain), []);
  await owner(start);
  assert.notEqual(browserAuth.activeEndpoint, first);
  assert.notEqual(processes[1].opts.cwd, processes[0].opts.cwd);
  processes[0].child.emit('close');
  assert.equal((await owner()).configured.chrome.running, true);
  await owner(stop);
});

test('switching to configured CDP and pausing terminate only the owned child', async t => {
  const { runtime, owner, browserAuth, processes, managed, sealedVault } = await setup(t);
  assert.ok((await owner(start)).result.ok);
  assert.ok((await owner({ action: 'hitl_login', domain })).result.launched);
  const external = 'http://127.0.0.1:9321';
  browserAuth.configure({ cdpUrl: external });
  await managed.stop();
  assert.equal(browserAuth.activeEndpoint, external);
  assert.equal(sealedVault.getSitePublic(domain).sessionStatus.method, 'temporary_closed');
  assert.equal((await owner(stop)).result.ok, false);
  assert.ok(!existsSync(processes[0].opts.cwd));
  browserAuth.configure({ cdpUrl: '' });
  assert.ok((await owner(start)).result.ok);
  await runtime.http.services.killSwitch.triggerGlobal();
  assert.ok(!existsSync(processes[1].opts.cwd));
  assert.equal((await owner(start)).ok, false);
  assert.equal(processes.length, 2);
});

test('session multiplexing, EOF and teardown reject in-flight calls without cross-delivery', async () => {
  const { managed, processes } = simulated();
  assert.ok(await managed.open());
  const a = managed.connect(), b = managed.connect();
  const { sessionId } = await a.send('Target.attachToTarget');
  const count = [0, 0];
  a.onEvent = () => count[0]++;
  b.onEvent = () => count[1]++;
  processes[0].emit({ method: 'Page.event', sessionId });
  assert.deepEqual(count, [1, 0]);
  await assert.rejects(() => b.send('Page.enable', {}, sessionId));
  const pending = assert.rejects(a.send('stall'), /unavailable/);
  const done = assert.rejects(b.send('stall'), /unavailable/);
  a.close();
  await pending;
  processes[0].child.stdio[4].end();
  await done;
  await managed.stop();
  assert.ok(!existsSync(processes[0].opts.cwd));
});

test('malformed startup, interrupted launch and unresponsive process fail closed', async () => {
  const missing = simulated({ available: false });
  assert.equal(await missing.managed.open(), false);
  assert.equal(missing.processes.length, 0);
  const failed = simulated({ malformed: true });
  assert.equal(await failed.managed.open(), false);
  assert.ok(!existsSync(failed.processes[0].opts.cwd));
  const hanging = simulated({ stall: true, hang: true });
  const launching = hanging.managed.open();
  await hanging.managed.stop();
  assert.equal(await launching, false);
  assert.deepEqual(hanging.processes[0].killed, ['SIGTERM']);
  assert.ok(!existsSync(hanging.processes[0].opts.cwd));
});

test('settings controls wait for a click and send only fixed commands', async () => {
  const ui = { h: () => ({}), dotsText: (_, en) => en };
  runInNewContext(readFileSync(new URL('../client/src/05d-site-access.js', import.meta.url), 'utf8'), ui);
  for (const running of [false, true]) {
    const sent = [];
    let click;
    ui.DedicatedChrome({ owner: {
      view: { configured: { chrome: { available: true, running } } },
      button: (_, fn) => { click = () => fn(body => sent.push(body)); },
    } });
    assert.equal(sent.length, 0);
    await click();
    assert.equal(JSON.stringify(sent), JSON.stringify([running ? stop : start]));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSources } from '../core/autonomy/sources.js';
import { createFeature } from '../core/features/autonomy.js';
import { ProactiveBotsHttpController } from '../core/transport/http-controller.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { BLINK_FILES, BLINK_REVISION } from '../core/memory/blink-assets.js';

const query = new URLSearchParams({ area: 'sources' });

async function until(get, matches) {
  for (let i = 0; i < 250; i++) {
    const value = await get();
    if (matches(value)) return value;
    await sleep(10);
  }
  assert.fail('Timed out waiting for isolated model operation');
}

function fixture(t, options = {}) {
  const priorHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), 'dots-blink-home-'));
  process.env.HOME = home;
  assert.equal(homedir(), home);
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:' });
  const memoryIngestor = new AutoMemoryIngestor({ sqliteStore });
  let calls = 0, paused = false;
  const services = { sqliteStore, memoryIngestor, env: {}, eventBus: new ProactiveEventBus(),
    killSwitch: { isGlobalPaused: () => paused }, ...options,
    fetchImpl: async (url, init) => {
      calls++;
      if (!options.fetch) throw new Error('network not permitted');
      return options.fetch(url, init);
    } };
  const src = createSources(services);
  src.start();
  t.after(async () => {
    await src.dispose();
    sqliteStore.close();
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    rmSync(home, { force: true, recursive: true });
  });
  const get = () => src.handle({ method: 'GET', query });
  const send = async (action, opts = {}) => src.handle({ method: 'POST',
    body: { area: 'sources', action, version: (await get()).version, ...opts } });
  return { src, home, get, send, services, calls: () => calls,
    install: () => send('install', { confirmDownload: true }),
    settled: () => until(get, s => !['loading', 'downloading'].includes(s.phase)),
    cache: join(home, '.local', 'share', 'dsh-proactive-bots', 'blink-64m-6221f959'),
    pause() { paused = true; services.eventBus.publish('kill_switch/global', { globalPaused: true }); },
  };
}

test('owner route enforces install consent and revision, with no startup writes, network or path inputs', async t => {
  const f = fixture(t);
  const services = f.services;
  const area = createFeature(services);
  const http = new ProactiveBotsHttpController({ ...services,
    featureRegistry: { invoke(key, payload) { assert.equal(key, 'autonomy'); return area.handle(payload); } } });
  const route = 'https://dots.invalid/api/proactive-bots/autonomy';
  const get = () => http.handleFeature('autonomy', new Request(route + '?area=sources'));
  const post = body => http.handleFeature('autonomy', new Request(route, {
    method: 'POST', body: JSON.stringify({ area: 'sources', ...body }),
  }));
  const r = await get();
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const { phase, enabled, version } = await r.json();
  assert.equal(phase, 'off');
  assert.equal(enabled, false);
  assert.deepEqual(readdirSync(f.home), []);
  assert.equal(services.sqliteStore.db.prepare("SELECT 1 FROM sqlite_master WHERE name='dots_blink_optin_v1'").get(), undefined);
  for (const data of [{}, { confirmDownload: 1 }, { confirmDownload: true, url: 'https://other.invalid' },
    { confirmDownload: true, headers: {} }, { confirmDownload: true, path: '/other' }]) {
    assert.equal((await post({ action: 'install', version, ...data })).status, 400);
  }
  assert.equal((await post({ action: 'enable', version: 'stale' })).status, 409);
  assert.equal((await post({ action: 'enable', version })).status, 200);
  const failure = await until(async () => (await get()).json(), result => result.phase === 'failed');
  assert.equal(failure.error, 'missing');
  assert.equal(f.calls(), 0);
  assert.deepEqual(readdirSync(f.home), []);
  await area.dispose();
});

test('verified endpoint and CDN only, sealed errors, exact streamed digest and byte count before publish', async t => {
  const calls = [];
  let method = 'redirect';
  const f = fixture(t, { fetch(url, opts) {
    calls.push({ host: new URL(url).hostname, opts });
    if (method === 'redirect') return Response.redirect('https://other.invalid/private', 302);
    if (method === 'error') throw new Error('SYNTHETIC_INTERNAL_ERROR');
    if (method === 'large') return new Response('tiny', { headers: { 'content-length': '999999999' } });
    if (method === 'digest') return new Response(new Uint8Array(BLINK_FILES[0].size));
    if (new URL(url).hostname === 'huggingface.co') return Response.redirect('https://us.aws.cdn.hf.co/xet-bridge-us/fixed', 302);
    return new Response('short');
  } });
  for (const [mode, code] of [['redirect', 'redirect'], ['error', 'network'], ['large', 'integrity'],
    ['digest', 'integrity'], ['short', 'integrity']]) {
    method = mode;
    const start = await f.install();
    assert.equal(start.phase, 'downloading');
    const end = await f.settled();
    assert.equal(end.error, code);
    assert.equal(end.selected, false);
    assert.equal(end.enabled, false);
    assert.doesNotMatch(JSON.stringify(end), /INTERNAL_ERROR|huggingface|private|tokenizer/);
    assert.deepEqual(readdirSync(f.cache), []);
  }
  assert.deepEqual(calls.map(c => c.host), [...Array(5).fill('huggingface.co'), 'us.aws.cdn.hf.co']);
  for (const { opts } of calls) {
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.headers, undefined);
    assert.equal(opts.body, undefined);
    assert.equal(opts.method, 'GET');
  }
});

for (const action of ['disable', 'reset', 'dispose', 'pause']) {
  test(action + ' aborts in-flight download, removes staging and never publishes or activates', async t => {
    let edge, interrupted = false;
    const f = fixture(t, { fetch(url, { signal }) {
      edge = url;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { interrupted = true; reject(signal.reason); }, { once: true });
      });
    } });
    const first = await f.install();
    await until(f.calls, n => n === 1);
    assert.equal(edge, 'https://huggingface.co/minishlab/blink-multilingual-64M-int8/resolve/' + BLINK_REVISION + '/tokenizer.json');
    await assert.rejects(f.install(), { status: 409 });
    if (action === 'disable') await f.send('disable');
    else if (action === 'pause') f.pause();
    else await f.src[action]();
    await until(() => readdirSync(f.cache), items => !items.length);
    assert.ok(interrupted);
    assert.equal(f.calls(), 1);
    assert.equal(f.services.memoryIngestor.semanticRanker, null);
    if (action === 'dispose') await assert.rejects(f.get(), { status: 503 });
    else {
      const current = await f.get();
      assert.equal(current.selected, false);
      assert.notEqual(current.version, first.version);
      if (action === 'pause') await assert.rejects(f.install(), { status: 403 });
    }
  });
}

test('operator management never starts the UI downloader or changes selection on reset', async t => {
  let released = 0;
  const managed = { semanticRanker: { enabled: true, ready: Promise.resolve(true), dispose() { released++; } } };
  const f = fixture(t, { env: { DSH_DOTS_MEMORY_BLINK_DIR: '/operator-only' }, memoryIngestor: managed });
  const status = await f.settled();
  assert.equal(status.managed, true);
  assert.equal(status.enabled, true);
  assert.doesNotMatch(JSON.stringify(status), /operator-only/);
  await assert.rejects(f.install(), { status: 403 });
  await assert.rejects(f.send('disable'), { status: 403 });
  await f.src.reset();
  assert.equal(released, 0);
  assert.equal((await f.get()).enabled, true);
  assert.equal(f.calls(), 0);
  assert.deepEqual(readdirSync(f.home), []);
  await f.src.dispose();
  assert.equal(released, 1);
});

test('an existing linked cache component cannot redirect writes', async t => {
  const f = fixture(t);
  const elsewhere = join(f.home, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(f.home, '.local'), 'dir');
  assert.equal((await f.get()).error, 'storage');
  await f.install();
  assert.equal((await f.settled()).error, 'storage');
  assert.equal(f.calls(), 0);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('partial runtimes without a configurable memory service degrade safely', async t => {
  const f = fixture(t, { memoryIngestor: Object.freeze({}) });
  assert.equal((await f.get()).available, false);
  await assert.rejects(f.install(), { status: 403 });
  await f.src.reset();
  await f.src.dispose();
  assert.equal(f.calls(), 0);
});

test('restart with missing model never retries a download and revocation survives reopen', async t => {
  const f = fixture(t);
  const db = f.services.sqliteStore.db;
  db.exec('CREATE TABLE dots_blink_optin_v1 (id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO dots_blink_optin_v1 VALUES (1)');
  const restarted = createSources(f.services);
  restarted.start();
  try {
    const read = () => restarted.handle({ method: 'GET', query });
    const first = await until(read, s => s.phase === 'failed');
    assert.equal(first.error, 'missing');
    assert.equal(first.selected, true);
    assert.equal(first.enabled, false);
    await restarted.handle({ method: 'POST', body: { area: 'sources', action: 'disable', version: first.version } });
    assert.equal(db.prepare('SELECT 1 FROM dots_blink_optin_v1').get(), undefined);
    const next = createSources(f.services);
    next.start();
    assert.equal((await next.handle({ method: 'GET', query })).phase, 'off');
    await next.dispose();
    assert.equal(f.calls(), 0);
  } finally { await restarted.dispose(); }
});

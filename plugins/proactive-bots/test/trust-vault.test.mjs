import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer, get as httpGet } from 'node:http';
import { runInNewContext } from 'node:vm';
import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SealedSiteVault } from '../core/security/sealed-site-vault.js';
import { SecretVaultBroker } from '../core/security/vault-broker.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { createTrustVault } from '../core/trust/vault.js';

const endpoint = 'https://api.example.com/v1/quota';
const botId = 'dot-1';
const fresh = () => randomBytes(16).toString('hex');
const request = { botId, action: 'request', endpoint, kind: 'bearer' };
const publicRecords = [{ address: '93.184.216.34', family: 4 }];
function fixture(t, { dataDir = ':memory:', ...overrides } = {}) {
  const events = [];
  const calls = [];
  const redactor = new RedactionEngine();
  let time = Date.UTC(2026, 6, 1);
  const clock = () => new Date(time);
  const bots = [botId, 'dot-2'].map(id => ({ id, name: id, status: 'active', createdAt: clock().toISOString() }));
  const sealedVault = new SealedSiteVault({ redactor, clock, dataDir });
  const killSwitch = new KillSwitch();
  const repo = { getBot: async id => bots.find(b => b.id === id), listBots: async () => bots };
  const services = {
    sealedVault, repository: repo, redactor, killSwitch,
    eventBus: { publish: (...e) => events.push(e) }, auditLedger: { append: async e => events.push(e) },
  };
  const response = { statusCode: 200, json: { data: { remaining: 0 } } };
  const vault = createTrustVault(services, {
    resolve: async () => publicRecords,
    get: (url, opts, send) => {
      calls.push({ url, opts });
      const res = Readable.from([Buffer.from(response.raw ?? JSON.stringify(response.json))]);
      res.statusCode = response.statusCode;
      res.headers = { 'content-type': 'application/json' };
      queueMicrotask(() => send(res));
      return new EventEmitter();
    },
    ...overrides,
  });
  t.after(() => vault.dispose());
  const first = async () => (await vault.snapshot()).entries[0];
  const owner = async (action, opts = {}) => {
    const { id, revision } = await first();
    return vault.handle({ action: 'vault.' + action, id, revision, ...opts });
  };
  const grant = async (opts = {}, kind = 'bearer') => {
    const { entry } = await vault.agent({ ...request, kind });
    await owner('grant', { value: fresh(), ...opts });
    return entry.id;
  };
  return {
    ...services, vault, first, owner, grant, bots, response, events, calls,
    advance: days => { time += days * 86_400_000; },
    use: (id, opts) => vault.agent({ botId, action: 'use', id, ...opts }),
  };
}

test('vault request → owner-only approval → exact pinned GET → minimal result, no readback', async t => {
  const f = fixture(t);
  const { entry, visualSpec } = await f.vault.agent(request);
  assert.equal(entry.status, 'pending');
  assert.match(entry.id, /^vlt_[a-z0-9]{26}$/);
  assert.deepEqual(visualSpec.blocks, [{ type: 'vault_request', requestId: entry.id }]);
  assert.equal((await f.vault.agent(request)).entry.id, entry.id);
  assert.equal((await f.vault.snapshot()).entries.length, 1);
  await assert.rejects(() => f.use(entry.id));
  const value = fresh();
  const granted = await f.owner('grant', { value, output: 'number', field: 'data.remaining' });
  assert.equal(f.calls.length, 0);
  f.response.json.echo = value;
  const used = await f.use(entry.id);
  assert.deepEqual(used.result, { ok: true, status: 200, code: 'success', value: 0 });
  assert.equal(used.entry.status, 'exhausted');
  await assert.rejects(() => f.use(entry.id));
  assert.equal(f.calls.length, 1);
  const { url, opts } = f.calls[0];
  assert.equal(url.href, endpoint);
  assert.ok(opts.headers.Authorization === 'Bearer ' + value);
  assert.equal(opts.agent, false);
  assert.equal(opts.rejectUnauthorized, true);
  opts.lookup(url.hostname, { all: true }, (err, records) => { assert.ifError(err); assert.deepEqual(records, publicRecords); });
  opts.lookup('other.example.com', {}, err => assert.ok(err));
  const status = await f.vault.agent({ action: 'status', botId });
  assert.ok(!JSON.stringify([granted, used, f.events, status, await f.vault.snapshot()]).includes(value));
  assert.equal(status.entries[0].revision, undefined);
  assert.deepEqual(f.sealedVault.listSites(), []);
  assert.ok(!f.redactor.scrubString(value).includes(value));
  await f.owner('renew', { limit: 3, ttlDays: 7 });
  assert.equal((await f.first()).remaining, 3);
  assert.equal((await f.owner('check')).result.value, undefined);
  await f.owner('revoke');
  await assert.rejects(() => f.use(entry.id));
  assert.equal(await f.first(), undefined);
});

test('wrong caller, stale forms, expired grants, pause, re-created Dot and untrusted fields fail closed', async t => {
  const f = fixture(t);
  const id = await f.grant();
  const { revision } = await f.first();
  for (const extra of [{ endpoint }, { method: 'PUT' }, { headers: {} }, { approved: true }, { value: fresh() }, { botId: 'dot-2' }]) {
    await assert.rejects(() => f.use(id, extra));
  }
  assert.deepEqual(await f.vault.agent({ botId: 'dot-2', action: 'status' }), { entries: [] });
  await assert.rejects(() => f.vault.agent({ botId, action: 'vault.grant', id }));
  await assert.rejects(() => f.owner('renew', { endpoint: 'https://other.example.com' }));
  await assert.rejects(() => f.owner('renew', { output: 'string' }));
  await assert.rejects(() => f.owner('renew', { output: 'number', field: 'prototype.key' }));
  await assert.rejects(() => f.owner('renew', { output: 'number', field: 'account.pin' }));
  await assert.rejects(() => f.owner('grant', { value: 'bad\r\nheader' }));
  f.advance(2);
  assert.equal((await f.first()).status, 'expired');
  await assert.rejects(() => f.use(id));
  await f.owner('renew');
  await assert.rejects(() => f.vault.handle({ action: 'vault.grant', value: fresh(), id, revision }));
  f.killSwitch.globalPaused = true;
  await assert.rejects(() => f.use(id));
  f.killSwitch.globalPaused = false;
  f.bots[0].governance = { defaultMode: 'dry_run' };
  await assert.rejects(() => f.use(id));
  f.bots[0].governance = {};
  f.bots[0].createdAt = new Date(0).toISOString();
  await assert.rejects(() => f.use(id));
  assert.deepEqual(await f.vault.agent({ botId, action: 'status' }), { entries: [] });
  assert.equal((await f.first()).status, 'unbound');
  await f.owner('revoke');
  assert.equal(f.calls.length, 0);
});

test('only canonical HTTPS routes, no private DNS answers, retryable DNS failures do not debit', async t => {
  const f = fixture(t, { resolve: async () => publicRecords.concat({ address: '::1', family: 6 }) });
  for (const endpoint of ['http://api.example.com', 'https://a.example.org:444', 'https://user@example.com',
    'https://127.0.0.1', 'https://thing.local', 'https://api.example.com/../private', 'https://example.com/%2f',
    'https://example.com/path?token=x', 'https://api.example.com/path#secret', 'https://*.example.com']) {
    await assert.rejects(() => f.vault.agent({ ...request, endpoint }));
  }
  const id = await f.grant();
  assert.equal((await f.use(id)).result.code, 'dns_failed');
  assert.equal((await f.first()).remaining, 1);
  assert.equal(f.calls.length, 0);
});

test('Basic and X-API-Key header injection, refuse redirects, invalid JSON, echoed text and oversized responses', async t => {
  const f = fixture(t);
  const username = fresh();
  const value = fresh();
  const id = await f.grant({ username, value, output: 'count', limit: 5 }, 'basic');
  f.response.json = [value, username];
  assert.equal((await f.use(id)).result.value, 2);
  const encoded = Buffer.from(username + ':' + value).toString('base64');
  assert.ok(f.calls[0].opts.headers.Authorization === 'Basic ' + encoded);
  assert.ok(!f.redactor.scrubString(encoded).includes(encoded));
  for (const raw of [JSON.stringify(value), '{', ' '.repeat(262145) + '[]']) {
    f.response.raw = raw;
    assert.equal((await f.use(id)).result.code, 'unexpected_data');
  }
  f.response.statusCode = 302;
  assert.equal((await f.use(id)).result.code, 'redirect');
  assert.equal(f.calls.length, 5);
  await f.owner('revoke');
  const next = await f.grant({ value, output: 'boolean' }, 'api_key');
  f.response.statusCode = 200;
  f.response.raw = 'false';
  assert.equal((await f.use(next)).result.value, false);
  assert.ok(f.calls.at(-1).opts.headers['X-API-Key'] === value);
  assert.ok(!JSON.stringify(f.events).includes(value));
});

test('durable sealed grant shares site writes, survives restart, wipe and corruption are safe', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dots-vault-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const f = fixture(t, { dataDir });
  const value = fresh();
  const id = await f.grant({ value, limit: 2 });
  const { vaultPath, keyPath } = f.sealedVault;
  f.sealedVault.saveSiteSecret({ domain: 'other.example.com', password: fresh() });
  await f.use(id);
  const raw = readFileSync(vaultPath, 'utf8');
  assert.ok(![value, id, endpoint].some(s => raw.includes(s)));
  for (const path of [vaultPath, keyPath]) assert.equal(statSync(path).mode & 0o777, 0o600);
  f.vault.dispose();
  const g = fixture(t, { dataDir });
  assert.ok(!g.redactor.scrubString(value).includes(value));
  assert.equal((await g.first()).remaining, 1);
  assert.equal((await g.use(id)).entry.status, 'exhausted');
  assert.equal(g.sealedVault.listSites().length, 1);
  g.sealedVault.deleteSite('other.example.com');
  const pristine = readFileSync(vaultPath, 'utf8');
  const damaged = JSON.parse(pristine);
  damaged.apiEnvelope.tag = fresh();
  writeFileSync(vaultPath, JSON.stringify(damaged));
  const broken = fixture(t, { dataDir });
  assert.equal((await broken.vault.snapshot()).available, false);
  assert.throws(() => broken.sealedVault.wipeAll());
  assert.throws(() => broken.sealedVault.saveSiteSecret({ domain: 'other.example.com' }));
  writeFileSync(vaultPath, pristine);
  rmSync(keyPath);
  assert.throws(() => new SealedSiteVault({ dataDir }), /vault_corrupted/);
  const memory = fixture(t);
  await memory.grant();
  assert.equal(memory.sealedVault.wipeAll().wiped, 1);
  assert.equal(await memory.first(), undefined);
});

test('serial use, revoke while resolving, abort before header injection', async t => {
  const start = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture(t, { resolve: () => { start.resolve(); return release.promise; } });
  const id = await f.grant();
  const pending = f.use(id);
  await start.promise;
  await assert.rejects(() => f.use(id), /VAULT_BUSY/);
  await f.owner('revoke');
  release.resolve(publicRecords);
  await assert.rejects(pending);
  assert.equal(f.calls.length, 0);
  assert.equal(await f.first(), undefined);
});

test('card is bound to the current Dot, bulk revocation leaves other Dots intact', async t => {
  const f = fixture(t);
  const id = await f.grant();
  await f.vault.agent({ ...request, kind: 'api_key' });
  await f.vault.agent({ ...request, botId: 'dot-2' });
  const card = async botId => (await f.vault.handle({ action: 'vault.card', id, botId })).vault;
  assert.equal((await card(botId)).entries.length, 1);
  assert.deepEqual((await card('dot-2')).entries, []);
  assert.equal(await f.vault.revokeBot(botId), 2);
  assert.equal(await f.vault.revokeBot(botId), 0);
  assert.deepEqual((await card(botId)).entries, []);
  assert.equal((await f.first()).botId, 'dot-2');
  await assert.rejects(() => f.use(id));
});

test('loopback transport observes one authenticated GET, no redirects and immediate cancellation on revoke', async t => {
  const credential = fresh();
  const observations = [];
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = createServer((req, res) => {
    observations.push({
      method: req.method, path: req.url, authorized: req.headers.authorization === 'Bearer ' + credential,
    });
    if (observations.length === 1) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ value: 42, reflected: credential }));
    } else if (observations.length === 2) {
      res.writeHead(307, { location: '/another-route' });
      res.end();
    } else {
      res.on('close', closed.resolve);
      started.resolve();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const f = fixture(t, {
    // The test transport terminates locally. Production has no loopback switch.
    get: (url, opts, cb) => httpGet({
      host: '127.0.0.1', port: server.address().port, path: url.pathname, signal: opts.signal,
      headers: opts.headers, agent: false,
    }, cb),
  });
  const id = await f.grant({ value: credential, limit: 3, field: 'value', output: 'number' });
  assert.deepEqual((await f.use(id)).result, { ok: true, status: 200, code: 'success', value: 42 });
  assert.equal((await f.use(id)).result.code, 'redirect');
  const pending = f.use(id);
  await started.promise;
  assert.equal(await f.vault.revokeBot(botId), 1);
  await assert.rejects(pending);
  await closed.promise;
  assert.deepEqual(observations, Array(3).fill({ method: 'GET', path: '/v1/quota', authorized: true }));
  assert.ok(!JSON.stringify(f.events).includes(credential));
});

test('user interface trusts only the verified request, clears credentials before awaiting the owner route', async t => {
  const f = fixture(t);
  const { entry } = await f.vault.agent(request);
  const state = [], refs = [];
  let index = 0;
  let refIndex = 0;
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const env = {
    h, Fragment: 'fragment', dotsText: (_, en) => en, URL,
    useState(initial) {
      const cursor = index++;
      if (state[cursor] === undefined) state[cursor] = initial;
      return [state[cursor], next => { state[cursor] = next; }];
    },
    useRef(initial) { return refs[refIndex++] ??= { current: initial }; },
  };
  const src = readFileSync(new URL('../client/src/05x-trust-vault.js', import.meta.url), 'utf8');
  const { DotsApiGrant, DotsTrustVaultCard } = runInNewContext(src + '\n;({ DotsApiGrant, DotsTrustVaultCard })', env);
  const card = DotsTrustVaultCard({ store: {}, botId, block: { requestId: entry.id, endpoint: 'https://other.example.com' } });
  assert.equal(card.props.requestId, entry.id);
  assert.equal(card.props.endpoint, undefined);
  assert.equal(DotsTrustVaultCard({ store: {}, botId, block: { requestId: 'invalid' } }), null);
  const row = await f.first();
  const credential = fresh();
  let send;
  const owner = {
    tr: en => en, button: (label, onClick, disabled) => h('button', { onClick, disabled }, label),
    run(body) {
      assert.equal(refs[0].current.value.length, 0);
      send = f.vault.handle(body);
    },
  };
  const elements = node => typeof node === 'object' && node ? [node, ...node.children.flatMap(elements)] : [];
  const render = () => {
    index = refIndex = 0;
    return elements(DotsApiGrant({ owner, mode: 'grant', entry: row }));
  };
  const initial = render();
  assert.ok(!initial.some(el => el.props.type === 'password'));
  initial.find(el => el.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  const verified = render();
  const password = verified.find(el => el.props.type === 'password');
  assert.equal(password.props.value, undefined);
  assert.equal(password.props.onChange, undefined);
  let stopped = 0;
  for (const event of ['onKeyDown','onKeyUp','onPaste','onDrop','onInput']) {
    password.props[event]({ stopPropagation: () => { stopped++; } });
  }
  assert.equal(stopped, 5);
  password.props.ref.current = { value: 'Bearer ' + credential };
  verified.find(el => el.children[0] === 'Save and allow').props.onClick();
  const saved = await send;
  assert.equal(saved.vault.entries[0].status, 'ready');
  assert.ok(!JSON.stringify([saved, state, refs, f.events]).includes(credential));
  await f.use(row.id);
  assert.ok(f.calls[0].opts.headers.Authorization === 'Bearer ' + credential);
});

test('credential broker reserves per-run quota before awaiting resolution and contains provider errors', async () => {
  const value = fresh();
  const redactor = new RedactionEngine();
  const binding = {
    injectionMode: 'http_header', handle: 'quota', credentialRecordId: 'ref', allowedHosts: ['api.example.com'], maxUsesPerRun: 1,
  };
  const bot = { id: botId, capabilities: { secretBindings: [binding] } };
  const ready = Promise.withResolvers();
  let requests = 0;
  const broker = new SecretVaultBroker({
    credentials: { resolve: () => ready.promise }, redactor,
  });
  const call = (extra = {}) => broker.executeHttpWithSecret({
    bot, runId: 'r', secretHandle: 'quota', url: endpoint,
    fetchImpl: async () => { requests++; return { status: 200, text: async () => value }; }, ...extra,
  });
  const pending = call();
  await assert.rejects(() => call(), /maxUsesPerRun/);
  ready.resolve(value);
  assert.ok(!(await pending).body.includes(value));
  assert.equal(requests, 1);
  broker.clearRunUsage('r');
  await assert.rejects(() => call({ fetchImpl: async () => { throw new Error(value); } }),
    error => !String(error).includes(value));
  await assert.rejects(() => call({ runId: 'other', url: 'https://' + value + '@api.example.com' }),
    error => !String(error).includes(value));
});

test('redactor covers error metadata, keys, JSON escapes and form-encoded secrets', () => {
  const redactor = new RedactionEngine();
  const value = fresh() + ' " %+';
  redactor.registerSecret('form', value);
  const error = Object.assign(new Error(value), { name: value, code: value });
  const result = redactor.scrub({
    [value]: error, escaped: JSON.stringify(value), encoded: new URLSearchParams({ q: value }).toString(),
  });
  assert.ok(!JSON.stringify(result).includes(value.slice(0, 16)));
});

test('settings reuse the owner snapshot, select the current Dot for API access and confirm a final test request', async () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const state = [];
  let cursor = 0;
  let loads = 0;
  const env = {
    h, Fragment: 'fragment', SmallIcon: 'icon', dotsText: (_, en) => en, URL,
    useEffect: fn => { fn(); }, useRef: current => ({ current }),
    useState(initial) {
      const current = cursor++;
      if (state[current] === undefined) state[current] = initial;
      return [state[current], next => { state[current] = next; }];
    },
  };
  const src = readFileSync(new URL('../client/src/05x-trust-vault.js', import.meta.url), 'utf8');
  const { DotsTrustVault, DotsApiRequest, DotsApiEntry } = runInNewContext(src + '\n;({ DotsTrustVault, DotsApiRequest, DotsApiEntry })', env);
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node && typeof node === 'object'
    ? [node, ...node.children.flatMap(elements)] : [];
  const render = (component, props) => {
    cursor = 0;
    return elements(component(props));
  };
  const botIds = ['first', 'second'];
  const bots = botIds.map(id => ({ id, name: id, active: true }));
  const entries = botIds.map(id => ({ id, botId: id, endpoint, kind: 'bearer', status: 'ready', hasCredential: true,
    output: 'status', expiresAt: new Date().toISOString(), remaining: 1 }));
  const props = { selectedBotId: 'second', initialVault: { available: true, persistent: true, entries, bots },
    store: { api() { loads++; } } };
  const panel = render(DotsTrustVault, props);
  assert.equal(loads, 0);
  assert.deepEqual(panel.filter(node => node.type === DotsApiEntry).map(node => node.props.entry.id), ['second']);
  panel.find(node => node.children[0] === 'Show all Dots').props.onClick();
  assert.equal(render(DotsTrustVault, props).filter(node => node.type === DotsApiEntry).length, 2);
  const owner = panel.find(node => node.type === DotsApiRequest).props.owner;
  state.length = 0;
  render(DotsApiRequest, { owner }).find(node => node.children[0] === 'Add API access').props.onClick();
  const select = render(DotsApiRequest, { owner }).find(node => node.props['aria-label'] === 'Dot');
  assert.equal(select.props.value, 'second');
  assert.equal(select.children.length, 1);
  state.length = 0;
  const calls = [];
  const entryProps = { owner: { ...owner, run: body => calls.push(body) }, entry: entries[1] };
  render(DotsApiEntry, entryProps).find(node => node.children[0] === 'Test · uses 1 request').props.onClick();
  assert.equal(calls.length, 0);
  render(DotsApiEntry, entryProps).find(node => node.children[0] === 'Use the last request').props.onClick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'vault.check');
  assert.equal(calls[0].id, 'second');
});

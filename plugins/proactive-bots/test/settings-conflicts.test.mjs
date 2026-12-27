import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { buildFollowBaseline } from '../index.js';
import { DomainProactiveRepository } from '../core/storage/domain-repository.js';
import { ProactiveBotsHttpController, API_ROUTES } from '../core/transport/http-controller.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { CashGuard } from '../core/execution/cash-guard.js';

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

// Use the shipped store and form against real HTTP handlers. The only host
// boundaries here are React hooks, in-process requests and synthetic storage.
async function fixture(t) {
  const tables = new Map();
  const open = () => new DomainProactiveRepository({ table(name) {
    if (!tables.has(name)) tables.set(name, new Map());
    const table = tables.get(name);
    return {
      get: key => structuredClone(table.get(key)),
      put: (key, value) => table.set(key, structuredClone(value)),
    };
  } });
  const repository = open();
  const killSwitch = new KillSwitch({ repository });
  const cashGuard = new CashGuard({ repository, clock: () => new Date('2026-03-08T10:00:00Z') });
  const http = new ProactiveBotsHttpController({ repository, killSwitch, cashGuard });
  const requests = [];
  const fetchImpl = async (path, init) => {
    const req = new Request('http://example.test' + path, init);
    if (path === API_ROUTES.KILL_SWITCH) return http.handleKillSwitch(req);
    assert.equal(path, API_ROUTES.SETTINGS);
    const response = await http.handleSettings(req);
    requests.push({ ...JSON.parse(init.body || '{}'), status: response.status });
    return response;
  };
  let factory, cursor;
  const slots = [];
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef(initial) { return react.useState(() => ({ current: initial }))[0]; },
    useEffect() {}, useMemo: fn => fn(), useCallback: fn => fn(),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  runInNewContext(client, {
    window: { __ModuleLoader__: { load: spec => { factory = spec.factory; } } },
    structuredClone, URL, URLSearchParams, setTimeout, clearTimeout,
  });
  const plugin = factory(() => react);
  const store = new plugin.DotsClientStore({ fetchImpl });
  t.after(() => store.dispose());
  const follow = settings => store.applyFrame({ type: 'settings/updated', payload: { settings } });
  follow(await repository.getSettings());
  const page = () => {
    cursor = 0;
    const nodes = [];
    function visit(node) {
      if (!node?.type) return;
      nodes.push(node);
      node.children.forEach(visit);
    }
    visit(plugin.DotsSettingsPage({ store, view: 'page' }));
    return {
      field: label => nodes.find(n => n.props['aria-label'] === store.t(label)).props,
      click: label => nodes.find(n => n.type === 'button' && n.children.includes(store.t(label))).props.onClick(),
    };
  };
  return { store, page, repository, cashGuard, requests, follow, reopen: () => open().getSettings() };
}

test('pause, resume and spending updates allow the next save and survive reopening storage', async t => {
  const { store, cashGuard, requests, reopen } = await fixture(t);
  for (const [action, paused] of [['pause_all', true], ['resume_all', false]]) {
    await store.toggleKillSwitch(action);
    await store.saveSettings({ uiTheme: paused ? 'nordic_kelp' : 'pearl_sand' });
    assert.equal((await reopen()).globalPaused, paused);
  }
  cashGuard.recordSpend({ provider: 'openai', usd: 0.21 });
  await cashGuard._persistChain;
  await store.saveSettings({ responseTone: 'calm' });
  assert.deepEqual(requests.map(r => r.status), [409, 200, 200, 409, 200, 200, 409, 200, 200]);
  assert.ok(requests.filter(r => r.settings).every(r => Object.keys(r.settings).length === 1));
  const persisted = await reopen();
  assert.equal(persisted.uiTheme, 'pearl_sand');
  assert.equal(persisted.responseTone, 'calm');
  assert.equal(persisted.dailySpendLedger['2026-03-08'], 0.21);
  assert.equal(store.state.settings.revision, persisted.revision);
});

test('a concurrent edit to the same field refreshes the store without overwriting the winner', async t => {
  const { store, requests, repository, reopen, follow } = await fixture(t);
  const stale = await reopen();
  await repository.saveSettings({ responseTone: 'direct' });
  await assert.rejects(store.saveSettings({ responseTone: 'calm' }), { status: 409 });
  assert.deepEqual(requests.map(r => r.status), [409, 200]);
  follow(stale);
  store.applyFrame({ type: 'baseline', payload: { settings: stale } });
  assert.equal(store.state.settings.responseTone, 'direct');
  assert.equal((await reopen()).responseTone, 'direct');
});

test('integration fields merge with sibling edits but the form keeps a conflicting draft until reviewed', async t => {
  const { store, page, repository, reopen, follow, requests } = await fixture(t);
  const field = () => page().field('settings.mcpDefaultServers');
  field().onChange({ target: { value: 'first' } });
  await repository.saveSettings({ integrations: { mcp: { excludedServers: ['second'] } } });
  await page().click('actions.save');
  const saved = await reopen();
  assert.deepEqual(saved.integrations.mcp, { defaultServers: ['first'], excludedServers: ['second'] });
  assert.deepEqual(requests.map(r => r.status), [409, 200, 200]);
  field().onChange({ target: { value: 'local' } });
  follow(await repository.saveSettings({ integrations: { mcp: { defaultServers: ['other'] } } }));
  await page().click('actions.save');
  assert.equal(store.state.toast.tone, 'error');
  assert.equal(field().value, 'local');
  assert.deepEqual((await reopen()).integrations.mcp.defaultServers, ['other']);
  assert.equal(requests.length, 3, 'a known conflict needs no POST');
  await page().click('actions.discard');
  assert.equal(field().value, 'other');
});

test('HTTP and follow snapshots keep the integration overrides and revision from one read', async () => {
  let reads = 0;
  const repository = {
    async getSettings() { return { revision: ++reads, integrations: { identity: { instanceName: String(reads) } } }; },
    async listBots() { return []; }, async listApprovals() { return []; },
    async listMissions() { return []; }, async listDeliveries() { return []; },
  };
  const runtime = {
    repository, killSwitch: new KillSwitch({ repository }),
    async getEffectiveSettings(stored) {
      return { ...(stored ?? await repository.getSettings()), defaultTimezone: 'Europe/Berlin' };
    },
    resolveIntegrationsFor: settings => settings.integrations,
  };
  const controller = new ProactiveBotsHttpController(runtime);
  const res = await controller.handleSettings(new Request('http://example.test' + API_ROUTES.SETTINGS));
  for (const { settings } of [await res.json(), await buildFollowBaseline(runtime)]) {
    assert.equal(settings.defaultTimezone, 'Europe/Berlin');
    assert.equal(settings.integrations.identity.instanceName, String(settings.revision));
  }
  assert.equal(reads, 2);
});

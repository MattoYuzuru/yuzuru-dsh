import test from 'node:test';
import assert from 'node:assert/strict';
import { BackgroundBudget, residentMiB } from '../core/trust/browser-budget.js';
import { assertPublicAnswers } from '../core/security/browser-boundary.js';
import { readPublicPage } from '../core/execution/public-page-reader.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { SiteAccess } from '../core/security/site-access.js';

function setup(t) {
  const values = { memory: 200, cpu: 0, exited: 0, closed: 0, time: 0, root: 42, probes: 0 };
  const budget = new BackgroundBudget({
    clock: () => values.time, intervalMs: 120_000,
    memory: async (root, ids) => {
      values.probes++;
      assert.equal(root, 42);
      assert.deepEqual(ids, [42, 43]);
      return values.memory;
    },
  });
  const proc = {
    background: true, profile: {}, child: { pid: 42 },
    pipe: { connect: () => ({
      close: () => { values.closed++; },
      send: async method => {
        assert.equal(method, 'SystemInfo.getProcessInfo');
        return { processInfo: [{ type: 'browser', id: values.root, cpuTime: 0 },
          { type: 'renderer', id: 43, cpuTime: values.cpu }] };
      },
    }) },
  };
  const begin = (target = proc) => budget.start(target, () => { values.exited++; });
  const tick = async (delta = 0, memory = 200) => {
    values.time += 4000;
    values.cpu += delta;
    values.memory = memory;
    await budget.sample();
  };
  t.after(() => budget.stop(proc));
  return { values, budget, proc, begin, tick };
}

test('CPU and resident memory overages must persist. Stop once, cool down for a minute, clear sampling on idle', async t => {
  for (const reason of ['cpu', 'memory']) {
    const { values, budget, proc, begin, tick } = setup(t);
    const high = () => reason === 'cpu' ? tick(8) : tick(0.1, 1000);
    begin();
    await tick();
    await high();
    assert.equal(budget.limited, false);
    await tick(1);
    assert.equal(budget.status().cpuPercent, 25);
    await high();
    assert.equal(values.exited, 0);
    await high();
    assert.equal(values.exited, 1);
    assert.equal(values.closed, 1);
    assert.equal(budget.status().limitedBy, reason);
    assert.equal(budget.status().cooldownSeconds, 60);
    values.time += 60_001;
    assert.equal(budget.limited, false);
    begin();
    await tick();
    budget.stop(proc);
    assert.equal(values.closed, 2);
    assert.equal(budget.status().cpuPercent, undefined);
  }
});

test('manual windows, external processes and mixed process lists do not provide data to the monitor', async t => {
  const { values, budget, proc, begin, tick } = setup(t);
  for (const patch of [{ background: false }, { profile: null }, { child: {} }]) {
    begin({ ...proc, ...patch });
    assert.ok(!budget.watch);
  }
  begin();
  values.root = 900;
  await tick(10, 3000);
  await tick(10, 3000);
  assert.equal(values.probes, 0);
  assert.equal(values.exited, 0);
  const fake = async (command, args) => {
    assert.equal(command, '/bin/ps');
    assert.deepEqual(args, ['-p', '42,43,44,55', '-o', 'pid=,ppid=,rss=']);
    return { stdout: ' 42  1  1024\n43  42  2048\n44  43  3072\n55  12  4096\n' };
  };
  assert.equal(await residentMiB(42, [42,43,44,55], fake), 6);
  assert.equal(await residentMiB(42, [42,'-e'], fake), null);
  assert.equal(await residentMiB(42, [43], fake), null);
});

test('aborted public and authenticated DNS waits do not start a later request', async () => {
  const lookup = Promise.withResolvers();
  let requests = 0;
  const controller = new AbortController();
  const options = { url: 'https://portal.example.org/', redactor: new RedactionEngine(),
    signal: controller.signal, resolve: () => lookup.promise, get: () => { requests++; } };
  const read = readPublicPage(options);
  controller.abort();
  await assert.rejects(read, { name: 'AbortError' });
  lookup.resolve([{ address: '93.184.216.34' }]);
  assert.equal(requests, 0);
  for (const result of [[null], {}, [{ address: '2001:4860:4860::8888%en0' }], Array(129).fill({ address: '93.184.216.34' })]) {
    await assert.rejects(() => assertPublicAnswers('portal.example.org', () => result), /BROWSER_PUBLIC_DNS_REQUIRED/);
  }
});

test('all Dots share the managed browser task ceiling and respect the background cooldown', async () => {
  const managed = { endpoint: '', budget: { limited: true } };
  const sites = new SiteAccess({ browserAuth: { managed } });
  const bot = { id: 'dot', status: 'active', capabilities: { browser: { mode: 'local_agent_chrome', maxConcurrentTabs: 4 } } };
  const input = { bot, u: new URL('https://portal.example.org/'), grant: { profile: 'dedicated' }, channel: 'local' };
  assert.equal((await sites._visit(input)).code, 'BROWSER_RESOURCE_LIMIT');
  managed.budget.limited = false;
  sites.active.add({ managedTask: true, botId: 'other' });
  sites.active.add({ managedTask: true, botId: 'another' });
  await assert.rejects(() => sites._visit(input), /BROWSER_BUSY/);
});

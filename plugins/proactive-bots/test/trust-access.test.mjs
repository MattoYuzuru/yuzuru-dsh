import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { buildPrimeManifest } from '../core/domain/prime-bootstrap.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { AuditLedger } from '../core/security/audit-ledger.js';
import { RiskPolicyGate } from '../core/security/policy-gate.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { SealedSiteVault } from '../core/security/sealed-site-vault.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { ActuationGateway } from '../core/execution/actuation-gateway.js';
import { createFeature } from '../core/features/trust.js';
import { evaluateManifestToolCall } from '../core/execution/bot-runner.js';

const botId = 'bot_prime';
const app = 'com.example.Notes';
const url = 'https://portal.example.org/home';
const grants = {
  filesystem: { mode: 'read_only', allowedRoots: ['~/Projects'] },
  browser: { mode: 'hybrid', allowedDomains: ['portal.example.org'], maxConcurrentTabs: 1 },
  computerUse: { enabled: true, allowedBundleIds: [app] },
  shell: { enabled: true, mode: 'read_only', commandAllowlist: ['pwd'] },
  mcpServers: ['telegram'],
};
async function setup(t, overrides = {}) {
  const repository = new MemoryProactiveRepository();
  const redactor = new RedactionEngine();
  const sqliteStore = new SqliteDendremStore();
  const auditLedger = new AuditLedger({ repository, redactor });
  const policyGate = new RiskPolicyGate({ repository, redactor, auditLedger });
  const eventBus = new ProactiveEventBus();
  const killSwitch = new KillSwitch({ repository, policyGate, eventBus });
  const actuationGateway = new ActuationGateway({ killSwitch });
  const sealedVault = new SealedSiteVault({ redactor });
  const services = { repository, redactor, sqliteStore, auditLedger, killSwitch, policyGate, eventBus, sealedVault,
    actuationGateway, env: { DSH_DOTS_BROWSER_CLOUD_URL: 'https://daemon.example.org', DSH_DOTS_AUTH_FILE: '/test/only' },
    integrations: { mcp: { excludedServers: ['blocked'], defaultServers: ['telegram'] } },
    ctx: { localMcpScope: { setAgentPolicy() {} } } };
  const bot = await repository.saveBot(buildPrimeManifest());
  const calls = [];
  const computer = { invoke: async body => {
    calls.push(body.operation);
    if (body.operation === 'inspect') return { ok: true, accessibility: true, apps: [app, 'com.apple.keychainaccess'] };
    if (body.operation === 'controls') return { ok: true, buttons: ['Search', 'Send', 'Password', 'Approve'], privateValues: ['no'] };
    return { ok: true };
  } };
  const feature = createFeature(services, { computer, ...overrides });
  const owner = body => feature.handle({ method: 'POST', body });
  const snapshot = () => feature.handle({ method: 'GET' });
  const invoke = (args, opts) => feature.agent({ botId, args, ...opts });
  const record = () => repository.getBot(botId);
  const permissions = async (patch = grants) => owner({ action: 'permissions', botId, revision: (await record()).revision, patch });
  const decide = async ({ approvalId }) => {
    const { stepUpToken } = await policyGate.issueStepUpChallenge(approvalId);
    return policyGate.decideApproval(approvalId, { decision: 'approved', stepUpToken });
  };
  const approve = async request => feature.applyApproved(await decide(request));
  t.after(async () => { await feature.dispose(); await actuationGateway.dispose(); sqliteStore.close(); });
  return { ...services, feature, owner, snapshot, invoke, record, permissions, decide, approve, bot, calls };
}

test('permission review changes real worker guards only after owner step-up, prevents stale and repeated approvals', async t => {
  const f = await setup(t);
  const request = await f.permissions();
  assert.equal((await f.record()).capabilities.computerUse.enabled, false);
  assert.equal(request.executed, false);
  await assert.rejects(() => f.policyGate.decideApproval(request.approvalId, { decision: 'approved' }));
  const decision = await f.decide(request);
  assert.deepEqual(await f.feature.applyApproved(decision), { revision: 2 });
  await assert.rejects(() => f.feature.applyApproved(decision));
  const updated = await f.record();
  const guard = (toolName, toolArgs) => evaluateManifestToolCall({ bot: updated, toolName, toolArgs }).allowed;
  assert.equal(guard('mcp__mcp__call', { server: 'telegram' }), true);
  assert.equal(guard('mcp__mcp__call', { server: 'other' }), false);
  assert.equal(guard('bash', { command: 'pwd' }), true);
  assert.equal(guard('bash', { command: 'date' }), false);
  assert.equal(guard('write_file', { path: '~/Projects/example' }), false);
  assert.equal(guard('bot_browser', { url }), true);
  assert.equal(guard('bot_browser', { url: 'https://other.example.org/' }), false);
  const prompt = await f.feature.prompt(updated);
  assert.match(prompt, /telegram/);
  assert.doesNotMatch(prompt, /blocked|\/test\/only/);
  const stale = await f.permissions();
  await f.repository.patchBot(botId, current => ({ ...current, name: 'Changed' }));
  await assert.rejects(() => f.approve(stale), /ACCESS_CHANGED/);
  assert.equal((await f.auditLedger.verifyChain()).valid, true);
});

test('owner patch validation rejects hidden scopes, public URLs as hosts, sensitive apps and empty allowlists', async t => {
  const f = await setup(t);
  for (const patch of [
    {}, { secretBindings: [] }, { mcpServers: ['blocked'] }, { mcpServers: ['*'] },
    { browser: { ...grants.browser, allowedDomains: ['https://portal.example.org'] } },
    { browser: { ...grants.browser, allowedDomains: [] } },
    { filesystem: { ...grants.filesystem, allowedRoots: ['/'] } },
    { filesystem: { ...grants.filesystem, allowedRoots: ['~/Work/..'] } },
    { shell: { ...grants.shell, commandAllowlist: [] } },
    { computerUse: { ...grants.computerUse, allowedBundleIds: ['com.apple.KeychainAccess'] } },
    { computerUse: { ...grants.computerUse, deniedBundleIds: [] } },
  ]) await assert.rejects(() => f.permissions(patch));
  assert.deepEqual(await f.repository.listApprovals(), []);
  await assert.rejects(() => f.invoke({ action: 'status', botId: 'other' }));
  await assert.rejects(() => f.invoke({ action: 'request', value: randomUUID() }));
  await assert.rejects(() => f.invoke({ action: 'permissions', patch: grants }));
  await assert.rejects(() => f.invoke({ action: 'status' }, { botId: undefined }));
});

test('computer inspection is explicit, actual press requires exact live grant and one owner action', async t => {
  const f = await setup(t);
  const action = { action: 'computer', bundleId: app, operation: 'press', label: 'Search' };
  await assert.rejects(() => f.invoke(action));
  await f.approve(await f.permissions());
  assert.equal((await f.snapshot()).host.computer.accessibility, null);
  assert.deepEqual(f.calls, []);
  assert.deepEqual((await f.owner({ action: 'computer.inspect' })).apps, [app]);
  assert.deepEqual((await f.invoke({ action: 'computer', bundleId: app, operation: 'controls' })).buttons, ['Search']);
  await assert.rejects(() => f.invoke({ ...action, label: 'Send' }));
  await assert.rejects(() => f.invoke({ ...action, bundleId: 'com.other.app' }));
  await assert.rejects(() => f.invoke(action, { readOnly: true }));
  const proposal = await f.invoke(action);
  assert.deepEqual(f.calls, ['inspect','controls']);
  const decision = await f.decide(proposal);
  const results = await Promise.allSettled([f.feature.applyApproved(decision), f.feature.applyApproved(decision)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual(f.calls, ['inspect','controls','press']);
  assert.equal(f.actuationGateway.computerUse.activeHolder, null);
  await assert.rejects(() => f.invoke(action), /APP_READ_CONTROLS_FIRST/);
  await f.invoke({ action: 'computer', bundleId: app, operation: 'controls' });
  const pending = await f.invoke(action);
  await f.owner({ action: 'revoke', scope: 'computerUse', botId, revision: 2 });
  await assert.rejects(() => f.approve(pending), /ACCESS_CHANGED/);
  await assert.rejects(() => f.invoke(action));
});

test('cloud delegation checks exact origin + page + daemon, blocks reads on revocation and cancels in-flight calls', async t => {
  const calls = [];
  const started = Promise.withResolvers();
  let hold = false;
  const f = await setup(t, { cloud: { read: async opts => {
    calls.push(opts.binding ? 'read' : 'verify');
    if (!opts.binding) return { ok: true, binding: 'b'.repeat(64) };
    if (hold) { started.resolve(); await new Promise(resolve => opts.signal.addEventListener('abort', resolve, { once: true })); }
    return { ok: true, text: 'Schedule', origin: new URL(url).origin, ignored: randomUUID() };
  } } });
  await f.approve(await f.permissions());
  const read = () => f.invoke({ action: 'cloud_read', url });
  await assert.rejects(read);
  await assert.rejects(() => f.owner({ action: 'cloud.verify', botId, revision: 2, url: url + '?id=1' }));
  await f.approve(await f.owner({ action: 'cloud.verify', botId, revision: 2, url }));
  assert.deepEqual((await f.invoke({ action: 'status' })).access.browser.cloudPages, [url]);
  const res = await read();
  assert.equal(res.text, 'Schedule');
  assert.equal(res.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(res.ignored, undefined);
  await assert.rejects(() => f.invoke({ action: 'cloud_read', url: url + '/different' }));
  f.env.DSH_DOTS_BROWSER_CLOUD_URL = 'https://other.example.org';
  await assert.rejects(read);
  f.env.DSH_DOTS_BROWSER_CLOUD_URL = 'https://daemon.example.org';
  hold = true;
  const held = assert.rejects(read);
  await started.promise;
  await f.owner({ action: 'revoke', botId, revision: 2, scope: 'cloud', url });
  await held;
  await assert.rejects(read);
  assert.deepEqual(calls, ['verify','read','read']);
});

test('pause blocks new work but owner can revoke all including pending API inputs', async t => {
  const f = await setup(t);
  await f.approve(await f.permissions());
  const query = { action: 'request', kind: 'bearer', endpoint: 'https://api.example.org/report' };
  const requested = await f.invoke(query);
  assert.equal(requested.entry.status, 'pending');
  assert.equal((await f.snapshot()).vault.entries.length, 1);
  await f.killSwitch.triggerGlobal();
  await assert.rejects(() => f.invoke(query));
  await assert.rejects(() => f.permissions());
  const current = await f.record();
  await f.owner({ action: 'revoke', scope: 'all', botId, revision: current.revision });
  const snapshot = await f.snapshot();
  assert.equal(snapshot.vault.entries.length, 0);
  assert.deepEqual(snapshot.bots[0].capabilities.mcpServers, []);
  assert.equal(snapshot.bots[0].capabilities.browser.mode, 'none');
  assert.equal(snapshot.bots[0].capabilities.filesystem.mode, 'none');
  assert.equal(snapshot.bots[0].capabilities.shell.enabled, false);
  assert.equal(snapshot.bots[0].capabilities.computerUse.enabled, false);
});

test('owner editor stages maximum permissions locally and needs explicit consent before making the scoped request', async t => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const f = await setup(t);
  const { bots, host } = await f.snapshot();
  let idx = 0;
  let submitted;
  const state = [];
  const env = {
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    SmallIcon: 'icon', Switch: 'switch', Fragment: 'fragment',
    useState(initial) {
      const current = idx++;
      if (state[current] === undefined) state[current] = initial;
      return [state[current], next => {
        state[current] = typeof next === 'function' ? next(state[current]) : next;
      }];
    },
  };
  const src = readFileSync(new URL('../client/src/05x-trust.js', import.meta.url), 'utf8');
  const renderComponent = runInNewContext(src + '\n;DotsTrustEditor', env);
  function render() {
    idx = 0;
    const tree = renderComponent({
      bot: bots[0], host, busy: false, tr: (en, ru) => ru, apps: [app], perform: async data => { submitted = data; return true; },
    });
    const nodes = [];
    function walk(node) {
      if (!node?.type) return;
      nodes.push(node); node.children.flat().forEach(walk);
    }
    walk(tree);
    return nodes;
  }
  const button = label => render().find(node => node.type === 'button' && node.children.includes(label));
  button('Расширенный').props.onClick();
  assert.equal(submitted, undefined);
  button('Проверить изменения').props.onClick();
  assert.equal(button('Подтвердить и применить').props.disabled, true);
  assert.equal(submitted, undefined);
  render().find(node => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  assert.equal(button('Подтвердить и применить').props.disabled, false);
  button('Подтвердить и применить').props.onClick();
  assert.equal(submitted.action, 'permissions');
  assert.equal(submitted.patch.filesystem.mode, 'full_home');
  assert.equal(submitted.patch.shell.mode, 'unrestricted');
  assert.equal(submitted.patch.computerUse, undefined);
  const updated = JSON.parse(JSON.stringify(submitted.patch));
  await f.approve(await f.permissions(updated));
  const result = await f.record();
  assert.equal(result.capabilities.filesystem.mode, 'full_home');
  assert.ok(result.capabilities.filesystem.deniedPaths.includes('~/.dsh'));
  assert.ok(result.capabilities.filesystem.deniedPaths.includes('~/Library/Application Support/Google/Chrome'));
});

test('authorized cloud interaction binds one exact read to one approval and one sanitized result, revoked pages invalidate re-grants', async t => {
  const calls = [];
  const controls = [{ action: 'click', label: 'Next page' }, { action: 'fill', label: 'Filter' }];
  const f = await setup(t, { cloud: { read: async opts => {
    if (!opts.binding) return { ok: true, binding: 'b'.repeat(64) };
    if (opts.interaction) calls.push(opts.interaction);
    return { ok: true, origin: new URL(url).origin, actionsTaken: opts.interaction ? 1 : 0,
      text: opts.interaction ? 'Schedule 2' : 'Schedule 1', controls: opts.interaction ? [] : controls,
      irrelevant: true };
  } } });
  await f.approve(await f.permissions());
  const verify = () => f.owner({ action: 'cloud.verify', botId, revision: 2, url });
  await f.approve(await verify());
  const read = () => f.invoke({ action: 'cloud_read', url });
  const click = { action: 'cloud_control', url, operation: 'click', label: 'Next page' };
  const proposal = () => f.invoke(click);
  await assert.rejects(proposal, /CLOUD_READ_CONTROL_FIRST/);
  assert.deepEqual((await read()).controls, controls);
  for (const patch of [{ filter: 'Text' }, { label: 'Other' }, { url: url + '/different' }, { operation: 'fill', label: 'Filter' },
    { operation: 'fill', label: 'Filter', filter: '123456' }, { operation: 'fill', label: 'Filter', filter: 'password' }]) {
    await assert.rejects(() => f.invoke({ ...click, ...patch }));
  }
  await assert.rejects(() => f.invoke(click, { readOnly: true }));
  const req = await proposal();
  assert.equal((await proposal()).approvalId, req.approvalId);
  assert.equal(calls.length, 0);
  const approved = await f.decide(req);
  assert.equal(approved.riskTier, 'L4');
  assert.equal((await f.feature.applyApproved(approved)).executed, true);
  assert.deepEqual(calls, [{ control: controls[0], approvalId: req.approvalId, expiresAt: Date.parse(approved.expiresAt) }]);
  await assert.rejects(proposal);
  await assert.rejects(() => f.feature.applyApproved(approved));
  const take = id => f.invoke({ action: 'cloud_result', id });
  await assert.rejects(() => take('other-id'));
  const result = await take(req.approvalId);
  assert.equal(result.text, 'Schedule 2');
  assert.equal(result.irrelevant, undefined);
  assert.equal(result.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  await assert.rejects(() => take(req.approvalId));
  await read();
  const fill = await f.invoke({ ...click, operation: 'fill', label: 'Filter', filter: 'Алгебра' });
  await f.approve(fill);
  assert.deepEqual(calls[1].control, { ...controls[1], filter: 'Алгебра' });
  const pending = await verify();
  await f.owner({ action: 'revoke', scope: 'cloud', botId, revision: 2, url });
  await assert.rejects(() => take(fill.approvalId));
  await assert.rejects(() => f.approve(pending), /ACCESS_CHANGED/);
  assert.deepEqual((await f.snapshot()).bots[0].cloudPages, []);
  const status = await f.invoke({ action: 'status' });
  assert.deepEqual(status.access.commands, ['pwd']);
  assert.deepEqual(status.access.roots, ['~/Projects']);
});

test('status distinguishes optional host services, explicit L4 simulation and current Dot permissions', async t => {
  const repository = new MemoryProactiveRepository();
  const original = buildPrimeManifest();
  original.capabilities.mcpServers = ['telegram'];
  original.governance.riskOverrides.L4 = 'dry_run';
  await repository.saveBot(original);
  const feature = createFeature({ repository, redactor: new RedactionEngine(),
    lmsConnector: { enabled: true, isConfigured: () => false, domain: 'school.example.org' } });
  t.after(() => feature.dispose());
  const state = await feature.agent({ botId, args: { action: 'status' } });
  assert.deepEqual(state.api, []);
  assert.equal(state.access.mcp.telegram, false);
  assert.equal(state.access.lms, 'school.example.org');
  for (const issue of ['mcp_scope_missing', 'api_unavailable', 'lms_profile_missing', 'actions_simulated']) {
    assert.ok(state.access.issues.includes(issue));
  }
  await assert.rejects(() => feature.agent({ botId, args: { action: 'computer', bundleId: app, operation: 'focus' } }), /ACCESS_READ_ONLY/);
  assert.equal((await feature.handle({ method: 'GET' })).vault.available, false);
});

test('owner can find only approved-domain cloud pages and independently verify a signed-in profile', async t => {
  let reply = { ok: true, binding: 'b'.repeat(64) };
  const f = await setup(t, { cloud: { read: async opts => {
    if (opts.discover) return { ok: true, pages: [url, url, 'https://elsewhere.example.org/', url + '?id=1', url + '#name', 'bad'] };
    return reply;
  } } });
  await f.approve(await f.permissions());
  const owner = (action, opts = {}) => f.owner({ action, botId, revision: 2, ...opts });
  const check = () => owner('cloud.check', { url });
  const sessions = async () => (await f.invoke({ action: 'status' })).access.browser.cloudSessions;
  await assert.rejects(() => f.invoke({ action: 'cloud.discover' }));
  assert.deepEqual((await owner('cloud.discover')).pages, [url]);
  assert.deepEqual(await sessions(), []);
  await assert.rejects(check);
  await f.approve(await owner('cloud.verify', { url }));
  assert.equal((await sessions())[0].state, 'ready');
  assert.equal((await check()).session.state, 'ready');
  assert.equal((await sessions())[0].state, 'ready');
  reply = { ok: false, code: 'AUTH_REQUIRED' };
  assert.equal((await check()).session.state, 'sign_in');
  const read = await f.invoke({ action: 'cloud_read', url });
  assert.equal(read.code, 'AUTH_REQUIRED');
  assert.equal((await sessions())[0].state, 'sign_in');
  reply = { ok: true, binding: 'a'.repeat(64) };
  assert.equal((await check()).session.state, 'changed');
  assert.equal((await check()).session.state, 'changed');
  await f.approve(await owner('cloud.verify', { url }));
  assert.equal((await check()).session.state, 'ready');
  await owner('revoke', { scope: 'cloud', url });
  assert.deepEqual(await sessions(), []);
});

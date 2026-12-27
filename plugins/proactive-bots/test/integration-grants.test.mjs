import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';
import { planIntegrationGrants, narrowIntegrationGrants } from '../core/domain/integration-grants.js';

const botId = 'bot_prime';
const post = (name, body) => new Request('http://dsh.internal/api/proactive-bots/' + name, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

async function setup(t) {
  const rt = await createProactiveBotsRuntime({}, {}, { env: {} });
  t.after(() => rt.dispose());
  const repo = rt.repository;
  const pending = async () => (await repo.listApprovals({ botId, status: 'pending' }))
    .filter(a => a.actionType === 'integration.defaults_reconcile');
  const save = async (defaultServers, identity = {}) => {
    const response = await rt.http.handleSettings(post('settings', {
      settings: { integrations: { mcp: { defaultServers }, identity } },
    }));
    assert.equal(response.status, 200);
    return pending();
  };
  const approve = async a => (await rt.http.handleApprovals(post('approvals', {
    approvalId: a.id, decision: 'approved',
  }))).status;
  return { repo, save, pending, approve, bot: () => repo.getBot(botId) };
}

test('replacing defaults withdraws old scopes before showing the new prompt, also after a rejected grant', async t => {
  const { save, bot, approve, repo } = await setup(t);
  const old = { workspaceRoots: ['/tmp/dots-one'], shellAllowlist: ['ls'] };
  const next = { workspaceRoots: ['/tmp/dots-two'], shellAllowlist: ['pwd'] };
  const [first] = await save(['calendar', 'mail'], old);
  assert.equal(await approve(first), 200);
  const [second] = await save(['calendar', 'drive'], next);
  const waiting = (await bot()).capabilities;
  assert.deepEqual(waiting.mcpServers, ['calendar']);
  assert.deepEqual(waiting.filesystem.allowedRoots, []);
  assert.deepEqual(waiting.shell.commandAllowlist, []);
  assert.deepEqual(waiting.integrationDefaults, { workspaceRoots: [], shellAllowlist: [], mcpServers: ['calendar'] });
  assert.equal(second.pendingOperation.expectedRevision, (await bot()).revision);
  const again = await save(['calendar', 'drive'], next);
  assert.deepEqual(again.map(a => a.id), [second.id]);
  assert.equal(await approve(second), 200);
  const allowed = (await bot()).capabilities;
  assert.deepEqual(allowed.mcpServers, ['calendar', 'drive']);
  assert.deepEqual(allowed.filesystem.allowedRoots, next.workspaceRoots);
  assert.deepEqual(allowed.shell.commandAllowlist, next.shellAllowlist);
  assert.deepEqual(allowed.integrationDefaults, { ...next, mcpServers: ['calendar', 'drive'] });
  const [third] = await save(['new'], old);
  assert.ok(third);
  await repo.saveApproval({ ...third, status: 'rejected' });
  assert.deepEqual((await bot()).capabilities.mcpServers, []);
});

test('obsolete prompts fail even after returning to exactly the same configuration', async t => {
  const { save, bot, approve, repo } = await setup(t);
  const [old] = await save(['mail']);
  const rev = (await bot()).revision;
  assert.deepEqual(await save([]), []);
  const [next] = await save(['mail']);
  assert.notEqual(next.id, old.id);
  assert.equal((await bot()).revision, rev);
  assert.equal((await repo.getApproval(old.id)).status, 'expired');
  assert.equal(await approve(old), 409);
  assert.deepEqual((await bot()).capabilities.mcpServers, []);
  assert.equal(await approve(next), 200);
});

test('a configuration change that arrives just before the queued bot mutation prevents the grant', async t => {
  const { save, repo, approve, bot } = await setup(t);
  const [grant] = await save(['mail']);
  const apply = repo.patchBot.bind(repo);
  repo.patchBot = async (...args) => {
    await repo.saveSettings({ integrations: { mcp: { defaultServers: ['calendar'] } } });
    return apply(...args);
  };
  assert.equal(await approve(grant), 409);
  assert.deepEqual((await bot()).capabilities.mcpServers, []);
  assert.equal((await repo.getApproval(grant.id)).applicationStatus, 'apply_failed');
});

test('a new request replaces an unstamped legacy grant and keeps direct grants independent of defaults', async t => {
  const { save, repo, bot, approve } = await setup(t);
  await repo.patchBot(botId, b => ({ ...b, capabilities: { ...b.capabilities, mcpServers: ['explicit'] } }));
  const [legacy] = await save(['explicit', 'calendar']);
  delete legacy.pendingOperation.expectedRevision;
  delete legacy.pendingOperation.expectedCreatedAt;
  legacy.spec.pendingOperation = legacy.pendingOperation;
  await repo.saveApproval(legacy);
  const grants = await save(['explicit', 'calendar']);
  assert.equal(grants.length, 1);
  assert.notEqual(grants[0].id, legacy.id);
  assert.equal(await approve(legacy), 409);
  assert.equal(await approve(grants[0]), 200);
  assert.deepEqual((await bot()).capabilities.integrationDefaults.mcpServers, ['calendar']);
  assert.deepEqual(await save([]), []);
  assert.deepEqual((await bot()).capabilities.mcpServers, ['explicit']);
});

test('dropping the last program in an inherited legacy unrestricted list cannot enable unlimited execution', () => {
  const bot = { capabilities: {
    integrationDefaults: { shellAllowlist: ['ls'] },
    shell: { enabled: true, mode: 'unrestricted', commandAllowlist: ['ls'] },
  } };
  const { narrowing } = planIntegrationGrants(bot, { workspaceRoots: [], shellAllowlist: [], mcpServers: [] });
  assert.equal(narrowIntegrationGrants(bot, narrowing).capabilities.shell.enabled, false);
});

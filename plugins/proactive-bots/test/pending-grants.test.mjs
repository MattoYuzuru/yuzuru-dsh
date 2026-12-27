import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { DomainProactiveRepository } from '../core/storage/domain-repository.js';
import { RiskPolicyGate } from '../core/security/policy-gate.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { SealedSiteVault } from '../core/security/sealed-site-vault.js';
import { createPrimeToolHandlers } from '../core/prime/prime-tools.js';
import { ProactiveBotsHttpController } from '../core/transport/http-controller.js';
import { createFeature } from '../core/features/trust.js';

const clock = () => new Date('2026-02-01T10:00:00.001Z');
const first = 'first.training.test';
const second = 'second.training.test';
const browser = (...allowedDomains) => ({ mode: 'local_agent_chrome', allowedDomains });

function domainRepository() {
  const tables = new Map();
  return new DomainProactiveRepository({
    table(name) {
      if (!tables.has(name)) {
        const rows = new Map();
        tables.set(name, { get: key => structuredClone(rows.get(key)), put: (key, value) => rows.set(key, structuredClone(value)),
          entries: () => [...rows.entries()], delete: key => rows.delete(key) });
      }
      return tables.get(name);
    },
  }, null, { clock });
}

async function setup(t, repository) {
  const initial = await repository.saveBot({ id: 'dot', name: 'Training', status: 'active', capabilities: { browser: browser(first) } });
  const botId = initial.id;
  const redactor = new RedactionEngine();
  const policyGate = new RiskPolicyGate({ repository, redactor, clock });
  const services = { repository, policyGate, redactor, sealedVault: new SealedSiteVault({ redactor, clock }), env: {} };
  services.primeHandlers = createPrimeToolHandlers(services);
  const trust = createFeature(services, { computer: { invoke: () => assert.fail('unexpected OS call') } });
  services.featureRegistry = { invoke: (key, args) => trust.handle(args) };
  const http = new ProactiveBotsHttpController(services);
  t.after(() => trust.dispose());
  const current = () => repository.getBot(botId);
  const post = (body) => new Request('http://dsh.internal/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const request = async (spec = browser(first, second), grantKind = 'browser') => {
    const res = await http.handleBots(post({ action: 'grant_scope', grantKind, botId, spec }));
    assert.equal(res.status, 202);
    return (await res.json()).approval;
  };
  const approve = async approval => {
    const { stepUpToken } = approval.stepUpRequired ? await policyGate.issueStepUpChallenge(approval.id) : {};
    return http.handleApprovals(post({ approvalId: approval.id, decision: 'approved', stepUpToken }));
  };
  const revoke = async scope => {
    const revision = (await current()).revision;
    const res = await http.handleFeature('trust', post({ action: 'revoke', scope, botId, revision }));
    assert.equal((await res.json()).revoked, true);
  };
  return { initial, current, request, approve, revoke, policyGate, botId, repository };
}

for (const [name, repo] of [
  ['memory', () => new MemoryProactiveRepository({ clock })],
  ['domain', domainRepository],
]) {
  for (const scope of ['browser', 'all']) {
    test(name + ': revoking ' + scope + ' invalidates the queued site list even within a millisecond', async t => {
      const { initial, current, request, approve, revoke, repository } = await setup(t, repo());
      const stale = await request();
      await revoke(scope);
      const revoked = await current();
      assert.equal(revoked.updatedAt, initial.updatedAt);
      assert.equal(revoked.revision, initial.revision + 1);
      assert.equal(revoked.capabilities.browser.mode, 'none');
      assert.equal((await approve(stale)).status, 409);
      assert.equal((await repository.getApproval(stale.id)).applicationStatus, 'apply_failed');
      assert.deepEqual(await current(), revoked);
      const fresh = await request(browser(second));
      assert.equal((await approve(fresh)).status, 200);
      assert.deepEqual((await current()).capabilities.browser.allowedDomains, [second]);
    });
  }

  test(name + ': pre-upgrade grants without revision require a new request, including spec-only records', async t => {
    const { current, initial, request, approve, repository } = await setup(t, repo());
    for (const specOnly of [true, false]) {
      const old = await request();
      const unbound = { kind: 'apply_bot_capabilities', botId: initial.id, capabilitiesPatch: { browser: browser(second) } };
      old.pendingOperation = specOnly ? null : unbound;
      old.spec.pendingOperation = unbound;
      await repository.saveApproval(old);
      assert.equal((await approve(old)).status, 409);
      assert.deepEqual(await current(), initial);
    }
  });

  test(name + ': stale requests cannot cross pause, archive or reactivation', async t => {
    const { botId, current, request, approve, repository } = await setup(t, repo());
    for (const status of ['paused', 'archived']) {
      const stale = await request();
      await repository.patchBot(botId, bot => ({ ...bot, status }));
      if (status === 'archived') assert.equal((await approve(await request())).status, 409);
      await repository.patchBot(botId, bot => ({ ...bot, status: 'active' }));
      assert.equal((await approve(stale)).status, 409);
    }
    assert.deepEqual((await current()).capabilities.browser.allowedDomains, [first]);
    assert.equal((await approve(await request())).status, 200);
  });

  test(name + ': deleting a bot after the decision invalidates a grant even if its exact identity is reused', async t => {
    const { initial, botId, current, request, approve, repository, policyGate } = await setup(t, repo());
    const waiting = await request();
    const inFlight = await request();
    const decide = policyGate.decideApproval.bind(policyGate);
    policyGate.decideApproval = async (...args) => {
      const decision = await decide(...args);
      await repository.deleteBot(botId);
      await repository.saveBot(initial);
      return decision;
    };
    assert.equal((await approve(inFlight)).status, 409);
    assert.deepEqual(await current(), initial);
    policyGate.decideApproval = decide;
    assert.equal((await approve(waiting)).status, 404);
    assert.equal((await approve(await request())).status, 200);
  });

  test(name + ': competing decisions from one revision apply once, including memory and stepped-up grants', async t => {
    const { current, request, approve } = await setup(t, repo());
    const memory = () => request({ targetBotId: 'other' }, 'cross_bot_memory');
    const files = () => request({ mode: 'full_home' }, 'filesystem');
    const a = await memory(), b = await files();
    const responses = await Promise.all([approve(a), approve(b)]);
    assert.deepEqual(responses.map(res => res.status).sort(), [200, 409]);
    const after = await current();
    assert.notEqual(after.memoryScope.crossBotReadGrants.includes('other'), after.capabilities.filesystem.mode === 'full_home');
    assert.equal((await approve(await (responses[0].ok ? files() : memory()))).status, 200);
    assert.ok((await current()).memoryScope.crossBotReadGrants.includes('other'));
    assert.equal((await current()).capabilities.filesystem.mode, 'full_home');
  });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, statSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { BrowserAuthManager } from '../core/execution/browser-auth-manager.js';
import { ManagedChrome } from '../core/execution/managed-chrome.js';
import { SealedSiteVault } from '../core/security/sealed-site-vault.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { SiteAccess } from '../core/security/site-access.js';

const domain = 'portal.example.test';
const url = 'https://' + domain + '/courses';
const botId = 'one';
const ctx = { _callerContext: { kind: 'agent_tool', botId } };

function sandbox(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dots-owner-'));
  const state = { dataDir, running: [], launches: [], value: randomUUID(), submits: 0, calls: [], id: 0 };
  const bot = { id: botId, status: 'active', createdAt: 'original',
    capabilities: { browser: { mode: 'local_agent_chrome', allowedDomains: [domain], maxConcurrentTabs: 2 } } };
  const spawnImpl = (binary, args, opts) => {
    const child = new EventEmitter();
    child.stdio = [null, null, null, new PassThrough(), new PassThrough()];
    state.launches.push({ args, opts });
    state.running.push(child);
    child.stdio[3].on('data', data => {
      const { id, method, params, sessionId } = JSON.parse(data.subarray(0, -1));
      state.calls.push(method);
      const send = msg => child.stdio[4].write(JSON.stringify({ sessionId, ...msg }) + '\0');
      const reply = result => send({ id, result });
      queueMicrotask(() => {
        switch (method) {
          case 'Browser.getVersion': return reply({ product: 'Chrome/134' });
          case 'Browser.close': state.running.splice(state.running.indexOf(child), 1); return child.emit('exit');
          case 'Target.createTarget': return reply({ targetId: 'target-' + id });
          case 'Target.attachToTarget': return reply({ sessionId: 'session-' + id });
          case 'Target.getTargetInfo': return reply({ targetInfo: { url } });
          case 'Network.getCookies': return reply({ cookies: state.value ? [{ domain, name: 'session', value: state.value }] : [] });
          case 'Page.navigate': {
            const request = { requestId: 'main', resourceType: 'Document', request: { url: params.url, method: 'GET' } };
            const pause = params => send({ method: 'Fetch.requestPaused', params });
            pause(request);
            pause({ ...request, responseStatusCode: state.http || 200,
              responseHeaders: [{ name: 'content-type', value: 'text/html' }] });
            return reply({ frameId: 'root' });
          }
          case 'Page.getFrameTree': return reply({ frameTree: { frame: { id: 'root', url } } });
          case 'Page.createIsolatedWorld': state.onIsolate?.(); return reply({ executionContextId: 7 });
          case 'Runtime.evaluate':
            if (params.expression === 'document.readyState') return reply({ result: { value: 'complete' } });
            if (params.expression.includes('setVal(passEl')) {
              if (state.challenge) return reply({ result: { value: { filled: false, code: 'CAPTCHA_REQUIRED' } } });
              assert.equal(params.contextId, 7);
              state.value = randomUUID();
              state.submits++;
              return reply({ result: { value: { filled: true } } });
            }
            return reply({ result: { value: { href: url, text: '' } } });
          case 'Runtime.callFunctionOn': return reply({ result: { value: { title: 'Portal', text: 'Ready', controls: [] } } });
          default: return reply({});
        }
      });
    });
    return child;
  };
  state.boot = () => {
    const redactor = new RedactionEngine();
    const vault = new SealedSiteVault({ dataDir, redactor });
    const managedChrome = new ManagedChrome({ available: () => true, spawnImpl });
    const auth = new BrowserAuthManager({ sealedVault: vault, managedChrome, idleMs: 40 });
    const sites = new SiteAccess({
      redactor, browserAuth: auth, sealedVault: vault,
      repository: { async getBot(id) { return { ...bot, id }; }, async listBots() { return [bot]; } },
      browserLookup: async () => [{ address: '93.184.216.34' }],
    });
    Object.assign(state, { sites, auth, vault,
      read: () => sites.tool({ url, authenticated: true }, ctx),
      grant: (scope, autoRenew = false) => sites.setAccess({ domain, botId, scope, autoRenew }),
      open: async () => {
        assert.equal((await sites.manageProfile('enable')).ok, true);
        assert.equal((await sites.manageProfile('open')).ok, true);
      },
      password: async () => {
        state.secret = randomUUID();
        vault.saveSiteSecret({ domain, username: randomUUID(), password: state.secret });
        const res = await auth.autoLoginWithSealedSecret({ domain, settleMs: 10 });
        assert.equal(res.ok, true);
        await state.grant('read', true);
      },
    });
  };
  t.after(async () => { await state.sites.release(); rmSync(dataDir, { recursive: true, force: true }); });
  state.boot();
  return state;
}

test('restart and idle retain a signed profile, scope and identity without launching on status or exposing account material', async t => {
  const f = sandbox(t);
  await f.open();
  const { args, opts } = f.launches[0];
  assert.equal(statSync(opts.cwd).mode & 0o777, 0o700);
  assert.ok(!args.includes('--use-mock-keychain') && !args.some(a => a.includes('debugging-port')));
  assert.equal((await f.auth.launchHitlLogin({ domain })).launched, true);
  assert.equal((await f.auth.syncHitlSession({ domain })).authenticated, true);
  await assert.rejects(() => f.grant('read', true));
  await f.grant('read');
  await f.sites.release();
  f.boot();
  assert.equal(f.running.length, 0);
  assert.deepEqual(await f.sites.grantedSites('other'), []);
  assert.deepEqual(await f.sites.grantedSites(botId), [{ domain, scope: 'read', savedLogin: false, state: 'sleeping', autoRenew: false }]);
  assert.equal((await f.sites.authTool({ domain }, ctx)).state, 'sleeping');
  assert.equal(f.launches.length, 1);
  assert.equal((await f.read()).text, 'Ready');
  assert.equal(f.launches[1].opts.cwd, opts.cwd);
  assert.ok(f.launches[1].args.includes('--headless'));
  await wait(100);
  assert.equal(f.running.length, 0);
  assert.ok(existsSync(opts.cwd));
  assert.ok(!JSON.stringify(await f.sites.ownerView()).includes(f.value));
  assert.ok(!readFileSync(f.vault.vaultPath, 'utf8').includes(f.value));
  f.value = randomUUID();
  assert.equal((await f.read()).code, 'SESSION_CHANGED');
  assert.equal((await f.sites.manageProfile('forget')).ok, true);
  assert.ok(!existsSync(opts.cwd));
  assert.deepEqual(f.vault.siteAccess(domain), []);
  assert.equal((await f.read()).code, 'SITE_GRANT_REQUIRED');
});

test('one visible re-login renews a missing session. Never substitute a different account or repeat an action', async t => {
  const f = sandbox(t);
  await f.open();
  await f.password();
  const grant = f.vault.siteAccess(domain)[0];
  assert.ok(grant.renewal);
  await f.sites.release();
  f.boot();
  const changed = randomUUID();
  f.value = changed;
  assert.equal((await f.read()).code, 'SESSION_CHANGED');
  assert.equal(f.submits, 1);
  f.value = '';
  assert.equal((await f.read()).text, 'Ready');
  assert.equal(f.submits, 2);
  assert.ok(!f.launches[1].args.includes('--headless'));
  assert.equal(f.vault.siteAccess(domain)[0].id, grant.id);
  assert.notEqual(f.vault.siteAccess(domain)[0].identity, grant.identity);
  f.value = '';
  assert.equal((await f.read()).code, 'AUTH_REQUIRED');
  assert.equal(f.submits, 2);
  assert.ok(!JSON.stringify([await f.sites.ownerView(), await f.sites.grantedSites(botId)]).includes(f.secret));
  assert.equal((await f.sites.manageProfile('forget')).ok, true);
  assert.ok(f.vault.getSitePublic(domain).hasSecret);
});

test('changed SSO policy, challenge or revocation before credential fill blocks automatic login', async t => {
  for (const kind of ['policy', 'challenge', 'revoke']) {
    const f = sandbox(t);
    await f.open();
    await f.password();
    f.value = '';
    if (kind === 'policy') f.auth.configure({ ssoAllowlist: { [domain]: ['changed.example.test'] } });
    if (kind === 'challenge') f.challenge = true;
    if (kind === 'revoke') f.onIsolate = () => f.vault.setSiteAccess(domain, botId, null);
    assert.equal((await f.read()).ok, false);
    assert.equal((await f.read()).ok, false);
    assert.equal(f.submits, 1);
  }
});

test('foreign directory, symlink and live Chrome lock cannot be adopted or recursively removed', async t => {
  const f = sandbox(t);
  const marker = join(f.dataDir, 'untouched');
  writeFileSync(marker, 'other');
  const dir = f.auth.profile.dir;
  symlinkSync(f.dataDir, dir);
  for (const operation of ['enable', 'open', 'forget']) assert.equal((await f.sites.manageProfile(operation)).ok, false);
  assert.equal(f.launches.length, 0);
  assert.ok(existsSync(marker));
  rmSync(dir);
  await f.open();
  await f.sites.release();
  symlinkSync('busy', join(dir, 'SingletonLock'));
  assert.equal((await f.sites.manageProfile('forget')).ok, false);
  assert.ok(existsSync(dir));
});

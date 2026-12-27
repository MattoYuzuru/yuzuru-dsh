import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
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
import { LmsConnector } from '../core/execution/lms-connector.js';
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
          case 'Fetch.takeResponseBodyAsStream': return reply({ stream: 'body' });
          case 'IO.read': {
            state.onRead?.();
            return reply({ eof: true, base64Encoded: true, data: Buffer.from(JSON.stringify(state.payload)).toString('base64') });
          }
          case 'Fetch.continueRequest':
            if (state.api && params.interceptResponse) {
              send({ method: 'Fetch.requestPaused', params: { ...state.api, responseStatusCode: state.http || 200,
                responseHeaders: state.headers ?? [{ name: 'content-type', value: 'application/json; charset=utf-8' }] } });
              state.api = null;
            }
            return reply({});
          case 'Page.navigate': {
            const request = { requestId: 'main', resourceType: 'Document', request: { url: params.url, method: 'GET' } };
            const pause = params => send({ method: 'Fetch.requestPaused', params });
            if (params.url.includes('/api/')) {
              state.api = request;
              state.destination = params.url;
              pause(request);
              return; // the intercepted navigation is cancelled by the driver
            }
            pause(request);
            pause({ ...request, responseStatusCode: state.http || 200,
              responseHeaders: [{ name: 'content-type', value: 'text/html' }] });
            return reply({ frameId: 'root' });
          }
          case 'Page.getFrameTree': return reply({ frameTree: { frame: { id: 'root', url } } });
          case 'Page.createIsolatedWorld': state.onIsolate?.(); return reply({ executionContextId: 7 });
          case 'Runtime.evaluate':
            if (params.expression === 'document.readyState') return reply({ result: { value: 'complete' } });
            if (state.secret) assert.ok(!params.expression.includes(state.secret));
            return reply({ result: { value: { href: url, text: '' } } });
          case 'Runtime.callFunctionOn':
            if (params.functionDeclaration.includes('setVal(passEl')) {
              if (state.challenge) return reply({ result: { value: { filled: false, code: 'CAPTCHA_REQUIRED' } } });
              assert.equal(params.executionContextId, 7);
              assert.equal(params.silent, true);
              assert.equal(params.arguments.length, 2);
              for (const arg of params.arguments) if (arg.value) assert.ok(!params.functionDeclaration.includes(arg.value));
              if (state.form) {
                const { context, submitted } = state.form;
                const value = runInNewContext('(' + params.functionDeclaration + ')(...args)',
                  { ...context, args: params.arguments.map(arg => arg.value) });
                if (!submitted()) return reply({ result: { value } });
              }
              state.value = randomUUID();
              state.submits++;
              state.http = 200;
              return reply({ result: { value: { filled: true } } });
            }
            return reply({ result: { value: { title: 'Portal', text: 'Ready', controls: [] } } });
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
      lmsConnector: new LmsConnector({ enabled: true, domain, browserAuth: auth }),
      repository: { async getBot(id) { return { ...bot, id }; }, async listBots() { return [bot]; } },
      browserLookup: async () => [{ address: '93.184.216.34' }],
    });
    Object.assign(state, { sites, auth, vault,
      lms: args => sites.lmsTool(args, ctx),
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
  assert.ok(f.launches[1].args.includes('--host-resolver-rules=MAP ' + domain + ' 93.184.216.34, MAP * ~NOTFOUND'));
  assert.ok(f.launches[1].args.includes('--no-proxy-server'));
  assert.ok(f.launches[1].args.includes('--disable-quic'));
  await wait(100);
  assert.equal(f.running.length, 0);
  assert.ok(existsSync(opts.cwd));
  assert.ok(!JSON.stringify(await f.sites.ownerView()).includes(f.value));
  assert.ok(!readFileSync(f.vault.vaultPath, 'utf8').includes(f.value));
  f.value = randomUUID();
  assert.equal((await f.read()).code, 'SESSION_CHANGED');
  assert.equal((await f.sites.grantedSites(botId))[0].state, 'renew');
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
  assert.ok(f.launches[1].args.includes('--headless'));
  assert.ok(!f.launches[2].args.includes('--headless'));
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

test('CU API uses only fixed GETs inside the scoped browser, strips student details, honors revocation and deadline filters', async t => {
  const f = sandbox(t);
  await f.open();
  const prompt = await f.lms({ action: 'me' });
  assert.equal(prompt.code, 'AUTH_REQUIRED');
  assert.equal(prompt.authVisualSpec.blocks[0].domain, domain);
  await f.auth.syncHitlSession({ domain });
  await f.grant('read');
  await f.sites.release();
  f.boot();
  const pii = randomUUID();
  f.payload = { id: pii, studyLevel: 'Year 2', lateDaysBalance: 5, firstName: pii, email: pii };
  const me = await f.lms({ action: 'me' });
  assert.equal(me.ok, true);
  assert.equal(me.data.lateDaysBalance, 5);
  assert.ok(!JSON.stringify(me).includes(pii));
  assert.equal(f.destination, 'https://' + domain + '/api/micro-lms/students/me');
  assert.equal(f.calls.includes('Runtime.evaluate'), false);
  assert.ok(f.calls.includes('Fetch.failRequest') && f.calls.includes('IO.close'));
  const t1 = { id: 1, exercise: { name: 'Labs' }, course: { id: 42, name: 'Biology' }, deadline: '2099-12-01', state: 'backlog', reviewer: pii };
  f.payload = [t1, { ...t1, id: 2, deadline: '2000-01-01' }, { ...t1, id: 3, state: 'submitted' },
    { ...t1, id: 4, state: 'reworking', submitAt: '2021-01-01' }, { ...t1, id: 5, course: { id: 43 } }];
  const tasks = await f.lms({ action: 'deadlines', courseId: '42', pending: true });
  assert.deepEqual(tasks.data.matches.map(row => row.taskId), [1, 4]);
  assert.ok(!JSON.stringify(tasks).includes(pii));
  f.payload = { courses: [{ name: 'AI', grade: 9.5, student: { name: pii }, token: pii }] };
  const grades = await f.lms({ action: 'performance' });
  assert.deepEqual(grades.data.courses, [{ name: 'AI', grade: 9.5 }]);
  assert.equal(grades.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  f.payload = [{ courseName: 'Algorithms', eventRows: [{ eventType: 'lab', calendarEvent: { schedule: 'Mon 10:00', hosts: [pii] } }] }];
  const schedule = await f.lms({ action: 'timetable' });
  assert.equal(schedule.data.items[0].eventRows[0].calendarEvent.schedule, 'Mon 10:00');
  assert.ok(!JSON.stringify(schedule).includes(pii));
  await assert.rejects(() => f.lms({ action: 'clear-session' }));
  await assert.rejects(() => f.lms({ action: 'course-progress', courseId: '../other' }));
  await assert.rejects(() => f.lms({ action: 'performance', storageState: 'untrusted' }));
  f.onRead = () => f.vault.setSiteAccess(domain, botId, null);
  const revoked = await f.lms({ action: 'timetable' });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.data, undefined);
});

test('unexpected media, oversize bodies, redirects and 403 never deliver data or retry credentials', async t => {
  const f = sandbox(t);
  await f.open();
  await f.password();
  f.payload = { courses: [{ name: 'Confidential' }] };
  for (const [status, headers] of [[200, [{ name: 'content-type', value: 'text/html' }]],
    [200, [{ name: 'content-type', value: 'application/json' }, { name: 'content-length', value: '99999999' }]],
    [302, [{ name: 'location', value: 'https://other.example.test/' }]], [403]]) {
    f.http = status; f.headers = headers;
    const result = await f.lms({ action: 'performance' });
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes('Confidential'));
    assert.equal(f.submits, 1);
  }
  assert.equal(f.calls.includes('IO.read'), false);
  f.http = 200;
  f.headers = undefined;
  f.payload = { courses: ['X'.repeat(2100000)] };
  assert.equal((await f.lms({ action: 'performance' })).ok, false);
  assert.equal(f.calls.at(-1), 'Target.closeTarget');
});

test('legacy LMS helper stays read-only and caller-bound. No CLI diagnostics, secret fields or resync reach an agent', async t => {
  const f = sandbox(t);
  const calls = [];
  let expired = false;
  const privateData = randomUUID();
  f.sites.s.lmsConnector = new LmsConnector({ enabled: true, domain, scriptPath: '/test/helper.py',
    execFileImpl: async (bin, argv) => {
      calls.push(argv);
      return expired ? { stdout: '{"ok":false,"status":401}', stderr: privateData }
        : { stdout: JSON.stringify({ courses: [{ name: 'Math', grade: '9/10', student: privateData }], password: privateData }) };
    } });
  await assert.rejects(() => f.lms({ action: 'performance' }), /LMS_HELPER_OWNER_REQUIRED/);
  const prime = { _callerContext: { ...ctx._callerContext, botId: 'bot_prime' } };
  const read = () => f.sites.lmsTool({ action: 'performance' }, prime);
  const result = await read();
  assert.equal(result.data.courses[0].name, 'Math');
  assert.ok(!JSON.stringify(result).includes(privateData));
  expired = true;
  const failed = await read();
  assert.equal(failed.code, 'AUTH_REQUIRED');
  assert.ok(!JSON.stringify(failed).includes(privateData));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(args => args[1]), ['performance', 'performance']);
  assert.equal(f.launches.length, 0);
});

test('wipe interrupts a renewed profile before submission and grants no future wake', async t => {
  const f = sandbox(t);
  await f.open();
  await f.password();
  f.value = '';
  f.onIsolate = () => f.vault.wipeAll();
  assert.equal((await f.read()).ok, false);
  assert.equal(f.submits, 1);
  await f.sites.release();
  f.boot();
  assert.deepEqual(await f.sites.grantedSites(botId), []);
  assert.equal((await f.read()).code, 'SITE_GRANT_REQUIRED');
  assert.equal(f.launches.length, 1);
});

test('the actual isolated login function fills a single visible form, rejects ambiguous inputs, and retries one LMS 401', async t => {
  const f = sandbox(t);
  await f.open();
  let submitted = 0, filled = 0, ambiguous = false;
  const form = {
    method: 'post', action: 'https://' + domain + '/login', target: '',
    querySelector() { return { form, hasAttribute: () => false, click() { submitted++; } }; },
  };
  class Input {
    constructor(type) { this.form = form; this.type = type; }
    set value(v) { this.v = v; filled++; }
    get value() { return this.v; }
    dispatchEvent() {}
    checkVisibility() { return true; }
  }
  const user = new Input('email'), pass = new Input('password');
  const context = {
    URL, location: new URL(url), Event, HTMLInputElement: Input, HTMLElement: Input,
    document: {
      URL: url, body: {}, querySelector: () => null,
      querySelectorAll: selector => selector === 'input[type="password"]'
        ? ambiguous ? [pass, new Input('password')] : [pass] : [user],
    },
  };
  f.form = { context, submitted: () => submitted > f.submits };
  await f.password();
  assert.equal(submitted, 1);
  assert.equal(filled, 2);
  assert.ok(pass.value === f.secret);
  f.http = 401;
  f.payload = { courses: [{ name: 'Neural networks', grade: 9 }] };
  const response = await f.lms({ action: 'performance' });
  assert.equal(response.data.courses[0].grade, 9);
  assert.equal(submitted, 2);
  assert.equal(filled, 4);
  ambiguous = true;
  const denied = await f.auth.autoLoginWithSealedSecret({ domain, settleMs: 1 });
  assert.equal(denied.code, 'UNTRUSTED_FORM_ACTION');
  assert.equal(submitted, 2);
  assert.equal(filled, 4);
});

test('owner profile buttons use only the trusted command and require a second click before deleting', async () => {
  const ui = { h: () => ({}), dotsText: (_, en) => en, Fragment: 'fragment' };
  runInNewContext(readFileSync(new URL('../client/src/05d-site-access.js', import.meta.url), 'utf8'), ui);
  const calls = [], buttons = {};
  const owner = {
    view: { configured: { chrome: { available: true, canPersist: true, persistent: false } } },
    button: (label, fn) => { buttons[label] = fn; },
    store: { api: (url, opts) => { calls.push({ url, ...opts }); return { result: { ok: true } }; } },
  };
  let armed;
  const render = () => ui.DedicatedChrome({ owner, armed, setArmed: v => { armed = v; } });
  render();
  assert.equal(calls.length, 0);
  await buttons['Create saved profile']();
  owner.view.configured.chrome.persistent = true;
  render();
  await buttons['Open window']();
  await buttons['Remove profile']();
  assert.equal(calls.length, 2);
  render();
  await buttons['Confirm profile removal']();
  assert.deepEqual(calls.map(c => c.body.operation), ['enable', 'open', 'forget']);
  assert.ok(calls.every(c => c.url === '/api/proactive-bots/trust' && c.method === 'POST'
    && c.body.action === 'browser_profile' && Object.keys(c.body).length === 2));
});

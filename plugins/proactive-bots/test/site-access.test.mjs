import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { SealedSiteVault } from '../core/security/sealed-site-vault.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { assertPublicAnswers, browserUrl } from '../core/security/browser-boundary.js';
import { evaluateManifestToolCall } from '../core/execution/bot-runner.js';

const domain = 'portal.example.test';
const url = 'https://' + domain + '/projects';
const agent = { agent: { id: 'dot-1' } };
const botId = 'bot_prime';
const privateRandom = () => randomBytes(25).toString('hex');

async function fixture(t, { fetchImpl, env = {} } = {}) {
  const calls = [];
  const tools = new Map();
  const holder = { material: privateRandom(), secret: privateRandom(), name: privateRandom() };
  const ctx = { tools: { register(spec) { tools.set(spec.name, spec); return () => {}; } } };
  const redactor = new RedactionEngine();
  const vault = new SealedSiteVault({ redactor });
  const browserAuth = {
    cdpUrl: 'http://127.0.0.1:8123',
    async withSessionIdentity(_host, consume) { return consume(holder.material); },
    async autoLoginWithSealedSecret({ domain }) {
      vault.recordSessionStatus(domain, { authenticated: true, method: 'form_fill' });
      return { ok: true, code: 'AUTHENTICATED' };
    },
    async visit({ url, authenticated, verifySessionIdentity, steps, signal }) {
      if (authenticated && !verifySessionIdentity(holder.material)) return { ok: false, code: 'SESSION_CHANGED' };
      calls.push({ authenticated, url, steps, signal });
      if (holder.wait) await holder.wait(signal);
      return {
        ok: true, actionsTaken: steps.length, origin: new URL(url).origin,
        text: 'Project A\n' + holder.secret + '\n' + holder.name, html: holder.secret,
        controls: [{ role: 'button', label: 'Save', value: holder.secret }], cookies: [holder.material],
      };
    },
    buildAuthPromptVisualSpec({ domain }) { return { blocks: [{ type: 'auth_prompt', domain }] }; },
    async launchHitlLogin({ dedicated, domain }) {
      assert.equal(dedicated, true);
      vault.recordSessionStatus(domain, { authenticated: false, method: 'hitl_pending' });
      return { launched: true };
    },
    async syncHitlSession({ domain }) {
      vault.recordSessionStatus(domain, { authenticated: true, method: 'hitl_browser' });
      return { authenticated: true };
    },
  };
  const runtime = await createProactiveBotsRuntime(ctx, {}, { env, redactor, sealedVault: vault, browserAuth, fetchImpl });
  t.after(() => runtime.dispose());
  runtime.http.services.browserLookup = async () => [{ address: '93.184.216.34' }];
  runtime.agentBotRegistry.set(agent.agent.id, botId);
  const post = async (handler, body) => {
    const resp = await runtime.http[handler](new Request('https://owner.test', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    return resp.json();
  };
  const owner = body => post('handleVault', body);
  const set = scope => owner({ action: 'site_access', domain, scope, botId });
  const saved = () => owner({ action: 'save_secret', domain, username: holder.name, password: holder.secret, autoLogin: true });
  const browser = (args, exec = agent) => tools.get('bot_browser').execute({ url, ...args }, exec);
  const auth = args => tools.get('bot_site_auth').execute({ domain, ...args }, agent);
  const approve = async approvalId => {
    const { stepUp } = await post('handleApprovals', { action: 'request_step_up', approvalId });
    return post('handleApprovals', { approvalId, decision: 'approved', stepUpToken: stepUp?.stepUpToken });
  };
  const proposal = () => browser({ action: 'propose_actions', authenticated: true, steps: [
    { action: 'fill', label: 'Project title', value: 'Plan' }, { action: 'click', label: 'Save' },
  ] });
  return { runtime, owner, post, browser, auth, set, saved, calls, holder, vault, approve, proposal, tools };
}

test('owner login, caller-bound read, step-up approval and atomic single-use execution', async t => {
  const { runtime, browser, auth, saved, set, calls, holder, approve, post, proposal } = await fixture(t);
  const response = await saved();
  assert.equal(response.site.hasSecret, true);
  assert.equal((await auth({ action: 'status' })).scope, 'none');
  const prompt = await auth({ action: 'request_auth_card', loginUrl: 'https://other.example.test', label: 'untrusted' });
  assert.equal(prompt.markdownFence.includes('other.example.test'), false);
  assert.equal((await browser({ authenticated: true })).code, 'SITE_GRANT_REQUIRED');
  assert.equal((await set('read')).ok, true);
  assert.equal((await auth({ action: 'status' })).scope, 'read');
  const page = await browser({ authenticated: true });
  assert.equal(page.ok, true);
  assert.equal(page.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(page.controls[0].value, undefined);
  assert.equal(page.text.startsWith('Project A'), true);
  assert.equal(calls[0].authenticated, true);
  assert.equal((await browser({})).ok, true);
  assert.equal(calls[1].authenticated, false);
  await assert.rejects(proposal, /NOT_GRANTED/);
  await assert.rejects(() => browser({ authenticated: true, botId: 'other' }), /BOUND_CALLER/);
  await assert.rejects(() => browser({ authenticated: true }, {}), /Unbound/);
  await assert.rejects(() => auth({ action: 'clear_site' }), /owner sign-in/);
  assert.equal((await set('actions')).ok, true);
  const result = await proposal();
  assert.equal(result.executed, false);
  assert.equal(calls.length, 2);
  const record = await runtime.repository.getApproval(result.approvalId);
  assert.equal(record.taintBanner, true);
  assert.equal(record.riskTier, 'L4');
  assert.ok(record.preview.includes('Project title'));
  const noToken = await post('handleApprovals', { approvalId: record.id, decision: 'approve' });
  assert.equal(noToken.ok, false);
  assert.equal(calls.length, 2);
  const confirmed = await approve(record.id);
  assert.equal(confirmed.applied, true);
  assert.equal(confirmed.approval.applicationStatus, 'applied');
  assert.equal(confirmed.result.actionsTaken, 2);
  assert.equal(calls.length, 3);
  assert.equal((await approve(record.id)).ok, false);
  assert.equal(calls.length, 3);
  const ownerView = await (await runtime.http.handleVault(new Request('https://owner.test'))).json();
  assert.deepEqual(ownerView.sites[0].grants.map(g => g.scope), ['actions']);
  const outputs = JSON.stringify([response, page, ownerView, record, result, confirmed, await runtime.auditLedger.query()]);
  for (const hidden of [holder.secret, holder.material, holder.name]) assert.equal(outputs.includes(hidden), false);
});

test('manual sign-in and sync grant only that session. Revocation invalidates approvals and stops running reads', async t => {
  const { owner, browser, auth, set, calls, holder, proposal, approve, runtime } = await fixture(t);
  assert.equal((await owner({ action: 'hitl_login', domain })).result.launched, true);
  assert.equal((await set('actions')).ok, false);
  assert.equal((await owner({ action: 'sync_session', domain })).status.authenticated, true);
  assert.equal((await set('actions')).ok, true);
  const proposed = await proposal();
  holder.material = privateRandom();
  assert.equal((await auth({ action: 'status' })).needsRenewal, true);
  assert.equal((await browser({ authenticated: true })).code, 'SESSION_CHANGED');
  assert.equal((await set('none')).ok, true);
  assert.equal((await set('actions')).ok, true);
  assert.equal((await approve(proposed.approvalId)).ok, false);
  assert.equal((await runtime.repository.getApproval(proposed.approvalId)).applicationStatus, 'apply_failed');
  assert.equal(calls.length, 0);
  const started = Promise.withResolvers();
  holder.wait = async signal => {
    started.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  };
  const request = browser({ authenticated: true });
  await started.promise;
  assert.equal((await set('none')).ok, true);
  assert.equal((await request).code, 'ABORTED');
  assert.equal((await browser({ authenticated: true })).code, 'SITE_GRANT_REQUIRED');
  assert.equal(calls[0].signal.aborted, true);
});

test('agent cannot send forms, inject scripts or override channel permissions. Changes are rechecked', async t => {
  const { browser, runtime, set, saved, proposal, approve, calls } = await fixture(t);
  await saved();
  await set('actions');
  const invalid = [
    { steps: [] }, { action: 'act' }, { script: 'document.title' }, { url: 'https://127.0.0.1' },
    { url: url + '?token=sample' }, { url: 'https://login@portal.example.test' }, { url: url + '#frag' },
    { channel: 'cloud', authenticated: true }, { authenticated: 'true' },
    { action: 'propose_actions', authenticated: true, steps: [{ action: 'fill', label: 'Password', value: 'sample' }] },
    { action: 'propose_actions', authenticated: true, steps: [{ action: 'click', label: 'Save', selector: 'button' }] },
  ];
  for (const args of invalid) await assert.rejects(() => browser(args));
  const pending = await proposal();
  await runtime.repository.patchBot(botId, bot => ({
    ...bot, capabilities: { ...bot.capabilities, browser: { ...bot.capabilities.browser, allowedDomains: ['example.test'] } },
  }));
  assert.equal((await approve(pending.approvalId)).ok, false);
  await assert.rejects(() => browser({ authenticated: true }), /DOMAIN_NOT_GRANTED/);
  assert.equal(calls.length, 0);
  const bot = await runtime.repository.getBot(botId);
  assert.equal(evaluateManifestToolCall({ bot, toolName: 'bot_browser', toolArgs: { url } }).allowed, false);
  assert.equal(evaluateManifestToolCall({ bot, toolName: 'fetch_web', toolArgs: { url: 'https://other.test' } }).allowed, false);
  await runtime.killSwitch.triggerBot(botId);
  assert.equal((await set('none')).ok, true);
  await assert.rejects(() => browser({}), /paused/);
});

test('grant persistence is encrypted. Replacing a login revokes grants and changing a stored origin fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'site-access-'));
  try {
    const vault = new SealedSiteVault({ dataDir: dir });
    const pass = privateRandom();
    const identity = privateRandom();
    vault.saveSiteSecret({ domain, password: pass });
    vault.recordSessionStatus(domain, { authenticated: true });
    vault.setSiteAccess(domain, botId, { scope: 'actions', identity, botCreatedAt: new Date().toISOString() });
    const raw = readFileSync(vault.vaultPath, 'utf8');
    assert.equal(raw.includes(pass) || raw.includes(identity) || raw.includes(botId), false);
    const reloaded = new SealedSiteVault({ dataDir: dir });
    assert.equal(reloaded.siteAccess(domain)[0].scope, 'actions');
    reloaded.saveSiteSecret({ domain, password: privateRandom() });
    assert.equal(reloaded.siteAccess(domain).length, 0);
    const doc = JSON.parse(raw);
    doc.entries[0].domain = 'evil.test';
    writeFileSync(vault.vaultPath, JSON.stringify(doc));
    const moved = new SealedSiteVault({ dataDir: dir });
    assert.throws(() => moved.siteAccess('evil.test'));
    assert.equal(moved.resolveDecryptedForHostOnly('evil.test'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('public DNS policy rejects mixed private answers, unsafe query parameters and non-HTTPS locations', async () => {
  for (const address of ['127.0.0.1', '10.1.1.1', '169.254.169.254', '::1', '::ffff:7f00:1', 'fc00::1', '2002:c0a8::1']) {
    await assert.rejects(() => assertPublicAnswers(domain, async () => [{ address: '93.184.216.34' }, { address }]), /PUBLIC_DNS/);
  }
  for (const input of ['http://example.test', 'https://user@example.test', 'https://example.test:444/', 'https://x.internal/',
    url + '?q=one&q=two', url + '?key=no', url + '?page=https://example.test', url + '?id=%00']) {
    assert.throws(() => browserUrl(input));
  }
  assert.equal(browserUrl(url + '?q=project&page=1').hostname, domain);
});

test('desktop signs public cloud reads with owner-only key file and does not forward account data', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-read-'));
  const file = join(dir, 'auth.json');
  const secret = privateRandom();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, JSON.stringify({ dsh_dots_hmac_secret: secret }), { mode: 0o600 });
  const origin = 'https://daemon.example.test';
  let count = 0;
  let valid = false;
  const { runtime, browser } = await fixture(t, {
    env: { DSH_DOTS_BROWSER_CLOUD_URL: origin, DSH_DOTS_AUTH_FILE: file },
    fetchImpl: async (target, options) => {
      count++;
      const hash = createHash('sha256').update(options.body).digest('hex');
      const sig = createHmac('sha256', secret).update(['POST', '/v1/browser/read', options.headers['x-dots-timestamp'], hash].join('\n')).digest('hex');
      valid = target === origin + '/v1/browser/read' && options.redirect === 'error'
        && options.headers['x-dots-signature'] === 'hmac-sha256=' + sig
        && options.body === JSON.stringify({ botId, url });
      return Response.json({ ok: true, text: 'Public page', origin: new URL(url).origin, trustTier: 'T3_EXTERNAL_UNTRUSTED' });
    },
  });
  const args = { channel: 'cloud' };
  await assert.rejects(() => browser(args), /MODE_NOT_GRANTED/);
  await runtime.repository.patchBot(botId, bot => ({
    ...bot, locality: 'HybridPreferLocal', capabilities: {
      ...bot.capabilities, browser: { ...bot.capabilities.browser, mode: 'hybrid', allowedDomains: [domain] },
    },
  }));
  const result = await browser(args);
  assert.equal(result.text, 'Public page');
  assert.equal(result.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(valid, true);
  await assert.rejects(() => browser({ ...args, authenticated: true }), /CLOUD_PUBLIC_ONLY/);
  chmodSync(file, 0o644);
  await assert.rejects(() => browser(args), /AUTH_FILE_REQUIRED/);
  assert.equal(count, 1);
});

test('without CDP, public preview pins DNS, parses static text, forwards no cookies and never follows a redirect off origin', async t => {
  const { runtime, browser } = await fixture(t);
  const services = runtime.http.services;
  services.browserAuth.cdpUrl = '';
  let pins = 0;
  let requests = 0;
  let change = false;
  let privateAnswers = false;
  services.browserLookup = async () => {
    pins++;
    return [{ address: privateAnswers ? '10.0.0.9' : '93.184.216.34' }];
  };
  const secret = privateRandom();
  services.browserGet = (u, options, done) => {
    requests++;
    assert.equal(options.agent, false);
    assert.deepEqual(Object.keys(options.headers).sort(), ['accept', 'accept-encoding']);
    options.lookup(domain, { all: true }, (err, records) => {
      assert.ifError(err);
      assert.deepEqual(records, [{ address: '93.184.216.34', family: 4 }]);
    });
    const first = u.pathname === '/projects';
    done({
      statusCode: first ? 302 : 200,
      headers: { location: change ? 'https://other.example.test/next' : '/next', 'content-type': 'text/html', 'set-cookie': secret },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('<script>if (a < 0) alert(1)</script><style>body{}</style><p>A &amp; B</p><input value="' + secret + '">');
      },
      destroy() {},
    });
    return { once() {} };
  };
  const result = await browser({ action: 'read' });
  assert.equal(result.mode, 'static');
  assert.equal(result.text, 'A & B');
  assert.equal(result.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(requests, 2);
  assert.equal(pins, 2);
  assert.equal(JSON.stringify(result).includes(secret), false);
  change = true;
  assert.equal((await browser({})).code, 'UNTRUSTED_REDIRECT');
  assert.equal(requests, 3);
  privateAnswers = true;
  assert.equal((await browser({})).ok, false);
  assert.equal(requests, 3);
  assert.equal((await browser({ authenticated: true })).code, 'SITE_GRANT_REQUIRED');
  assert.equal(requests, 3);
});

test('preview blocks private redirect answers before a second GET, oversized documents and login forms', async t => {
  const { runtime, browser } = await fixture(t);
  const services = runtime.http.services;
  services.browserAuth.cdpUrl = '';
  let calls = 0;
  let dns = 0;
  services.browserLookup = async () => [{ address: ++dns === 2 ? '10.0.0.1' : '93.184.216.34' }];
  services.browserGet = (u, options, done) => {
    const n = ++calls;
    done({
      statusCode: n === 1 ? 302 : 200,
      headers: { location: '/next', 'content-type': 'text/html' },
      async *[Symbol.asyncIterator]() {
        yield n === 2 ? Buffer.alloc(2 * 1024 * 1024 + 1) : Buffer.from('<input type="password">');
      },
      destroy() {},
    });
    return { once() {} };
  };
  assert.equal((await browser({})).ok, false);
  assert.equal(calls, 1);
  assert.equal((await browser({})).code, 'UNSUPPORTED_PAGE');
  assert.equal((await browser({})).code, 'AUTH_REQUIRED');
});

test('LocalBound bots and URLs containing known secrets never reach the cloud daemon', async t => {
  const { runtime, browser, saved } = await fixture(t);
  await saved();
  const patch = locality => runtime.repository.patchBot(botId, bot => ({
    ...bot, locality, capabilities: { ...bot.capabilities, browser: { ...bot.capabilities.browser, mode: 'hybrid', allowedDomains: [domain] } },
  }));
  await patch('LocalBound');
  await assert.rejects(() => browser({ channel: 'cloud' }), /LOCALITY_DENIED/);
  await patch('HybridPreferLocal');
  const value = randomBytes(9).toString('hex');
  runtime.redactor.registerSecret('fixture', value);
  await assert.rejects(() => browser({ channel: 'cloud', url: url + '?q=' + value }), /SENSITIVE_URL/);
});

test('manifest revocation aborts an in-flight browser read before it can return page text', async t => {
  const { runtime, browser, holder, set, saved } = await fixture(t);
  await saved();
  await set('read');
  const started = Promise.withResolvers();
  holder.wait = async signal => {
    started.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  };
  const waiting = browser({ authenticated: true });
  await started.promise;
  const bot = await runtime.repository.patchBot(botId, item => ({
    ...item, capabilities: { ...item.capabilities, browser: { ...item.capabilities.browser, mode: 'none' } },
  }));
  runtime.eventBus.publish('bot/updated', { bot });
  const result = await waiting;
  assert.equal(result.code, 'ABORTED');
  assert.equal(result.text, undefined);
});

test('owner sign-in card fixes origin, ignores untrusted label and URL, clears both inputs before awaiting the request', async () => {
  const vm = await import('node:vm');
  const source = readFileSync(new URL('../client/src/05d-site-access.js', import.meta.url), 'utf8');
  const refs = [];
  const t = key => key;
  const ui = {
    h: (type, props, ...children) => ({ type, props, children }),
    URL, useState: initial => [initial === 'manual' ? 'vault' : initial, () => {}],
    useEffect() {}, useRef: () => { const ref = { current: {} }; refs.push(ref); return ref; },
    dotsText: (_, en) => en, Segmented() {}, Fragment: 'fragment', SmallIcon() {},
  };
  vm.runInNewContext(source, ui);
  const card = ui.SiteAccessCard({
    block: { domain, loginUrl: 'https://other.example.test/', label: 'untrusted', defaultMode: 'vault' },
    store: {}, t, botId,
  });
  assert.equal(JSON.stringify(card).includes('other.example.test'), false);
  assert.equal(JSON.stringify(card).includes('untrusted'), false);
  let onSave;
  const owner = { t, view: { configured: { local: true } }, button: (label, fn) => { if (label === 'auth.saveAndLogin') onSave = fn; } };
  ui.SiteSignIn({ owner, initial: url, fixedHost: domain });
  const [user, pass] = refs.slice(-2);
  const username = privateRandom();
  const password = privateRandom();
  user.current.value = username;
  pass.current.value = password;
  let received = false;
  const waiting = Promise.withResolvers();
  const save = onSave(data => {
    received = data.username === username && data.password === password && data.domain === domain && data.loginUrl === url;
    return waiting.promise;
  });
  assert.equal(received, true);
  assert.equal(user.current.value.length + pass.current.value.length, 0);
  waiting.resolve({ loginResult: { ok: true } });
  await save;
  assert.equal(ui.siteInputUrl('https://user@other.example.test/'), null);
});

test('plain browser reads inherit the granted channel and display a read card without the URL', async t => {
  const { browser, tools, calls } = await fixture(t);
  const tool = tools.get('bot_browser');
  assert.equal(tool.presentCall({ url }).kind, 'read');
  assert.equal(tool.presentCall({ url, action: 'propose_actions' }).kind, 'write');
  assert.equal(JSON.stringify(tool.presentCall({ url })).includes(domain), false);
  assert.deepEqual(tool.parameters.required, ['url']);
  assert.equal((await browser({})).ok, true);
  assert.equal(calls[0].authenticated, false);
  await assert.rejects(() => browser({ channel: 'cloud' }), /DENIED|GRANTED/);
  assert.equal(calls.length, 1);
});

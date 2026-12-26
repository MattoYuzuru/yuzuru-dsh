import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { BrowserAuthManager } from '../core/execution/browser-auth-manager.js';

const domain = 'school.example.test';
const url = 'https://' + domain;
const endpoint = 'http://127.0.0.1:9222';
const cookie = { name: 'session', domain, path: '/', value: 'sample' };
const click = { action: 'click', label: 'Next' };

function fixture(options = {}) {
  const calls = [], http = [], redirects = [];
  let reads = 0;
  class Socket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    emit(message) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    }
    close() { this.dispatchEvent(new Event('close')); }
    send(data) {
      const call = JSON.parse(data);
      calls.push(call);
      const { id, sessionId, method, params } = call;
      const event = (method, params) => this.emit({ sessionId, method, params });
      const pause = params => event('Fetch.requestPaused', {
        resourceType: 'Document', requestId: 'main', request: { url, method: 'GET' }, ...params,
      });
      const respond = result => this.emit({ id, sessionId, result });
      queueMicrotask(() => {
        switch (method) {
          case 'Target.createBrowserContext': return respond({ browserContextId: 'fresh' });
          case 'Target.createTarget': return respond({ targetId: 'owned' });
          case 'Target.attachToTarget': return respond({ sessionId: 'tab' });
          case 'Target.getTargetInfo': return respond({ targetInfo: { url: options.hitlUrl ?? url } });
          case 'Page.navigate':
            if (options.challenge) event('Fetch.authRequired', { requestId: 'basic' });
            pause({});
            pause({ responseStatusCode: options.redirect ? 302 : 200,
              responseHeaders: options.redirect ? [{ name: 'location', value: options.redirect }] : [{ name: 'content-type', value: 'text/html' }] });
            for (const extra of options.requests ?? []) pause(extra);
            if (options.bytes) event('Network.loadingFinished', { encodedDataLength: options.bytes });
            return respond({ frameId: 'root' });
          case 'Page.getFrameTree':
            return respond({ frameTree: { frame: { id: 'root', url: options.frame ?? url } } });
          case 'Page.createIsolatedWorld':
            options.abort?.abort();
            return respond({ executionContextId: 7 });
          case 'Network.getCookies': return respond({ cookies: options.cookies?.(reads++) ?? [cookie] });
          case 'Runtime.callFunctionOn': {
            if (options.cdpError) return this.emit({ id, sessionId, error: { message: 'do not show this' } });
            const step = params.arguments[1].value;
            const value = options.dom ? vm.runInNewContext('(' + params.functionDeclaration + ')(...args)', {
              ...options.dom, URL, args: params.arguments.map(a => a.value),
            }) : step ? { acted: true } : options.result ?? { title: 'Tests', text: '8 / 10', controls: [] };
            return respond({ result: { value } });
          }
          default: return respond({});
        }
      });
    }
  }
  const manager = new BrowserAuthManager({
    WebSocketImpl: Socket,
    cdpUrl: options.endpoint ?? endpoint,
    fetchImpl: async (target, opts) => {
      http.push(target);
      redirects.push(opts.redirect);
      return { ok: true, json: async () => ({ id: 'helper', webSocketDebuggerUrl: options.ws
        ?? 'ws://127.0.0.1:9222/devtools/' + (target.endsWith('/version') ? 'browser/chrome' : 'page/helper') }) };
    },
  });
  const commands = method => calls.filter(c => c.method === method).map(c => c.params);
  return { manager, commands, calls, http, redirects };
}

test('anonymous read uses disposable context and rejects foreign resources and mutations before network access', async () => {
  const { manager, calls, commands, redirects } = fixture({
    requests: [
      { requestId: 'foreign', resourceType: 'Image', request: { url: 'https://other.example.test/', method: 'GET' } },
      { requestId: 'write', resourceType: 'Fetch', request: { url, method: 'POST' } },
    ],
    result: { title: '<script>bad</script>', text: 'Test\nBearer sample\nhttps://unsafe.example.test/path',
      html: '<body>', controls: [{ role: 'button', label: 'Next', value: 'sensitive' },
        { role: 'textbox', label: 'Password' }, { role: 'evil', label: 'Other' }] },
  });
  const result = await manager.visit({ url, maxChars: 9 });
  assert.deepEqual(result, { ok: true, origin: url, title: '[REDACTED]', text: 'Test\n[RED', truncated: true,
    controls: [{ role: 'button', label: 'Next' }], actionsTaken: 0 });
  assert.deepEqual(redirects, ['error']);
  assert.deepEqual(commands('Target.createBrowserContext'), [{ disposeOnDetach: true }]);
  assert.equal(commands('Target.createTarget')[0].browserContextId, 'fresh');
  assert.deepEqual(commands('Target.disposeBrowserContext'), [{ browserContextId: 'fresh' }]);
  assert.deepEqual(commands('Target.closeTarget'), [{ targetId: 'owned' }]);
  assert.ok(calls.findIndex(c => c.method === 'Fetch.enable') < calls.findIndex(c => c.method === 'Page.navigate'));
  assert.ok(commands('Network.setBypassServiceWorker')[0].bypass);
  assert.deepEqual(commands('Fetch.failRequest').map(c => c.requestId), ['foreign', 'write']);
  assert.deepEqual(commands('Fetch.continueRequest').map(c => c.requestId), ['main']);
  assert.match(commands('Fetch.continueResponse')[0].responseHeaders.at(-1).value, /worker-src 'none'/);
  assert.equal(commands('Runtime.callFunctionOn')[0].executionContextId, 7);
  assert.deepEqual(commands('Network.getCookies'), []);
});

test('rejects unsafe URLs, credentials, scripts and invalid steps before contacting any browser', async () => {
  const { manager, http } = fixture();
  for (const target of ['http://example.test', 'https://localhost', 'https://127.1', url + ':444',
    url + '?token=sample', url + '#hash', 'https://user@school.example.test', url + '.']) {
    assert.equal((await manager.visit({ url: target })).code, 'INVALID_URL');
  }
  for (const steps of [[{ ...click, expression: 'arbitrary' }], [{ action: 'eval', label: 'Next' }],
    [{ action: 'fill', label: 'Password', value: 'sample' }], Array(6).fill(click)]) {
    assert.equal((await manager.visit({ url, steps })).code, 'INVALID_STEPS');
  }
  assert.equal((await manager.visit({ url, authenticated: true })).code, 'AUTH_REQUIRED');
  assert.deepEqual(http, []);
  for (const endpoint of ['http://remote.test', 'https://remote.test', 'http://user@localhost']) {
    const remote = fixture({ endpoint });
    assert.equal((await remote.manager.visit({ url })).ok, false);
    assert.deepEqual(remote.http, []);
  }
  assert.equal((await fixture({ ws: 'ws://remote.test/devtools/browser/1' }).manager.visit({ url })).ok, false);
});

test('redirect interception, frame changes, abort and protocol errors fail closed without leaking provider strings', async () => {
  for (const options of [{ redirect: 'https://other.test/' }, { frame: url + ':9999' },
    { requests: [{ request: { url: 'https://other.test/', method: 'GET' } }] }, { abort: new AbortController() }]) {
    const { manager, commands } = fixture(options);
    const result = await manager.visit({ url, signal: options.abort?.signal, steps: [click] });
    assert.equal(result.code, options.abort ? 'ABORTED' : 'UNTRUSTED_REDIRECT');
    assert.deepEqual(commands('Runtime.callFunctionOn'), []);
    assert.deepEqual(commands('Target.closeTarget'), [{ targetId: 'owned' }]);
    if (options.redirect) assert.equal(commands('Fetch.failRequest').length, 1);
  }
  const challenge = fixture({ challenge: true });
  assert.equal((await challenge.manager.visit({ url })).code, 'AUTH_REQUIRED');
  assert.equal(challenge.commands('Fetch.continueWithAuth')[0].authChallengeResponse.response, 'CancelAuth');
  assert.deepEqual(await fixture({ cdpError: true }).manager.visit({ url }), { ok: false, code: 'CDP_ERROR' });
});

test('session binding canonicalizes only active auth cookies, rechecks before every step, stops on change', async () => {
  const { manager, commands } = fixture({ cookies: n => [
    { ...cookie, name: '_ga' }, { ...cookie, name: 'sid', expires: 10 },
    { ...cookie, name: 'auth', domain: '.example.test' }, { ...cookie, value: n >= 3 ? 'rotated' : cookie.value },
  ] });
  const binding = await manager.withSessionIdentity(domain, value => value);
  assert.deepEqual(JSON.parse(binding), [['auth', '.example.test', '/', 'sample'], ['session', domain, '/', 'sample']]);
  const result = await manager.visit({ url, authenticated: true, verifySessionIdentity: current => current === binding, steps: [click, click] });
  assert.deepEqual(result, { ok: false, code: 'SESSION_CHANGED' });
  assert.equal(commands('Runtime.callFunctionOn').length, 1);
  assert.equal(commands('Target.createTarget')[0].browserContextId, undefined);
  assert.deepEqual(commands('Target.createBrowserContext'), []);
  await assert.rejects(fixture({ cookies: () => [] }).manager.withSessionIdentity(domain, () => true), /Session unavailable/);
});

function documentFixture() {
  const events = [];
  class HTMLElement {
    getAttribute(name) { return name === 'aria-label' ? this.label : null; }
    hasAttribute() { return false; }
    closest() { return null; }
    getClientRects() { return [1]; }
    checkVisibility() { return true; }
    matches() { return false; }
    dispatchEvent(e) { events.push(e.type); }
    click() { events.push('click'); }
  }
  class HTMLInputElement extends HTMLElement {
    type = 'text';
    label = 'Name';
    set value(v) { events.push(v); }
  }
  class HTMLButtonElement extends HTMLElement { label = 'Next'; }
  const fields = [new HTMLInputElement(), new HTMLButtonElement()];
  const window = {};
  window.top = window;
  return { events, fields, window, HTMLElement, HTMLInputElement, HTMLButtonElement,
    HTMLTextAreaElement: class {}, HTMLAnchorElement: class {}, Event, NodeFilter: { SHOW_TEXT: 4 },
    location: new URL(url), document: {
      title: 'Demo', body: { innerText: 'Demo' }, querySelector: () => null, querySelectorAll: () => fields,
      createTreeWalker: () => ({ nextNode: () => null }),
    } };
}

test('actual isolated function uses exact labels and typed data arguments, refusing duplicates, challenges and sensitive fields', async () => {
  const dom = documentFixture();
  const { manager, commands } = fixture({ dom });
  const text = "O'Neil";
  const fill = { action: 'fill', label: 'Name', value: text };
  const result = await manager.visit({ url, steps: [fill, click] });
  assert.equal(result.actionsTaken, 2);
  assert.deepEqual(dom.events, [text, 'input', 'change', 'click']);
  assert.ok(!commands('Runtime.callFunctionOn')[0].functionDeclaration.includes(text));
  dom.fields[0].name = 'password';
  assert.equal((await manager.visit({ url, steps: [fill] })).code, 'SENSITIVE_CONTROL');
  dom.fields.push(dom.fields[1]);
  assert.equal((await manager.visit({ url, steps: [click] })).code, 'AMBIGUOUS_CONTROL');
  assert.equal((await manager.visit({ url, steps: [{ ...click, label: 'Ne' }] })).code, 'CONTROL_NOT_FOUND');
  dom.document.body.innerText = 'Verify you are human';
  assert.equal((await manager.visit({ url })).code, 'CAPTCHA_REQUIRED');
  dom.document.body.innerText = 'Please enter password';
  assert.equal((await manager.visit({ url })).code, 'AUTH_REQUIRED');
  assert.deepEqual(dom.events, [text, 'input', 'change', 'click']);
});

test('manual dedicated login owns the visible target, syncs only at the destination, then clears only the scoped site', async () => {
  const options = { hitlUrl: 'https://sso.example.test/', cookies: () => [cookie, { ...cookie, domain: 'example.test' }] };
  const { manager, commands, http } = fixture(options);
  assert.equal((await manager.launchHitlLogin({ domain, dedicated: true })).launched, true);
  assert.deepEqual(commands('Target.createTarget'), [{ url: url + '/', background: false }]);
  assert.equal((await manager.syncHitlSession({ domain })).code, 'LOGIN_PENDING');
  assert.deepEqual(commands('Network.getCookies'), []);
  options.hitlUrl = url + '/home';
  assert.equal((await manager.syncHitlSession({ domain })).authenticated, true);
  assert.deepEqual(commands('Target.closeTarget'), [{ targetId: 'owned' }]);
  assert.deepEqual(commands('Runtime.evaluate'), []);
  assert.equal((await manager.clearSiteSessionAndSecret({ domain })).ok, true);
  assert.deepEqual(commands('Network.deleteCookies'), [{ domain, name: 'session', path: '/' }]);
  assert.deepEqual(commands('Storage.clearDataForOrigin'), [{ origin: url, storageTypes: 'all' }]);
  assert.ok(!http.some(u => u.endsWith('/list')));
  assert.equal((await manager.launchHitlLogin({ domain, dedicated: true })).launched, true);
  await manager.release();
  assert.equal(commands('Target.closeTarget').length, 2);
  assert.equal((await manager.cancelHitlLogin({ domain })).closed, false);
});

test('vault login never injects secrets on missing isolation or off-origin, GET or popup form submission', async () => {
  for (const mode of ['no-world', 'base', 'formaction', 'formmethod', 'target', 'redirect', 'missing-frame']) {
    let filled = false, refusedRedirect = false;
    const passEl = {
      form: {
        method: 'post', action: mode === 'base' ? 'https://other.test/send' : url,
        target: mode === 'target' ? '_blank' : '',
        querySelector() {
          return { form: this, hasAttribute: name => name === mode, formAction: 'https://other.test/send', formMethod: 'get' };
        },
      },
    };
    const session = {
      async send(method, params) {
        if (method === 'Page.getFrameTree') {
          if (mode === 'missing-frame') throw new Error();
          return { frameTree: { frame: { id: 'main', url } } };
        }
        if (method === 'Page.createIsolatedWorld') return mode === 'no-world' ? {} : { executionContextId: 7 };
        if (mode === 'redirect' && method === 'Page.navigate') {
          this.onEvent({ method: 'Fetch.requestPaused', params: { requestId: 'post', resourceType: 'Document',
            request: { method: 'POST', url: 'https://other.test/redirect' } } });
        }
        if (method === 'Fetch.failRequest') refusedRedirect = true;
        if (method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn') {
          if (params.expression === 'document.readyState') return { result: { value: 'complete' } };
          const expression = params.expression || '(' + params.functionDeclaration + ')(...args)';
          assert.ok(!expression.includes('synthetic-value'));
          if (mode === 'no-world') assert.equal(params.arguments, undefined);
          else assert.equal(params.executionContextId, 7);
          const value = vm.runInNewContext(expression, {
            args: params.arguments?.map(arg => arg.value),
            URL, location: new URL(url),
            document: {
              URL: url, body: {}, querySelector: () => null,
              querySelectorAll: selector => selector === 'input[type="password"]' ? [passEl] : [],
            },
            HTMLInputElement: class {}, HTMLElement: class {},
            Event: class { constructor() { filled = true; } },
          });
          return { result: { value } };
        }
        return {};
      },
    };
    const manager = new BrowserAuthManager({
      cdpDriver: { withOwnedTab: fn => fn(session) },
      sealedVault: {
        resolveDecryptedForHostOnly: () => ({ password: 'synthetic-value', loginUrl: url }),
        recordSessionStatus() {},
      },
    });
    const result = await manager.autoLoginWithSealedSecret({ domain });
    const expected = mode === 'no-world' ? 'ISOLATION_REQUIRED'
      : ['redirect', 'missing-frame'].includes(mode) ? 'UNTRUSTED_REDIRECT' : 'UNTRUSTED_FORM_ACTION';
    assert.equal(result.code, expected, mode);
    assert.equal(filled, false);
    if (mode === 'redirect') assert.equal(refusedRedirect, true);
  }
});

test('reading a page omits expensive assets, closes oversized pages and bounds repeated resource requests', async () => {
  const requests = ['Image', 'Font', 'Media', 'Prefetch', 'Script'].map(resourceType =>
    ({ resourceType, requestId: resourceType, request: { url, method: 'GET' } }));
  const r = fixture({ requests });
  assert.equal((await r.manager.visit({ url })).ok, true);
  assert.deepEqual(r.commands('Fetch.failRequest').map(row => row.requestId), ['Image','Font','Media','Prefetch']);
  assert.deepEqual(r.commands('Fetch.continueRequest').map(row => row.requestId), ['main','Script']);
  for (const options of [{ bytes: 16 * 1024 * 1024 + 1 }, { requests: Array(200).fill(requests[0]) }]) {
    const f = fixture(options);
    assert.equal((await f.manager.visit({ url })).code, 'BROWSER_RESOURCE_LIMIT');
    assert.equal(f.commands('Target.closeTarget').length, 1);
    assert.equal(f.commands('Runtime.callFunctionOn').length, 0);
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { DEFAULTS } from '../index.js';
import { soundCatalog } from '../core/sounds.js';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const CATALOG = Object.freeze({ ...soundCatalog(), defaults: { ...DEFAULTS } });
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function row(id, extra = {}) {
  return {
    id, displayTitle: `Title ${id}`, cwd: '/tmp/deepseek-harness',
    running: false, retainedBy: { mainView: 0 }, ...extra,
  };
}

async function boot(overrides = {}) {
  const calls = {
    notes: [], noteCloses: 0, plays: [], audios: [], focus: 0, opens: [], selectPanels: [],
    slots: [], formSets: [], permRequests: 0, eventUrls: [], remoteStreams: [], infos: [], modalClosed: 0,
    soundFetches: 0, retryDelays: [], stylesAppended: [], stylesRemoved: 0,
  };
  let activeLang = overrides.lang ?? 'en';
  let dictionaries = null;
  const localeListeners = new Set();
  const services = {};
  const ctxEffects = [];
  const timers = new Set();

  // ---- config controller ----
  let revision = 1;
  let formSnapshot = overrides.formLoading
    ? { status: 'loading', writable: false, value: undefined, revision }
    : {
      status: 'ready',
      writable: overrides.writable ?? true,
      value: structuredClone(overrides.rawConfig ?? DEFAULTS),
      revision,
    };
  const formSubs = new Set();
  const form = {
    getSnapshot: () => formSnapshot,
    subscribe(fn) { formSubs.add(fn); return () => formSubs.delete(fn); },
    async set(field, value) {
      calls.formSets.push({ field, value });
      if ((overrides.rejectWrites ?? []).includes(field)) return false;
      if (!formSnapshot.value) return false;
      revision += 1;
      formSnapshot = { ...formSnapshot, value: { ...formSnapshot.value, [field]: value }, revision };
      for (const fn of [...formSubs]) fn();
      return true;
    },
  };
  services.configForms = { get(id) { assert.equal(id, 'session-notify'); return form; } };

  // ---- session/list/layout state ----
  const rows = { ...(overrides.rows ?? {}) };
  const listSnap = { phase: 'ready', byId: rows };
  const pending = new Map(overrides.pending ?? []);
  const pendingSubs = new Set();
  let focusedFlag = overrides.focused ?? false;
  let visibility = overrides.visibility ?? 'visible';
  let activePanelId = overrides.activePanelId ?? null;
  let modalOpen = overrides.modalOpen ?? false;
  const locale = {
    register(ns, dicts) { assert.equal(ns, 'session-notify'); dictionaries = dicts; return () => {}; },
    bind() { return (key) => (dictionaries?.[activeLang] ?? dictionaries?.en)?.[key] ?? key; },
    getSnapshot: () => ({ active: activeLang }),
    getLocale: () => ({ active: activeLang }),
    resolveText(value) {
      if (typeof value === 'string') return value;
      return value?.[activeLang] ?? value?.en ?? '';
    },
    subscribe(fn) { localeListeners.add(fn); return () => localeListeners.delete(fn); },
  };
  services.locale = locale;
  services.sessions = { list: { getSnapshot: () => listSnap, subscribe: () => () => {} } };
  services['uiSession.sessionStatus'] = {
    getSnapshot: () => pending,
    subscribe(fn) { pendingSubs.add(fn); return () => pendingSubs.delete(fn); },
  };
  let workspaceValid = true;
  services.uiWorkspace = {
    openSession(id) {
      if (!workspaceValid) throw new Error('stale workspace service');
      calls.opens.push(id);
      if (overrides.throwOnOpen) throw new Error('open failed');
    },
  };
  services.layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId }) },
    selectPanel(id) { activePanelId = id; calls.selectPanels.push(id); },
  };
  services.slots = {
    inject(name, factory) {
      const reg = factory();
      if (reg && typeof reg === 'object') reg.injectedName = name;
      return () => { if (reg && typeof reg === 'object') reg.disposed = true; };
    },
    register(meta, component) {
      const rec = { meta, component, disposed: false };
      calls.slots.push(rec);
      return rec;
    },
  };
  // ---- fake Gateway Remote Stream (`ctx.remote`) ----
  const remoteSubscribers = new Set();
  const fakeZod = {
    number: () => ({ int: () => ({ nonnegative: () => ({ parse: (v) => v }) }) }),
    string: () => ({ min: () => ({ max: () => ({ parse: (v) => v }) }) }),
    record: () => ({ parse: (v) => v }),
    json: () => ({}),
    strictObject: () => ({ parse: (v) => v }),
  };
  const fakeGateway = {
    RemoteStreamCarrierError: class RemoteStreamCarrierError extends Error {},
    RemoteSnapshotStream: class FakeRemoteSnapshotStream {
      constructor(stream, handlers) {
        this.stream = stream;
        this.handlers = handlers;
        this.disposed = false;
        this.controller = new AbortController();
      }
      start() {
        const rec = {
          disposed: false,
          signal: this.controller.signal,
          pushBaseline: (payload) => {
            if (!this.disposed) this.handlers.replace({ id: 0, type: 'baseline', payload });
          },
          pushUpdate: (message) => {
            if (!this.disposed) this.handlers.update({ id: message.seq ?? 0, type: message.type ?? 'turn-end', payload: message });
          },
          markDisposed: () => { this.disposed = true; },
        };
        this.rec = rec;
        calls.remoteStreams.push(rec);
        remoteSubscribers.add(rec);
        void (async () => {
          try {
            for await (const frame of this.stream.open(this.controller.signal)) {
              if (this.disposed) break;
              if (this.handlers.isSnapshot(frame)) this.handlers.replace(frame);
              else this.handlers.update(frame);
            }
          } catch (error) {
            if (!this.disposed) this.handlers.failed(error);
          }
        })();
      }
      dispose() {
        this.disposed = true;
        if (this.rec) {
          this.rec.disposed = true;
          remoteSubscribers.delete(this.rec);
        }
        this.controller.abort();
      }
    },
  };
  services.remote = {
    async $mount() {
      services['remote.localSessionNotify'] = {
        async *follow(signal) {
          await new Promise((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', resolve, { once: true });
          });
        },
      };
      return async () => { delete services['remote.localSessionNotify']; };
    },
    $stream(spec) { return spec; },
  };

  if (overrides.omitSlots) delete services.slots;
  if (overrides.omitUiSession) delete services['uiSession.sessionStatus'];
  if (overrides.omitUiWorkspace) delete services.uiWorkspace;
  if (overrides.omitLayout) delete services.layout;

  // ---- optional-service reactive inject ----
  const waiters = new Map();
  const makeScoped = (deps) => {
    const scopedEffects = [];
    const scoped = {
      get: (name) => services[name],
      effect(fn) { const d = fn(); scopedEffects.push(d); return d; },
    };
    for (const dep of deps) scoped[dep] = services[dep];
    return {
      scoped,
      cleanup() { for (const d of scopedEffects.reverse()) { try { typeof d === 'function' ? d() : d?.dispose?.(); } catch { /* ignore */ } } scopedEffects.length = 0; },
    };
  };
  const ctx = {
    locale, sessions: services.sessions, configForms: services.configForms, remote: services.remote,
    get: (name) => services[name],
    effect(fn) { const d = fn(); ctxEffects.push(d); return d; },
    inject(deps, callback) {
      let mounted = null;
      let active = false;
      const record = {
        mount() {
          if (active || deps.some((dep) => services[dep] === undefined)) return;
          active = true;
          mounted = makeScoped(deps);
          callback(mounted.scoped);
        },
        unmount() { if (active) { mounted.cleanup(); mounted = null; active = false; } },
      };
      const key = deps[0];
      if (!waiters.has(key)) waiters.set(key, new Set());
      waiters.get(key).add(record);
      record.mount();
      return { dispose() { record.unmount(); waiters.get(key)?.delete(record); } };
    },
  };

  // ---- fake React with component-instance hooks and tree expansion ----
  let currentInst = null;
  const instances = new Map();
  let pendingEffects = [];
  let rootComponent = null;
  let rootProps = null;
  const fakeReact = {
    createElement(type, props, ...children) {
      const p = { ...(props ?? {}) };
      if (children.length === 1) p.children = children[0];
      else if (children.length > 1) p.children = children;
      return { type, props: p };
    },
    useState(initial) {
      const inst = currentInst;
      const index = inst.cursor++;
      if (!(index in inst.hooks)) inst.hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
      const slot = inst.hooks[index];
      return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useEffect(fn, deps) {
      const inst = currentInst;
      const index = inst.cursor++;
      const prev = inst.hooks[index];
      const changed = prev === undefined || deps === undefined || !prev.deps || deps.length !== prev.deps.length || deps.some((dep, i) => !Object.is(dep, prev.deps[i]));
      if (!changed) return;
      if (prev?.cleanup) { try { prev.cleanup(); } catch { /* ignore */ } }
      const record = { deps, fn, cleanup: null };
      inst.hooks[index] = record;
      pendingEffects.push(record);
    },
    useCallback(fn) { currentInst.cursor += 1; return fn; },
    useRef(initial) {
      const inst = currentInst;
      const index = inst.cursor++;
      if (!(index in inst.hooks)) inst.hooks[index] = { current: initial };
      return inst.hooks[index];
    },
  };

  function renderNode(node, path) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${path}.${index}`));
    if (typeof node.type === 'function') {
      let inst = instances.get(path);
      if (!inst) { inst = { hooks: [], cursor: 0 }; instances.set(path, inst); }
      inst.cursor = 0;
      const previous = currentInst;
      currentInst = inst;
      let out;
      try { out = node.type(node.props); } finally { currentInst = previous; }
      return renderNode(out, `${path}>`);
    }
    const props = { ...node.props };
    const raw = props.children;
    delete props.children;
    const flat = Array.isArray(raw) ? raw.flat(Infinity) : raw;
    const children = [];
    if (Array.isArray(flat)) flat.forEach((child, index) => children.push(renderNode(child, `${path}.${index}`)));
    else if (flat !== undefined && flat !== null && typeof flat !== 'boolean') children.push(renderNode(flat, `${path}.0`));
    return { type: node.type, props, children };
  }

  function renderRoot() {
    pendingEffects = [];
    const tree = renderNode({ type: rootComponent, props: rootProps ?? {} }, 'root');
    for (const record of pendingEffects.splice(0)) {
      try { const cleanup = record.fn(); record.cleanup = typeof cleanup === 'function' ? cleanup : null; } catch { /* ignore */ }
    }
    return tree;
  }

  const fakePrimitives = {
    Button: 'Button', Switch: 'Switch', Menu: 'Menu', IconPlayOutlineRegular: 'IconPlayOutlineRegular',
    IconChevronDownOutlineRegular: 'IconChevronDownOutlineRegular',
    modalSelector: '[role="dialog"][aria-modal="true"]',
    closeTopModal() {
      if (modalOpen) {
        modalOpen = false;
        calls.modalClosed += 1;
      }
    },
  };

  // ---- fake browser ----
  class FakeNotification {
    static permission = overrides.permission ?? 'granted';
    static requestPermission() {
      calls.permRequests += 1;
      if (typeof overrides.requestPermission === 'function') return overrides.requestPermission();
      return Promise.resolve(FakeNotification.permission);
    }
    constructor(title, options) {
      this.title = title;
      this.options = options;
      this.closed = false;
      this.listeners = new Map();
      this.onclick = null;
      this.onclose = null;
      this.onerror = null;
      calls.notes.push(this);
    }
    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, []);
      this.listeners.get(name).push(fn);
    }
    show() {}
    close() {
      if (this.closed) return;
      this.closed = true;
      calls.noteCloses += 1;
      try { this.onclose?.(); } catch { /* ignore */ }
      for (const fn of this.listeners.get('close') ?? []) fn();
    }
  }

  const stylesById = new Map();
  const doc = {
    hasFocus: () => focusedFlag,
    visibilityState: visibility,
    documentElement: { lang: activeLang },
    querySelector: (selector) => (modalOpen && selector === fakePrimitives.modalSelector ? {} : null),
    getElementById: (id) => stylesById.get(id) ?? null,
    createElement: (tag) => {
      const attrs = new Map();
      const el = {
        tagName: String(tag).toUpperCase(),
        id: '',
        textContent: '',
        setAttribute(k, v) { attrs.set(k, v); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        remove() {
          if (stylesById.get(this.id) === this) stylesById.delete(this.id);
          calls.stylesRemoved += 1;
        },
      };
      return el;
    },
    head: {
      appendChild(el) {
        stylesById.set(el.id, el);
        calls.stylesAppended.push(el);
      },
    },
  };
  const fetchImpl = async (url, init = {}) => {
    if (url === '/api/session-notify/sounds') {
      calls.soundFetches += 1;
      if (overrides.catalogFail) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => structuredClone(overrides.catalog ?? CATALOG) };
    }
    if (url === '/api/session-notify/play') {
      const body = JSON.parse(init.body);
      calls.plays.push(body);
      if (overrides.playResult) {
        return { ok: true, status: 200, json: async () => ({ ...overrides.playResult, soundId: body.soundId }) };
      }
      return { ok: true, status: 200, json: async () => ({ played: true, soundId: body.soundId }) };
    }
    if (url === '/api/session-notify/focus') {
      calls.focus += 1;
      return { ok: true, status: 200, json: async () => ({ focused: true }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.volume = 1;
      this.currentTime = 0;
      this.paused = false;
      this.played = false;
      this.listeners = new Map();
      calls.audios.push(this);
    }
    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, []);
      this.listeners.get(name).push(fn);
    }
    removeEventListener(name, fn) {
      const arr = this.listeners.get(name);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    play() {
      this.played = true;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }

  const sandbox = vm.createContext({
    __ModuleLoader__: { load(module) { loaded = module; } },
    console: { info: (...args) => calls.infos.push(args.map(String).join(' ')), warn: (...args) => calls.infos.push(args.map(String).join(' ')) },
    document: doc,
    location: overrides.location ?? { protocol: 'dsh-app:', hostname: 'app' },
    Notification: FakeNotification,
    Audio: overrides.omitAudio ? undefined : FakeAudio,
    AbortController, TextDecoder, TextEncoder, ReadableStream,
    setTimeout: (fn, ms) => {
      if (ms >= 1000 && ms <= 60000) calls.retryDelays.push(ms);
      if (overrides.captureTimers) {
        const handle = { fn, ms, cleared: false };
        timers.add(handle);
        return handle;
      }
      const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
      timers.add(t);
      return t;
    },
    clearTimeout: (t) => {
      timers.delete(t);
      if (t && typeof t === 'object' && 'cleared' in t) t.cleared = true;
      else clearTimeout(t);
    },
    Date: { now: () => Date.now() },
    fetch: fetchImpl,
  });
  sandbox.window = sandbox;

  let loaded;
  vm.runInContext(source, sandbox);
  const plugin = loaded.factory((id) => {
    if (id === 'react') return fakeReact;
    if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return fakePrimitives;
    if (id === 'zod') return { z: fakeZod };
    if (id === '@deepseek-ai/dsh-api-gateway/client') return fakeGateway;
    throw new Error(`unexpected require ${id}`);
  });
  plugin.apply(ctx);

  async function settle() {
    await flush();
  }
  await settle();

  const app = {
    calls, form, plugin, services, sandbox, FakeNotification, stylesById, timers,
    async settle() { await settle(); },
    async pushBaseline(payload) {
      const conn = calls.remoteStreams.at(-1);
      assert.ok(conn, 'Remote stream must be open');
      conn.pushBaseline(payload);
      await settle();
    },
    async pushSse(message) {
      const conn = calls.remoteStreams.at(-1);
      assert.ok(conn, 'Remote stream must be open');
      conn.pushUpdate(message);
      await settle();
    },
    pushForm(next) {
      formSnapshot = next;
      for (const fn of [...formSubs]) fn();
    },
    setFocused(next) { focusedFlag = next; },
    setModalOpen(next) { modalOpen = next; },
    setVisibility(next) { visibility = next; doc.visibilityState = next; },
    setActivePanel(next) { activePanelId = next; },
    setPending(entries) {
      pending.clear();
      for (const [k, v] of entries) pending.set(k, v);
      for (const fn of [...pendingSubs]) fn();
    },
    provideService(name, value) {
      services[name] = value;
      for (const rec of waiters.get(name) ?? []) rec.mount();
    },
    replaceService(name, value) {
      for (const rec of waiters.get(name) ?? []) rec.unmount();
      services[name] = value;
      for (const rec of waiters.get(name) ?? []) rec.mount();
    },
    invalidateWorkspace() { workspaceValid = false; },
    mount(name, key) {
      const rec = calls.slots.find((entry) => entry.meta.name === name && (key === undefined || entry.meta.key === key || entry.meta.id === key));
      assert.ok(rec, `slot registration missing: ${name} ${key ?? ''}`);
      rootComponent = rec.component;
      rootProps = arguments[2] ?? {};
      instances.clear();
      return renderRoot();
    },
    renderMore() { return renderRoot(); },
    async dispose() {
      for (const fn of ctxEffects.reverse()) { try { fn?.(); } catch { /* ignore */ } }
      ctxEffects.length = 0;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await settle();
    },
  };
  return app;
}

function find(tree, predicate, out = []) {
  if (tree === null || tree === undefined || typeof tree === 'boolean') return out;
  if (typeof tree === 'string' || typeof tree === 'number') return out;
  if (Array.isArray(tree)) { for (const child of tree) find(child, predicate, out); return out; }
  if (predicate(tree)) out.push(tree);
  for (const value of Object.values(tree.props ?? {})) {
    if (value && typeof value === 'object' && typeof value.type !== 'undefined') find(value, predicate, out);
  }
  for (const child of tree.children ?? []) find(child, predicate, out);
  return out;
}

function textOf(tree) {
  if (tree === null || tree === undefined || typeof tree === 'boolean') return '';
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(textOf).join(' ');
  return (tree.children ?? []).map(textOf).join(' ');
}

const doneEvent = (seq, sessionId = 's1', extra = {}) => ({
  type: 'turn-end', seq, sessionId, turn: 1, kind: 'done', reasonKind: 'completed',
  errorMessage: '', durationMs: 24000, steps: 6, response: 'Clean preview.', ...extra,
});

test('client CSS uses only real DSH tokens and no hardcoded colors', () => {
  const match = source.match(/const CSS = `([\s\S]*?)`;/);
  assert.ok(match);
  const tokens = [...match[1].matchAll(/--dsw-[a-z0-9-]+/g)].map((m) => m[0]);
  assert.ok(tokens.length > 0);
  const allowed = new Set([
    '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary',
    '--dsw-alias-border-l2', '--dsw-alias-state-error-primary', '--dsw-alias-settings-card-stroke',
    '--dsw-alias-settings-card-fill', '--dsw-radius-xl', '--dsw-alias-state-business-primary',
  ]);
  assert.deepEqual([...new Set(tokens)].filter((token) => !allowed.has(token)), []);
  assert.doesNotMatch(match[1], /#[0-9a-f]{3,8}\b|rgba?\(/i, 'CSS must not fall back to literal colors');
});

test('a durable turn-end creates a silent notification with a bundled sound', async () => {
  const app = await boot({ rows: { s1: row('s1', { displayTitle: 'Push in DSH' }) } });
  await app.pushSse({ type: 'cursor', seq: 0 });
  await app.pushSse(doneEvent(1));
  assert.equal(app.calls.notes.length, 1);
  const note = app.calls.notes[0];
  assert.equal(note.title, 'Push in DSH · deepseek-harness');
  assert.equal(note.options.body, 'Done (24s · 6 steps): Clean preview.');
  assert.equal(note.options.silent, true);
  assert.deepEqual(app.calls.plays, [{ soundId: 'builtin:neon-bell', volume: 0.5 }]);
  await app.dispose();
});

test('error reason is localized and uses the error sound override; preview off hides text', async () => {
  const app = await boot({
    rawConfig: { ...DEFAULTS, errorSound: 'builtin:cracked-bell', showPreview: false },
    rows: { s1: row('s1') },
  });
  await app.pushSse(doneEvent(1, 's1', { kind: 'error', reasonKind: 'max-tokens', response: 'secret', errorMessage: 'secret reason' }));
  assert.equal(app.calls.notes.length, 1);
  assert.equal(app.calls.notes[0].options.body, 'Error: Response token limit reached');
  assert.equal(app.calls.plays[0].soundId, 'builtin:cracked-bell');
  await app.dispose();
});

test('clicking a notification opens its chat even if the row is absent, and survives close-before-click', async () => {
  const app = await boot({ rows: {} });
  await app.pushSse(doneEvent(1, 'ephemeral'));
  const note = app.calls.notes.at(-1);
  assert.ok(note);
  note.onclose?.();
  assert.equal(typeof note.onclick, 'function', 'close must not detach the click handler');
  note.onclick();
  await app.settle();
  assert.deepEqual(app.calls.opens, ['ephemeral']);
  assert.equal(app.calls.selectPanels.length, 0, 'openSession already reveals the conversation; no extra panel call');
  assert.equal(app.calls.focus, 1);
  assert.equal(note.closed, true);
  note.onclick();
  assert.deepEqual(app.calls.opens, ['ephemeral'], 'the same notification activates only once');
  await app.dispose();
});

test('repeated notifications never null earlier click handlers; oldest is closed at the cap', async () => {
  const app = await boot({ rows: { s1: row('s1') } });
  for (let i = 1; i <= 51; i += 1) await app.pushSse(doneEvent(i, i === 1 ? 's1' : `s${i}`));
  assert.equal(app.calls.notes.length, 51);
  assert.equal(app.calls.notes[0].closed, true, 'oldest notification closed at 50 active');
  assert.equal(typeof app.calls.notes[0].onclick, 'function', 'even a closed historic banner keeps its handler');
  assert.equal(typeof app.calls.notes[1].onclick, 'function');
  app.calls.notes[0].onclick();
  await app.settle();
  assert.deepEqual(app.calls.opens, ['s1']);
  await app.dispose();
});

test('onlyWhenAway respects focused window and open Settings panel', async () => {
  const app = await boot({ focused: true, activePanelId: null, rows: { s1: row('s1', { retainedBy: { mainView: 1 } }) } });
  await app.pushSse(doneEvent(1));
  assert.equal(app.calls.notes.length, 0, 'quiet while watching the active chat');
  app.setActivePanel('settings');
  await app.pushSse(doneEvent(2));
  assert.equal(app.calls.notes.length, 1, 'notifies when a panel covers the chat');
  app.setActivePanel(null);
  app.setFocused(false);
  await app.pushSse(doneEvent(3));
  assert.equal(app.calls.notes.length, 2, 'notifies while away');
  await app.dispose();
});

test('Settings is a modal: it never counts as watching the chat and is closed on notification activation', async () => {
  const app = await boot({
    focused: true, modalOpen: true,
    rows: { s1: row('s1', { retainedBy: { mainView: 1 } }) },
  });
  await app.pushSse(doneEvent(1));
  assert.equal(app.calls.notes.length, 1, 'a modal over the active chat does not suppress notifications');
  app.calls.notes[0].onclick();
  await app.settle();
  assert.equal(app.calls.modalClosed, 1, 'clicking closes the Settings modal before revealing the chat');
  assert.deepEqual(app.calls.opens, ['s1']);
  await app.dispose();
});

test('attention notifications come from pendingInteraction changes with localized details', async () => {
  const app = await boot({ focused: true, lang: 'ru', rows: { bg: row('bg', { displayTitle: 'Деплой' }) } });
  app.setPending([['bg', {
    pendingInteraction: {
      kind: 'approval', key: 'approval:1', toolName: 'bash', reason: 'raw',
      displayReason: { en: 'Run publish', ru: 'Запустить публикацию' },
    },
  }]]);
  await app.settle();
  assert.equal(app.calls.notes.length, 1);
  assert.equal(app.calls.notes[0].title, 'Деплой · deepseek-harness');
  assert.equal(app.calls.notes[0].options.body, 'Подтверждение · bash: Запустить публикацию');
  app.calls.notes[0].onclick();
  await app.settle();
  assert.deepEqual(app.calls.opens, ['bg']);
  await app.dispose();
});

test('test notification awaits permission from a user gesture and reports delivery status in the row', async () => {
  let resolvePermission;
  const app = await boot({
    permission: 'default',
    rows: { s1: row('s1', { retainedBy: { mainView: 1 } }) },
    requestPermission: () => new Promise((resolve) => { resolvePermission = resolve; }),
  });
  const tree = app.mount('settings.general.group.notifications.item');
  const testButton = find(tree, (node) => node.type === 'Button' && textOf(node) === 'Test')[0];
  assert.ok(testButton);
  testButton.props.onClick();
  await app.settle();
  assert.equal(app.calls.permRequests, 1);
  assert.equal(app.calls.notes.length, 0, 'no notification before permission resolves');
  resolvePermission('granted');
  await app.settle();
  assert.equal(app.calls.notes.length, 1);
  app.calls.notes[0].onclick();
  await app.settle();
  assert.deepEqual(app.calls.opens, ['s1'], 'clicking the test banner returns to the active chat');
  const after = app.renderMore();
  assert.match(textOf(after), /Test notification sent\./);
  await app.dispose();
});

test('a permission prompt that resolves late uses current settings and no stale banner text', async () => {
  let resolvePermission;
  const app = await boot({
    permission: 'default',
    rows: { s1: row('s1') },
    requestPermission: () => new Promise((resolve) => { resolvePermission = resolve; }),
  });
  await app.pushSse(doneEvent(1, 's1', { response: 'private old reply' }));
  assert.equal(app.calls.notes.length, 0);
  const snapshot = app.form.getSnapshot();
  app.pushForm({
    ...snapshot,
    revision: snapshot.revision + 1,
    value: { ...snapshot.value, notify: false, sound: 'off' },
  });
  resolvePermission('granted');
  await app.settle();
  assert.equal(app.calls.notes.length, 0, 'turning notifications and sound off while the prompt was open wins');
  assert.equal(app.calls.plays.length, 0);
  await app.dispose();
});

test('Settings rows write through configForms and use real primitive components', async () => {
  const app = await boot({ rows: { s1: row('s1') } });
  let tree = app.mount('settings.general.group.notifications.item');
  const notifySwitch = find(tree, (node) => node.type === 'Switch' && node.props.label === 'System notifications')[0];
  assert.ok(notifySwitch, 'uses plain Switch primitive');
  notifySwitch.props.onChange(false);
  await app.settle();
  assert.deepEqual(app.calls.formSets[0], { field: 'notify', value: false });

  tree = app.renderMore();
  const soundMenu = find(tree, (node) => node.type === 'Menu')[0];
  assert.ok(soundMenu && soundMenu.props.items.some((item) => item.id === 'builtin:pocket-bell'));
  soundMenu.props.onSelect('builtin:pocket-bell');
  await app.settle();
  assert.deepEqual(app.calls.formSets.at(-1), { field: 'sound', value: 'builtin:pocket-bell' });

  tree = app.renderMore();
  const playButton = find(tree, (node) => node.type === 'Button' && node.props.icon?.type === 'IconPlayOutlineRegular')[0];
  assert.ok(playButton, 'preview uses the Button primitive with a play icon');
  assert.equal(playButton.props.disabled, false);
  playButton.props.onClick();
  await app.settle();
  assert.equal(app.calls.plays.at(-1).soundId, 'builtin:pocket-bell');
  assert.equal(app.calls.plays.at(-1).waitForExit, true, 'preview verifies the real afplay exit');
  await app.dispose();
});

test('advanced plugin page shares the configForms controller and keeps all settings writable', async () => {
  const app = await boot({});
  const tree = app.mount('plugins.bundle.config', '@local/dsh-session-notify');
  assert.match(textOf(tree), /Settings → General → Notifications/);
  const workspaceSwitch = find(tree, (node) => node.type === 'Switch' && node.props.label === 'Include project name')[0];
  assert.ok(workspaceSwitch);
  workspaceSwitch.props.onChange(false);
  await app.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(app.calls.formSets.at(-1))), {
    field: 'showWorkspace', value: false,
  });
  assert.ok(find(tree, (node) => node.type === 'Button' && node.props['aria-haspopup'] === 'menu').length >= 2);
  const labels = find(tree, (node) => node.type === 'Button' && node.props['aria-haspopup'] === 'menu')
    .map((node) => node.props['aria-label']);
  assert.equal(new Set(labels).size, labels.length, 'role pickers have unique accessible names including the selected value');
  await app.dispose();
});

test('a late snapshot from an earlier volume write cannot overwrite the draft being dragged', async () => {
  const app = await boot({});
  let tree = app.mount('plugins.bundle.config', '@local/dsh-session-notify');
  let range = find(tree, (node) => node.type === 'input' && node.props.type === 'range')[0];
  assert.ok(range);
  range.props.onChange({ target: { value: '0.8' } });
  tree = app.renderMore();
  range = find(tree, (node) => node.type === 'input' && node.props.type === 'range')[0];
  assert.equal(range.props.value, 0.8);

  const snapshot = app.form.getSnapshot();
  app.pushForm({ ...snapshot, revision: snapshot.revision + 1, value: { ...snapshot.value, volume: 0.6 } });
  app.renderMore();
  tree = app.renderMore();
  range = find(tree, (node) => node.type === 'input' && node.props.type === 'range')[0];
  assert.equal(range.props.value, 0.8, 'older host echo must not replace the active draft');

  range.props.onPointerUp();
  await app.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(app.calls.formSets.at(-1))), { field: 'volume', value: 0.8 });
  await app.dispose();
});

test('late-mounting uiWorkspace flushes a navigation requested by click and cleanup is clean', async () => {
  const app = await boot({ omitUiWorkspace: true, rows: { s1: row('s1') } });
  await app.pushSse(doneEvent(1));
  app.calls.notes[0].onclick();
  assert.deepEqual(app.calls.opens, []);
  app.provideService('uiWorkspace', { openSession: (id) => app.calls.opens.push(id) });
  assert.deepEqual(app.calls.opens, ['s1']);
  await app.dispose();
});

test('dispose closes active notifications, stops active audio, clears uiWorkspace, and removes deduplicated styles', async () => {
  const app = await boot({
    location: { protocol: 'https:', hostname: 'remote.example' },
    rows: { s1: row('s1') },
  });
  app.mount('settings.general.group.notifications.item');
  app.mount('plugins.bundle.config', '@local/dsh-session-notify');
  assert.equal(app.calls.stylesAppended.length, 1, 'style tag must be injected once and deduplicated');
  assert.equal(app.calls.stylesAppended[0].id, 'dsh-session-notify-styles');

  await app.pushSse(doneEvent(1));
  const oldNote = app.calls.notes[0];
  assert.equal(app.calls.audios.length, 1);
  const audio = app.calls.audios[0];

  await app.dispose();
  assert.equal(oldNote.closed, true, 'dispose must close active Notification instances');
  assert.equal(audio.paused, true, 'dispose must pause active <audio> playback');
  assert.equal(audio.src, '', 'dispose must clear <audio> src');
  assert.equal(app.stylesById.has('dsh-session-notify-styles'), false, 'dispose must remove style tag');
  assert.equal(app.plugin.internals.parseSseBlock, undefined, 'dead SSE parser must be removed');
});

test('sound catalog failure does not disable browser notifications and retries with bounded exponential backoff', async () => {
  const app = await boot({
    catalogFail: true,
    captureTimers: true,
    rows: { s1: row('s1', { displayTitle: 'Remote Turn' }) },
  });
  await app.pushSse(doneEvent(1));
  assert.equal(app.calls.notes.length, 1, 'browser notifications must still deliver when /sounds fails');
  assert.equal(app.calls.notes[0].title, 'Remote Turn · deepseek-harness');

  const maxRetries = app.plugin.internals.MAX_CATALOG_RETRIES;
  assert.equal(maxRetries, 5);
  for (let i = 0; i < maxRetries + 2; i += 1) {
    const pendingRetry = [...app.timers].find((t) => !t.cleared && t.ms !== 2500 && t.ms >= 1000);
    if (!pendingRetry) break;
    app.timers.delete(pendingRetry);
    pendingRetry.fn();
    await app.settle();
  }
  assert.equal(app.calls.soundFetches, 1 + maxRetries, 'must stop retrying after MAX_CATALOG_RETRIES');
  assert.deepEqual(app.calls.retryDelays.filter((ms) => ms !== 2500), [2000, 4000, 8000, 16000, 32000]);
  await app.dispose();
});

test('remote Web uses <audio> against /api/session-notify/sounds/<file> and non-macOS Desktop falls back to <audio>', async () => {
  const webApp = await boot({
    location: { protocol: 'https:', hostname: 'remote.example' },
    rows: { s1: row('s1') },
  });
  await webApp.pushSse(doneEvent(1));
  assert.equal(webApp.calls.plays.length, 0, 'remote Web must not trigger afplay on Host Mac');
  assert.equal(webApp.calls.audios.length, 1);
  assert.equal(webApp.calls.audios[0].src, '/api/session-notify/sounds/neon-bell.mp3');
  assert.equal(webApp.calls.audios[0].volume, 0.5);
  assert.equal(webApp.calls.audios[0].played, true);
  await webApp.dispose();

  const linuxApp = await boot({
    playResult: { played: false, reason: 'unsupported-platform' },
    rows: { s1: row('s1') },
  });
  await linuxApp.pushSse(doneEvent(1));
  assert.equal(linuxApp.calls.plays.length, 1);
  assert.equal(linuxApp.calls.audios.length, 1, 'non-macOS Desktop must fall back to <audio>');
  assert.equal(linuxApp.calls.audios[0].src, '/api/session-notify/sounds/neon-bell.mp3');
  await linuxApp.dispose();
});

test('a stale workspace service never blocks a newer live workspace from opening the chat', async () => {
  const app = await boot({ rows: { s1: row('s1') } });
  await app.pushSse(doneEvent(1));
  const note = app.calls.notes[0];
  app.invalidateWorkspace();
  app.replaceService('uiWorkspace', { openSession: (id) => app.calls.opens.push(`new:${id}`) });
  note.onclick();
  await app.settle();
  assert.deepEqual(app.calls.opens, ['new:s1']);
});

test('dispose stops Remote stream, removes subscriptions, and clears registered UI', async () => {
  const app = await boot({ rows: { s1: row('s1') } });
  assert.equal(app.calls.slots.length, 2);
  assert.equal(app.calls.eventUrls.length, 0, 'must never open an HTTP /api/session-notify/events stream');
  const conn = app.calls.remoteStreams.at(-1);
  assert.ok(conn, 'Remote stream must be active');
  await app.dispose();
  assert.equal(conn.signal.aborted, true);
  assert.equal(conn.disposed, true);
  assert.equal(app.calls.slots.every((slot) => slot.disposed), true);
});

test('Remote baseline skips historical turns on first connect, replays missed turns on same-epoch reconnect, and resets on epoch change', async () => {
  const app = await boot({ rows: { s1: row('s1'), s2: row('s2') } });
  await app.pushBaseline({ cursor: 2, oldestSeq: 1, epoch: 'epoch-1', events: [doneEvent(1), doneEvent(2)] });
  assert.equal(app.calls.notes.length, 0, 'initial baseline must not spam historical turns');

  await app.pushBaseline({ cursor: 3, oldestSeq: 1, epoch: 'epoch-1', events: [doneEvent(1), doneEvent(2), doneEvent(3, 's2')] });
  assert.equal(app.calls.notes.length, 1, 'same-epoch reconnect must replay missed turn 3');
  assert.equal(app.calls.notes[0].title.includes('Title s2'), true);

  await app.pushBaseline({ cursor: 1, oldestSeq: 1, epoch: 'epoch-2', events: [doneEvent(1, 's1')] });
  assert.equal(app.calls.notes.length, 1, 'new Host epoch must reset cursor without replaying old turns');
  await app.dispose();
});

test('Russian pluralization and banner formatting are pure internals', async () => {
  const app = await boot({});
  const { dictionaries, formatSteps } = app.plugin.internals;
  assert.equal(formatSteps(22, true), '22 шага');
  assert.equal(formatSteps(11, true), '11 шагов');
  const banner = app.plugin.internals.buildBanner({
    kind: 'done',
    row: { displayTitle: 'Аудит', cwd: '/Projects/deepseek-harness' },
    summary: { response: 'Готово', durationMs: 24000, steps: 22 },
    cfg: { ...DEFAULTS, showPreview: true, showWorkspace: true, showDuration: true },
    t: (key) => dictionaries.ru[key] ?? key,
    isRu: true,
  });
  assert.equal(banner.title, 'Аудит · deepseek-harness');
  assert.equal(banner.body, 'Готово (24с · 22 шага): Готово');
  await app.dispose();
});

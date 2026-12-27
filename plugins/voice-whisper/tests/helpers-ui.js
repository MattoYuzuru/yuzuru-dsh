import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Deterministic synthetic UI harness. No DOM renderer, browser permissions, audio or live RPC.
export const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
export const tick = () => new Promise(resolve => setImmediate(resolve));
export function fakeReact() {
  let active;
  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity) }; },
    useState(initial) { const owner = active, index = owner.index++; if (!(index in owner.hooks)) owner.hooks[index] = typeof initial === 'function' ? initial() : initial; return [owner.hooks[index], value => { owner.hooks[index] = typeof value === 'function' ? value(owner.hooks[index]) : value; }]; },
    useRef(initial) { const owner = active, index = owner.index++; if (!(index in owner.hooks)) owner.hooks[index] = { current: initial }; return owner.hooks[index]; },
    useEffect(callback, deps) { const owner = active, index = owner.index++, prior = owner.hooks[index]; if (!prior || !deps || deps.length !== prior.deps?.length || deps.some((value, i) => !Object.is(value, prior.deps[i]))) owner.effects.push(() => { prior?.cleanup?.(); owner.hooks[index] = { deps, cleanup: callback() }; }); },
    useMemo(factory, deps) { const owner = active, index = owner.index++, prior = owner.hooks[index]; if (!prior || deps.some((value, i) => !Object.is(value, prior.deps[i]))) owner.hooks[index] = { deps, value: factory() }; return owner.hooks[index].value; },
    useCallback(callback, deps) { return React.useMemo(() => callback, deps); },
    useSyncExternalStore(subscribe, getSnapshot) { const [, set] = React.useState(getSnapshot); React.useEffect(() => { const update = () => set(getSnapshot()); const unsubscribe = subscribe(update); update(); return unsubscribe; }, [subscribe, getSnapshot]); return getSnapshot(); }
  };
  async function mount(Component, props) {
    const root = { hooks: [], effects: [], index: 0 }, children = new Map(); let tree, currentProps = props, unmounted = false;
    const cleanup = owner => { for (const hook of owner.hooks) hook?.cleanup?.(); };
    function render(owner, component, componentProps) {
      owner.index = 0; active = owner;
      try { return component(componentProps); } finally { active = undefined; }
    }
    function materialize(node, path, seen) {
      if (!node || typeof node !== 'object') return node;
      if (typeof node.type === 'function') {
        const key = `${path}:${node.props.key ?? ''}`; let owner = children.get(key);
        if (!owner || owner.component !== node.type) {
          if (owner) cleanup(owner);
          owner = { component: node.type, hooks: [], effects: [], index: 0 }; children.set(key, owner);
        }
        seen.add(key);
        return materialize(render(owner, node.type, { ...node.props, children: node.children }), `${path}.render`, seen);
      }
      return { ...node, children: (node.children ?? []).map((child, index) => materialize(child, `${path}.${index}`, seen)) };
    }
    async function update(next = currentProps) {
      assert.equal(unmounted, false, 'Updating an unmounted synthetic component'); currentProps = next;
      for (let round = 0; round < 8; round++) {
        const seen = new Set(); tree = materialize(render(root, Component, currentProps), 'root', seen);
        for (const [key, owner] of children) if (!seen.has(key)) { cleanup(owner); children.delete(key); }
        for (const owner of [root, ...children.values()]) for (const effect of owner.effects.splice(0)) effect();
        await tick();
      }
      return tree;
    }
    await update();
    return { get tree() { return tree; }, get props() { return currentProps; }, update,
      unmount() { if (unmounted) return; unmounted = true; cleanup(root); for (const owner of children.values()) cleanup(owner); } };
  }
  return { React, mount };
}

export function elements(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (typeof tree.type === 'function') return elements(tree.type({ ...tree.props, children: tree.children }));
  return [tree, ...(tree.children ?? []).flatMap(elements)];
}
export const find = (tree, predicate) => elements(tree).find(predicate);
export const byAria = (tree, label) => find(tree, node => node.props['aria-label'] === label);
export const button = (tree, label) => find(tree, node => node.type === 'button' && (node.props['aria-label'] === label || node.children?.includes(label)));
export function visibleText(tree) {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (!tree || typeof tree !== 'object') return '';
  if (typeof tree.type === 'function') return visibleText(tree.type({ ...tree.props, children: tree.children }));
  if (['style', 'script'].includes(tree.type) || tree.props.hidden || tree.props['aria-hidden'] === true) return '';
  return (tree.children ?? []).map(visibleText).join('');
}
export const syntheticResult = (projectId = 'project-a', text = 'DeepSeek fixture', rawText = 'дипсик fixture') => ({ text, rawText, project: { id: projectId, title: `Fixture ${projectId}`, path: `/synthetic/${projectId}` }, dictionaryRevision: 4, replacements: [], audioSeconds: 1, inferenceSeconds: 0.1 });
export const syntheticStatus = () => ({
  settings: { revision: 0, providerId: 'whisper-local', language: 'ru', hotkey: 'option', keepDictationLog: true, auditTokenBudget: 400000, model: {}, lastAuditAt: 0 },
  model: { provider: 'fixture', model: 'never-contacted' },
  models: [{ provider: 'fixture', providerName: 'Fixture', id: 'never-contacted', name: 'Never Contacted' }],
  providers: [{ id: 'whisper-local', name: 'Fixture Whisper', languages: ['ru', 'en', 'auto'] }],
  engine: { ready: true }, audio: { maxSeconds: 120 },
  projects: ['a', 'b'].map(letter => ({ id: `project-${letter}`, title: `Fixture ${letter}`, path: `/synthetic/project-${letter}` })),
  currentProject: { id: 'project-a' }, activeJobs: [],
  journal: { enabled: true, segments: 0, sinceLastAudit: { dictations: 0, seconds: 0, fixes: 0, fixedDictations: 0, topFixes: [] }, remind: false },
  audits: []
});

export async function createUiFixture({ generated = false, timer = setTimeout, startGate, stopGate, transcribeGate, insertResult = true, captureRevision = () => 1, onRpc, locale = 'keys' } = {}) {
  const { React, mount } = fakeReact(); const slots = [], effects = [], mounts = [], requests = [], captures = [];
  const counts = { media: 0, decoder: 0, persistence: 0, sends: 0, inserts: [], remembered: [] };
  const transcribing = deferred(); let nextId = 0, disposed = false;
  const fail = what => () => { throw Error(`Forbidden real ${what} in synthetic UI test`); };
  class Capture {
    constructor(options) { this.options = options; this.phase = 'idle'; this.disposals = 0; this.seconds = 0; captures.push(this); }
    emit(phase) { this.phase = phase; this.options.onState(phase); }
    async start(signal) { this.signal = signal; this.emit('requesting'); if (startGate) await startGate.promise; if (!signal?.aborted) this.emit('recording'); }
    async stop() { this.emit('decoding'); if (stopGate) await stopGate.promise; return new Uint8Array([1, 2]); }
    segment(bytes = new Uint8Array([3, 4])) { this.options.onSegment(bytes); }
    elapsed() { return this.seconds; }
    level() { return 0.5; }
    async dispose() { this.disposals++; this.phase = 'idle'; }
    async cancel() { await this.dispose(); }
  }
  const listened = [];
  const winListeners = new Map();
  const win = {
    hidden: false,
    addEventListener(type, fn) { listened.push(type); const set = winListeners.get(type) ?? new Set(); set.add(fn); winListeners.set(type, set); },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
    localStorage: null, sessionStorage: null
  };
  const doc = { hidden: false, activeElement: null, addEventListener(type) { listened.push(type); }, removeEventListener() {} };
  const storage = new Proxy({}, { get() { counts.persistence++; throw Error('Transient dictations must not use browser storage'); }, set() { counts.persistence++; throw Error('Transient dictations must not persist'); } });
  win.localStorage = storage; win.sessionStorage = storage;
  const sandbox = vm.createContext({
    window: win, document: doc, localStorage: storage, sessionStorage: storage,
    navigator: { mediaDevices: { getUserMedia() { counts.media++; throw Error('No real microphone'); } } },
    AudioContext: class { constructor() { counts.decoder++; throw Error('No real audio decoder'); } }, MediaRecorder: fail('MediaRecorder'), fetch: fail('fetch'),
    AbortController, AbortSignal, DOMException, setTimeout: timer, clearTimeout, crypto: { randomUUID: () => `fixture-id-${++nextId}` }
  });
  const dictionaries = {};
  for (const language of ['en', 'ru']) dictionaries[language] = JSON.parse(await readFile(new URL(`../locale/${language}.json`, import.meta.url), 'utf8')).ui;
  let plugin;
  if (generated) {
    let definition; sandbox.window.__ModuleLoader__ = { load(value) { definition = value; } };
    vm.runInContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), sandbox, { timeout: 1000 });
    plugin = definition.factory(name => { assert.equal(name, 'react'); return React; });
  } else {
    const sources = [];
    for (const rel of ['../ui/composer.js', '../ui/settings.js', '../ui/module.js']) {
      sources.push((await readFile(new URL(rel, import.meta.url), 'utf8')).replace(/^export /gm, ''));
    }
    vm.runInContext(`${sources.join('\n')}\nglobalThis.makeClient = createClientPlugin;`, sandbox, { timeout: 1000 });
    plugin = sandbox.makeClient(name => { assert.equal(name, 'react'); return React; }, dictionaries, { VoiceCapture: Capture, toBase64: () => 'synthetic-not-audio' });
  }
  const ctx = { effect(fn) { effects.push(fn()); }, locale: { register: () => () => {} }, pluginNavigation: { openBundle: fail('navigation') },
    connection: { rpc: { async call(route, endpoint, payload, signal) {
      const call = { route, endpoint, payload, signal }; requests.push(call);
      const custom = await onRpc?.(call); if (custom !== undefined) return { ok: true, value: custom };
      if (endpoint === 'localVoice/status') return { ok: true, value: syntheticStatus() };
      if (endpoint === 'localVoice/dictionary' && payload.operation === 'get') return { ok: true, value: { schemaVersion: 1, revision: 7, scope: payload.global ? { global: true } : { projectId: payload.projectId ?? (payload.sessionId === 'session-b' ? 'project-b' : 'project-a') }, entries: [], contexts: { own: '', global: '' }, journal: [] } };
      if (endpoint === 'localVoice/transcribe') { transcribing.resolve(call); return { ok: true, value: transcribeGate ? await transcribeGate.promise : syntheticResult() }; }
      if (endpoint === 'localVoice/settings') return { ok: true, value: { ...syntheticStatus().settings, ...payload, revision: (payload.expectedRevision ?? 0) + 1 } };
      assert.fail(`Unexpected synthetic RPC ${endpoint} ${JSON.stringify(payload)}`);
    } } }, slots: { inject(name, callback) { callback(); }, register(spec, Component) { slots.push({ spec, Component }); return () => {}; } } };
  plugin.apply(ctx);
  const slot = slots.find(item => item.spec.name === 'conversation.input.activity'); const api = slot.spec.inject().api;
  const t = locale === 'keys' ? key => key : key => dictionaries[locale][key] ?? key;
  const props = sessionId => ({ ...slot.spec.inject(), sessionId, t, onActiveChange() {}, inputActions: {
    captureInsertion: () => ({ sessionId, revision: captureRevision(sessionId) }), insertText(...args) { counts.inserts.push(args); return typeof insertResult === 'function' ? insertResult(...args) : insertResult; },
    send() { counts.sends++; throw Error('Voice must never auto-send'); }
  } });
  return { doc, api, requests, captures, counts, transcribing, dictionaries, listened,
    dispatchWindow(type, event = {}) { for (const fn of [...(winListeners.get(type) ?? [])]) fn({ preventDefault() {}, ...event }); },
    async overlay() { const entry = slots.find(item => item.spec.name === 'shell.overlay'); const component = await mount(entry.Component, { ...entry.spec.inject(), t }); mounts.push(component); return component; },
    async activity(sessionId = 'session-a') { const component = await mount(slot.Component, props(sessionId)); mounts.push(component); return component; },
    async mark(sessionId = 'session-a') { const entry = slots.find(item => item.spec.name === 'sidebar.session.row.trailing'); const component = await mount(entry.Component, { ...entry.spec.inject(), sessionId, t }); mounts.push(component); return component; },
    activityProps: props,
    async settings() { const settings = slots.find(item => item.spec.name === 'plugins.bundle.config'); const component = await mount(settings.Component, { ...settings.spec.inject(), t }); mounts.push(component); return component; },
    async click(component, label) { const target = button(component.tree, label); assert.ok(target, `Missing button ${label}`); assert.ok(!target.props.disabled, `Disabled button ${label}`); return target.props.onClick(); },
    async change(component, label, value) { const target = byAria(component.tree, label); assert.ok(target, `Missing aria control ${label}`); assert.equal(typeof target.props.onChange, 'function'); target.props.onChange({ target: { value, checked: Boolean(value) } }); await component.update(); },
    async dispose() { if (disposed) return; disposed = true; for (const component of mounts) component.unmount(); for (const cleanup of effects.reverse()) await cleanup?.(); }
  };
}

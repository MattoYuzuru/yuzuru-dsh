import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

const clientJs = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const src = name => readFileSync(new URL('../client/src/' + name, import.meta.url), 'utf8');

function instantiateBundle(extra = {}) {
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'Fragment',
    useState: extra.useState || (v => [typeof v === 'function' ? v() : v, () => {}]),
    useRef: extra.useRef || (v => ({ current: v })),
    useEffect: extra.useEffect || (() => {}),
    useMemo: extra.useMemo || (fn => fn()),
    useCallback: extra.useCallback || (fn => fn),
    useSyncExternalStore: extra.useSyncExternalStore || ((_, snap) => snap()),
  };
  let loaded;
  const sandbox = {
    window: {
      __ModuleLoader__: { load: spec => { loaded = spec; } },
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false }),
      innerWidth: 1280,
      innerHeight: 800,
      devicePixelRatio: 1,
      ...extra.window,
    },
    document: extra.document,
    navigator: { language: 'en-US' },
    localStorage: extra.localStorage,
    setTimeout: extra.setTimeout || setTimeout,
    clearTimeout,
    setInterval: extra.setInterval || setInterval,
    clearInterval,
    structuredClone,
    encodeURIComponent,
    URL,
    Request,
    Response,
    Buffer,
    Float32Array,
    Uint8Array,
    DataView,
    ...extra.globals,
  };
  sandbox.globalThis = sandbox;
  runInNewContext(clientJs, sandbox, { filename: 'client.js' });
  const plugin = loaded.factory(id => {
    assert.equal(id, 'react');
    return react;
  });
  return { plugin, sandbox };
}

function createHookHarness(sources, extraScope = {}) {
  const slots = new Map();
  let active, index;
  const scope = {
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'Fragment',
    StatusDot: 'StatusDot',
    Switch: 'Switch',
    Segmented: 'Segmented',
    SmallIcon: 'SmallIcon',
    Badge: 'Badge',
    BotMascotAvatar: 'BotMascotAvatar',
    CallMicrophoneControl: 'CallMicrophoneControl',
    DotsDiveLearning: 'DotsDiveLearning',
    DotsDiveFields: 'DotsDiveFields',
    dotsText: (t, en, ru) => (t === 'ru' || t?.lang === 'ru') ? ru : en,
    resolveMascotConfig: () => ({ style: 'whale', palette: { id: 'sapphire' } }),
    resolveDotsTranslator: (_, tr) => tr,
    useDismissibleLayer() {},
    applyDotsAppearanceStyle: () => ({ theme: 'abyssal_whale' }),
    formatDurationSec: sec => `0:${String(sec).padStart(2, '0')}`,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    useState(initial) {
      const i = index++;
      const ref = active;
      if (!(i in ref)) ref[i] = typeof initial === 'function' ? initial() : initial;
      return [ref[i], next => { ref[i] = typeof next === 'function' ? next(ref[i]) : next; }];
    },
    useRef(value) { return scope.useState({ current: value })[0]; },
    useEffect(effect, deps) {
      const i = index++;
      const prev = active[i];
      if (prev && deps && prev.deps && deps.every((d, k) => d === prev.deps[k])) return;
      prev?.cleanup?.();
      active[i] = { cleanup: effect(), deps };
    },
    useMemo(fn, deps) {
      const i = index++;
      const prev = active[i];
      if (prev && deps && prev.deps && deps.every((d, k) => d === prev.deps[k])) return prev.value;
      const value = fn();
      active[i] = { value, deps };
      return value;
    },
    useCallback: (fn, deps) => scope.useMemo(() => fn, deps),
    ...extraScope,
  };
  runInNewContext(sources.join('\n'), scope);
  const cleanup = () => {
    for (const arr of slots.values()) {
      for (const item of arr) item?.cleanup?.();
    }
    slots.clear();
  };
  function visit(node, seen) {
    if (node == null || node === false) return [];
    if (Array.isArray(node)) return node.flatMap(n => visit(n, seen));
    if (typeof node.type === 'function') {
      const key = `${node.type.name}:${node.props.key ?? ''}`;
      seen?.add(key);
      if (!slots.has(key)) slots.set(key, []);
      active = slots.get(key);
      index = 0;
      return visit(node.type(node.props), seen);
    }
    return [node, ...(node.children || []).flatMap(n => visit(n, seen))];
  }
  return { scope, slots, visit, cleanup };
}

test('UI-1: DotsDiveSettings clears transient poll error on recovery, inspects fresh session, and skips redundant GET after POST', async t => {
  let failGet = false;
  let gets = 0;
  let posts = 0;
  let currentSession = { id: 'sess_1', botId: 'bot_1', phase: 'idle', source: '', mode: 'local', count: 0, startedAt: 100 };
  const timers = [];
  const { scope, visit, cleanup } = createHookHarness([src('05x-dive.js')], {
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  });
  t.after(cleanup);
  const store = {
    async api(_url, opts = {}) {
      if (opts.method === 'POST') {
        posts++;
        if (opts.body.action === 'demo') {
          currentSession = { id: 'sess_2', botId: 'bot_1', phase: 'review', source: 'demo', mode: 'local', count: 4, startedAt: 200 };
        }
        if (opts.body.action === 'review') {
          return { ok: true, supported: true, session: currentSession, events: [{ app: 'Demo', kind: 'mark', labels: ['Step 1'], atMs: 100 }] };
        }
        return { ok: true, supported: true, session: currentSession };
      }
      gets++;
      if (failGet) throw new Error('network');
      return { ok: true, supported: true, session: currentSession };
    },
  };
  const props = { store, snap: { selectedBotId: 'bot_1', bots: [{ id: 'bot_1', status: 'active', name: 'One' }] }, t: 'en' };
  const render = () => visit(scope.h(scope.DotsDiveSettings, props));
  const settle = async () => { render(); await tick(); render(); };

  await settle();
  assert.equal(timers.at(-1).ms, 2000);
  // Transient poll failure sets alert, then subsequent successful poll clears error
  failGet = true;
  await timers.at(-1).fn();
  await settle();
  assert.ok(render().some(n => n.props?.role === 'alert'), 'transient poll error should render');
  failGet = false;
  assert.equal(timers.at(-1).ms, 2000);
  await timers.at(-1).fn();
  await settle();
  assert.equal(render().some(n => n.props?.role === 'alert'), false, 'poll error must clear on successful poll');

  const getsBeforePost = gets;
  const demoBtn = render().find(n => n.type === 'button' && n.children.includes('Try sample'));
  await demoBtn.props.onClick();
  await settle();
  assert.equal(posts, 2, 'demo POST + DotsDiveReview review POST');
  assert.equal(gets, getsBeforePost, 'must NOT fire redundant GET immediately after POST');
});

test('UI-2: DotsDiveShare preserves edited excerpt on onShare failure, caps start() polling, and gates on supported=false', async t => {
  let failDelivery = true;
  let shareCalls = 0;
  let getCalls = 0;
  let sessionPhase = 'review';
  const { scope, visit, cleanup } = createHookHarness([src('05x-dive.js')], {
    setTimeout: fn => { fn(); return 1; },
  });
  t.after(cleanup);
  const store = {
    async api(_url, opts = {}) {
      if (!opts.method || opts.method === 'GET') {
        getCalls++;
        return { ok: true, supported: true, session: { id: 'snap_1', botId: 'bot_1', phase: sessionPhase, source: 'snapshot' } };
      }
      if (opts.body.action === 'snapshot') return { ok: true, session: { id: 'snap_1', botId: 'bot_1', phase: 'picking', source: 'snapshot' } };
      if (opts.body.action === 'review') return { ok: true, session: { id: 'snap_1', botId: 'bot_1', phase: 'review', source: 'snapshot' }, events: [{ labels: ['Original'] }] };
      if (opts.body.action === 'share') { shareCalls++; return { ok: true, shareId: 'grant_1' }; }
      return { ok: true };
    },
  };
  const props = {
    store,
    snap: { bots: [{ id: 'bot_1', status: 'active' }], dive: { supported: true } },
    botId: 'bot_1',
    destination: 'chat',
    t: 'en',
    onShare: async () => {
      if (failDelivery) throw new Error('model_down');
      return true;
    },
  };
  const render = () => visit(scope.h(scope.DotsDiveShare, props));
  const settle = async () => { render(); await tick(); render(); };

  // Open dialog and capture
  await render().find(n => n.type === 'button' && n.props['aria-haspopup'] === 'dialog').props.onClick();
  await settle();
  await render().find(n => n.type === 'button' && n.children.includes('Choose window')).props.onClick();
  await settle();
  const textarea = render().find(n => n.type === 'textarea');
  textarea.props.onChange({ target: { value: 'Edited user excerpt' } });
  await settle();

  // Fail delivery -> must keep excerpt and stay in review
  await render().find(n => n.type === 'button' && n.children.includes('Send to chat')).props.onClick();
  await settle();
  assert.equal(render().find(n => n.type === 'textarea')?.props.value, 'Edited user excerpt');
  assert.ok(render().some(n => n.props?.role === 'alert'));

  // Retry succeeds without losing excerpt
  failDelivery = false;
  await render().find(n => n.type === 'button' && n.children.includes('Send to chat')).props.onClick();
  await settle();
  assert.equal(shareCalls, 1, 'reuses valid shareId when prompt & consent unchanged');

  // Test start() maxPolls cap when session stalls in picking
  sessionPhase = 'picking';
  getCalls = 0;
  await render().find(n => n.type === 'button' && n.props['aria-haspopup'] === 'dialog').props.onClick();
  await settle();
  await render().find(n => n.type === 'button' && n.children.includes('Choose window')).props.onClick();
  await settle();
  assert.ok(getCalls <= 151 && getCalls >= 150, `expected bounded poll count, got ${getCalls}`);
  assert.ok(render().some(n => n.props?.role === 'alert'));

  // Test supported === false gating
  props.snap = { ...props.snap, dive: { supported: false } };
  await settle();
  assert.equal(render().find(n => n.type === 'button' && n.children.includes('Choose window')).props.disabled, true);
});

test('UI-3 & UI-4: DotsDiveEntry preserves focus on running change, keys DotsDivePractice by revision, and DotsDivePractice skips identical view updates', async t => {
  let focusCalls = 0;
  const fakeInput = { focus() { focusCalls++; } };
  const fakePanel = { contains: el => el === fakeInput || el === 'childBtn', scrollTop: 0, focus() { focusCalls++; } };
  let practiceProps = null;
  let capturedSetView;
  const { scope, visit, cleanup } = createHookHarness([src('05x-dive.js'), src('05x-dive-learning.js'), src('05x-dive-entry.js'), src('05x-dive-practice.js')], {
    document: { activeElement: 'childBtn' },
  });
  t.after(cleanup);

  const origEntry = scope.DotsDiveEntry;
  const origPractice = scope.DotsDivePractice;
  const skill = {
    id: 'sk_1', revision: 3, approved: true, source: 'window', updatedAt: 1000,
    version: { number: 1, title: 'Demo', trigger: 'Demo', outcome: 'Done', params: [], steps: [{ app: 'App', text: 'Step 1', origin: 'note' }] },
  };
  const store = {
    state: {
      selectedBotId: 'bot_1', activeView: 'bot', pausedBots: [],
      bots: [{ id: 'bot_1', status: 'active' }], settings: { dotsEnabled: true },
    },
    async api(url) {
      if (url.includes('skills=1')) return { skills: [skill] };
      return { supported: true, session: null };
    },
  };
  // Wrap DotsDivePractice to inspect key prop passed by DotsDiveEntry
  scope.DotsDivePractice = function WrappedPractice(p) {
    practiceProps = p;
    return origPractice(p);
  };
  const renderEntry = () => visit(scope.h(origEntry, { store, snap: store.state, t: 'en', botId: 'bot_1', onClose() {} }));
  renderEntry();
  await tick();
  renderEntry();
  const focusBeforeRun = focusCalls;
  // Simulate selecting skill
  await renderEntry().find(n => n.type === 'button' && n.props.className?.includes('dots-dive-match')).props.onClick();
  await tick();
  renderEntry();
  assert.equal(practiceProps?.skill.id, 'sk_1');
  // Check key passed by DotsDiveEntry in React element tree directly
  const tree = origEntry({ store, snap: store.state, t: 'en', botId: 'bot_1', onClose() {} });
  const findPracticeKey = node => {
    if (!node || typeof node !== 'object') return null;
    if (node.type === scope.DotsDivePractice) return node.props?.key;
    for (const c of node.children || []) {
      const k = findPracticeKey(c);
      if (k) return k;
    }
    return null;
  };
  // Inspect with focus check: setPracticing(true) must NOT trigger focus steal
  const focusBeforePractice = focusCalls;
  practiceProps.practice.setPracticing(true);
  renderEntry();
  assert.equal(focusCalls, focusBeforePractice, 'running toggle must not steal focus away from practice controls');

  // Verify key expression in 05x-dive-entry.js
  assert.match(src('05x-dive-entry.js'), /key:\s*skill\.id\s*\+\s*'-'\s*\+\s*skill\.revision/);

  // Verify UI-4: DotsDivePractice skips replacing view when version/phase/step/hint/reading are unchanged
  const { scope: pScope, slots: pSlots, visit: pVisit, cleanup: pClean } = createHookHarness([src('05x-dive.js'), src('05x-dive-practice.js')]);
  t.after(pClean);
  let statusCount = 0;
  const baseView = { id: 'p_1', version: 2, phase: 'active', step: 1, total: 2, text: 'Step 1', hint: 'H1', reading: false, expiresAt: Date.now() + 60000 };
  const post = async body => {
    if (body.action === 'practice.start') return { practice: baseView };
    if (body.action === 'practice.status') {
      statusCount++;
      return { practice: { ...baseView } };
    }
    return {};
  };
  const renderPractice = () => pVisit(pScope.h(pScope.DotsDivePractice, {
    skill, guide: { title: 'Demo', readable: s => s, encode: s => s, field: () => ({}) },
    practice: { enabled: true, setPracticing() {}, options: {} }, post, t: 'en', onClose() {},
  }));
  await renderPractice().find(n => n.type === 'button' && n.children.includes('Start practice')).props.onClick();
  await tick();
  renderPractice();
  const pollTimers = [];
  const { scope: p2, slots: s2, visit: v2, cleanup: cl2 } = createHookHarness([src('05x-dive.js'), src('05x-dive-practice.js')], {
    setTimeout: (fn, ms) => { pollTimers.push({ fn, ms }); return pollTimers.length; },
    clearTimeout: () => {},
  });
  t.after(cl2);
  const r2 = () => v2(p2.h(p2.DotsDivePractice, {
    skill, guide: { title: 'Demo', readable: s => s, encode: s => s, field: () => ({}) },
    practice: { enabled: true, setPracticing() {}, options: {} }, post, t: 'en', onClose() {},
  }));
  await r2().find(n => n.type === 'button' && n.children.includes('Start practice')).props.onClick();
  await tick();
  r2();
  const viewSlot = s2.get('DotsDivePractice:').findIndex(v => v?.id === 'p_1');
  const firstRef = s2.get('DotsDivePractice:')[viewSlot];
  const pollCb = pollTimers.find(item => item.ms === 2000);
  assert.ok(pollCb);
  await pollCb.fn();
  r2();
  assert.equal(s2.get('DotsDivePractice:')[viewSlot], firstRef, 'identical status payload must preserve view reference');
});

test('UI-5: useDiveLiveWindow surfaces window_start errors instead of sending spurious window_stop', async t => {
  const controls = [];
  const { scope, visit, cleanup } = createHookHarness([src('05x-dive.js'), src('05x-dive-live.js')], {
    window: new EventTarget(),
    API: { CALL_CONTROL: '/control' },
  });
  t.after(cleanup);
  const store = {
    _lastCallControlError: null,
    state: { call: { active: true, callId: 'c1', botId: 'b1' } },
    async sendCallControl(action) {
      controls.push(action);
      if (action === 'window_start') {
        this._lastCallControlError = { action: 'window_start', callId: 'c1', status: 403, code: 'dive_denied', message: 'dive_denied' };
        return null;
      }
      return { ok: true };
    },
  };
  let hook;
  function Harness() {
    hook = scope.useDiveLiveWindow({ store, call: store.state.call, stopAudio() {} });
    return null;
  }
  visit(scope.h(Harness, {}));
  await hook.start({ mode: 'guide', route: '' });
  visit(scope.h(Harness, {}));
  assert.deepEqual(controls, ['window_start'], 'must NOT send window_stop when window_start never started');
  assert.equal(hook.view.phase, 'ended');
  assert.equal(hook.view.reason, 'denied');
});

test('UI-6 & OPT-4: VoiceOrb stays mounted during sharing/review/hold, live setup key is stable, mark_options skips redundant call, and setCallLevels bypasses useSyncExternalStore', async t => {
  const { plugin } = instantiateBundle();
  const store = new plugin.DotsClientStore({ fetchImpl: async () => Response.json({ ok: true }) });
  t.after(() => store.dispose());

  let storeSubCalls = 0;
  let levelSubCalls = 0;
  store.subscribe(() => { storeSubCalls++; });
  store.onCallLevels(levels => {
    levelSubCalls++;
    assert.equal(levels.micLevel, 0.75);
    assert.equal(levels.botLevel, 0.25);
  });
  store.setCallLevels(0.75, 0.25);
  assert.equal(storeSubCalls, 0, 'setCallLevels must NOT notify useSyncExternalStore subscribers');
  assert.equal(levelSubCalls, 1, 'setCallLevels must notify onCallLevels listeners');

  // Verify _dictationRetryTimers removes fired timer handles
  const firedTimers = [];
  const store2 = new plugin.DotsClientStore({
    fetchImpl: async url => url.includes('dictation') ? Response.json({ available: false }) : Response.json({ bots: [] }),
  });
  t.after(() => store2.dispose());
  await store2.loadAll();
  await tick();
  assert.equal(store2._dictationRetryTimers.length, 2);
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.ok(store2._dictationRetryTimers.length <= 1, 'fired dictation retry timer must be removed from array');

  // Check DotsCallReview does not send redundant mark_options after mark_turn
  const reviewCalls = [];
  const reviewHook = createHookHarness([src('05x-call-review.js')], {
    dotsText: (_, en) => en,
  });
  t.after(reviewHook.cleanup);
  const reviewStore = {
    state: { call: { active: true, callId: 'c1', botId: 'b1' } },
    async sendCallControl(action, body) {
      reviewCalls.push(action);
      return { ok: true, botId: 'b1', callId: 'c1', enabled: true, capacity: 3, limit: 200, rows: [{ turnId: 'u1', mark: body?.mark ?? null }] };
    },
  };
  const callObj = { callId: 'c1', botId: 'b1', transcript: [{ id: '1', turnId: 'u1', role: 'user', text: 'Pick date' }] };
  const renderReview = () => reviewHook.visit(reviewHook.scope.h(reviewHook.scope.DotsCallReview, { store: reviewStore, call: callObj, t: 'en' }));
  renderReview();
  await tick();
  renderReview();
  assert.deepEqual(reviewCalls, ['mark_options']);
  await renderReview().find(n => n.type === 'select').props.onChange({ target: { value: 'decision' } });
  await tick();
  renderReview();
  assert.deepEqual(reviewCalls, ['mark_options', 'mark_turn'], 'must NOT fire redundant mark_options after mark_turn');

  // Check VoiceCallOverlay keeps VoiceOrb + CallMicrophoneControl mounted during sharing/review/hold & stabilizes DotsDiveLiveSetup key
  const { scope, visit, cleanup } = createHookHarness([src('05x-dive.js'), src('05x-dive-live.js'), src('05x-call-review.js'), src('08-voice-call-audio.js'), src('08b-microphone.js'), src('09-voice-call-overlay.js')], {
    window: new EventTarget(),
    API: { CALL_CONTROL: '/control' },
    DEFAULT_TTS_ENGINES: [],
    PRIME_BOT_ID: 'bot_prime',
    useStore: s => s.state,
    navigator: {},
  });
  t.after(cleanup);
  const overlayStore = {
    state: {
      bots: [{ id: 'b1', name: 'One', status: 'active' }],
      call: {
        active: true, callId: 'call_42', botId: 'b1', botName: 'One', state: 'listening',
        onHold: true, transcript: [], ttsEngineId: 'eng1', fastBrain: 'model/a',
        engines: [{ id: 'eng1', label: 'Engine 1' }],
      },
    },
    setState(fn) { this.state = fn(this.state); },
    onTtsChunk: () => () => {},
    onDeepCard: () => () => {},
    onCallLevels: () => () => {},
    async sendCallControl() { return { ok: true, enabled: true, rows: [] }; },
  };
  const renderOverlay = () => visit(scope.h(scope.VoiceCallOverlay, { store: overlayStore, t: id => id }));
  // Verify VoiceOrb (<canvas>) & CallMicrophoneControl (aria-label="Microphone") stay mounted even when sharing/review/onHold are active
  let rendered = renderOverlay();
  assert.ok(rendered.some(n => n.type === 'canvas'), 'VoiceOrb canvas must stay mounted');
  assert.ok(rendered.some(n => n.type === 'select' && n.props['aria-label'] === 'Microphone'), 'CallMicrophoneControl must stay mounted');
  // Toggle Highlights (sharing === 'review') while onHold === true
  await rendered.find(n => n.type === 'button' && n.children.includes('Highlights')).props.onClick?.();
  // Verify even when Highlights button is clicked (or Window clicked), VoiceOrb & CallMicrophoneControl stay mounted alongside DotsCallReview
  overlayStore.state.call = { ...overlayStore.state.call, onHold: false };
  rendered = renderOverlay();
  await rendered.find(n => n.type === 'button' && n.children.includes('Highlights')).props.onClick();
  overlayStore.state.call = { ...overlayStore.state.call, onHold: true };
  rendered = renderOverlay();
  assert.ok(rendered.some(n => n.type === 'canvas'), 'VoiceOrb canvas must stay mounted during review + hold');
  assert.ok(rendered.some(n => n.type === 'select' && n.props['aria-label'] === 'Microphone'), 'CallMicrophoneControl must stay mounted during review + hold');
  assert.match(src('09-voice-call-overlay.js'), /h\(DotsDiveLiveSetup,\s*\{\s*key:\s*call\.callId/);
  // Verify VoiceOrb caches colors outside requestAnimationFrame
  const orbSrc = src('09-voice-call-overlay.js').split('function CallTranscript')[0];
  const drawBody = orbSrc.slice(orbSrc.indexOf('const draw = () =>'), orbSrc.indexOf('draw();'));
  assert.doesNotMatch(drawBody, /getComputedStyle/, 'VoiceOrb draw loop must not call getComputedStyle');
  assert.doesNotMatch(drawBody, /devicePixelRatio/, 'VoiceOrb draw loop must not poll devicePixelRatio');
});

test('UI-7: DotsDiveLibrary re-sorts skills by updatedAt descending on mutation', async t => {
  const { scope, visit, cleanup } = createHookHarness([src('05x-dive-learning.js')]);
  t.after(cleanup);
  const older = { id: 'sk_old', revision: 1, approved: false, source: 'window', updatedAt: 1000, observations: 1,
    version: { number: 1, title: 'Older', trigger: 'Older', outcome: 'Ok', params: [], steps: [{ app: 'A', text: 'One' }] } };
  const newer = { id: 'sk_new', revision: 1, approved: false, source: 'window', updatedAt: 2000, observations: 1,
    version: { number: 1, title: 'Newer', trigger: 'Newer', outcome: 'Ok', params: [], steps: [{ app: 'A', text: 'Two' }] } };
  const updatedOlder = { ...older, revision: 2, approved: true, updatedAt: 5000 };
  const store = {
    async api(_url, opts = {}) {
      if (opts.method === 'POST') return { ok: true, skill: updatedOlder };
      return { ok: true, skills: [newer, older] };
    },
  };
  const render = () => visit(scope.h(scope.DotsDiveLibrary, { store, botId: 'b1', t: 'en' }));
  render();
  await tick();
  render();
  const selectEl = render().find(n => n.type === 'select');
  selectEl.props.onChange({ target: { value: 'sk_old' } });
  render();
  await render().find(n => n.type === 'button' && n.children.includes('Review approval')).props.onClick();
  await render().find(n => n.type === 'button' && n.children.includes('Approve locally')).props.onClick();
  const optionsAfter = render().find(n => n.type === 'select').children.filter(c => c?.type === 'option' && c.props.value);
  assert.deepEqual(optionsAfter.map(o => o.props.value), ['sk_old', 'sk_new']);
});

test('OPT-4: BotChatCanvas memoizes starters so typing does not invalidate renderedHistory', () => {
  const workspaceSrc = src('06-bot-workspace.js');
  assert.match(workspaceSrc, /const showStarters = Boolean\(/);
  assert.match(workspaceSrc, /const starters = useMemo\(/);
});

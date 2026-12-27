import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const clientPath = join(rootDir, 'client.js');
const enLocalePath = join(rootDir, 'locale', 'en.json');
const ruLocalePath = join(rootDir, 'locale', 'ru.json');
const stylesSrcPath = join(rootDir, 'client', 'src', '03-styles.js');

function flattenTreeText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) flattenTreeText(child, out);
    return out;
  }
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      const rendered = node.type({ ...(node.props ?? {}), children: node.children });
      flattenTreeText(rendered, out);
      return out;
    }
    if (Array.isArray(node.children)) flattenTreeText(node.children, out);
    if (node.props?.children) flattenTreeText(node.props.children, out);
  }
  return out;
}

function loadClientPlugin() {
  let loaded = null;
  const mockReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: init => ({ current: init }),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  };

  const styleElements = new Map();
  const mockDocument = {
    getElementById: id => styleElements.get(id) ?? null,
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      remove() { styleElements.delete(this.id); },
    }),
    head: {
      appendChild(el) {
        if (el.id) styleElements.set(el.id, el);
      },
    },
  };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { loaded = spec; },
      },
      innerWidth: 1280,
      innerHeight: 800,
    },
    document: mockDocument,
    globalThis: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    Number,
    String,
    Boolean,
    Promise,
    Error,
    Float32Array,
    Uint8Array,
    Int16Array,
    DataView,
    ArrayBuffer,
    Buffer,
    structuredClone,
    encodeURIComponent,
    btoa: str => Buffer.from(str, 'binary').toString('base64'),
    atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
  };
  sandbox.globalThis = sandbox;
  return { sandbox, mockReact, styleElements, getLoaded: () => loaded };
}

async function instantiateClient() {
  const code = await readFile(clientPath, 'utf8');
  const { sandbox, mockReact, styleElements, getLoaded } = loadClientPlugin();
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  const spec = getLoaded();
  assert.ok(spec, 'window.__ModuleLoader__.load should be invoked');
  assert.equal(spec.id, '@local/dsh-proactive-bots');
  const plugin = spec.factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected require: ${id}`);
  });
  return { code, plugin, mockReact, styleElements };
}

test('First run waits for a verified assistant list and ignores a stale empty response', async () => {
  const { plugin } = await instantiateClient();
  let list = () => Promise.reject(new Error('offline'));
  const store = new plugin.DotsClientStore({
    fetchImpl: async path => path.endsWith('/bots') ? list()
      : path.endsWith('/settings') ? Response.json({ settings: { onboardingCompleted: false } })
      : Response.json({ ok: true }),
  });
  const render = () => flattenTreeText(plugin.DotsStudioPage({ store, t: store.t }));
  try {
    assert.ok(render().includes(store.t('onboard.loading')));
    await store.loadAll();
    assert.ok(render().includes(store.t('onboard.retry')));
    assert.ok(!render().includes(store.t('onboard.title')));
    list = () => Response.json({ ok: true });
    await store.loadAll();
    assert.ok(render().includes(store.t('onboard.retry')));
    list = () => Response.json({ bots: [] });
    const pending = store.loadAll();
    assert.ok(render().includes(store.t('onboard.loading')));
    await pending;
    assert.ok(render().includes(store.t('onboard.title')));
    await assert.rejects(() => store.completeOnboarding({ name: 'Birch' }));
    assert.equal(store.state.settings.onboardingCompleted, false);
    const stale = store.loadAll();
    store.applyFrame({ type: 'onboarding.completed', payload: { bot: { id: 'b', name: 'Birch' } } });
    await stale;
    assert.equal(store.state.selectedBotId, 'b');
    assert.equal(store.state.bots.length, 1);
    assert.equal(store.state.settings.onboardingCompleted, true);
    list = () => Response.json({ bots: [{ id: 'b' }, { id: 'c' }] });
    const refresh = store.loadAll();
    store.setState({ bots: store.state.bots.map(bot => ({ ...bot, description: 'Updated' })) });
    await refresh;
    assert.equal(store.state.bots.length, 2, 'a concurrent profile update must not hide another assistant');
    store.applyFrame({ type: 'baseline', payload: { bots: [] } });
    list = () => Response.json({}, { status: 503 });
    await store.loadAll();
    assert.ok(render().includes(store.t('onboard.title')), 'a valid baseline is enough');
  } finally { store.dispose(); }
});

function createMockRemote() {
  let sinks = null;
  let closed = false;
  return {
    follow(_ctx, callbacks) {
      assert.equal(sinks, null, 'Only one follow stream per mount');
      sinks = callbacks;
      sinks.baseline({
        id: 0,
        type: 'baseline',
        payload: {
          globalPaused: false,
          bots: [
            { id: 'bot_prime', slug: 'prime', name: 'Prime', role: 'chief_meta', status: 'active', horizon: 'H0_reactive', immutableSystemBot: true },
            { id: 'bot_radar', slug: 'inbox-radar', name: 'Inbox Radar', role: 'specialist', status: 'active', horizon: 'H1_watcher' },
          ],
        },
      });
      return () => { closed = true; };
    },
    emit(type, payload, id = 1) {
      sinks.update({ id, type, payload });
    },
    get closed() { return closed; },
  };
}

function makeSineFrame(length, amp, freqHz = 440, sampleRate = 16000) {
  const arr = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    arr[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return arr;
}

// -----------------------------------------------------------------------------
// 1. Bundle Structure, Theme Tokens & 100% EN/RU Locale Parity
// -----------------------------------------------------------------------------

test('built client.js preserves DSH_REMOTE_CLIENT markers, uses 100% --dsw-* tokens, and has 100% EN/RU locale parity', async () => {
  const [code, enRaw, ruRaw, stylesRaw] = await Promise.all([
    readFile(clientPath, 'utf8'),
    readFile(enLocalePath, 'utf8'),
    readFile(ruLocalePath, 'utf8'),
    readFile(stylesSrcPath, 'utf8'),
  ]);

  assert.match(code, /\/\* DSH_REMOTE_CLIENT \*\/[\s\S]*localProactiveBots[\s\S]*\/\* END_DSH_REMOTE_CLIENT \*\//);
  assert.match(code, /id:\s*'@local\/dsh-proactive-bots'/);

  // Zero hardcoded raw hex colors in stylesheet (pure --dsw-* design tokens!)
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stylesRaw), false, '03-styles.js must not contain hardcoded hex colors');
  assert.match(stylesRaw, /--dsw-alias-bg-base/);
  assert.match(stylesRaw, /--dsw-alias-label-primary/);
  assert.match(stylesRaw, /prefers-reduced-motion:\s*reduce/);

  const enJson = JSON.parse(enRaw);
  const ruJson = JSON.parse(ruRaw);
  assert.deepEqual(Object.keys(enJson.meta).sort(), Object.keys(ruJson.meta).sort());
  assert.deepEqual(Object.keys(enJson.ui).sort(), Object.keys(ruJson.ui).sort());
  for (const [k, v] of Object.entries(enJson.ui)) {
    assert.ok(String(v).trim().length > 0, `EN key ${k} must be non-empty`);
    assert.ok(String(ruJson.ui[k]).trim().length > 0, `RU key ${k} must be non-empty`);
  }

  const { plugin } = await instantiateClient();
  assert.deepEqual(Object.keys(plugin.LOCALES.en).sort(), Object.keys(enJson.ui).sort());
  assert.deepEqual(Object.keys(plugin.LOCALES.ru).sort(), Object.keys(ruJson.ui).sort());
});

// -----------------------------------------------------------------------------
// 2. DSH 0.3.0-rc.4 Plugin Boot, Slot Registration, Shortcut & Disposal
// -----------------------------------------------------------------------------

test('mountDots registers all required DSH slots, conflict-free Cmd+Shift+P shortcut, styles, locale, and disposes cleanly', async () => {
  const { plugin, styleElements } = await instantiateClient();
  const remote = createMockRemote();

  const registeredSlots = [];
  const effects = [];
  const shortcuts = [];
  const locales = [];
  const selectedPanels = [];

  const ctx = {
    effect(fn, label) {
      const cleanup = fn();
      effects.push({ label, cleanup });
    },
    locale: {
      register(ns, dicts) {
        locales.push({ ns, dicts });
        return () => {};
      },
      bind(ns) {
        return key => plugin.LOCALES.ru[key] ?? plugin.LOCALES.en[key] ?? `${ns}.${key}`;
      },
    },
    slots: {
      inject(_name, factory) {
        factory();
      },
      register(meta, component) {
        registeredSlots.push({ meta, component });
        return () => {};
      },
    },
    layout: {
      selectPanel(id) {
        selectedPanels.push(id);
      },
    },
    shortcuts: {
      register(def) {
        shortcuts.push(def);
        return () => {};
      },
    },
    get(key) {
      return this[key] ?? null;
    },
  };

  const store = plugin.mountDots(ctx, remote.follow);

  assert.equal(styleElements.has('dsh-proactive-bots-styles'), true, 'Stylesheet injected on mount');
  assert.equal(locales.length, 1);
  assert.equal(locales[0].ns, 'proactiveBots');

  // Verify all 6 slot registrations
  const sidebarSlot = registeredSlots.find(s => s.meta.name === 'sidebar.panellist');
  assert.ok(sidebarSlot, 'sidebar.panellist registered');
  assert.equal(sidebarSlot.meta.id, 'proactive-bots');
  assert.equal(sidebarSlot.meta.order, 13);

  const mainSlot = registeredSlots.find(s => s.meta.name === 'main');
  assert.ok(mainSlot, 'main slot registered');
  assert.equal(mainSlot.meta.key, 'proactive-bots');

  const callOverlaySlot = registeredSlots.find(s => s.meta.name === 'shell.overlay' && s.meta.id === 'proactive-bots-call-overlay');
  assert.ok(callOverlaySlot, 'VoiceCallOverlay shell.overlay registered');

  const toastSlot = registeredSlots.find(s => s.meta.name === 'shell.overlay' && s.meta.id === 'proactive-bots-toast');
  assert.ok(toastSlot, 'Toast shell.overlay registered');

  const headerSlot = registeredSlots.find(s => s.meta.name === 'conversation.session.header.utilities');
  assert.equal(headerSlot, undefined, 'conversation.session.header.utilities pill must NOT be registered in regular chats');
  assert.equal(plugin.SessionHeaderPill, undefined, 'SessionHeaderPill removed');

  const settingsSlot = registeredSlots.find(s => s.meta.name === 'plugins.bundle.config');
  assert.ok(settingsSlot, 'plugins.bundle.config registered');
  assert.equal(settingsSlot.meta.key, '@local/dsh-proactive-bots');

  // Verify global shortcut `proactiveBots.open` (`Cmd+Shift+P` / `Ctrl+Shift+P` — zero conflict with dailyTasks `Shift+D`, agentFactory `Shift+F`, or workspace.files `Cmd+P` / `Cmd+Alt+P`)
  assert.equal(shortcuts.length, 1);
  assert.equal(shortcuts[0].id, 'proactiveBots.open');
  for (const profile of ['desktop:macos', 'desktop:windows', 'desktop:linux', 'web:macos', 'web:windows']) {
    assert.equal(shortcuts[0].defaults[profile].code, 'KeyP', `profile ${profile} uses KeyP`);
    assert.deepEqual([...shortcuts[0].defaults[profile].modifiers], ['primary', 'shift'], `profile ${profile} uses primary+shift`);
  }
  const resolved = shortcuts[0].resolve({ target: null });
  assert.equal(resolved.status, 'handled');
  resolved.run();
  assert.deepEqual(selectedPanels, ['proactive-bots']);

  // Verify clean disposal tears down styles, store, and remote stream
  for (const eff of effects) eff.cleanup?.();
  assert.equal(styleElements.has('dsh-proactive-bots-styles'), false, 'Styles removed on dispose');
  assert.equal(remote.closed, true, 'Remote follow stream closed on dispose');
  assert.equal(store.disposed, true, 'Store marked disposed');
});

// -----------------------------------------------------------------------------
// 3. DotsClientStore Fleet + Cloud + Voice Call Stream & REST State Transitions
// -----------------------------------------------------------------------------

test('a late memory read cannot erase an acknowledged private note and failed writes cannot invent one', async () => {
  const { plugin } = await instantiateClient();
  const slow = Promise.withResolvers();
  const record = { id: 'm1', layer: 'working_core', compartment: 'PERSONAL_PRIVATE', botId: 'oak', content: 'Note' };
  let reads = 0, writes = 0;
  const store = new plugin.DotsClientStore({ fetchImpl: (_url, init) => {
    if (init.method === 'POST') return Response.json(++writes === 1 ? { record } : {});
    return ++reads === 1 ? slow.promise : Response.json({ records: [record] });
  } });
  try {
    const pending = store.queryMemory({ scope: 'bot_memory', botId: record.botId });
    await store.addBotMemoryNote(record);
    slow.resolve(Response.json({ records: [] }));
    await pending;
    await assert.rejects(store.addBotMemoryNote(record));
    assert.equal(reads, 2);
    assert.deepEqual(store.state.memory.botRecordsByBotId.oak, [record]);
  } finally { store.dispose(); }
});

test('DotsClientStore handles fleet REST actions, reaction fallback, cloud sync, and full Voice Call stream lifecycle', async () => {
  const { plugin } = await instantiateClient();
  const requests = [];
  let respondAttempts = 0;

  const mockFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method, body });

    if (url.startsWith('/api/proactive-bots/deliveries/respond')) {
      respondAttempts += 1;
      if (body.reaction === 'snooze') {
        return { ok: false, status: 400, json: async () => ({ ok: false, error: { message: 'Invalid reaction' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, delivery: { id: body.envelopeId, userReaction: body.reaction } }) };
    }
    if (url.startsWith('/api/proactive-bots/kill-switch')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, globalPaused: body?.action === 'pause_all' }) };
    }
    if (url.startsWith('/api/proactive-bots/cloud')) {
      if (method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ ok: true, connected: true, lastSyncAt: '2026-12-18T12:00:00.000Z', outboxCount: 0 }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          connected: true,
          transport: 'tunnel',
          endpoint: 'https://cloud.example.test',
          bridgeOnline: true,
          waiting_local_bridge: [{ id: 'mis_1', title: 'Local Xcode build', requiredCapability: 'local.fs' }],
        }),
      };
    }
    if (url.startsWith('/api/proactive-bots/call/start')) {
      return { ok: true, status: 201, json: async () => ({ ok: true, call: { callId: 'call_42', state: 'LISTENING' } }) };
    }
    if (url.startsWith('/api/proactive-bots/call/control')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, action: body.action }) };
    }
    if (url.startsWith('/api/proactive-bots/call/audio-chunk')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, accepted: true }) };
    }
    if (url.startsWith('/api/proactive-bots/memory')) {
      if (method === 'POST' && body?.action === 'confirm_t2') {
        return { ok: true, status: 200, json: async () => ({ ok: true, record: { id: body.recordId, trustTier: 'T2_CONFIRMED' } }) };
      }
      if (method === 'POST' && body?.action === 'forget') {
        return { ok: true, status: 200, json: async () => ({ ok: true, tombstoned: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, hits: [{ id: 'ent_1', canonicalName: 'Workstation', trustTier: 'T2_PROPOSED', status: 'proposed', compartment: 'INTERNAL' }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const store = new plugin.DotsClientStore({ fetchImpl: mockFetch, t: k => plugin.LOCALES.en[k] ?? k });

  // 1. Baseline & kill switch
  store.applyFrame({
    id: 0,
    type: 'baseline',
    payload: {
      globalPaused: false,
      bots: [
        { id: 'bot_prime', slug: 'prime', name: 'Prime', status: 'active', horizon: 'H0_reactive' },
        { id: 'bot_1', slug: 'scout', name: 'Scout', status: 'active', horizon: 'H3_mission' },
      ],
      deliveries: [
        { id: 'env_1', botId: 'bot_1', title: 'Morning Brief', level: 'I2', bodyMarkdown: 'Hello', createdAt: '2026-12-18T08:00:00Z' },
      ],
    },
  });
  assert.equal(store.state.bots[0].id, 'bot_prime', 'Prime always pinned first');

  await store.toggleKillSwitch('pause_all');
  assert.equal(store.state.globalPaused, true);

  // 2. Delivery reaction with automatic schema-alias retry (`snooze` -> `snoozed`)
  await store.respondDelivery('env_1', 'snooze');
  assert.equal(respondAttempts, 2);
  assert.equal(store.state.deliveries[0].userReaction, 'snooze');

  // 3. DendrEM memory T2 Quarantine confirm & HardForget
  await store.queryMemory({ scope: 'life_graph', q: 'Workstation' });
  assert.equal(store.state.memory.lifeGraphHits.length, 1);
  await store.confirmT2('ent_1', 'entity');
  assert.equal(store.state.memory.lifeGraphHits[0].trustTier, 'T2_CONFIRMED');
  await store.forgetMemory('ent_1');
  assert.equal(store.state.memory.lifeGraphHits.length, 0);

  // 4. Cloud Bridge + Sync Now
  await store.loadCloud();
  assert.equal(store.state.cloud.connected, true);
  assert.equal(store.state.cloud.transport, 'tunnel');
  assert.equal(store.state.cloud.bridgeOnline, true);
  assert.equal(store.state.cloud.waitingLocalBridge.length, 1);
  await store.syncCloudNow();
  assert.equal(store.state.cloud.lastSyncAt, '2026-12-18T12:00:00.000Z');

  // 5. Full Voice Call stream lifecycle
  const receivedTtsChunks = [];
  const receivedDeepCards = [];
  store.onTtsChunk(ch => receivedTtsChunks.push(ch));
  store.onDeepCard(card => receivedDeepCards.push(card));

  await store.startCall('bot_prime');
  assert.equal(store.state.call.active, true);
  assert.equal(store.state.call.callId, 'call_42');
  assert.equal(store.state.call.state, 'listening');

  store.applyFrame({ id: 2, type: 'call.transcript.partial', payload: { callId: 'call_42', turnId: 't1', text: 'Check my...' } });
  assert.equal(store.state.call.state, 'prewarming');
  assert.equal(store.state.call.transcript[0].isPartial, true);

  store.applyFrame({ id: 3, type: 'call.transcript.final', payload: { callId: 'call_42', turnId: 't1', text: 'Check my portfolio risk' } });
  assert.equal(store.state.call.transcript[0].isPartial, false);
  assert.equal(store.state.call.transcript[0].text, 'Check my portfolio risk');

  store.applyFrame({ id: 4, type: 'call.state', payload: { callId: 'call_42', state: 'FAST_SPEAKING', ttfaMs: 310 } });
  assert.equal(store.state.call.state, 'speaking');
  assert.equal(store.state.call.ttfaMs, 310);

  store.applyFrame({ id: 5, type: 'call.fast.delta', payload: { callId: 'call_42', turnId: 't1', delta: 'Portfolio looks stable overall. I am checking deep metrics now.' } });
  store.applyFrame({ id: 6, type: 'call.tts.chunk', payload: { callId: 'call_42', turnId: 't1', clauseIndex: 0, text: 'Portfolio looks stable overall.', sampleRate: 24000, pcm16Base64: 'AAAA' } });
  assert.equal(receivedTtsChunks.length, 1);

  // Barge-in splits bot transcript into crisp spoken prefix + interrupted tail
  store.applyFrame({ id: 7, type: 'call.barge_in_ack', payload: { callId: 'call_42', turnId: 't1', spokenCharOffset: 31 } });
  assert.equal(store.state.call.bargeInCount, 1);
  assert.equal(store.state.call.transcript[1].text, 'Portfolio looks stable overall.');
  assert.equal(store.state.call.transcript[1].interruptedTail, ' I am checking deep metrics now.');

  // Deep lanes + Deep card amendment
  store.applyFrame({ id: 8, type: 'call.deep.status', payload: { callId: 'call_42', turnId: 't1', lanes: [{ id: 'l1', status: 'running', elapsedSec: 8 }, { id: 'l2', status: 'running', elapsedSec: 5 }] } });
  assert.equal(store.state.call.deepLanes.length, 2);
  store.applyFrame({
    id: 9,
    type: 'call.deep.card',
    payload: {
      callId: 'call_42',
      turnId: 't1',
      spokenAmendment: 'Found 1 alert threshold near trigger.',
      visualCard: { v: 1, title: 'Risk Summary', blocks: [{ type: 'metrics', items: [{ label: 'Beta', value: '1.12' }] }] },
    },
  });
  assert.equal(receivedDeepCards.length, 1);
  assert.equal(store.state.call.deepLanes.length, 0);

  // Switch voice & brain mid-call
  await store.sendCallControl('switch_voice', { engineId: 'local-qwen3-tts-1.7b' });
  assert.equal(store.state.call.ttsEngineId, 'local-qwen3-tts-1.7b');
  const voiceReq = requests.findLast(r => r.url === '/api/proactive-bots/call/control' && r.body.action === 'switch_voice');
  assert.equal(voiceReq.body.engineId, 'local-qwen3-tts-1.7b');

  await store.endCall();
  assert.equal(store.state.call.active, false);
  store.dispose();
});

// -----------------------------------------------------------------------------
// 4. Web Audio DSP, Barge-In VAD (<150ms), Dual-Horizon Segmenter & PlaybackClock
// -----------------------------------------------------------------------------

test('Voice Call Audio & Barge-In Math: encodeWave16k, BargeInVadDetector, DualHorizonSegmenter, PlaybackClock, CallPlaybackEngine', async () => {
  const { plugin } = await instantiateClient();

  // 1. Resample 48kHz stereo -> 16kHz mono & encode valid 16kHz WAV header
  const stereoL = makeSineFrame(4800, 0.3, 440, 48000);
  const stereoR = makeSineFrame(4800, 0.3, 440, 48000);
  const mono16k = plugin.resampleTo16kMono([stereoL, stereoR], 48000, 16000);
  assert.equal(mono16k.length, 1600);
  const wav = plugin.encodeWave16k(mono16k, 16000);
  assert.equal(wav.byteLength, 44 + 1600 * 2);
  assert.equal(String.fromCharCode(wav[0], wav[1], wav[2], wav[3]), 'RIFF');
  assert.equal(String.fromCharCode(wav[8], wav[9], wav[10], wav[11]), 'WAVE');

  // 2. BargeInVadDetector: elevated speaking threshold + 2x32ms (64ms < 150ms) confirmation!
  const vad = new plugin.BargeInVadDetector({ frameSize: 512, sampleRate: 16000, confirmFrames: 2 });
  const quietNoise = makeSineFrame(512, 0.002, 120); // ~-57 dBFS ambient room floor
  for (let i = 0; i < 10; i++) {
    const r = vad.processFrame(quietNoise, { isBotSpeaking: false });
    assert.equal(r.voiced, false);
  }
  assert.equal(vad.calibrated, true);

  // Moderate residual echo (~-36 dBFS) while bot is speaking MUST NOT trigger barge-in!
  const moderateEcho = makeSineFrame(512, 0.022, 300);
  assert.equal(vad.processFrame(moderateEcho, { isBotSpeaking: true }).bargeIn, false);
  assert.equal(vad.processFrame(moderateEcho, { isBotSpeaking: true }).bargeIn, false);

  // Loud user voice (~-14 dBFS) while bot is speaking triggers barge-in on 2nd 32ms frame (64ms total)!
  const userSpeech = makeSineFrame(512, 0.25, 340);
  const f1 = vad.processFrame(userSpeech, { isBotSpeaking: true });
  assert.equal(f1.voiced, true);
  assert.equal(f1.bargeIn, false, 'Single 32ms frame waits for 2-frame confirmation');
  const f2 = vad.processFrame(userSpeech, { isBotSpeaking: true });
  assert.equal(f2.bargeIn, true, '2x32ms = 64ms confirms barge-in (<150ms target)');

  // 3. DualHorizonSegmenter: 1.8s partial emission + 450ms short-phrase EOU vs 650ms normal EOU
  const segShort = new plugin.DualHorizonSegmenter({ frameSize: 512, sampleRate: 16000 });
  const voicedChunk = makeSineFrame(512, 0.2, 300);
  const silentChunk = new Float32Array(512);
  // 10 voiced frames (~320ms, short phrase < 1.5s)
  for (let i = 0; i < 10; i++) assert.equal(segShort.pushFrame(voicedChunk, true).length, 0);
  // 14 silent frames (~448ms -> meets 450ms short-phrase EOU!)
  let shortFinal = null;
  for (let i = 0; i < 15; i++) {
    const evs = segShort.pushFrame(silentChunk, false);
    if (evs.length) shortFinal = evs[0];
  }
  assert.ok(shortFinal, 'Short phrase emits final WAV at ~450ms silence');
  assert.equal(shortFinal.isPartial, false);

  // Long continuous utterance emits speculative partial around 1.8s (57 * 32ms = 1824ms)
  const segLong = new plugin.DualHorizonSegmenter({ frameSize: 512, sampleRate: 16000 });
  const partials = [];
  for (let i = 0; i < 60; i++) {
    for (const ev of segLong.pushFrame(voicedChunk, true)) {
      if (ev.isPartial) partials.push(ev);
    }
  }
  assert.ok(partials.length >= 1, 'Continuous speech emits speculative 1.8s partial chunk');

  // 4. PlaybackClock exact mid-clause spokenCharOffset computation
  const clock = new plugin.PlaybackClock();
  clock.scheduleSegment({ turnId: 't_1', clauseIndex: 0, text: 'Hello world. ', charStart: 0, charEnd: 13, startTimeSec: 1.0, durationSec: 1.0 });
  clock.scheduleSegment({ turnId: 't_1', clauseIndex: 1, text: 'Second sentence here.', charStart: 13, charEnd: 34, startTimeSec: 2.0, durationSec: 2.0 });
  const posMid = clock.computeSpokenAt(3.0); // 50% through clause 1!
  assert.equal(posMid.turnId, 't_1');
  assert.equal(posMid.spokenCharOffset, 13 + Math.round(21 * 0.5));
  assert.equal(posMid.spokenText, 'Hello world. Second sent');
  assert.equal(posMid.unspokenTail, 'ence here.');

  // 5. CallPlaybackEngine: 24kHz PCM16 double-buffering, 15ms linearRamp barge-in, 120ms chime & WebSpeech fallback
  const rampCalls = [];
  const stoppedSources = [];
  const oscCalls = [];
  const startedSources = [];
  const spokenUtterances = [];
  let speechCancelled = false;

  const mockAudioCtx = {
    currentTime: 5.0,
    state: 'running',
    destination: {},
    createGain() {
      return {
        gain: {
          value: 1,
          cancelScheduledValues() {},
          setValueAtTime() {},
          linearRampToValueAtTime(val, t) { rampCalls.push({ val, t }); },
          exponentialRampToValueAtTime() {},
        },
        connect() {},
        disconnect() {},
      };
    },
    createBuffer(ch, len, rate) {
      const data = new Float32Array(len);
      return {
        numberOfChannels: ch,
        length: len,
        sampleRate: rate,
        duration: len / rate,
        getChannelData: () => data,
      };
    },
    createBufferSource() {
      const src = {
        buffer: null,
        onended: null,
        connect() {},
        disconnect() {},
        start(t) { startedSources.push(t); },
        stop() { stoppedSources.push(true); },
      };
      return src;
    },
    createOscillator() {
      const osc = {
        type: 'sine',
        frequency: { setValueAtTime(hz, t) { oscCalls.push({ hz, t }); } },
        connect() {},
        start() {},
        stop() {},
      };
      return osc;
    },
  };

  const mockEnv = {
    atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    speechSynthesis: {
      speak(u) { spokenUtterances.push(u.text); },
      cancel() { speechCancelled = true; },
    },
  };

  const playback = new plugin.CallPlaybackEngine({ env: mockEnv });
  playback.attachContext(mockAudioCtx);

  // 24000 samples @ 24kHz = 1.0s chunk
  const pcm16 = new Int16Array(24000);
  pcm16.fill(1000);
  const pcmBase64 = Buffer.from(pcm16.buffer).toString('base64');

  playback.enqueueChunk({ turnId: 't_9', clauseIndex: 0, text: 'ABCDEFGHIJ', charStart: 0, charEnd: 10, sampleRate: 24000, pcm16Base64: pcmBase64 });
  assert.equal(startedSources.length, 1);
  assert.equal(playback.isSpeaking, true);

  // Advance clock halfway through the 1.0s chunk (startAt = 5.015 -> mid = 5.515)
  mockAudioCtx.currentTime = 5.515;
  const cut = playback.stopImmediate();
  assert.equal(cut.turnId, 't_9');
  assert.equal(cut.spokenCharOffset, 5);
  assert.equal(cut.spokenText, 'ABCDE');
  assert.equal(cut.unspokenTail, 'FGHIJ');
  assert.ok(rampCalls.some(r => r.val === 0 && Math.abs(r.t - 5.53) < 0.002), '15ms linearRampToValueAtTime(0) invoked');
  assert.equal(speechCancelled, true);

  // Chime test (440 Hz -> 554.37 Hz)
  assert.equal(playback.playAmendmentChime(), true);
  assert.equal(oscCalls[0].hz, 440);
  assert.ok(Math.abs(oscCalls[1].hz - 554.37) < 0.1);

  // Browser Web Speech fallback
  playback.enqueueChunk({ turnId: 't_10', format: 'webspeech_directive', text: 'Fallback hello' });
  assert.deepEqual(spokenUtterances, ['Fallback hello']);
  playback.dispose();

  // 6. CallAudioPipeline end-to-end sample ingestion -> barge-in + base64 WAV segment emission
  const pipelineSegments = [];
  let pipelineBargeIns = 0;
  const pipeline = new plugin.CallAudioPipeline({
    env: { btoa: str => Buffer.from(str, 'binary').toString('base64') },
    onSegment: seg => pipelineSegments.push(seg),
    onBargeIn: () => { pipelineBargeIns += 1; },
  });
  pipeline.active = true;
  pipeline.rate = 16000;
  // Calibrate ambient floor
  for (let i = 0; i < 10; i++) pipeline.ingestSamples(quietNoise);
  // Bot starts speaking -> loud user speech triggers barge-in on 2nd 512-sample (32ms) frame
  pipeline.setBotSpeaking(true);
  for (let i = 0; i < 8; i++) pipeline.ingestSamples(userSpeech);
  assert.equal(pipelineBargeIns, 1, 'CallAudioPipeline fires barge-in once per bot turn');
  // 16 frames of silence (>450ms) flushes short phrase into valid 16kHz RIFF WAV base64
  for (let i = 0; i < 16; i++) pipeline.ingestSamples(silentChunk);
  assert.equal(pipelineSegments.length, 1);
  assert.equal(pipelineSegments[0].isPartial, false);
  assert.ok(pipelineSegments[0].audioBase64.length > 60);
  const decodedWav = Buffer.from(pipelineSegments[0].audioBase64, 'base64');
  assert.equal(decodedWav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(decodedWav.subarray(8, 12).toString('ascii'), 'WAVE');
});

// -----------------------------------------------------------------------------
// 5. Pure Helpers & Component Tree Render Sanity (Studio, Views, Call Overlay)
// -----------------------------------------------------------------------------

test('UI components, dsh-visual cards, Life Graph layout, and Call Overlay render cleanly across views', async () => {
  const { plugin } = await instantiateClient();
  const t = k => plugin.LOCALES.ru[k] ?? k;

  // Helpers
  const visualMd = 'Intro line\n```dsh-visual\n{"v":1,"title":"Brief","blocks":[{"type":"metrics","items":[{"label":"Cash","value":"$0.00"}]}]}\n```';
  const blocks = plugin.extractDshVisualBlocks(visualMd);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].kind, 'visual');
  assert.equal(blocks[1].spec.title, 'Brief');

  const graph = plugin.buildLifeGraphLayout([
    { id: 'e1', canonicalName: 'Goal A', trustTier: 'T0_USER_EXPLICIT', compartment: 'INTERNAL' },
    { id: 'e2', canonicalName: 'Fact B', trustTier: 'T2_PROPOSED', compartment: 'PERSONAL_PRIVATE' },
    { id: 'ed1', fromEntityId: 'e1', toEntityId: 'e2', relation: 'supports', trustTier: 'T2_PROPOSED' },
  ]);
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.edges.length, 1);
  assert.ok(Number.isFinite(graph.nodes[0].x) && Number.isFinite(graph.nodes[0].y));

  assert.equal(plugin.classifyRouteBillingBadge('provider-sub', 'model-flash'), 'SUB');
  assert.equal(plugin.classifyRouteBillingBadge('ollama', 'qwen3.5:4b'), 'LOCAL');
  assert.equal(plugin.classifyRouteBillingBadge('openai', 'gpt-6-luna'), 'CASH');

  // Render DotsStudioPage across bot tabs and global views
  const store = new plugin.DotsClientStore({ fetchImpl: null, t });
  store.applyFrame({
    id: 0,
    type: 'baseline',
    payload: {
      globalPaused: false,
      bots: [
        { id: 'bot_prime', slug: 'prime', name: 'Prime', status: 'active', horizon: 'H0_reactive', immutableSystemBot: true },
        { id: 'bot_radar', slug: 'inbox-radar', name: 'Inbox Radar', status: 'active', horizon: 'H1_watcher' },
      ],
      approvals: [
        { id: 'ap_1', botId: 'bot_radar', actionType: 'shell.exec', riskTier: 'L4', tainted: true, status: 'pending', title: 'Run shell', createdAt: '2026-12-18T10:00:00Z' },
      ],
    },
  });

  // Default open: centered chat header + right panel with Chats List (NO legacy "Пока нет специалистов" clutter)
  store.state.chatMessagesByBot.bot_prime = [
    { id: 'm1', botId: 'bot_prime', role: 'user', text: 'Какая модель под тобой?', createdAt: '2026-12-18T17:47:00Z' },
    { id: 'm2', botId: 'bot_prime', role: 'assistant', text: 'Работаю на DeepSeek / GLM-5.4 и локальном Qwen3-TTS.', createdAt: '2026-12-18T17:47:02Z' },
    {
      id: 'm3',
      botId: 'bot_prime',
      role: 'call_summary',
      callId: 'call_sum_1',
      text: 'Обсудили модели STT/TTS и доступ к Telegram.',
      callMeta: { durationSec: 134, sttModelId: 'gigaam-dev', ttsEngineId: 'local-qwen3-tts-voicedesign', summary: 'Обсудили модели STT/TTS и доступ к Telegram.' },
      createdAt: '2026-12-18T17:50:00Z',
    },
  ];
  const defaultChatText = flattenTreeText(plugin.DotsStudioPage({ store, t })).join(' ');
  assert.match(defaultChatText, /Prime/);
  assert.match(defaultChatText, /Какая модель под тобой/);
  assert.match(defaultChatText, /Обсудили модели STT\/TTS/);
  assert.doesNotMatch(defaultChatText, /Создайте бота с нуля или выберите шаблон/);

  // Right panel Fleet folder shows DSH Start-panel style capsules & Kill Switch
  store.state.rightPanelOpen = true;
  store.state.rightPanelMode = 'chats';
  store.state.chatFolder = 'fleet';
  const fleetPanelText = flattenTreeText(plugin.DotsStudioPage({ store, t })).join(' ');
  assert.match(fleetPanelText, /Приостановить всех/);
  assert.match(fleetPanelText, /Общая память/);
  assert.match(fleetPanelText, /Синхронизация/);

  // Right panel Bot Profile mode -> Activity (grouped by day), Memory, and Customize (L4 invariant + Mascot + Self-Repair)
  store.state.rightPanelMode = 'profile';
  store.state.profileTab = 'customize';
  const profileCustomizeText = flattenTreeText(plugin.DotsStudioPage({ store, t })).join(' ');
  assert.match(profileCustomizeText, /Для критичных действий всегда нужно ваше согласие/);
  assert.match(profileCustomizeText, /Аватар/);
  assert.match(profileCustomizeText, /Исправить ошибку в Dots/);

  // Procedural Mascot Avatar SVG renders cleanly for multiple styles
  const mascotSvg = plugin.BotMascotAvatar({ bot: { id: 'bot_prime', avatarSeed: 'akira-1', avatarStyle: 'akira_shades' }, size: 48 });
  assert.equal(mascotSvg.type, 'svg');
  assert.equal(mascotSvg.props.viewBox, '0 0 64 64');

  // Call Detail pane in right panel
  store.state.callDetailsById.call_sum_1 = {
    callId: 'call_sum_1',
    botId: 'bot_prime',
    durationSec: 134,
    summary: 'Краткий итог звонка: включили локальный MLX TTS.',
    transcript: [{ role: 'user', text: 'Проверь голос' }, { role: 'assistant', text: 'Голос переключён на Qwen3-TTS.' }],
  };
  store.state.rightPanelMode = 'call_detail';
  store.state.activeCallDetailId = 'call_sum_1';
  const callDetailText = flattenTreeText(plugin.DotsStudioPage({ store, t })).join(' ');
  assert.match(callDetailText, /включили локальный MLX TTS/);
  assert.match(callDetailText, /Проверь голос/);

  // Global views render cleanly
  for (const view of ['inbox', 'approvals', 'life_graph', 'cloud', 'audit']) {
    store.state.activeView = view;
    const text = flattenTreeText(plugin.DotsStudioPage({ store, t })).join(' ');
    assert.ok(text.length > 20, `Global view "${view}" rendered non-empty content`);
    if (view === 'approvals') {
      assert.match(text, /Бот прочитал данные из непроверенного источника/);
    }
    if (view === 'cloud') {
      assert.match(text, /Задачи, которые ждут подключения устройства/);
    }
  }

  // Settings page (compact, model-first, CashGuard preserved)
  const settingsText = flattenTreeText(plugin.DotsSettingsPage({ store, t, view: 'full' })).join(' ');
  assert.match(settingsText, /Модели/);
  assert.match(settingsText, /CashGuard/);
  assert.match(settingsText, /Подключения/);
  assert.match(settingsText, /Адрес облачного моста/);
  assert.match(settingsText, /Учебный портал \(LMS\)/);
  assert.match(settingsText, /Серверы MCP/);
  assert.match(settingsText, /Свой каталог моделей/);
  assert.match(settingsText, /DSH_DOTS_DATA_DIR/);
  assert.doesNotMatch(settingsText, /\b10\.\d+\.\d+\.\d+:\d{2,5}\b/);

  // Active Voice Call Overlay (expanded + transparent STT/TTS stack + fallback alert + minimized pill)
  store.callAttempt = 'fixture';
  store.state.call = { ...store.state.call, active: true, botId: 'bot_prime' };
  store.applyFrame({
    id: 1,
    type: 'call.started',
    payload: {
      requestId: 'fixture', callId: 'c1',
      botId: 'bot_prime',
      botName: 'Прайм',
      state: 'LISTENING',
      sttModel: 'gigaam-dev',
      ttsEngineId: 'browser-webspeech',
      ttsFallbackFrom: 'gemini-3.8-flash-tts',
      ttsFallbackReason: 'HTTP 429 quota exceeded',
    },
  });
  store.applyFrame({ id: 2, type: 'call.fast.delta', payload: { callId: 'c1', turnId: 't1', fullText: 'Spoken part. Unspoken tail.' } });
  store.applyFrame({ id: 3, type: 'call.barge_in_ack', payload: { callId: 'c1', turnId: 't1', spokenCharOffset: 12 } });
  const callDrawerTree = plugin.VoiceCallOverlay({ store, t });
  const callDrawerText = flattenTreeText(callDrawerTree).join(' ');
  assert.match(callDrawerText, /прервано/);
  // STT/TTS tech banner is hidden by default behind the compact `ⓘ Стек` pill (accessible via title & click)
  assert.doesNotMatch(callDrawerText, /STT:\s*gigaam-dev/);
  assert.match(JSON.stringify(callDrawerTree), /gigaam-dev/);
  assert.match(callDrawerText, /Завершить/);

  store.setCallMinimized(true);
  const callPillText = flattenTreeText(plugin.VoiceCallOverlay({ store, t })).join(' ');
  assert.match(callPillText, /📞 Прайм/);
  store.dispose();
});

test('Regression: CallPlaybackEngine plays audioBase64 PCM16 & Russian WebSpeech, deep lane state normalizes cleanly, and triggerBot reads envelope', async () => {
  const { plugin } = await instantiateClient();

  // 1. CallPlaybackEngine accepts `audioBase64` (real TTS providers) in addition to `pcm16Base64`
  const startedSources = [];
  const fakeAudioCtx = {
    currentTime: 0,
    state: 'running',
    destination: {},
    createGain: () => ({ gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {}, disconnect() {} }),
    createAnalyser: () => null,
    createBuffer: (_ch, len, rate) => ({ duration: len / rate, getChannelData: () => new Float32Array(len) }),
    createBufferSource: () => {
      const src = { buffer: null, connect() {}, start(t) { startedSources.push({ startAt: t, dur: this.buffer.duration }); }, stop() {}, disconnect() {} };
      return src;
    },
  };
  const spokenUtterances = [];
  const fakeEnv = {
    AudioContext: function () { return fakeAudioCtx; },
    speechSynthesis: { speak(u) { spokenUtterances.push(u); }, cancel() {} },
    SpeechSynthesisUtterance: function (text) { this.text = text; },
  };
  const pb = new plugin.CallPlaybackEngine({ env: fakeEnv });
  const pcmBytes = new Uint8Array(480); // 240 samples @ 24 kHz = 10 ms
  pb.enqueueChunk({
    turnId: 't_audio',
    clauseIndex: 0,
    text: 'Привет',
    sampleRate: 24000,
    audioBase64: Buffer.from(pcmBytes).toString('base64'),
    engineId: 'gemini-3.8-flash-tts',
  });
  assert.equal(startedSources.length, 1, 'audioBase64 PCM16 chunk must schedule Web Audio playback');

  pb.enqueueChunk({
    turnId: 't_ws',
    clauseIndex: 0,
    text: 'Привет мир',
    format: 'webspeech_directive',
    engineId: 'browser-webspeech',
    rate: 1.05,
  });
  assert.equal(spokenUtterances.length, 1);
  assert.equal(spokenUtterances[0].lang, 'ru-RU');
  assert.equal(spokenUtterances[0].rate, 1.05);
  pb.dispose();

  // 2. Deep lanes normalize `state` -> `status` and clear running state on completion
  const store = new plugin.DotsClientStore({
    fetchImpl: async (url) => {
      if (url.startsWith('/api/proactive-bots/bots')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            run: { id: 'run_1', status: 'completed', summary: 'Short' },
            envelope: { id: 'env_99', botId: 'bot_prime', title: 'Prime Reply', level: 'I2', bodyMarkdown: 'Full Prime Answer', createdAt: '2026-12-18T12:00:00Z' },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  store.callAttempt = 'fixture';
  store.state.call = { ...store.state.call, active: true, botId: 'bot_prime' };
  store.applyFrame({ id: 1, type: 'call.started', payload: { requestId: 'fixture', callId: 'c2', botId: 'bot_prime', state: 'LISTENING' } });
  store.applyFrame({ id: 2, type: 'call.deep.status', payload: { callId: 'c2', lanes: [{ id: 'l1', state: 'running', elapsedSec: 1.2 }] } });
  assert.equal(store.state.call.state, 'deep_running');
  assert.equal(store.state.call.deepLanes[0].status, 'running');
  store.applyFrame({ id: 3, type: 'call.deep.status', payload: { callId: 'c2', lanes: [{ id: 'l1', state: 'completed', elapsedSec: 4.5 }] } });
  assert.equal(store.state.call.state, 'listening');
  assert.equal(store.state.call.deepLanes[0].status, 'completed');

  // 3. triggerBot reads `data.envelope` when `data.delivery` is absent
  await store.triggerBot('bot_prime', { promptOverride: 'Привет Прайм' });
  assert.equal(store.state.deliveries.some(d => d.id === 'env_99' && d.bodyMarkdown === 'Full Prime Answer'), true);
  store.dispose();
});

test('Regression v3: Full Markdown + GFM Tables, DSH Send Button CSS, Agnostic Dictation, No Call Toast Spam & Segmenter Noise Gate', async () => {
  const { plugin } = await instantiateClient();
  const built = await readFile(clientPath, 'utf8');

  // 1. Composer CSS removes inner blue focus ring & matches native DSH Send button
  assert.match(built, /\.dots-root\s+\.dots-composer-input:focus-visible[\s\S]{0,160}?\{[^}]*outline:\s*none;/);
  assert.match(built, /\.dots-send-dsh\s*\{[^}]*corner-shape:\s*round;/);
  assert.match(built, /\.dots-send-dsh\s*\{[^}]*--dsw-alias-button-info-fill/);
  assert.doesNotMatch(built, /conversation\.session\.header\.utilities/);

  // 2. Full Markdown & GFM table renderer (pure React, XSS-safe)
  const mdSample = [
    '## Сравнение моделей',
    '',
    '| Модель | Скорость | Цена |',
    '| :--- | :---: | ---: |',
    '| **Qwen 3.8 Flash** | `0.6s` | $0 |',
    '| [Docs](https://example.com) | [Bad](javascript:alert(1)) | ok |',
    '',
    '> Важное примечание',
    '',
    '- [x] Готово',
    '- [ ] В работе',
    '',
    '```js',
    'const x = 42;',
    '```',
  ].join('\n');
  const mdNodes = plugin.renderMarkdownBlockTree(mdSample);
  const collectTypes = (node, out = []) => {
    if (!node) return out;
    if (Array.isArray(node)) { for (const c of node) collectTypes(c, out); return out; }
    if (typeof node === 'object') {
      if (typeof node.type === 'string') out.push(node.type);
      else if (typeof node.type === 'function') collectTypes(node.type({ ...(node.props ?? {}), children: node.children }), out);
      if (node.children !== undefined) collectTypes(node.children, out);
      if (node.props?.children !== undefined) collectTypes(node.props.children, out);
    }
    return out;
  };
  const collectClassNames = (node, out = []) => {
    if (!node) return out;
    if (Array.isArray(node)) { for (const c of node) collectClassNames(c, out); return out; }
    if (typeof node === 'object') {
      if (node.props?.className) out.push(node.props.className);
      if (typeof node.type === 'function') collectClassNames(node.type({ ...(node.props ?? {}), children: node.children }), out);
      if (node.children !== undefined) collectClassNames(node.children, out);
      if (node.props?.children !== undefined) collectClassNames(node.props.children, out);
    }
    return out;
  };
  const types = collectTypes(mdNodes);
  const classes = collectClassNames(mdNodes);
  assert.ok(classes.includes('dots-md-h2'), 'renders heading');
  assert.ok(types.includes('table'), 'renders GFM table');
  assert.ok(types.includes('thead') && types.includes('th') && types.includes('td'), 'renders table header and cells');
  assert.ok(types.includes('blockquote'), 'renders blockquote');
  assert.ok(types.includes('ul') && types.includes('li'), 'renders list');
  assert.ok(types.includes('pre') && types.includes('code'), 'renders fenced code block');
  const flatText = flattenTreeText(mdNodes).join(' ');
  assert.match(flatText, /Сравнение моделей/);
  assert.match(flatText, /Qwen 3\.8 Flash/);
  assert.match(flatText, /const x = 42;/);
  // Ensure javascript: link is NOT rendered as an <a> href
  const collectHrefs = (node, out = []) => {
    if (!node) return out;
    if (Array.isArray(node)) { for (const c of node) collectHrefs(c, out); return out; }
    if (typeof node === 'object') {
      if (node.type === 'a' && node.props?.href) out.push(node.props.href);
      if (node.children !== undefined) collectHrefs(node.children, out);
      if (node.props?.children !== undefined) collectHrefs(node.props.children, out);
    }
    return out;
  };
  const hrefs = collectHrefs(mdNodes);
  assert.deepEqual(hrefs, ['https://example.com']);

  // 3. DualHorizonSegmenter rejects brief 2-frame (64ms) noise click, accepts real 8-frame speech
  const seg = new plugin.DualHorizonSegmenter({ sampleRate: 16000, minVoicedFrames: 5, minPeakRms: 0.014, eouSilenceMs: 120, shortPhraseEouMs: 120 });
  const noisyFrame = new Float32Array(512).fill(0.05);
  const quietFrame = new Float32Array(512).fill(0);
  let clickEmitted = false;
  for (let i = 0; i < 2; i++) {
    if (seg.pushFrame(noisyFrame, true, i * 32, 0.05).length > 0) clickEmitted = true;
  }
  for (let i = 2; i < 10; i++) {
    if (seg.pushFrame(quietFrame, false, i * 32, 0).length > 0) clickEmitted = true;
  }
  assert.equal(clickEmitted, false, '64ms noise burst must NOT emit a phantom STT chunk');

  let realFinal = null;
  for (let i = 10; i < 18; i++) {
    seg.pushFrame(noisyFrame, true);
  }
  for (let i = 18; i < 26; i++) {
    const evs = seg.pushFrame(quietFrame, false);
    for (const ev of evs) if (ev.isPartial === false) realFinal = ev;
  }
  assert.ok(realFinal && realFinal.samples.length > 0, 'Real speech >= 5 frames emits final chunk');

  // 4. Call store: zero call.endedToast spam, restores default brains on call.ended, preserves lane startedAtMs
  const fetched = [];
  const store = new plugin.DotsClientStore({
    t: k => plugin.LOCALES.ru[k] ?? k,
    fetchImpl: async (url, init) => {
      fetched.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
      if (url.includes('/dictation/status')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, available: true, provider: 'localVoice',
          providerId: '@local/dsh-voice-whisper', providerLabel: '@local/dsh-voice-whisper', modelId: 'gigaam-dev' }) };
      }
      if (url.includes('/dictation/transcribe')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, text: 'Надиктовано в чат', provider: 'localVoice' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  store.state.settings.defaultFastBrain = 'provider-a/fast-model';
  store.state.settings.defaultDeepBrain = 'provider-b/deep-model';
  store.callAttempt = 'fixture';
  store.state.call = { ...store.state.call, active: true, botId: 'bot_prime' };
  store.applyFrame({ id: 1, type: 'call.started', payload: { requestId: 'fixture', callId: 'c_no_toast', botId: 'bot_prime', botName: 'Прайм', state: 'LISTENING', fastBrain: 'ollama/qwen3.5:4b' } });
  assert.equal(store.state.toast, null, 'call.started must NOT show noisy toast');
  store.applyFrame({ id: 2, type: 'call.deep.status', payload: { callId: 'c_no_toast', lanes: [{ id: 'l_tick', label: 'telegram', state: 'running', elapsedSec: 0, startedAtMs: 123456 }] } });
  assert.equal(store.state.call.deepLanes[0].startedAtMs, 123456);
  store.applyFrame({ id: 3, type: 'call.ended', payload: { callId: 'c_no_toast' } });
  assert.equal(store.state.toast, null, 'call.ended must NOT show redundant "Call ended" toast');
  assert.equal(store.state.call.fastBrain, 'provider-a/fast-model', 'call.ended restores default fastBrain from settings');

  // 5. Agnostic composer dictation calls /dictation/* and NEVER starts a voice call
  await store.loadDictationStatus();
  assert.equal(store.state.dictation.available, true);
  assert.equal(store.state.dictation.providerId, '@local/dsh-voice-whisper');
  const body = { audioBase64: 'UklGRg==', language: 'ru', previousText:'Draft',
    expectedProvider: 'localVoice', expectedProviderId: '@local/dsh-voice-whisper' };
  const dictRes = await store.transcribeDictation(body);
  assert.deepEqual(fetched.at(-1).body, body);
  assert.equal(dictRes.text, 'Надиктовано в чат');
  await store.transcribeDictation({ ...body, expectedProvider:'speechToText', expectedProviderId:'service' });
  assert.equal(Object.hasOwn(fetched.at(-1).body, 'previousText'), false);
  assert.equal(fetched.some(f => f.url.includes('/call/start')), false);
  store.dispose();
});

test('Call start requires a real server ID, cancellation wins over both delayed paths, transcript finals are monotonic', async () => {
  const {plugin} = await instantiateClient();
  const deferred = Promise.withResolvers();
  let start, hangups = [];
  const store = new plugin.DotsClientStore({ t:k=>k, fetchImpl: async (url, init) => {
    const body=JSON.parse(init.body);
    if(url.endsWith('/control')) { hangups.push(body.callId); return Response.json({ok:true}); }
    if (!start) { start = body; return Response.json({ok:true}); }
    start=body;
    return deferred.promise;
  }});
  try {
    assert.equal(await store.startCall(),null);
    assert.equal(store.state.call.active,false);
    assert.equal(store.state.call.callId,null);
    const pending=store.startCall();
    await store.endCall();
    store.applyFrame({type:'call.started',payload:{requestId:start.requestId,callId:'late'}});
    deferred.resolve(Response.json({call:{callId:'late'}}));
    await pending;
    assert.equal(store.state.call.active,false);
    assert.deepEqual(hangups,['late']);
    store.applyFrame({type:'call.started',payload:{callId:'late'}});
    assert.equal(store.state.call.active,false);
    store.callAttempt = 'fixture';
    store.state.call = { ...store.state.call, active: true, botId: 'bot_prime' };
    store.applyFrame({type:'call.started',payload:{requestId: 'fixture', callId:'current',botId:'bot_prime'}});
    store.applyFrame({type:'call.transcript.final',payload:{turnId:'old',text:'stale'}});
    assert.equal(store.state.call.transcript.length,0);
    for(const [kind,text] of [['final','Новая реплика'],['partial','Новая']]) {
      store.applyFrame({type:'call.transcript.'+kind,payload:{callId:'current',turnId:'one',text}});
    }
    assert.equal(store.state.call.transcript[0].text,'Новая реплика');
    store.applyFrame({type:'call.ended',payload:{callId:'late',callRecord:{callId:'late',botId:'bot_prime',transcript:['saved']}}});
    assert.equal(store.state.call.callId,'current');
    assert.equal(store.state.callDetailsById.late.transcript[0],'saved');
  } finally {store.dispose();}
});

test('Factory proposals are one-shot and only show an ID after the provider response', async () => {
  const { createProactiveBotsRuntime } = await import('../index.js');
  const {plugin}=await instantiateClient();
  let posts=0,loseAck=false;
  const provider={id:'mock-planner',version:1,label:'Example',async plan(body){
    posts++;
    assert.equal(body.objective,'Сверить поставки');
    assert.deepEqual(body.criteria,['Нет дублей']);
    if(loseAck)throw Error('response lost');
    return {runId:'af-real-123'};
  }};
  const r=await createProactiveBotsRuntime({bail:()=>provider});
  const store=new plugin.DotsClientStore({t:k=>k,fetchImpl:async(url, init)=>{
    return r.http.handleBots(new Request('http://dsh.internal'+url,init));
  }});
  const botId='bot_prime';
  async function proposal(){
    const res=await r.primeHandlers.swarm_dispatch({botId,pattern:'factory_handoff',mission:{id:'m'},step:{id:'s',title:'Сверить поставки',criteria:['Нет дублей']}});
    assert.equal(res.handoff.accepted,false);
    const row=(await r.repository.listChatMessages(botId)).find(x=>x.id===res.handoff.messageId);
    assert.equal(row.metadata.factory.state,'proposed');
    return row;
  }
  try {
    const m=await proposal();
    assert.equal(posts,0);
    const attempts=await Promise.allSettled([plugin.requestFactoryPlan(store,m),plugin.requestFactoryPlan(store,m)]);
    assert.equal(attempts.filter(x=>x.value==='af-real-123').length,1);
    assert.equal(posts,1);
    assert.equal((await r.repository.listChatMessages(botId)).find(x=>x.id===m.id).metadata.factory.runId,'af-real-123');
    loseAck=true;
    const second=await proposal();
    await assert.rejects(plugin.requestFactoryPlan(store,second),/unconfirmed/);
    await assert.rejects(plugin.requestFactoryPlan(store,second),/already claimed/);
    assert.equal(posts,2);
    const third=await proposal();
    const settings=await r.repository.getSettings();
    await r.repository.saveSettings({...settings,billingPolicy:'free_only'});
    await assert.rejects(plugin.requestFactoryPlan(store,third),/fleet policy/);
    assert.equal(posts,2);
  } finally {store.dispose();await r.dispose();}
});

test('browser voice acknowledgment follows end, reports failure and ignores stopped playback',async()=>{
  const {plugin}=await instantiateClient();
  const reports=[],queue=[];
  const env={SpeechSynthesisUtterance:class{constructor(text){this.text=text}},
    speechSynthesis:{speak(u){queue.push(u)},cancel(){},getVoices(){return [{lang:'ru-RU',name:'Milena',localService:true}]}}};
  const p=new plugin.CallPlaybackEngine({env,onVoiceResult:r=>reports.push(r)});
  const play=(turnId='a')=>p.enqueueChunk({engineId:'browser-webspeech',turnId,voiceEpoch:1,text:'Тест.'});
  play(); assert.equal(reports.length,0);
  queue[0].onend();assert.equal(reports[0].voice,'Milena');assert.equal(reports[0].ok,true);
  play(); queue[1].onerror();assert.equal(reports[1].ok,false);
  play(); assert.equal(queue.length,2,'a late clause cannot resume a failed turn');
  play('b'); const late=queue[2].onend;p.stopImmediate();p.dispose();late();assert.equal(reports.length,2);
});

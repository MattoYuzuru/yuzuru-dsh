import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const srcDir = join(rootDir, 'client', 'src');

const BOT_A = {
  id: 'bot_prime',
  slug: 'prime',
  name: 'Prime',
  role: 'chief_meta',
  status: 'active',
  horizon: 'H0_reactive',
  immutableSystemBot: true,
};

const BOT_B = {
  id: 'bot_radar',
  slug: 'inbox-radar',
  name: 'Inbox Radar',
  role: 'specialist',
  status: 'active',
  horizon: 'H1_watcher',
};

const STORAGE_KEY = 'dsh.dots.pinnedMessageByBot';
const toPlain = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function createJsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  };
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(String(k)); },
    clear() { map.clear(); },
    key(i) { return [...map.keys()][i] ?? null; },
    get length() { return map.size; },
    dump() { return Object.fromEntries(map.entries()); },
  };
}

function assembleClientSourceInMemory() {
  const enLocale = JSON.parse(fs.readFileSync(join(rootDir, 'locale', 'en.json'), 'utf8'));
  const ruLocale = JSON.parse(fs.readFileSync(join(rootDir, 'locale', 'ru.json'), 'utf8'));
  const partFiles = fs.readdirSync(srcDir)
    .filter(name => name.endsWith('.js'))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const parts = [];
  for (const file of partFiles) {
    const raw = fs.readFileSync(join(srcDir, file), 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    parts.push(raw);
    if (file === '01-constants.js') {
      const formatDict = (name, dict) => {
        const entries = Object.entries(dict).map(([k, v]) => `      ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
        return `    const ${name} = {\n${entries.join('\n')}\n    };`;
      };
      parts.push(`${formatDict('en', enLocale.ui)}\n\n${formatDict('ru', ruLocale.ui)}`);
    }
  }

  return {
    enLocale,
    ruLocale,
    code: `window.__ModuleLoader__.load({ id: '@local/dsh-proactive-bots', factory(require) {\n${parts.join('\n\n')}\n} });`,
  };
}

function makeTranslator(locales, lang = 'en') {
  const dict = locales?.[lang] ?? locales?.en ?? {};
  return (key, vars) => {
    const raw = dict[key] ?? locales?.en?.[key] ?? key;
    if (!vars) return raw;
    return String(raw).replace(/\{(\w+)\}/g, (_m, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
  };
}

function loadModularClient({ localStorage = createMemoryStorage(), reducedMotion = false } = {}) {
  let loaded = null;
  let hookState = { slots: [], refs: [], effects: [], idx: 0 };

  const mockReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (init) => {
      const i = hookState.idx++;
      if (!(i in hookState.slots)) {
        hookState.slots[i] = typeof init === 'function' ? init() : init;
      }
      const setter = (valOrFn) => {
        hookState.slots[i] = typeof valOrFn === 'function' ? valOrFn(hookState.slots[i]) : valOrFn;
      };
      return [hookState.slots[i], setter];
    },
    useEffect: (fn, deps) => {
      const i = hookState.idx++;
      const prev = hookState.effects[i];
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps)
        || deps.length !== prev.deps.length
        || deps.some((d, j) => !Object.is(d, prev.deps[j]));
      if (changed) {
        hookState.effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: (init) => {
      const i = hookState.idx++;
      if (!(i in hookState.refs)) hookState.refs[i] = { current: init };
      return hookState.refs[i];
    },
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  };

  const resetHooks = () => {
    for (const eff of hookState.effects) {
      if (typeof eff?.cleanup === 'function') {
        try { eff.cleanup(); } catch {}
      }
    }
    hookState = { slots: [], refs: [], effects: [], idx: 0 };
  };
  const beginRender = () => { hookState.idx = 0; };
  const flushEffects = () => {
    for (const eff of hookState.effects) {
      if (eff?.pending) {
        eff.pending = false;
        if (typeof eff.cleanup === 'function') {
          try { eff.cleanup(); } catch {}
        }
        const ret = eff.fn();
        eff.cleanup = typeof ret === 'function' ? ret : undefined;
      }
    }
  };

  const styleElements = new Map();
  const mockDocument = {
    getElementById: id => styleElements.get(id) ?? null,
    createElement: tag => ({
      tagName: String(tag).toUpperCase(),
      id: '',
      textContent: '',
      remove() { styleElements.delete(this.id); },
    }),
    head: {
      appendChild(el) {
        if (el.id) styleElements.set(el.id, el);
      },
    },
    getSelection: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const sandbox = {
    window: {
      __ModuleLoader__: { load(spec) { loaded = spec; } },
      localStorage,
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: query => ({ matches: query.includes('prefers-reduced-motion') ? reducedMotion : false }),
      getSelection: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: fn => setTimeout(fn, 0),
      cancelAnimationFrame: id => clearTimeout(id),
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
    SyntaxError,
    RangeError,
    RegExp,
    Float32Array,
    Uint8Array,
    Int16Array,
    DataView,
    ArrayBuffer,
    Buffer,
    structuredClone,
    encodeURIComponent,
    btoa: str => Buffer.from(str, 'binary').toString('base64'),
    atob: b64 => Buffer.from(b64, 'binary').toString('binary'),
  };
  sandbox.globalThis = sandbox;

  const { code, enLocale, ruLocale } = assembleClientSourceInMemory();
  vm.runInNewContext(code, sandbox, { filename: 'modular-client-in-memory.js' });
  assert.ok(loaded, 'modular client should register via __ModuleLoader__');
  const plugin = loaded.factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected require: ${id}`);
  });

  return {
    plugin,
    enLocale,
    ruLocale,
    localStorage,
    styleElements,
    resetHooks,
    beginRender,
    flushEffects,
  };
}

function renderWithComponents(node, pred, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const c of node) renderWithComponents(c, pred, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (typeof node.type === 'function') {
    const rendered = node.type({ ...(node.props ?? {}), children: node.children });
    if (pred(node)) out.push(node);
    renderWithComponents(rendered, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  if (Array.isArray(node.children)) renderWithComponents(node.children, pred, out);
  if (node.props?.children) renderWithComponents(node.props.children, pred, out);
  return out;
}

function flattenText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const c of node) flattenText(c, out);
    return out;
  }
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      const rendered = node.type({ ...(node.props ?? {}), children: node.children });
      flattenText(rendered, out);
      return out;
    }
    if (Array.isArray(node.children)) flattenText(node.children, out);
    if (node.props?.children) flattenText(node.props.children, out);
  }
  return out;
}

function hasClass(node, cls) {
  return String(node?.props?.className ?? '').split(/\s+/).includes(cls);
}

function createBootstrappedStore(plugin, {
  fetchImpl = async () => createJsonResponse({ ok: true }),
  lang = 'en',
  bots = [BOT_A, BOT_B],
  selectedBotId = BOT_A.id,
} = {}) {
  const t = makeTranslator(plugin.LOCALES, lang);
  const store = new plugin.DotsClientStore({ fetchImpl, t });
  store.applyFrame({
    type: 'baseline',
    payload: {
      globalPaused: false,
      pausedBots: [],
      bots,
      approvals: [],
      missions: [],
      deliveries: [],
    },
  });
  store.setState(prev => ({ ...prev, selectedBotId, streamConnected: true }));
  return { store, t };
}

function renderBotCanvas(harness, { bot, store, t }) {
  harness.beginRender();
  const tree = harness.plugin.BotChatCanvas({ bot, store, snap: store.getSnapshot(), t });
  harness.flushEffects();
  return tree;
}

// ---------------------------------------------------------------------------
// 1. Locale parity & client.js untouched invariant
// ---------------------------------------------------------------------------

test('1. EN and RU locale files have 100% key parity including pin.* keys', () => {
  const enLocale = JSON.parse(fs.readFileSync(join(rootDir, 'locale', 'en.json'), 'utf8'));
  const ruLocale = JSON.parse(fs.readFileSync(join(rootDir, 'locale', 'ru.json'), 'utf8'));

  const enKeys = Object.keys(enLocale.ui).sort();
  const ruKeys = Object.keys(ruLocale.ui).sort();
  assert.deepEqual(enKeys, ruKeys);

  const requiredPinKeys = [
    'pin.regionLabel',
    'pin.label',
    'pin.pinMessage',
    'pin.replaceMessage',
    'pin.unpinMessage',
    'pin.clear',
    'pin.clearAction',
    'pin.jumpToMessage',
    'pin.loading',
    'pin.unavailable',
    'pin.attachmentFallback',
    'pin.emptyMessageFallback',
  ];
  for (const key of requiredPinKeys) {
    assert.ok(String(enLocale.ui[key] ?? '').trim().length > 0, `Missing EN key ${key}`);
    assert.ok(String(ruLocale.ui[key] ?? '').trim().length > 0, `Missing RU key ${key}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Store persistence, zero message text storage, per-bot isolation & reload
// ---------------------------------------------------------------------------

test('2. Store persists only { botId: messageId } (zero message text), isolates per bot, and survives reload', () => {
  const localStorage = createMemoryStorage();
  const harness1 = loadModularClient({ localStorage });
  const { store: store1 } = createBootstrappedStore(harness1.plugin);

  const secretMessageText = 'TOP_SECRET_LAUNCH_CODE_998877';
  store1.setState(prev => ({
    ...prev,
    chatMessagesByBot: {
      [BOT_A.id]: [
        { id: 'msg_a1', role: 'assistant', text: secretMessageText, createdAt: '2026-12-20T10:00:00Z' },
        { id: 'msg_a2', role: 'user', text: 'Second message in A', createdAt: '2026-12-20T10:01:00Z' },
        { id: 'opt_pending', role: 'user', text: 'Sending...', optimistic: true, createdAt: '2026-12-20T10:02:00Z' },
      ],
      [BOT_B.id]: [
        { id: 'msg_b1', role: 'assistant', text: 'Bot B secret note', createdAt: '2026-12-20T10:00:00Z' },
      ],
    },
  }));

  // Optimistic message cannot be pinned
  assert.equal(store1.pinMessage(BOT_A.id, 'opt_pending'), false);
  assert.equal(store1.getSnapshot().pinnedMessageIdByBot[BOT_A.id], undefined);

  // Pin in Bot A and Bot B
  assert.equal(store1.pinMessage(BOT_A.id, 'msg_a1'), true);
  assert.equal(store1.pinMessage(BOT_B.id, 'msg_b1'), true);

  // Inspect raw localStorage: ONLY IDs, ZERO message text!
  const rawStored = localStorage.getItem(STORAGE_KEY);
  assert.ok(rawStored, 'pinned map should be persisted in localStorage');
  assert.equal(rawStored.includes(secretMessageText), false, 'message text must NEVER be stored');
  assert.equal(rawStored.includes('Bot B secret note'), false, 'message text must NEVER be stored');
  assert.deepEqual(JSON.parse(rawStored), {
    [BOT_A.id]: 'msg_a1',
    [BOT_B.id]: 'msg_b1',
  });

  // One per bot: pinning msg_a2 replaces msg_a1 in Bot A without touching Bot B
  assert.equal(store1.pinMessage(BOT_A.id, 'msg_a2'), true);
  assert.deepEqual(JSON.parse(localStorage.getItem(STORAGE_KEY)), {
    [BOT_A.id]: 'msg_a2',
    [BOT_B.id]: 'msg_b1',
  });

  // Simulated full reload with a fresh VM & fresh DotsClientStore against the same localStorage
  const harness2 = loadModularClient({ localStorage });
  const { store: store2 } = createBootstrappedStore(harness2.plugin);
  assert.equal(store2.getSnapshot().pinnedMessageIdByBot[BOT_A.id], 'msg_a2');
  assert.equal(store2.getSnapshot().pinnedMessageIdByBot[BOT_B.id], 'msg_b1');

  // Unpinning Bot A leaves Bot B intact
  assert.equal(store2.unpinMessage(BOT_A.id), true);
  assert.equal(store2.getSnapshot().pinnedMessageIdByBot[BOT_A.id], undefined);
  assert.equal(store2.getSnapshot().pinnedMessageIdByBot[BOT_B.id], 'msg_b1');
  assert.deepEqual(JSON.parse(localStorage.getItem(STORAGE_KEY)), { [BOT_B.id]: 'msg_b1' });

  // Unpinning last bot cleans localStorage entry completely
  assert.equal(store2.unpinMessage(BOT_B.id), true);
  assert.equal(localStorage.getItem(STORAGE_KEY), null);
});

test('3. Corrupted localStorage and prototype-pollution keys are ignored safely', () => {
  // Invalid JSON
  const badJsonStorage = createMemoryStorage({ [STORAGE_KEY]: '{not valid json' });
  const h1 = loadModularClient({ localStorage: badJsonStorage });
  const { store: s1 } = createBootstrappedStore(h1.plugin);
  assert.deepEqual(toPlain(s1.getSnapshot().pinnedMessageIdByBot), {});

  // Malicious / mixed entries
  const mixedStorage = createMemoryStorage({
    [STORAGE_KEY]: '{"__proto__":"evil","constructor":"bad","prototype":"nope","bot_prime":"  msg_ok  ","empty":"","num":123}',
  });
  const h2 = loadModularClient({ localStorage: mixedStorage });
  const { store: s2 } = createBootstrappedStore(h2.plugin);
  assert.deepEqual(toPlain(Object.keys(s2.getSnapshot().pinnedMessageIdByBot)), ['bot_prime']);
  assert.equal(s2.getSnapshot().pinnedMessageIdByBot.bot_prime, 'msg_ok');
  assert.equal(s2.pinMessage('__proto__', 'm1'), false);
  assert.equal(s2.pinMessage('bot_prime', '   '), false);
});

// ---------------------------------------------------------------------------
// 3. UI behavior: compact strip, pin/change/unpin, no popups, jump & highlight
// ---------------------------------------------------------------------------

test('4. BotChatCanvas renders compact accessible strip, supports 1-click pin/change/clear with no popups, and jumps smoothly', () => {
  const localStorage = createMemoryStorage();
  const harness = loadModularClient({ localStorage, reducedMotion: false });
  const { store, t } = createBootstrappedStore(harness.plugin, { lang: 'en' });

  store.setState(prev => ({
    ...prev,
    chatMessagesByBot: {
      [BOT_A.id]: [
        { id: 'msg_1', role: 'assistant', text: 'Check **release checklist** in [notes](https://example.com)', createdAt: '2026-12-20T10:00:00Z' },
        { id: 'msg_2', role: 'user', text: 'Ship after tests pass', createdAt: '2026-12-20T10:01:00Z' },
        { id: 'msg_att', role: 'user', text: '', attachments: [{ id: 'a1', name: 'spec.pdf', mimeType: 'application/pdf' }], createdAt: '2026-12-20T10:01:30Z' },
        { id: 'opt_1', role: 'user', text: 'Pending optimistic', optimistic: true, createdAt: '2026-12-20T10:02:00Z' },
      ],
    },
  }));

  // Initially no pinned strip
  let tree = renderBotCanvas(harness, { bot: BOT_A, store, t });
  assert.equal(renderWithComponents(tree, n => hasClass(n, 'dots-pinned-strip')).length, 0);

  // Pin buttons exist on eligible messages (including attachment-only), NOT on optimistic message
  const rows = renderWithComponents(tree, n => n.type === 'div' && hasClass(n, 'dots-msg-row') && Boolean(n.props?.['data-message-id']));
  const rowById = Object.fromEntries(rows.map(r => [r.props['data-message-id'], r]));
  const pinBtn1 = renderWithComponents(rowById.msg_1, n => n.type === 'button' && hasClass(n, 'dots-msg-pin-btn'))[0];
  const pinBtn2 = renderWithComponents(rowById.msg_2, n => n.type === 'button' && hasClass(n, 'dots-msg-pin-btn'))[0];
  const pinBtnAtt = renderWithComponents(rowById.msg_att, n => n.type === 'button' && hasClass(n, 'dots-msg-pin-btn'))[0];
  const pinBtnOpt = renderWithComponents(rowById.opt_1, n => n.type === 'button' && hasClass(n, 'dots-msg-pin-btn'))[0];

  assert.ok(pinBtn1, 'assistant message should have pin button');
  assert.ok(pinBtn2, 'user message should have pin button');
  assert.ok(pinBtnAtt, 'attachment-only message should have pin button');
  assert.equal(pinBtnOpt, undefined, 'optimistic message must NOT have pin button');
  assert.equal(pinBtn1.props['aria-pressed'], false);

  // Pin msg_1 (1-click, no dialog/popup)
  pinBtn1.props.onClick();
  tree = renderBotCanvas(harness, { bot: BOT_A, store, t });

  const dialogs = renderWithComponents(tree, n => n.props?.role === 'dialog' || n.props?.role === 'alertdialog');
  assert.equal(dialogs.length, 0, 'pinning must not open any popup/dialog');

  const strip = renderWithComponents(tree, n => hasClass(n, 'dots-pinned-strip'))[0];
  assert.ok(strip, 'compact pinned strip should appear');
  assert.equal(strip.props.role, 'region');
  assert.equal(strip.props['aria-label'], t('pin.regionLabel'));
  assert.equal(strip.props['data-pinned-state'], 'ready');
  assert.equal(strip.props['data-pinned-message-id'], 'msg_1');

  const stripText = flattenText(strip).join(' ');
  assert.ok(stripText.includes('Pinned message'));
  assert.ok(stripText.includes('Prime'));
  assert.ok(stripText.includes('Check release checklist in notes'), `expected clean markdown excerpt, got: ${stripText}`);
  assert.equal(stripText.includes('**'), false, 'strip preview should not show raw markdown asterisks');

  // Row 1 is marked pinned and aria-pressed="true"
  const rowsAfterPin1 = renderWithComponents(tree, n => n.type === 'div' && hasClass(n, 'dots-msg-row') && Boolean(n.props?.['data-message-id']));
  const r1Pinned = rowsAfterPin1.find(r => r.props['data-message-id'] === 'msg_1');
  assert.equal(r1Pinned.props['data-pinned'], 'true');
  const r1PinBtn = renderWithComponents(r1Pinned, n => n.type === 'button' && hasClass(n, 'dots-msg-pin-btn'))[0];
  assert.equal(r1PinBtn.props['aria-pressed'], true);

  // Jump button scrolls target message into view and highlights it
  const scrollCalls = [];
  const streamNode = renderWithComponents(tree, n => n.type === 'div' && hasClass(n, 'dots-chat-stream'))[0];
  const mockTargetRow = {
    getAttribute: k => (k === 'data-message-id' ? 'msg_1' : null),
    scrollIntoView: opts => scrollCalls.push(opts),
  };
  streamNode.props.ref.current = {
    scrollTop: 0,
    scrollHeight: 900,
    querySelectorAll: () => [mockTargetRow],
  };

  const jumpBtn = renderWithComponents(strip, n => n.type === 'button' && hasClass(n, 'dots-pinned-jump'))[0];
  assert.ok(jumpBtn, 'ready strip should have jump button');
  assert.ok(String(jumpBtn.props['aria-label']).includes('Jump to pinned message'));
  jumpBtn.props.onClick();

  assert.equal(scrollCalls.length, 1);
  assert.deepEqual(toPlain(scrollCalls[0]), { behavior: 'smooth', block: 'center' });

  tree = renderBotCanvas(harness, { bot: BOT_A, store, t });
  const highlightedRow = renderWithComponents(tree, n => n.type === 'div' && hasClass(n, 'is-jump-highlight'))[0];
  assert.equal(highlightedRow?.props?.['data-message-id'], 'msg_1');

  // Change pin to msg_2 with 1 click (replaces msg_1, still 1 per bot)
  const r2 = renderWithComponents(tree, n => n.type === 'div' && n.props?.['data-message-id'] === 'msg_2')[0];
  const r2PinBtn = renderWithComponents(r2, n => n.type === 'button' && hasClass(n, 'dots-msg-pin-btn'))[0];
  assert.equal(r2PinBtn.props['aria-label'], t('pin.replaceMessage'));
  r2PinBtn.props.onClick();

  tree = renderBotCanvas(harness, { bot: BOT_A, store, t });
  const strip2 = renderWithComponents(tree, n => hasClass(n, 'dots-pinned-strip'))[0];
  assert.equal(strip2.props['data-pinned-message-id'], 'msg_2');
  assert.ok(flattenText(strip2).join(' ').includes('You'));
  assert.ok(flattenText(strip2).join(' ').includes('Ship after tests pass'));

  // Attachment-only message preview uses filename without storing it
  store.pinMessage(BOT_A.id, 'msg_att');
  tree = renderBotCanvas(harness, { bot: BOT_A, store, t });
  const stripAtt = renderWithComponents(tree, n => hasClass(n, 'dots-pinned-strip'))[0];
  assert.ok(flattenText(stripAtt).join(' ').includes('spec.pdf'));
  assert.equal(localStorage.getItem(STORAGE_KEY).includes('spec.pdf'), false);

  // Clear button in strip unpins immediately
  const clearBtn = renderWithComponents(stripAtt, n => n.type === 'button' && hasClass(n, 'dots-pinned-clear'))[0];
  assert.ok(clearBtn);
  clearBtn.props.onClick();

  tree = renderBotCanvas(harness, { bot: BOT_A, store, t });
  assert.equal(renderWithComponents(tree, n => hasClass(n, 'dots-pinned-strip')).length, 0);
  assert.equal(localStorage.getItem(STORAGE_KEY), null);
});

// ---------------------------------------------------------------------------
// 4. Stale / deleted message & reload loading lifecycle
// ---------------------------------------------------------------------------

test('5. Reload loading state preserves persisted pin until loadBotDetail resolves; deleted/stale message degrades gracefully', async () => {
  const localStorage = createMemoryStorage({
    [STORAGE_KEY]: JSON.stringify({
      [BOT_A.id]: 'msg_survives',
      [BOT_B.id]: 'msg_deleted_on_server',
    }),
  });

  const fetchImpl = async (url) => {
    if (String(url).includes(`botId=${BOT_A.id}`)) {
      return createJsonResponse({
        ok: true,
        manifest: BOT_A,
        chatMessages: [
          { id: 'msg_survives', role: 'assistant', text: 'Still here after reload', createdAt: '2026-12-20T10:00:00Z' },
        ],
      });
    }
    if (String(url).includes(`botId=${BOT_B.id}`)) {
      return createJsonResponse({
        ok: true,
        manifest: BOT_B,
        chatMessages: [
          { id: 'msg_other', role: 'assistant', text: 'Newer message only', createdAt: '2026-12-20T11:00:00Z' },
        ],
      });
    }
    return createJsonResponse({ ok: true });
  };

  const harness = loadModularClient({ localStorage, reducedMotion: true });
  const { store, t } = createBootstrappedStore(harness.plugin, { fetchImpl, lang: 'ru' });

  // Before loadBotDetail: BOT_A strip shows loading state (RU locale) and does NOT wipe localStorage!
  let treeA = renderBotCanvas(harness, { bot: BOT_A, store, t });
  const loadingStrip = renderWithComponents(treeA, n => hasClass(n, 'dots-pinned-strip'))[0];
  assert.ok(loadingStrip);
  assert.equal(loadingStrip.props['data-pinned-state'], 'loading');
  assert.ok(flattenText(loadingStrip).join(' ').includes('Загружаю закреплённое сообщение…'));
  assert.equal(JSON.parse(localStorage.getItem(STORAGE_KEY))[BOT_A.id], 'msg_survives');

  // After loadBotDetail resolves for BOT_A: transitions cleanly to ready state
  await store.loadBotDetail(BOT_A.id);
  treeA = renderBotCanvas(harness, { bot: BOT_A, store, t });
  const readyStrip = renderWithComponents(treeA, n => hasClass(n, 'dots-pinned-strip'))[0];
  assert.equal(readyStrip.props['data-pinned-state'], 'ready');
  assert.ok(flattenText(readyStrip).join(' ').includes('Still here after reload'));

  // Reduced motion jump uses behavior: 'auto'
  const scrollCalls = [];
  const streamA = renderWithComponents(treeA, n => n.type === 'div' && hasClass(n, 'dots-chat-stream'))[0];
  streamA.props.ref.current = {
    scrollTop: 0,
    scrollHeight: 400,
    querySelectorAll: () => [{
      getAttribute: k => (k === 'data-message-id' ? 'msg_survives' : null),
      scrollIntoView: opts => scrollCalls.push(opts),
    }],
  };
  const jumpA = renderWithComponents(readyStrip, n => n.type === 'button' && hasClass(n, 'dots-pinned-jump'))[0];
  jumpA.props.onClick();
  assert.deepEqual(toPlain(scrollCalls[0]), { behavior: 'auto', block: 'center' });

  // Switch to BOT_B where pinned message was deleted / outside loaded history
  await store.loadBotDetail(BOT_B.id);
  harness.resetHooks();
  let treeB = renderBotCanvas(harness, { bot: BOT_B, store, t });
  const staleStrip = renderWithComponents(treeB, n => hasClass(n, 'dots-pinned-strip'))[0];
  assert.ok(staleStrip);
  assert.equal(staleStrip.props['data-pinned-state'], 'stale');
  assert.ok(hasClass(staleStrip, 'is-stale'));
  assert.ok(flattenText(staleStrip).join(' ').includes('Закреплённое сообщение недоступно'));
  // No broken jump button in stale state
  assert.equal(renderWithComponents(staleStrip, n => n.type === 'button' && hasClass(n, 'dots-pinned-jump')).length, 0);

  // Clear button on stale strip removes only BOT_B's pin, preserving BOT_A!
  const staleClear = renderWithComponents(staleStrip, n => n.type === 'button' && hasClass(n, 'dots-pinned-clear-btn'))[0];
  assert.ok(staleClear);
  staleClear.props.onClick();

  treeB = renderBotCanvas(harness, { bot: BOT_B, store, t });
  assert.equal(renderWithComponents(treeB, n => hasClass(n, 'dots-pinned-strip')).length, 0);
  assert.deepEqual(JSON.parse(localStorage.getItem(STORAGE_KEY)), { [BOT_A.id]: 'msg_survives' });
});

test('6. Missing DOM node on jump shows graceful toast without throwing; bot delete/loadAll/reset prune pins', async () => {
  const localStorage = createMemoryStorage({
    [STORAGE_KEY]: JSON.stringify({
      [BOT_A.id]: 'msg_a1',
      [BOT_B.id]: 'msg_b1',
      bot_ghost: 'msg_ghost',
    }),
  });

  const fetchImpl = async (url, opts) => {
    const u = String(url);
    if (opts?.method === 'POST' && u.includes('/bots')) {
      return createJsonResponse({ ok: true, archived: true });
    }
    if (opts?.method === 'POST' && u.includes('/onboarding')) {
      return createJsonResponse({ ok: true, settings: { onboardingCompleted: false } });
    }
    if (u.endsWith('/bots')) {
      return createJsonResponse({ ok: true, bots: [BOT_A, BOT_B] });
    }
    return createJsonResponse({ ok: true, templates: [], approvals: [], missions: [], deliveries: [], settings: {} });
  };

  const harness = loadModularClient({ localStorage });
  const { store, t } = createBootstrappedStore(harness.plugin, { fetchImpl, lang: 'en' });

  // loadAll prunes orphaned bot_ghost while retaining live BOT_A & BOT_B
  await store.loadAll();
  assert.deepEqual(toPlain(store.getSnapshot().pinnedMessageIdByBot), {
    [BOT_A.id]: 'msg_a1',
    [BOT_B.id]: 'msg_b1',
  });
  assert.deepEqual(JSON.parse(localStorage.getItem(STORAGE_KEY)), {
    [BOT_A.id]: 'msg_a1',
    [BOT_B.id]: 'msg_b1',
  });

  // Jump when DOM node is detached shows graceful toast without throwing
  store.setState(prev => ({
    ...prev,
    chatMessagesByBot: {
      [BOT_A.id]: [{ id: 'msg_a1', role: 'assistant', text: 'Present in store', createdAt: '2026-12-20T10:00:00Z' }],
    },
  }));
  const tree = renderBotCanvas(harness, { bot: BOT_A, store, t });
  const streamEl = renderWithComponents(tree, n => n.type === 'div' && hasClass(n, 'dots-chat-stream'))[0];
  streamEl.props.ref.current = { scrollTop: 0, scrollHeight: 200, querySelectorAll: () => [] };
  const jumpBtn = renderWithComponents(tree, n => n.type === 'button' && hasClass(n, 'dots-pinned-jump'))[0];
  jumpBtn.props.onClick();
  assert.equal(store.getSnapshot().toast?.message, t('pin.unavailable'));

  // Archiving BOT_B cleans ONLY BOT_B pin
  await store.archiveBot(BOT_B.id, 'archive');
  assert.deepEqual(toPlain(store.getSnapshot().pinnedMessageIdByBot), { [BOT_A.id]: 'msg_a1' });
  assert.deepEqual(JSON.parse(localStorage.getItem(STORAGE_KEY)), { [BOT_A.id]: 'msg_a1' });

  // Reset to onboarding clears all remaining pins
  await store.resetToOnboarding();
  assert.deepEqual(toPlain(store.getSnapshot().pinnedMessageIdByBot), {});
  assert.equal(localStorage.getItem(STORAGE_KEY), null);
});

test('7. CSS defines pinned strip, pin button, focus-visible, touch fallback, and reduced-motion rules', () => {
  const cssSrc = fs.readFileSync(join(rootDir, 'client', 'src', '03-styles.js'), 'utf8');
  assert.ok(cssSrc.includes('.dots-pinned-strip'));
  assert.ok(cssSrc.includes('.dots-pinned-jump:focus-visible'));
  assert.ok(cssSrc.includes('.dots-pinned-clear:focus-visible'));
  assert.ok(cssSrc.includes('.dots-msg-pin-btn'));
  assert.ok(cssSrc.includes('.dots-msg-pin-btn.is-pinned'));
  assert.ok(cssSrc.includes('.dots-msg-pin-btn:focus-visible'));
  assert.ok(/prefers-reduced-motion[\s\S]*\.dots-pinned-jump/.test(cssSrc));
  assert.ok(/@media\s*\(hover:\s*none\)[\s\S]*\.dots-msg-pin-btn/.test(cssSrc));
});

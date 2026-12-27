import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const clientPath = join(rootDir, 'client.js');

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

// ---------------------------------------------------------------------------
// Test Harness: VM loader, stateful React hooks, lightweight DOM mocks
// ---------------------------------------------------------------------------

const toPlain = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createJsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  };
}

function makeSimpleTranslator(locales, lang = 'en') {
  const dict = locales?.[lang] ?? locales?.en ?? {};
  return (key, vars) => {
    const raw = dict[key] ?? locales?.en?.[key] ?? key;
    if (!vars) return raw;
    return String(raw).replace(/\{(\w+)\}/g, (_m, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
  };
}

function parseSimpleSelector(selector) {
  const raw = String(selector ?? '').trim();
  const attrs = [];
  let rest = raw.replace(/\[([^\]=]+)(?:="((?:\\.|[^"\\])*)")?\]/g, (_m, name, val) => {
    attrs.push({ name: name.trim(), val: val === undefined ? undefined : val.replace(/\\(.)/g, '$1') });
    return '';
  });
  const classes = [];
  rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_m, cls) => {
    classes.push(cls);
    return '';
  });
  let id = null;
  rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_m, idVal) => {
    id = idVal;
    return '';
  });
  const tag = rest.trim().toUpperCase() || null;
  return { tag, id, classes, attrs };
}

function matchesSelectorList(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const parts = String(selector ?? '').split(',').map(s => s.trim()).filter(Boolean);
  return parts.some((part) => {
    const { tag, id, classes, attrs } = parseSimpleSelector(part);
    if (tag && el.tagName !== tag) return false;
    if (id && el.getAttribute('id') !== id) return false;
    if (classes.length > 0) {
      const elClasses = String(el.className ?? '').split(/\s+/).filter(Boolean);
      if (!classes.every(c => elClasses.includes(c))) return false;
    }
    for (const a of attrs) {
      if (a.val === undefined) {
        if (!el.hasAttribute(a.name)) return false;
      } else if (el.getAttribute(a.name) !== a.val) {
        return false;
      }
    }
    return true;
  });
}

function createMockTextNode(text, parent = null) {
  const node = {
    nodeType: 3,
    textContent: String(text ?? ''),
    nodeValue: String(text ?? ''),
    parentNode: parent,
    parentElement: parent,
    getAttribute: () => null,
    hasAttribute: () => false,
    closest(selector) {
      return parent ? parent.closest(selector) : null;
    },
    contains(other) {
      return other === node;
    },
  };
  if (parent) parent.children.push(node);
  return node;
}

function createMockElement({
  tagName = 'div',
  className = '',
  attrs = {},
  textContent = '',
  parent = null,
  rect = { left: 100, top: 200, right: 240, bottom: 220, width: 140, height: 20, x: 100, y: 200 },
  scrollIntoViewCalls = [],
} = {}) {
  const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
  const classSet = new Set(String(className ?? '').split(/\s+/).filter(Boolean));
  const children = [];
  const el = {
    nodeType: 1,
    tagName: String(tagName).toUpperCase(),
    parentNode: parent,
    parentElement: parent,
    children,
    style: {},
    scrollTop: 0,
    scrollHeight: 600,
    _textContent: String(textContent ?? ''),
    get className() {
      return [...classSet].join(' ');
    },
    set className(val) {
      classSet.clear();
      for (const c of String(val ?? '').split(/\s+/).filter(Boolean)) classSet.add(c);
    },
    classList: {
      add: (...cs) => cs.forEach(c => classSet.add(c)),
      remove: (...cs) => cs.forEach(c => classSet.delete(c)),
      contains: c => classSet.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classSet.has(c)) { classSet.delete(c); return false; }
          classSet.add(c);
          return true;
        }
        if (force) classSet.add(c);
        else classSet.delete(c);
        return Boolean(force);
      },
    },
    get textContent() {
      if (children.length === 0) return el._textContent;
      return children.map(c => c.textContent ?? '').join('');
    },
    set textContent(v) {
      el._textContent = String(v ?? '');
    },
    getAttribute(name) {
      if (name === 'class') return el.className;
      return attrMap.has(name) ? attrMap.get(name) : null;
    },
    setAttribute(name, val) {
      if (name === 'class') { el.className = val; return; }
      attrMap.set(name, String(val));
    },
    hasAttribute(name) {
      return name === 'class' ? Boolean(el.className) : attrMap.has(name);
    },
    appendChild(child) {
      child.parentNode = el;
      child.parentElement = el;
      children.push(child);
      return child;
    },
    matches(selector) {
      return matchesSelectorList(el, selector);
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode ?? cur.parentElement ?? null;
      }
      return false;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children ?? []) {
          if (child.nodeType === 1) {
            if (matchesSelectorList(child, selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(el);
      return out;
    },
    querySelector(selector) {
      // Simulate real CSS selector syntax rejection if an unescaped quote breaks attribute selector
      const rawAttr = String(selector ?? '');
      const unescapedQuoteBreak = /\[[^=\]]+="(?:\\.|[^"\\])*"[^\]\s,]/.test(rawAttr);
      if (unescapedQuoteBreak) {
        throw new SyntaxError(`Invalid CSS selector: ${selector}`);
      }
      return el.querySelectorAll(selector)[0] ?? null;
    },
    getBoundingClientRect() {
      return { ...rect };
    },
    scrollIntoView(opts) {
      scrollIntoViewCalls.push({ el, messageId: el.getAttribute('data-message-id'), opts });
    },
    focus() {
      el._focused = true;
    },
  };
  if (parent) parent.children.push(el);
  return el;
}

function createMockSelection({
  text = '',
  startContainer,
  endContainer = startContainer,
  commonAncestorContainer = null,
  collapsed = false,
  rect = { left: 120, top: 240, right: 260, bottom: 258, width: 140, height: 18, x: 120, y: 240 },
  rangeCount = 1,
}) {
  const cac = commonAncestorContainer
    ?? (startContainer === endContainer ? startContainer : startContainer?.parentNode ?? null);
  const range = {
    startContainer,
    endContainer,
    commonAncestorContainer: cac,
    collapsed,
    toString: () => text,
    getBoundingClientRect: () => ({ ...rect }),
  };
  return {
    rangeCount,
    isCollapsed: collapsed,
    anchorNode: startContainer,
    focusNode: endContainer,
    toString: () => text,
    getRangeAt(i) {
      if (i !== 0 || rangeCount < 1) throw new RangeError('IndexSizeError');
      return range;
    },
    removeAllRanges() {},
  };
}

function loadClientPluginWithHooks() {
  let loaded = null;
  let hookState = { slots: [], refs: [], effects: [], idx: 0 };
  let selectionGetter = () => null;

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
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => {
      const i = hookState.idx++;
      if (!(i in hookState.refs)) {
        hookState.refs[i] = { current: init };
      }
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
    getSelection: () => selectionGetter(),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const sandbox = {
    window: {
      __ModuleLoader__: { load(spec) { loaded = spec; } },
      innerWidth: 1280,
      innerHeight: 800,
      getSelection: () => selectionGetter(),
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

  const code = fs.readFileSync(clientPath, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  assert.ok(loaded, 'window.__ModuleLoader__.load should be invoked');
  const plugin = loaded.factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected require: ${id}`);
  });

  return {
    plugin,
    resetHooks,
    beginRender,
    flushEffects,
    setSelectionGetter: (fn) => { selectionGetter = fn; },
    getHookRefs: () => hookState.refs,
  };
}

function collectNodes(node, pred, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const c of node) collectNodes(c, pred, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  if (Array.isArray(node.children)) collectNodes(node.children, pred, out);
  if (node.props?.children) collectNodes(node.props.children, pred, out);
  return out;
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
  const cn = String(node?.props?.className ?? '');
  return cn.split(/\s+/).includes(cls);
}

function createBootstrappedStore(plugin, {
  fetchImpl = async () => createJsonResponse({ ok: true }),
  lang = 'en',
  bots = [BOT_A, BOT_B],
  selectedBotId = BOT_A.id,
  streamConnected = true,
} = {}) {
  const t = makeSimpleTranslator(plugin.LOCALES, lang);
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
  store.setState(prev => ({ ...prev, selectedBotId, streamConnected }));
  return { store, t };
}

function hasLoneSurrogate(str) {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(String(str));
}

function findRefWith(node, refPropMatch) {
  const hits = collectNodes(node, n => refPropMatch(n));
  return hits[0]?.props?.ref ?? null;
}

function findReplyButtonInMessage(msgRowNode, t) {
  const replyLabel = String(t('reply.action') ?? 'Reply').toLowerCase();
  return renderWithComponents(msgRowNode, (n) => {
    if (n.type !== 'button') return false;
    const aria = String(n.props?.['aria-label'] ?? '').toLowerCase();
    const title = String(n.props?.title ?? '').toLowerCase();
    return hasClass(n, 'dots-msg-reply-btn')
      || aria === replyLabel
      || title === replyLabel
      || aria.includes('reply')
      || title.includes('reply');
  })[0] ?? null;
}

// ---------------------------------------------------------------------------
// 1. UTF-16 Quote Slicing & Exact Contiguous Substring Extraction
// ---------------------------------------------------------------------------

test('1a. REPLY_QUOTE_MAX_UNITS and sliceUtf16Safe preserve UTF-16 integrity', () => {
  const { plugin } = loadClientPluginWithHooks();
  assert.equal(plugin.REPLY_QUOTE_MAX_UNITS, 500);
  assert.equal(plugin.sliceUtf16Safe('hello world', 500), 'hello world');

  // Surrogate pair straddling boundary 499 / 500
  const straddling = `${'a'.repeat(499)}😀z`;
  const sliced = plugin.sliceUtf16Safe(straddling, 500);
  assert.equal(sliced.length, 499);
  assert.equal(hasLoneSurrogate(sliced), false);
  assert.equal(straddling.startsWith(sliced), true);

  // Surrogate pair fitting completely at 498..499
  const exactFit = `${'b'.repeat(498)}😀tail`;
  const slicedFit = plugin.sliceUtf16Safe(exactFit, 500);
  assert.equal(slicedFit.length, 500);
  assert.equal(slicedFit.endsWith('😀'), true);
  assert.equal(hasLoneSurrogate(slicedFit), false);

  // Dense emojis
  const emojis = '🚀'.repeat(300);
  const slicedEmojis = plugin.sliceUtf16Safe(emojis, 500);
  assert.equal(slicedEmojis.length, 500);
  assert.equal(hasLoneSurrogate(slicedEmojis), false);
  assert.equal(emojis.startsWith(slicedEmojis), true);
});

test('1b. buildFullMessageReplyQuote preserves <=500 and truncates >500 safely', () => {
  const { plugin } = loadClientPluginWithHooks();
  assert.equal(plugin.buildFullMessageReplyQuote('Short message'), 'Short message');

  const exact500 = 'x'.repeat(500);
  assert.equal(plugin.buildFullMessageReplyQuote(exact500), exact500);

  const over600 = `${'k'.repeat(500)}${'m'.repeat(100)}`;
  const q600 = plugin.buildFullMessageReplyQuote(over600);
  assert.equal(q600.length, 500);
  assert.equal(over600.startsWith(q600), true);

  const surrogateStraddle = `${'a'.repeat(499)}😀z`;
  const qSur = plugin.buildFullMessageReplyQuote(surrogateStraddle);
  assert.equal(qSur.length, 499);
  assert.equal(hasLoneSurrogate(qSur), false);
  assert.equal(surrogateStraddle.startsWith(qSur), true);

  assert.ok(!plugin.buildFullMessageReplyQuote('   \n\t  '));
});

test('1c. extractExactSelectionReplyQuote extracts exact contiguous substrings including markdown & surrogate cap', () => {
  const { plugin } = loadClientPluginWithHooks();

  // Plain exact substring
  const plainOrig = 'The quick brown fox jumps over the lazy dog.';
  const plainQuote = plugin.extractExactSelectionReplyQuote(plainOrig, 'brown fox');
  assert.equal(plainQuote, 'brown fox');
  assert.equal(plainOrig.includes(plainQuote), true);

  // Oversized selection capped to <=500 UTF-16 units with surrogate boundary
  const bigOrig = `Intro: ${'a'.repeat(499)}😀${'z'.repeat(60)}`;
  const bigSelected = bigOrig.slice(7); // > 550 units
  const bigQuote = plugin.extractExactSelectionReplyQuote(bigOrig, bigSelected);
  assert.ok(bigQuote && bigQuote.length <= 500);
  assert.equal(hasLoneSurrogate(bigQuote), false);
  assert.equal(bigOrig.includes(bigQuote), true);

  // Markdown bold selection
  const mdOrig = 'Hello **bold** text today';
  const mdQuote = plugin.extractExactSelectionReplyQuote(mdOrig, 'bold text');
  assert.ok(mdQuote, 'markdown bold selection should resolve');
  assert.equal(mdOrig.includes(mdQuote), true, 'must be an exact contiguous substring of original');
  assert.ok(mdQuote.includes('bold') && mdQuote.includes('text'));
  assert.ok(mdQuote.length <= 500);

  // Multi-paragraph markdown selection
  const paraOrig = 'First\n\nSecond';
  const paraQuote = plugin.extractExactSelectionReplyQuote(paraOrig, 'First\nSecond');
  assert.ok(paraQuote, 'multi-paragraph selection should resolve');
  assert.equal(paraOrig.includes(paraQuote), true);
  assert.equal(paraQuote, 'First\n\nSecond');

  // Whitespace-only or empty selection -> null
  assert.equal(plugin.extractExactSelectionReplyQuote(plainOrig, ''), null);
  assert.equal(plugin.extractExactSelectionReplyQuote(plainOrig, '   \n\t  '), null);
});

test('1d. normalizeReplyToPayload emits strictly { messageId, quote } or null', () => {
  const { plugin } = loadClientPluginWithHooks();
  const normalized = plugin.normalizeReplyToPayload({
    messageId: 'msg_123',
    quote: 'hello',
    role: 'assistant',
    extraField: true,
  });
  assert.deepEqual(toPlain(Object.keys(normalized).sort()), ['messageId', 'quote']);
  assert.deepEqual(toPlain(normalized), { messageId: 'msg_123', quote: 'hello' });

  // Truncates quote > 500 safely without broken surrogate
  const over = `${'a'.repeat(499)}😀tail`;
  const capped = plugin.normalizeReplyToPayload({ messageId: 'msg_over', quote: over });
  assert.deepEqual(toPlain(Object.keys(capped).sort()), ['messageId', 'quote']);
  assert.equal(capped.quote.length, 499);
  assert.equal(hasLoneSurrogate(capped.quote), false);

  // Invalid inputs return null
  assert.equal(plugin.normalizeReplyToPayload(null), null);
  assert.equal(plugin.normalizeReplyToPayload({ messageId: '', quote: 'hi' }), null);
  assert.equal(plugin.normalizeReplyToPayload({ messageId: 'm1', quote: '   ' }), null);
  assert.equal(plugin.normalizeReplyToPayload({ messageId: 'm1' }), null);
});

test('1e. normalizeStoredReplyTo reads msg.metadata.replyTo into { messageId, quote, role }', () => {
  const { plugin } = loadClientPluginWithHooks();
  const stored = plugin.normalizeStoredReplyTo({
    id: 'msg_u1',
    metadata: {
      replyTo: { messageId: 'msg_a1', quote: 'quoted line', role: 'assistant' },
    },
  });
  assert.ok(stored);
  assert.equal(stored.messageId, 'msg_a1');
  assert.equal(stored.quote, 'quoted line');
  assert.equal(stored.role, 'assistant');

  assert.equal(plugin.normalizeStoredReplyTo({ id: 'msg_no_meta' }), null);
  assert.equal(plugin.normalizeStoredReplyTo({ id: 'msg_bad', metadata: { replyTo: { messageId: '', quote: 'x' } } }), null);
});

// ---------------------------------------------------------------------------
// 2. Selection Popover Resolution & No Reactions on Chat Messages
// ---------------------------------------------------------------------------

test('2a. resolveMessageSelection validates eligible message text bodies and rejects invalid selections', () => {
  const { plugin } = loadClientPluginWithHooks();

  const streamEl = createMockElement({ tagName: 'div', className: 'dots-chat-stream' });

  const msg1El = createMockElement({
    tagName: 'div',
    className: 'dots-msg-row is-left',
    attrs: { 'data-message-id': 'msg_a1', 'data-message-role': 'assistant', 'data-reply-eligible': 'true' },
    parent: streamEl,
  });
  const quoteEl = createMockElement({ tagName: 'button', className: 'dots-msg-reply-quote', parent: msg1El });
  const quoteText = createMockTextNode('old quote', quoteEl);
  const replyBtn = createMockElement({ tagName: 'button', className: 'dots-msg-reply-btn', parent: msg1El });
  const replyBtnText = createMockTextNode('Reply', replyBtn);
  const body1El = createMockElement({
    tagName: 'div',
    className: 'dots-msg-body',
    attrs: { 'data-reply-text-body': 'true' },
    parent: msg1El,
  });
  const body1Text = createMockTextNode('Alpha beta gamma delta', body1El);

  const msg2El = createMockElement({
    tagName: 'div',
    className: 'dots-msg-row is-right',
    attrs: { 'data-message-id': 'msg_u2', 'data-message-role': 'user', 'data-reply-eligible': 'true' },
    parent: streamEl,
  });
  const body2El = createMockElement({
    tagName: 'div',
    className: 'dots-msg-body',
    attrs: { 'data-reply-text-body': 'true' },
    parent: msg2El,
  });
  const body2Text = createMockTextNode('Second message body', body2El);

  const msgOptEl = createMockElement({
    tagName: 'div',
    className: 'dots-msg-row is-right',
    attrs: {
      'data-message-id': 'msg_opt',
      'data-message-role': 'user',
      'data-reply-eligible': 'false',
      'data-optimistic': 'true',
    },
    parent: streamEl,
  });
  const bodyOptEl = createMockElement({
    tagName: 'div',
    className: 'dots-msg-body',
    attrs: { 'data-reply-text-body': 'true' },
    parent: msgOptEl,
  });
  const bodyOptText = createMockTextNode('Still sending', bodyOptEl);

  const outsideEl = createMockElement({ tagName: 'div', className: 'outside-area' });
  const outsideText = createMockTextNode('Outside text', outsideEl);

  const messagesById = {
    msg_a1: { id: 'msg_a1', role: 'assistant', text: 'Alpha beta gamma delta' },
    msg_u2: { id: 'msg_u2', role: 'user', text: 'Second message body' },
    msg_opt: { id: 'msg_opt', role: 'user', text: 'Still sending', optimistic: true },
  };

  // Valid selection strictly inside [data-reply-text-body="true"]
  const validSel = createMockSelection({
    text: 'beta gamma',
    startContainer: body1Text,
    endContainer: body1Text,
    commonAncestorContainer: body1El,
    rect: { left: 110, top: 220, right: 200, bottom: 238, width: 90, height: 18, x: 110, y: 220 },
  });
  const resolved = plugin.resolveMessageSelection(validSel, streamEl, messagesById);
  assert.ok(resolved, 'valid selection must resolve');
  assert.equal(resolved.messageId, 'msg_a1');
  assert.equal(resolved.role, 'assistant');
  assert.equal(resolved.quote, 'beta gamma');
  assert.equal(messagesById.msg_a1.text.includes(resolved.quote), true);
  assert.ok(resolved.rect && typeof resolved.rect.top === 'number' && typeof resolved.rect.left === 'number');

  // Collapsed selection -> null
  assert.equal(
    plugin.resolveMessageSelection(
      createMockSelection({ text: '', startContainer: body1Text, collapsed: true }),
      streamEl,
      messagesById,
    ),
    null,
  );

  // Whitespace-only selection -> null
  assert.equal(
    plugin.resolveMessageSelection(
      createMockSelection({ text: '   \n ', startContainer: body1Text }),
      streamEl,
      messagesById,
    ),
    null,
  );

  // Cross-message selection -> null
  assert.equal(
    plugin.resolveMessageSelection(
      createMockSelection({
        text: 'delta Second',
        startContainer: body1Text,
        endContainer: body2Text,
        commonAncestorContainer: streamEl,
      }),
      streamEl,
      messagesById,
    ),
    null,
  );

  // Selection inside .dots-msg-reply-quote -> null
  assert.equal(
    plugin.resolveMessageSelection(
      createMockSelection({ text: 'old quote', startContainer: quoteText, commonAncestorContainer: quoteEl }),
      streamEl,
      messagesById,
    ),
    null,
  );

  // Selection inside <button> -> null
  assert.equal(
    plugin.resolveMessageSelection(
      createMockSelection({ text: 'Reply', startContainer: replyBtnText, commonAncestorContainer: replyBtn }),
      streamEl,
      messagesById,
    ),
    null,
  );

  // Selection outside chat stream -> null
  assert.equal(
    plugin.resolveMessageSelection(
      createMockSelection({ text: 'Outside text', startContainer: outsideText, commonAncestorContainer: outsideEl }),
      streamEl,
      messagesById,
    ),
    null,
  );

  // Selection inside optimistic message -> null
  assert.equal(
    plugin.resolveMessageSelection(
      createMockSelection({ text: 'Still sending', startContainer: bodyOptText, commonAncestorContainer: bodyOptEl }),
      streamEl,
      messagesById,
    ),
    null,
  );
});

test('2b. BotChatCanvas renders Reply button only on eligible messages and keeps reactions off chat bubbles', () => {
  const harness = loadClientPluginWithHooks();
  const { plugin } = harness;
  const { store, t } = createBootstrappedStore(plugin);

  const longAssistantText = `${'A'.repeat(499)}😀tail-beyond-limit`;
  store.setState(prev => ({
    ...prev,
    chatMessagesByBot: {
      [BOT_A.id]: [
        { id: 'msg_u1', role: 'user', botId: BOT_A.id, text: 'User question', createdAt: '2026-12-20T10:00:00.000Z' },
        { id: 'msg_a1', role: 'assistant', botId: BOT_A.id, text: longAssistantText, createdAt: '2026-12-20T10:00:05.000Z' },
        { id: 'msg_opt1', role: 'user', botId: BOT_A.id, text: 'Pending message', optimistic: true, createdAt: '2026-12-20T10:00:10.000Z' },
      ],
    },
    deliveries: [
      { id: 'env_1', botId: BOT_A.id, level: 'I2', bodyMarkdown: 'Proactive digest', createdAt: '2026-12-20T10:01:00.000Z' },
    ],
  }));

  harness.beginRender();
  const tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });

  const msgRows = collectNodes(tree, n => hasClass(n, 'dots-msg-row'));
  const byId = new Map();
  for (const row of msgRows) {
    const mid = row.props?.['data-message-id'] ?? collectNodes(row, x => Boolean(x.props?.['data-message-id']))[0]?.props?.['data-message-id'];
    if (mid) byId.set(mid, row);
  }

  const userRow = byId.get('msg_u1');
  const assistantRow = byId.get('msg_a1');
  const optRow = byId.get('msg_opt1');
  assert.ok(userRow, 'persisted user message should carry data-message-id');
  assert.ok(assistantRow, 'persisted assistant message should carry data-message-id');
  assert.ok(optRow, 'optimistic message row should render');

  const userReplyBtn = findReplyButtonInMessage(userRow, t);
  const assistantReplyBtn = findReplyButtonInMessage(assistantRow, t);
  const optReplyBtn = findReplyButtonInMessage(optRow, t);
  assert.ok(userReplyBtn, 'eligible user message must render Reply button');
  assert.ok(assistantReplyBtn, 'eligible assistant message must render Reply button');
  assert.equal(optReplyBtn, null, 'optimistic message must NOT render Reply button');

  // Clicking assistant Reply sets replyTargetByBot[botId] with UTF-16 safe <=500 quote
  assistantReplyBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  const target = store.state.replyTargetByBot?.[BOT_A.id];
  assert.ok(target);
  assert.equal(target.messageId, 'msg_a1');
  assert.equal(target.role, 'assistant');
  assert.equal(target.quote.length, 499);
  assert.equal(hasLoneSurrogate(target.quote), false);
  assert.equal(longAssistantText.startsWith(target.quote), true);

  // Regular chat bubbles must NOT have reaction bars; proactive delivery MUST keep DeliveryReactionBar
  const regularBubbles = collectNodes(tree, n => hasClass(n, 'dots-msg-bubble') && !hasClass(n, 'is-proactive'));
  assert.equal(regularBubbles.length, 3);
  for (const bubble of regularBubbles) {
    const reactions = renderWithComponents(bubble, n => hasClass(n, 'dots-reaction-bar'));
    assert.equal(reactions.length, 0, 'regular chat message bubble must NOT have a reaction bar');
  }
  const proactiveBubbles = collectNodes(tree, n => hasClass(n, 'dots-msg-bubble') && hasClass(n, 'is-proactive'));
  assert.equal(proactiveBubbles.length, 1);
  const deliveryReactions = renderWithComponents(proactiveBubbles[0], n => hasClass(n, 'dots-reaction-bar'));
  assert.equal(deliveryReactions.length, 1, 'proactive delivery must keep DeliveryReactionBar');
});

test('BotChatCanvas opens Auto before routes load and pins a model from the updated snapshot', async () => {
  const { plugin, beginRender } = loadClientPluginWithHooks();
  const { store, t } = createBootstrappedStore(plugin);
  const calls = [];
  store.switchRouting = async body => { calls.push(body); };
  const render = () => {
    beginRender();
    return plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  };

  // The fake hook table belongs to a single component. Only evaluate the
  // switcher subtree here, so sibling state can't move into another component
  // when the menu opens or closes. The React smoke test mounts the full chat.
  const switcher = () => {
    const [anchor] = collectNodes(render(), node => hasClass(node, 'dots-popover-anchor')
      && node.children.some(child => hasClass(child, 'dots-model-chip')));
    assert.ok(anchor);
    return anchor;
  };
  const [chip] = collectNodes(render(), n => hasClass(n, 'dots-model-chip'));
  assert.ok(flattenText(chip).includes('Auto'));
  chip.props.onClick();
  assert.equal(renderWithComponents(switcher(), n => n.props.role === 'dialog').length, 1);
  assert.equal(calls.length, 0);

  const route = { provider: 'test', model: 'alpha', label: 'Alpha', billing: 'SUB' };
  store.setState(prev => ({ ...prev, routing: { ...prev.routing, routes: [route] } }));
  const [option] = renderWithComponents(switcher(), n => hasClass(n, 'dots-engine-opt'));
  assert.ok(flattenText(option).includes(route.label));
  option.props.onClick();
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].botId, BOT_A.id);
  assert.equal(calls[0].action, 'pin');
  assert.equal(calls[0].target.provider, route.provider);
  assert.equal(calls[0].target.model, route.model);
  assert.equal(renderWithComponents(switcher(), n => n.props.role === 'dialog').length, 0);
});

// ---------------------------------------------------------------------------
// 3. Composer Reply Preview, Escape, POST replyTo, Optimistic/Persisted Quotes, Jump
// ---------------------------------------------------------------------------

test('3a. ComposerReplyPreview renders, cancel clears target, Escape clears reply without wiping draft', () => {
  const harness = loadClientPluginWithHooks();
  const { plugin } = harness;
  const { store, t } = createBootstrappedStore(plugin);

  store.setReplyTarget(BOT_A.id, { messageId: 'msg_a1', role: 'assistant', quote: 'Quoted snippet' });

  // Render and type draft text
  harness.beginRender();
  let tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  const textarea = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
  assert.ok(textarea);
  textarea.props.onChange({ target: { value: 'Keep this draft' } });

  harness.beginRender();
  tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });

  const previewNodes = renderWithComponents(tree, n => hasClass(n, 'dots-reply-preview'));
  assert.equal(previewNodes.length, 1, 'ComposerReplyPreview must render when replyTargetByBot[botId] is set');
  assert.ok(flattenText(previewNodes[0]).join(' ').includes('Quoted snippet'));

  // Escape in composer clears replyTargetByBot without clearing promptText
  const textarea2 = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
  assert.equal(textarea2.props.value, 'Keep this draft');
  let prevented = false;
  textarea2.props.onKeyDown({
    key: 'Escape',
    preventDefault() { prevented = true; },
    stopPropagation() {},
  });
  assert.equal(prevented, true);
  assert.equal(store.state.replyTargetByBot?.[BOT_A.id] ?? null, null);

  harness.beginRender();
  tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  const textarea3 = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
  assert.equal(textarea3.props.value, 'Keep this draft', 'Escape must NOT clear typed draft text');

  // Re-set reply target and clear via cancel button
  store.setReplyTarget(BOT_A.id, { messageId: 'msg_a2', role: 'assistant', quote: 'Second quote' });
  harness.beginRender();
  tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  const preview2 = renderWithComponents(tree, n => n.type === plugin.ComposerReplyPreview)[0];
  assert.ok(preview2);
  const previewTree = plugin.ComposerReplyPreview(preview2.props);
  const cancelBtn = collectNodes(previewTree, n => n.type === 'button')[0];
  assert.ok(cancelBtn, 'ComposerReplyPreview must have a cancel button');
  cancelBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  assert.equal(store.state.replyTargetByBot?.[BOT_A.id] ?? null, null);
});

test('3b. triggerBot includes exact { messageId, quote } replyTo when set and omits when absent', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const requests = [];
  const fetchImpl = async (url, opts) => {
    const body = opts?.body ? JSON.parse(opts.body) : null;
    requests.push({ url, method: opts?.method ?? 'GET', body });
    return createJsonResponse({ ok: true, accepted: true, runId: `run_${requests.length}` }, { status: 202 });
  };
  const { store } = createBootstrappedStore(plugin, { fetchImpl });

  // Send WITH replyTo
  await store.triggerBot(BOT_A.id, {
    promptOverride: 'Following up',
    replyTo: { messageId: 'msg_orig', quote: 'Original excerpt', role: 'assistant', extra: 'drop-me' },
  });
  const req1 = requests[0];
  assert.equal(req1.url, '/api/proactive-bots/bots');
  assert.deepEqual(toPlain(Object.keys(req1.body.replyTo).sort()), ['messageId', 'quote']);
  assert.deepEqual(toPlain(req1.body.replyTo), { messageId: 'msg_orig', quote: 'Original excerpt' });

  const optMsg = store.state.chatMessagesByBot[BOT_A.id][0];
  assert.equal(optMsg.optimistic, true);
  assert.deepEqual(toPlain(optMsg.metadata?.replyTo), {
    messageId: 'msg_orig',
    quote: 'Original excerpt',
    role: 'assistant',
  });

  // Send WITHOUT replyTo
  await store.triggerBot(BOT_A.id, { promptOverride: 'Plain message' });
  const req2 = requests[1];
  assert.equal(req2.body.replyTo, undefined);
  assert.equal('replyTo' in req2.body, false);
});

test('3c. MessageReplyQuote renders on optimistic & persisted messages, jumps safely with special IDs, and toasts when missing', () => {
  const harness = loadClientPluginWithHooks();
  const { plugin } = harness;
  const { store, t } = createBootstrappedStore(plugin);

  const specialId = 'msg:1[a]"';
  store.setState(prev => ({
    ...prev,
    chatMessagesByBot: {
      [BOT_A.id]: [
        { id: specialId, role: 'assistant', botId: BOT_A.id, text: 'Target with special id', createdAt: '2026-12-20T10:00:00.000Z' },
        {
          id: 'msg_p2',
          role: 'user',
          botId: BOT_A.id,
          text: 'Persisted reply',
          metadata: { replyTo: { messageId: specialId, quote: 'Target with special id', role: 'assistant' } },
          createdAt: '2026-12-20T10:00:02.000Z',
        },
        {
          id: 'msg_opt_r',
          role: 'user',
          botId: BOT_A.id,
          text: 'Optimistic reply',
          optimistic: true,
          metadata: { replyTo: { messageId: 'msg_missing_999', quote: 'Old deleted message', role: 'assistant' } },
          createdAt: '2026-12-20T10:00:03.000Z',
        },
      ],
    },
  }));

  harness.beginRender();
  const tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });

  // Attach mock DOM stream with target element having special CSS/regex chars
  const scrollCalls = [];
  const streamEl = createMockElement({ tagName: 'div', className: 'dots-chat-stream' });
  const targetEl = createMockElement({
    tagName: 'div',
    className: 'dots-msg-row',
    attrs: { 'data-message-id': specialId },
    parent: streamEl,
    scrollIntoViewCalls: scrollCalls,
  });
  const scrollRef = findRefWith(tree, n => hasClass(n, 'dots-chat-stream'));
  assert.ok(scrollRef, 'scroll container ref must exist');
  scrollRef.current = streamEl;

  // Both persisted and optimistic replies render .dots-msg-reply-quote
  const quoteButtons = renderWithComponents(tree, n => hasClass(n, 'dots-msg-reply-quote') && n.type === 'button');
  assert.equal(quoteButtons.length, 2, 'both persisted and optimistic messages must render .dots-msg-reply-quote');

  // Click jump to specialId -> calls scrollIntoView without SyntaxError and sets highlight state
  quoteButtons[0].props.onClick({ stopPropagation() {}, preventDefault() {} });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].messageId, specialId);

  harness.beginRender();
  const treeAfter = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  const targetRowAfter = collectNodes(
    treeAfter,
    n => hasClass(n, 'dots-msg-row') && n.props?.['data-message-id'] === specialId,
  )[0];
  assert.ok(targetRowAfter, 'target message row must exist in re-rendered tree');
  assert.equal(hasClass(targetRowAfter, 'is-jump-highlight'), true,
    `expected is-jump-highlight class on target row, got "${targetRowAfter.props?.className ?? ''}"`);

  // Click jump to missing target -> no throw, triggers unavailable toast
  assert.doesNotThrow(() => {
    quoteButtons[1].props.onClick({ stopPropagation() {}, preventDefault() {} });
  });
  assert.ok(store.state.toast, 'missing jump target must show toast');
  assert.equal(store.state.toast.message, plugin.LOCALES.en['reply.originalUnavailable']);
});

// ---------------------------------------------------------------------------
// 4. Optimistic & Typing Deduplication (No Duplicates, No Over-Deletion)
// ---------------------------------------------------------------------------

test('DeepDive excerpt stays out of optimistic state in both HTTP and stream orderings', async () => {
  for (const streamFirst of [true, false]) {
    const { plugin } = loadClientPluginWithHooks();
    const deferred = createDeferred();
    let seen;
    const { store } = createBootstrappedStore(plugin, { fetchImpl: (_url, init) => {
      seen = JSON.parse(init.body);
      return deferred.promise;
    } });
    const text = 'Synthetic one-use window detail';
    const send = store.triggerBot(BOT_A.id, { contextSource: 'deepdive', shareId: 'once', promptOverride: text });
    assert.equal(seen.async, true);
    assert.equal(seen.promptOverride, text);
    assert.equal(seen.shareId, 'once');
    assert.equal(JSON.stringify(store.getSnapshot()).includes(text), false);
    assert.equal(store._pendingOptimisticByBot.get(BOT_A.id)?.size ?? 0, 0);
    const userMessage = { id: 'm-window', role:'user', botId:BOT_A.id, text:'DeepDive · local excerpt',
      metadata:{source:'deepdive',localOnly:true}, createdAt:new Date().toISOString() };
    if (streamFirst) store.applyFrame({ type:'chat.message', payload:userMessage });
    deferred.resolve(createJsonResponse({ok:true,accepted:true,runId:'r-window',userMessage},{status:202}));
    await send;
    if (!streamFirst) store.applyFrame({ type:'chat.message', payload:userMessage });
    assert.deepEqual(Array.from(store.getSnapshot().chatMessagesByBot[BOT_A.id],m => m.text), [userMessage.text]);
    store.dispose();
  }
});

test('4a. Stream chat.message arriving BEFORE HTTP 202 reconciles single optimistic bubble with zero duplicate', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const deferred = createDeferred();
  const { store } = createBootstrappedStore(plugin, { fetchImpl: () => deferred.promise });

  const sendPromise = store.triggerBot(BOT_A.id, { promptOverride: 'hello race' });
  assert.equal(store.state.chatMessagesByBot[BOT_A.id].length, 1);
  assert.equal(store.state.chatMessagesByBot[BOT_A.id][0].optimistic, true);

  const serverUserMsg = {
    id: 'msg_u_srv_1',
    role: 'user',
    botId: BOT_A.id,
    text: 'hello race',
    createdAt: new Date().toISOString(),
  };
  store.applyFrame({ type: 'chat.message', payload: serverUserMsg });

  let list = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'msg_u_srv_1');
  assert.ok(!list[0].optimistic);

  deferred.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_r1', userMessage: serverUserMsg }, { status: 202 }));
  await sendPromise;

  list = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'msg_u_srv_1');
});

test('4b. HTTP 202 resolving with userMessage BEFORE stream chat.message reconciles with zero duplicate', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const serverUserMsg = {
    id: 'msg_u_srv_2',
    role: 'user',
    botId: BOT_A.id,
    text: 'fast 202',
    createdAt: new Date().toISOString(),
  };
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async () => createJsonResponse({ ok: true, accepted: true, runId: 'run_r2', userMessage: serverUserMsg }, { status: 202 }),
  });

  await store.triggerBot(BOT_A.id, { promptOverride: 'fast 202' });
  let list = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'msg_u_srv_2');
  assert.ok(!list[0].optimistic);

  store.applyFrame({ type: 'chat.message', payload: serverUserMsg });
  list = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'msg_u_srv_2');
});

test('4c. Two identical rapid user messages replace strictly one-by-one (no over-deletion)', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const d1 = createDeferred();
  const d2 = createDeferred();
  let callIdx = 0;
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: () => (callIdx++ === 0 ? d1.promise : d2.promise),
  });

  const p1 = store.triggerBot(BOT_A.id, { promptOverride: 'ок' });
  const p2 = store.triggerBot(BOT_A.id, { promptOverride: 'ок' });
  assert.equal(store.state.chatMessagesByBot[BOT_A.id].length, 2);
  assert.equal(store.state.chatMessagesByBot[BOT_A.id].filter(m => m.optimistic).length, 2);

  const srv1 = { id: 'u_srv_1', role: 'user', botId: BOT_A.id, text: 'ок', createdAt: '2026-12-20T10:00:01.000Z' };
  const srv2 = { id: 'u_srv_2', role: 'user', botId: BOT_A.id, text: 'ок', createdAt: '2026-12-20T10:00:02.000Z' };

  // 1st server message arrives -> ONLY 1st optimistic replaced
  store.applyFrame({ type: 'chat.message', payload: srv1 });
  let list = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(list.length, 2, 'must NOT delete both optimistic messages when only 1st persisted arrives');
  assert.equal(list.filter(m => m.optimistic).length, 1);
  assert.equal(list.filter(m => m.id === 'u_srv_1').length, 1);

  // 2nd server message arrives -> 2nd optimistic replaced
  store.applyFrame({ type: 'chat.message', payload: srv2 });
  list = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(list.length, 2);
  assert.equal(list.filter(m => m.optimistic).length, 0);
  assert.deepEqual(toPlain(list.map(m => m.id).sort()), ['u_srv_1', 'u_srv_2']);

  d1.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_ok_1', userMessage: srv1 }, { status: 202 }));
  d2.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_ok_2', userMessage: srv2 }, { status: 202 }));
  await Promise.all([p1, p2]);
  assert.equal(store.state.chatMessagesByBot[BOT_A.id].length, 2);
});

test('4d. Attachment-only message deduplicates cleanly without duplicate bubble', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const att = { id: 'att_1', name: 'shot.png', mediaType: 'image/png', url: '/api/proactive-bots/attachments?id=att_1', botId: BOT_A.id };
  const srvAttMsg = {
    id: 'msg_att_srv',
    role: 'user',
    botId: BOT_A.id,
    text: '',
    attachments: [att],
    createdAt: new Date().toISOString(),
  };
  const d = createDeferred();
  const { store } = createBootstrappedStore(plugin, { fetchImpl: () => d.promise });

  const p = store.triggerBot(BOT_A.id, { promptOverride: '', attachments: [att] });
  assert.equal(store.state.chatMessagesByBot[BOT_A.id].length, 1);

  store.applyFrame({ type: 'chat.message', payload: srvAttMsg });
  assert.equal(store.state.chatMessagesByBot[BOT_A.id].length, 1);
  assert.equal(store.state.chatMessagesByBot[BOT_A.id][0].id, 'msg_att_srv');

  d.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_att', userMessage: srvAttMsg }, { status: 202 }));
  await p;
  assert.equal(store.state.chatMessagesByBot[BOT_A.id].length, 1);
});

test('4e. loadBotDetail preserves in-flight optimistic message until persisted copy arrives', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const triggerDeferred = createDeferred();
  let detailStage = 0;
  const persistedMsg = {
    id: 'msg_srv_detail',
    role: 'user',
    botId: BOT_A.id,
    text: 'in flight msg',
    createdAt: '2026-12-20T10:05:00.000Z',
  };

  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async (url) => {
      if (String(url).includes('?botId=')) {
        detailStage += 1;
        return createJsonResponse({
          ok: true,
          manifest: BOT_A,
          chatMessages: detailStage === 1 ? [] : [persistedMsg],
        });
      }
      return triggerDeferred.promise;
    },
  });

  const sendP = store.triggerBot(BOT_A.id, { promptOverride: 'in flight msg' });
  await store.loadBotDetail(BOT_A.id);
  let list = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(list.length, 1, 'in-flight optimistic message must survive loadBotDetail');
  assert.equal(list[0].optimistic, true);

  await store.loadBotDetail(BOT_A.id);
  list = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(list.length, 1, 'persisted message must replace optimistic without duplicating');
  assert.equal(list[0].id, 'msg_srv_detail');
  assert.ok(!list[0].optimistic);

  triggerDeferred.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_inf', userMessage: persistedMsg }, { status: 202 }));
  await sendP;
  assert.equal(store.state.chatMessagesByBot[BOT_A.id].length, 1);
});

test('4f. Sync fallback does not duplicate assistant message already delivered by stream for same runId', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const triggerDeferred = createDeferred();
  const { store } = createBootstrappedStore(plugin, {
    streamConnected: false,
    fetchImpl: () => triggerDeferred.promise,
  });

  const p = store.triggerBot(BOT_A.id, { promptOverride: 'sync check', dryRun: true });
  // Stream delivers assistant message for run_sync_1 before HTTP returns
  store.applyFrame({
    type: 'chat.message',
    payload: {
      id: 'msg_a_stream',
      role: 'assistant',
      botId: BOT_A.id,
      text: 'Answer from stream',
      metadata: { runId: 'run_sync_1' },
      createdAt: '2026-12-20T10:06:00.000Z',
    },
  });

  triggerDeferred.resolve(createJsonResponse({
    ok: true,
    run: { id: 'run_sync_1', summary: 'Answer from stream' },
    summary: 'Answer from stream',
  }));
  await p;

  const assistantMsgs = store.state.chatMessagesByBot[BOT_A.id].filter(m => m.role === 'assistant');
  assert.equal(assistantMsgs.length, 1, 'sync fallback must NOT duplicate assistant message for same runId');
});

// ---------------------------------------------------------------------------
// 5. HTTP 202 / Event Stream Races & No Stale Running State
// ---------------------------------------------------------------------------

test('5a. Fast stream completion BEFORE deferred HTTP 202 leaves zero stale running state', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const deferred = createDeferred();
  const { store } = createBootstrappedStore(plugin, { fetchImpl: () => deferred.promise });

  const sendP = store.triggerBot(BOT_A.id, { promptOverride: 'fast turn' });
  store.applyFrame({ type: 'bot.activity', payload: { botId: BOT_A.id, phase: 'typing', runId: 'run_fast', label: 'Thinking…' } });
  store.applyFrame({ type: 'chat.message', payload: { id: 'a_fast', role: 'assistant', botId: BOT_A.id, text: 'Done!', metadata: { runId: 'run_fast' }, createdAt: new Date().toISOString() } });
  store.applyFrame({ type: 'bot.activity', payload: { botId: BOT_A.id, phase: 'idle', runId: 'run_fast' } });
  store.applyFrame({ type: 'run.completed', payload: { run: { id: 'run_fast', botId: BOT_A.id, status: 'completed' } } });

  assert.ok(!store.state.runningBotIds[BOT_A.id]);
  assert.equal(store.state.botActivityByBot[BOT_A.id], undefined);

  // NOW HTTP 202 finally resolves for run_fast
  deferred.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_fast' }, { status: 202 }));
  await sendP;

  assert.ok(!store.state.runningBotIds[BOT_A.id], 'late HTTP 202 must NOT resurrect runningBotIds');
  assert.equal(store.state.botActivityByBot[BOT_A.id], undefined, 'late HTTP 202 must NOT resurrect botActivityByBot');
});

test('5b. Late out-of-order typing activity AFTER run.completed is ignored', () => {
  const { plugin } = loadClientPluginWithHooks();
  const { store } = createBootstrappedStore(plugin);

  store.applyFrame({ type: 'run.completed', payload: { run: { id: 'run_fast', botId: BOT_A.id, status: 'completed' } } });
  store.applyFrame({ type: 'bot.activity', payload: { botId: BOT_A.id, phase: 'typing', runId: 'run_fast', label: 'Late typing' } });

  assert.ok(!store.state.runningBotIds[BOT_A.id]);
  assert.equal(store.state.botActivityByBot[BOT_A.id], undefined);
});

test('5c. Early detailed bot.activity is not clobbered by HTTP 202 resolution', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const deferred = createDeferred();
  const { store } = createBootstrappedStore(plugin, { fetchImpl: () => deferred.promise });

  const sendP = store.triggerBot(BOT_A.id, { promptOverride: 'check lms' });
  store.applyFrame({
    type: 'bot.activity',
    payload: {
      botId: BOT_A.id,
      phase: 'typing',
      runId: 'run_slow',
      route: 'zai/glm-5.4',
      label: 'Checking LMS…',
    },
  });

  deferred.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_slow' }, { status: 202 }));
  await sendP;

  const act = store.state.botActivityByBot[BOT_A.id];
  assert.ok(act);
  assert.equal(act.route, 'zai/glm-5.4');
  assert.equal(act.label, 'Checking LMS…');
});

test('5d. kill_switch, abortBotRun, and baseline reconnect clear stale running state and active lanes', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async () => createJsonResponse({ ok: true }),
  });

  const seedRunning = (botId, runId) => {
    store.applyFrame({ type: 'bot.activity', payload: { botId, phase: 'typing', runId, label: 'Working…' } });
    store.applyFrame({
      type: 'lanes.updated',
      payload: {
        botId,
        group: {
          groupId: `grp_${botId}`,
          botId,
          status: 'running',
          lanes: [{ id: `l_${botId}`, label: 'Research', status: 'running' }],
        },
      },
    });
  };

  // pause_bot clears only target bot
  seedRunning(BOT_A.id, 'run_a1');
  seedRunning(BOT_B.id, 'run_b1');
  await store.toggleKillSwitch('pause_bot', BOT_A.id);
  assert.ok(!store.state.runningBotIds[BOT_A.id]);
  assert.equal(store.state.botActivityByBot[BOT_A.id], undefined);
  assert.equal(store.hasActiveLanes(BOT_A.id), false);
  assert.ok(store.state.runningBotIds[BOT_B.id], 'pause_bot must not clear other bots');
  assert.equal(store.hasActiveLanes(BOT_B.id), true);

  // pause_all clears all bots
  seedRunning(BOT_A.id, 'run_a2');
  await store.toggleKillSwitch('pause_all');
  assert.ok(!store.state.runningBotIds[BOT_A.id]);
  assert.ok(!store.state.runningBotIds[BOT_B.id]);
  assert.equal(store.hasActiveLanes(BOT_A.id), false);
  assert.equal(store.hasActiveLanes(BOT_B.id), false);

  // abortBotRun clears target bot
  seedRunning(BOT_A.id, 'run_a3');
  await store.abortBotRun(BOT_A.id);
  assert.ok(!store.state.runningBotIds[BOT_A.id]);
  assert.equal(store.state.botActivityByBot[BOT_A.id], undefined);
  assert.equal(store.hasActiveLanes(BOT_A.id), false);

  // baseline reconnect clears stale running state and active lanes
  seedRunning(BOT_A.id, 'run_a4');
  store.applyFrame({ type: 'baseline', payload: { bots: [BOT_A, BOT_B], globalPaused: false, pausedBots: [] } });
  assert.ok(!store.state.runningBotIds[BOT_A.id]);
  assert.equal(store.state.botActivityByBot[BOT_A.id], undefined);
  assert.equal(store.hasActiveLanes(BOT_A.id), false);
});

// ---------------------------------------------------------------------------
// 6. steered: true Finishes New Run Only
// ---------------------------------------------------------------------------

test('6a. steered:true with active lane group finishes steer run only, keeps group_1 running, deduplicates replyMessage', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const steerReply = {
    id: 'msg_steer_reply',
    role: 'assistant',
    botId: BOT_A.id,
    text: 'Redirected lane 1',
    createdAt: '2026-12-20T11:00:01.000Z',
  };
  const steerUser = {
    id: 'msg_steer_user',
    role: 'user',
    botId: BOT_A.id,
    text: 'focus lane 1',
    createdAt: '2026-12-20T11:00:00.000Z',
  };
  const runningGroup = {
    groupId: 'group_1',
    botId: BOT_A.id,
    status: 'running',
    lanes: [
      { id: 'lane_1', label: 'Lane 1', status: 'steered' },
      { id: 'lane_2', label: 'Lane 2', status: 'running' },
    ],
  };

  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async () => createJsonResponse({
      ok: true,
      accepted: true,
      steered: true,
      kind: 'steer',
      runId: 'run_steer_1',
      botId: BOT_A.id,
      userMessage: steerUser,
      laneResult: { ok: true, group: runningGroup, replyMessage: steerReply },
    }, { status: 202 }),
  });

  store.applyFrame({
    type: 'lanes.updated',
    payload: {
      botId: BOT_A.id,
      group: {
        groupId: 'group_1',
        botId: BOT_A.id,
        status: 'running',
        lanes: [
          { id: 'lane_1', label: 'Lane 1', status: 'running' },
          { id: 'lane_2', label: 'Lane 2', status: 'running' },
        ],
      },
    },
  });

  await store.triggerBot(BOT_A.id, { promptOverride: 'focus lane 1' });

  assert.notEqual(store.state.runningBotIds[BOT_A.id], 'run_steer_1');
  assert.ok(!store.state.activeRunsByBot?.[BOT_A.id]?.run_steer_1);
  assert.equal(store.hasActiveLanes(BOT_A.id), true);
  assert.equal(store.state.activeLanesByBot[BOT_A.id]?.groupId, 'group_1');

  // replyMessage inserted once and not duplicated by later stream frame
  const getReplies = () => (store.state.chatMessagesByBot[BOT_A.id] ?? []).filter(m => m.id === 'msg_steer_reply');
  assert.equal(getReplies().length, 1);
  store.applyFrame({ type: 'chat.message', payload: steerReply });
  assert.equal(getReplies().length, 1);

  // When group_1 completes and idle arrives, bot transitions cleanly to idle
  store.applyFrame({
    type: 'lanes.updated',
    payload: {
      botId: BOT_A.id,
      group: { groupId: 'group_1', botId: BOT_A.id, status: 'completed', lanes: [] },
    },
  });
  store.applyFrame({ type: 'bot.activity', payload: { botId: BOT_A.id, phase: 'idle' } });

  assert.equal(store.hasActiveLanes(BOT_A.id), false);
  assert.equal(store.state.activeLanesByBot[BOT_A.id], undefined);
  assert.ok(!store.state.runningBotIds[BOT_A.id]);
});

test('6b. steered:true on Turn 2 leaves independent Turn 1 running', async () => {
  const { plugin } = loadClientPluginWithHooks();
  let idx = 0;
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async () => {
      idx += 1;
      if (idx === 1) {
        return createJsonResponse({ ok: true, accepted: true, runId: 'run_1', botId: BOT_A.id }, { status: 202 });
      }
      return createJsonResponse({ ok: true, accepted: true, steered: true, kind: 'steer', runId: 'run_2', botId: BOT_A.id }, { status: 202 });
    },
  });

  await store.triggerBot(BOT_A.id, { promptOverride: 'turn 1' });
  assert.equal(store.state.runningBotIds[BOT_A.id], 'run_1');

  await store.triggerBot(BOT_A.id, { promptOverride: 'steer turn 2' });
  assert.equal(store.state.runningBotIds[BOT_A.id], 'run_1', 'Turn 1 must stay running after Turn 2 steered:true');
  assert.ok(!store.state.activeRunsByBot?.[BOT_A.id]?.run_2);
});

test('6c. steered:true kind:cancel clears active lanes and running state immediately', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async () => createJsonResponse({
      ok: true,
      accepted: true,
      steered: true,
      kind: 'cancel',
      runId: 'run_cancel_1',
      botId: BOT_A.id,
      laneResult: {
        ok: true,
        group: {
          groupId: 'group_1',
          botId: BOT_A.id,
          status: 'cancelled',
          lanes: [{ id: 'lane_1', label: 'Lane 1', status: 'cancelled' }],
        },
      },
    }, { status: 202 }),
  });

  store.applyFrame({
    type: 'lanes.updated',
    payload: {
      botId: BOT_A.id,
      group: { groupId: 'group_1', botId: BOT_A.id, status: 'running', lanes: [{ id: 'lane_1', label: 'Lane 1', status: 'running' }] },
    },
  });
  store.applyFrame({ type: 'bot.activity', payload: { botId: BOT_A.id, phase: 'lanes', runId: 'run_lanes_1' } });

  await store.triggerBot(BOT_A.id, { promptOverride: 'stop lanes' });

  assert.equal(store.hasActiveLanes(BOT_A.id), false);
  assert.equal(store.state.activeLanesByBot[BOT_A.id], undefined);
  assert.ok(!store.state.runningBotIds[BOT_A.id]);
});

// ---------------------------------------------------------------------------
// 7. Independent Turns & Failed Send Recovery
// ---------------------------------------------------------------------------

test('7a. Concurrent independent turns keep running until the last active turn completes', async () => {
  const { plugin } = loadClientPluginWithHooks();
  let n = 0;
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async () => createJsonResponse({ ok: true, accepted: true, runId: `run_${++n}`, botId: BOT_A.id }, { status: 202 }),
  });

  await store.triggerBot(BOT_A.id, { promptOverride: 'slow turn 1' });
  await store.triggerBot(BOT_A.id, { promptOverride: 'fast turn 2' });

  // run_2 completes first -> run_1 MUST remain running
  store.applyFrame({ type: 'bot.activity', payload: { botId: BOT_A.id, phase: 'idle', runId: 'run_2' } });
  store.applyFrame({ type: 'run.completed', payload: { run: { id: 'run_2', botId: BOT_A.id, status: 'completed' } } });
  assert.equal(store.state.runningBotIds[BOT_A.id], 'run_1');

  // run_1 completes -> now idle
  store.applyFrame({ type: 'bot.activity', payload: { botId: BOT_A.id, phase: 'idle', runId: 'run_1' } });
  store.applyFrame({ type: 'run.completed', payload: { run: { id: 'run_1', botId: BOT_A.id, status: 'completed' } } });
  assert.ok(!store.state.runningBotIds[BOT_A.id]);
  assert.equal(store.state.botActivityByBot[BOT_A.id], undefined);
});

test('7b. Failed send on Turn 2 removes only Turn 2 optimistic bubble & pending run, keeping Turn 1 running', async () => {
  const { plugin } = loadClientPluginWithHooks();
  let call = 0;
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async () => {
      call += 1;
      if (call === 1) {
        return createJsonResponse({ ok: true, accepted: true, runId: 'run_1', botId: BOT_A.id }, { status: 202 });
      }
      return createJsonResponse({ ok: false, error: { message: 'Boom 500' } }, { ok: false, status: 500 });
    },
  });

  await store.triggerBot(BOT_A.id, { promptOverride: 'turn 1 ok' });
  await assert.rejects(() => store.triggerBot(BOT_A.id, { promptOverride: 'turn 2 fails' }), /Boom 500/);

  const texts = (store.state.chatMessagesByBot[BOT_A.id] ?? []).map(m => m.text);
  assert.deepEqual(toPlain(texts), ['turn 1 ok']);
  assert.equal(store.state.runningBotIds[BOT_A.id], 'run_1');
});

test('7c. BotChatCanvas failed send recovery restores state when viewing Bot A and drafts cleanly after switching to Bot B', async () => {
  // Subcase 1: Still viewing Bot A
  {
    const harness = loadClientPluginWithHooks();
    const { plugin } = harness;
    const dFail = createDeferred();
    const { store, t } = createBootstrappedStore(plugin, { fetchImpl: () => dFail.promise });
    const att = { id: 'att_r1', name: 'doc.pdf', mediaType: 'application/pdf', size: 1200, botId: BOT_A.id };
    const reply = { messageId: 'msg_r1', role: 'assistant', quote: 'Reply quote A' };

    store.setReplyTarget(BOT_A.id, reply);
    store.setBotDraft(BOT_A.id, { text: 'hello bot A', attachments: [att] });

    harness.beginRender();
    let tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
    harness.flushEffects();

    harness.beginRender();
    tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
    const textarea = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
    textarea.props.onChange({ target: { value: 'hello bot A' } });

    harness.beginRender();
    tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
    const sendBtn = collectNodes(tree, n => n.type === 'button' && hasClass(n, 'dots-send-dsh') && !hasClass(n, 'is-stop'))[0];
    assert.ok(sendBtn);
    sendBtn.props.onClick();

    dFail.reject(new Error('Network down'));
    await flushMicrotasks(12);

    harness.beginRender();
    tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
    const restoredTextarea = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
    assert.equal(restoredTextarea.props.value, 'hello bot A');
    assert.equal(store.state.replyTargetByBot?.[BOT_A.id]?.messageId, 'msg_r1');
    assert.equal(store.state.replyTargetByBot?.[BOT_A.id]?.quote, 'Reply quote A');
    assert.equal(
      collectNodes(tree, n => hasClass(n, 'dots-attach-chip')).length,
      1,
      'staged attachment chip must be rendered directly on Bot A after failed send',
    );
  }

  // Subcase 2: Switched to Bot B before Bot A's send fails
  {
    const harness = loadClientPluginWithHooks();
    const { plugin } = harness;
    const dFail = createDeferred();
    const { store, t } = createBootstrappedStore(plugin, { fetchImpl: () => dFail.promise });
    const replyA = { messageId: 'msg_ra', role: 'assistant', quote: 'Quote for A' };
    const replyB = { messageId: 'msg_rb', role: 'assistant', quote: 'Quote for B' };

    store.setReplyTarget(BOT_A.id, replyA);
    harness.beginRender();
    let tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
    harness.flushEffects();
    let textarea = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
    textarea.props.onChange({ target: { value: 'msg for A' } });

    harness.beginRender();
    tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
    const sendBtn = collectNodes(tree, n => n.type === 'button' && hasClass(n, 'dots-send-dsh') && !hasClass(n, 'is-stop'))[0];
    sendBtn.props.onClick();

    // Switch active bot to Bot B before Bot A request rejects
    store.setReplyTarget(BOT_B.id, replyB);
    harness.beginRender();
    tree = plugin.BotChatCanvas({ bot: BOT_B, store, snap: store.getSnapshot(), t });
    harness.flushEffects();
    textarea = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
    textarea.props.onChange({ target: { value: 'draft for B' } });

    // Now Bot A send fails
    dFail.reject(new Error('Bot A failed'));
    await flushMicrotasks(12);

    assert.equal(store.state.draftByBot?.[BOT_A.id]?.text, 'msg for A');
    assert.equal(store.state.replyTargetByBot?.[BOT_A.id]?.messageId, 'msg_ra');
    assert.equal(store.state.replyTargetByBot?.[BOT_B.id]?.messageId, 'msg_rb', 'Bot B reply target must stay untouched');

    harness.beginRender();
    tree = plugin.BotChatCanvas({ bot: BOT_B, store, snap: store.getSnapshot(), t });
    const textareaB = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
    assert.equal(textareaB.props.value, 'draft for B', 'Bot B composer draft must stay untouched');
  }
});

// ---------------------------------------------------------------------------
// 8. No Unnecessary Lanes / Invoke Popups & Locale/CSS Guardrails
// ---------------------------------------------------------------------------

test('8a. lanes.updated without botId is ignored and never attaches to selectedBotId', () => {
  const { plugin } = loadClientPluginWithHooks();
  const { store } = createBootstrappedStore(plugin, { selectedBotId: BOT_A.id });

  store.applyFrame({
    type: 'lanes.updated',
    payload: {
      group: {
        groupId: 'grp_orphan',
        status: 'running',
        lanes: [{ id: 'lane_x', label: 'Orphan lane', status: 'running' }],
      },
    },
  });

  assert.equal(store.hasActiveLanes(BOT_A.id), false);
  assert.equal(store.state.activeLanesByBot[BOT_A.id], undefined);
});

test('8b. lanes.updated failed/completed/cancelled/empty clears activeLanesByBot and ActiveResearchLanesBar returns null', () => {
  const harness = loadClientPluginWithHooks();
  const { plugin } = harness;
  const { store, t } = createBootstrappedStore(plugin);

  for (const terminalStatus of ['failed', 'completed', 'cancelled']) {
    const groupId = `g_${terminalStatus}`;
    store.applyFrame({
      type: 'lanes.updated',
      payload: {
        botId: BOT_A.id,
        group: { groupId, botId: BOT_A.id, status: 'running', lanes: [{ id: 'l1', label: 'L1', status: 'running' }] },
      },
    });
    assert.equal(store.hasActiveLanes(BOT_A.id), true);

    store.applyFrame({
      type: 'lanes.updated',
      payload: {
        botId: BOT_A.id,
        group: { groupId, botId: BOT_A.id, status: terminalStatus, lanes: [{ id: 'l1', label: 'L1', status: terminalStatus }] },
      },
    });
    assert.equal(store.hasActiveLanes(BOT_A.id), false, `status=${terminalStatus} must clear active lanes`);
    assert.equal(store.state.activeLanesByBot[BOT_A.id], undefined);
  }

  // Stale out-of-order running frame for an already-completed groupId is ignored
  store.applyFrame({
    type: 'lanes.updated',
    payload: {
      botId: BOT_A.id,
      group: { groupId: 'g_completed', botId: BOT_A.id, status: 'running', lanes: [{ id: 'l1', label: 'L1', status: 'running' }] },
    },
  });
  assert.equal(store.hasActiveLanes(BOT_A.id), false, 'stale running frame for completed group must be ignored');
  assert.equal(store.state.activeLanesByBot[BOT_A.id], undefined);

  // Empty lanes array clears too
  store.applyFrame({
    type: 'lanes.updated',
    payload: { botId: BOT_A.id, group: { groupId: 'g2', botId: BOT_A.id, status: 'running', lanes: [] } },
  });
  assert.equal(store.hasActiveLanes(BOT_A.id), false);

  harness.beginRender();
  assert.equal(plugin.ActiveResearchLanesBar({ group: { status: 'completed', lanes: [] }, botId: BOT_A.id, store, t }), null);
  harness.beginRender();
  assert.equal(
    plugin.ActiveResearchLanesBar({
      group: { status: 'failed', lanes: [{ id: 'l1', label: 'L1', status: 'failed' }] },
      botId: BOT_A.id,
      store,
      t,
    }),
    null,
  );
});

test('8c. BotChatCanvas suppresses redundant TypingIndicatorBubble for phase=lanes and shows it for independent typing turn', () => {
  const harness = loadClientPluginWithHooks();
  const { plugin } = harness;
  const { store, t } = createBootstrappedStore(plugin);

  store.applyFrame({
    type: 'lanes.updated',
    payload: {
      botId: BOT_A.id,
      group: { groupId: 'g_vis', botId: BOT_A.id, status: 'running', lanes: [{ id: 'l1', label: 'Scan', status: 'running' }] },
    },
  });
  store.applyFrame({
    type: 'bot.activity',
    payload: { botId: BOT_A.id, phase: 'lanes', runId: 'run_lanes' },
  });

  harness.beginRender();
  let tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  assert.equal(renderWithComponents(tree, n => hasClass(n, 'dots-lanes-bar')).length, 1);
  assert.equal(renderWithComponents(tree, n => hasClass(n, 'dots-typing-bubble')).length, 0,
    'must NOT show redundant TypingIndicatorBubble when phase === lanes');

  // Independent typing turn active alongside lanes -> show TypingIndicatorBubble normally
  store.applyFrame({
    type: 'bot.activity',
    payload: { botId: BOT_A.id, phase: 'typing', runId: 'run_chat_2', label: 'Answering…' },
  });
  harness.beginRender();
  tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  assert.equal(renderWithComponents(tree, n => hasClass(n, 'dots-lanes-bar')).length, 1);
  assert.equal(renderWithComponents(tree, n => hasClass(n, 'dots-typing-bubble')).length, 1);
});

test('8d. All 9 reply.* keys exist, match EN/RU placeholder parity, and CSS obeys zero-hex, a11y, and reduced-motion guardrails', () => {
  const { plugin } = loadClientPluginWithHooks();
  const enReplyKeys = Object.keys(plugin.LOCALES.en).filter(k => k.startsWith('reply.')).sort();
  const ruReplyKeys = Object.keys(plugin.LOCALES.ru).filter(k => k.startsWith('reply.')).sort();

  assert.equal(enReplyKeys.length, 9, `expected 9 reply.* keys in en.json, got ${enReplyKeys.length}: ${enReplyKeys.join(', ')}`);
  assert.deepEqual(enReplyKeys, ruReplyKeys, 'EN/RU reply.* keys must have 100% parity');
  const extractPlaceholders = s => [...String(s).matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
  for (const key of enReplyKeys) {
    assert.ok(typeof plugin.LOCALES.en[key] === 'string' && plugin.LOCALES.en[key].trim().length > 0, `empty EN key: ${key}`);
    assert.ok(typeof plugin.LOCALES.ru[key] === 'string' && plugin.LOCALES.ru[key].trim().length > 0, `empty RU key: ${key}`);
    assert.deepEqual(extractPlaceholders(plugin.LOCALES.en[key]), extractPlaceholders(plugin.LOCALES.ru[key]), `placeholder mismatch for ${key}`);
  }

  const stylesSrc = fs.readFileSync(join(rootDir, 'client', 'src', '03-styles.js'), 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stylesSrc), false, '03-styles.js must contain ZERO hardcoded hex colors');
  assert.doesNotMatch(stylesSrc, /\.dots-msg-reply-btn\s*\{[^}]*display\s*:\s*none/, '.dots-msg-reply-btn must never use display: none');
  assert.match(stylesSrc, /\.dots-selection-reply-pop\s*\{[^}]*transform:\s*translate\(-50%,\s*0\)/, 'selection popover must anchor at top edge');
  assert.match(stylesSrc, /--dots-accent-text:/, 'high-contrast adaptive accent text token must be defined');
  assert.match(stylesSrc, /@media\s*\(hover:\s*none\)/, 'touch hoverless fallback must exist for reply button');
  assert.match(stylesSrc, /\.dots-msg-reply-quote:focus-visible/, 'reply quote must define focus-visible styling');
  assert.match(stylesSrc, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, 'reduced-motion media query must exist');
});

// ---------------------------------------------------------------------------
// 9. Review Regression Suite (Selection Popover Flow, Mixed Reply Dedup, Steered+Reply, A11y)
// ---------------------------------------------------------------------------

test('9a. BotChatCanvas selection popover positions cleanly inside bounds, sets isSelection reply, clears selection, and respects Escape precedence', () => {
  const harness = loadClientPluginWithHooks();
  const { plugin } = harness;
  const { store, t } = createBootstrappedStore(plugin);

  store.setState(prev => ({
    ...prev,
    chatMessagesByBot: {
      [BOT_A.id]: [
        { id: 'msg_sel_1', role: 'assistant', botId: BOT_A.id, text: 'Hello **selected** phrase here', createdAt: '2026-12-20T10:00:00.000Z' },
      ],
    },
  }));

  harness.beginRender();
  let tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  harness.flushEffects();

  const canvasEl = createMockElement({ tagName: 'div', className: 'dots-chat-canvas' });
  canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 420, height: 600, right: 420, bottom: 600 });
  const streamEl = createMockElement({ tagName: 'div', className: 'dots-chat-stream', parent: canvasEl });
  const rowEl = createMockElement({ tagName: 'div', className: 'dots-msg-row', attrs: { 'data-message-id': 'msg_sel_1' }, parent: streamEl });
  const bodyEl = createMockElement({ tagName: 'div', className: 'dots-msg-content', attrs: { 'data-reply-text-body': 'true' }, parent: rowEl });
  const textNode = createMockTextNode('selected phrase', bodyEl);

  const canvasRef = findRefWith(tree, n => hasClass(n, 'dots-chat-canvas'));
  const streamRef = findRefWith(tree, n => hasClass(n, 'dots-chat-stream'));
  assert.ok(canvasRef && streamRef);
  canvasRef.current = canvasEl;
  streamRef.current = streamEl;

  let removedRanges = 0;
  let selectionRect = { left: 10, top: 64, width: 80, height: 18, right: 90, bottom: 82 }; // near topbar & left edge!
  harness.setSelectionGetter(() => ({
    isCollapsed: false,
    rangeCount: 1,
    anchorNode: textNode,
    focusNode: textNode,
    toString: () => 'selected phrase',
    getRangeAt: () => ({
      startContainer: textNode,
      endContainer: textNode,
      getBoundingClientRect: () => selectionRect,
    }),
    removeAllRanges() { removedRanges += 1; },
  }));

  // Trigger mouseup on stream near topbar/left edge -> popover drops BELOW selection (top >= 88, below topbar 52, clamped x >= 104 for RU width)
  const streamNode = collectNodes(tree, n => hasClass(n, 'dots-chat-stream'))[0];
  streamNode.props.onMouseUp();

  harness.beginRender();
  tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  const pop = collectNodes(tree, n => hasClass(n, 'dots-selection-reply-pop'))[0];
  assert.ok(pop, 'selection popover must render');
  const popLeft = Number.parseInt(pop.props.style.left, 10);
  const popTop = Number.parseInt(pop.props.style.top, 10);
  assert.ok(popLeft >= 104, `popover left (${popLeft}) must clear left edge for RU text width`);
  assert.ok(popTop >= 88, `popover top (${popTop}) must sit cleanly below selected text when near topbar`);

  // Click selection reply button -> sets replyTarget with isSelection: true, calls removeAllRanges(), shows .dots-reply-preview-tag
  const popBtn = collectNodes(pop, n => hasClass(n, 'dots-selection-reply-btn'))[0];
  assert.ok(popBtn);
  let mdPrevented = false;
  popBtn.props.onMouseDown({ preventDefault() { mdPrevented = true; } });
  assert.equal(mdPrevented, true, 'mousedown must preventDefault to keep selection alive');
  popBtn.props.onClick();
  assert.equal(removedRanges, 1, 'clicking selection reply must clear browser selection');
  assert.equal(store.state.replyTargetByBot[BOT_A.id]?.isSelection, true);
  const selQuote = store.state.replyTargetByBot[BOT_A.id]?.quote;
  assert.equal(selQuote, 'selected** phrase');
  assert.equal('Hello **selected** phrase here'.includes(selQuote), true);

  harness.beginRender();
  tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  assert.equal(renderWithComponents(tree, n => hasClass(n, 'dots-reply-preview-tag')).length, 1, 'selection reply must show Quote tag');

  // Re-open selection popover in middle of canvas -> sits ABOVE selection without double-offset, Escape clears popover FIRST while keeping replyTarget!
  selectionRect = { left: 200, top: 260, width: 90, height: 18, right: 290, bottom: 278 };
  const streamNode2 = collectNodes(tree, n => hasClass(n, 'dots-chat-stream'))[0];
  streamNode2.props.onMouseUp();
  harness.beginRender();
  tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  const popMid = collectNodes(tree, n => hasClass(n, 'dots-selection-reply-pop'))[0];
  assert.ok(popMid);
  assert.equal(Number.parseInt(popMid.props.style.top, 10), 220, 'popover top above selection must be 260 - 34 - 6 = 220 (no double-offset)');

  const textarea = collectNodes(tree, n => n.type === 'textarea' && hasClass(n, 'dots-composer-input'))[0];
  textarea.props.onKeyDown({ key: 'Escape', preventDefault() {} });
  assert.equal(store.state.replyTargetByBot[BOT_A.id]?.messageId, 'msg_sel_1', 'first Escape dismisses selection popover without clearing replyTarget');
  harness.beginRender();
  tree = plugin.BotChatCanvas({ bot: BOT_A, store, snap: store.getSnapshot(), t });
  assert.equal(collectNodes(tree, n => hasClass(n, 'dots-selection-reply-pop')).length, 0);
});

test('9b. Mixed identical-text reply + non-reply concurrent turns reconcile accurately without stealing replyTo metadata', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const d1 = createDeferred();
  const d2 = createDeferred();
  let n = 0;
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: () => (++n === 1 ? d1.promise : d2.promise),
  });

  // Turn 1: "ок" WITH replyTo; Turn 2: "ок" WITHOUT replyTo
  const p1 = store.triggerBot(BOT_A.id, {
    promptOverride: 'ок',
    replyTo: { messageId: 'm_target', quote: 'Quoted target', role: 'assistant' },
  });
  const p2 = store.triggerBot(BOT_A.id, { promptOverride: 'ок' });

  // Out-of-order: Turn 2's server chat.message (NO replyTo) arrives FIRST!
  store.applyFrame({
    type: 'chat.message',
    payload: { id: 'srv_plain', role: 'user', botId: BOT_A.id, text: 'ок', runId: 'run_2', createdAt: '2026-12-20T10:00:02.000Z' },
  });

  const midMsgs = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(midMsgs.length, 2);
  const plainMsg = midMsgs.find(m => m.id === 'srv_plain');
  assert.equal(plainMsg?.metadata?.replyTo, undefined, 'plain turn MUST NOT steal replyTo from replied optimistic bubble');
  const remainingOpt = midMsgs.find(m => m.optimistic === true);
  assert.equal(remainingOpt?.metadata?.replyTo?.messageId, 'm_target', 'replied optimistic bubble must remain intact');

  // Now Turn 1's server chat.message arrives with replyTo
  store.applyFrame({
    type: 'chat.message',
    payload: {
      id: 'srv_replied',
      role: 'user',
      botId: BOT_A.id,
      text: 'ок',
      runId: 'run_1',
      metadata: { replyTo: { messageId: 'm_target', quote: 'Quoted target', role: 'assistant' } },
      createdAt: '2026-12-20T10:00:01.000Z',
    },
  });

  d1.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_1' }, { status: 202 }));
  d2.resolve(createJsonResponse({ ok: true, accepted: true, runId: 'run_2' }, { status: 202 }));
  await Promise.all([p1, p2]);

  const finalMsgs = store.state.chatMessagesByBot[BOT_A.id];
  assert.equal(finalMsgs.length, 2);
  assert.equal(finalMsgs.find(m => m.id === 'srv_replied')?.metadata?.replyTo?.messageId, 'm_target');
  assert.equal(finalMsgs.find(m => m.id === 'srv_plain')?.metadata?.replyTo, undefined);
});

test('9c. steered:true preserves replyTo metadata; sync/disconnected failure cleans optimistic bubble cleanly', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const requests = [];
  const { store } = createBootstrappedStore(plugin, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      return createJsonResponse({
        ok: true,
        accepted: true,
        steered: true,
        kind: 'steer',
        runId: 'run_steer_rt',
        botId: BOT_A.id,
        userMessage: { id: 'u_steer_rt', role: 'user', botId: BOT_A.id, text: body.promptOverride, createdAt: '2026-12-20T10:01:00.000Z' },
        laneResult: {
          ok: true,
          group: { groupId: 'g_rt', botId: BOT_A.id, status: 'running', lanes: [{ id: 'l1', label: 'Lane 1', status: 'steered' }] },
          replyMessage: { id: 'a_steer_rt', role: 'assistant', botId: BOT_A.id, text: 'Noted!', createdAt: '2026-12-20T10:01:01.000Z' },
        },
      }, { status: 202 });
    },
  });

  store.applyFrame({
    type: 'lanes.updated',
    payload: { botId: BOT_A.id, group: { groupId: 'g_rt', botId: BOT_A.id, status: 'running', lanes: [{ id: 'l1', label: 'Lane 1', status: 'running' }] } },
  });
  await store.triggerBot(BOT_A.id, {
    promptOverride: 'Focus on perf',
    replyTo: { messageId: 'm_orig', quote: 'Perf budget', role: 'assistant' },
  });

  assert.deepEqual(toPlain(requests[0].replyTo), { messageId: 'm_orig', quote: 'Perf budget' });
  const msgs = store.state.chatMessagesByBot[BOT_A.id];
  const uMsg = msgs.find(m => m.id === 'u_steer_rt');
  assert.equal(uMsg?.metadata?.replyTo?.messageId, 'm_orig', 'optimistic replyTo preserved even if steered userMessage omits it');
  assert.equal(msgs.filter(m => m.id === 'a_steer_rt').length, 1);
  assert.notEqual(store.state.runningBotIds[BOT_A.id], 'run_steer_rt');

  // Sync / stream-disconnected failure with replyTo cleans optimistic bubble and leaves bot idle
  const { store: storeOffline } = createBootstrappedStore(plugin, {
    streamConnected: false,
    fetchImpl: async () => createJsonResponse({ ok: false, error: { message: 'Offline 503' } }, { status: 503 }),
  });
  await assert.rejects(
    storeOffline.triggerBot(BOT_A.id, {
      promptOverride: 'offline msg',
      replyTo: { messageId: 'm_off', quote: 'Offline quote', role: 'user' },
    }),
    /Offline 503/,
  );
  assert.equal((storeOffline.state.chatMessagesByBot[BOT_A.id] ?? []).length, 0);
  assert.ok(!storeOffline.state.runningBotIds[BOT_A.id]);
});

test('9d. Accessibility & helper edge cases: MessageReplyQuote aria-label includes context, sliceUtf16Safe(-Infinity), normalizeStoredReplyTo empty quote', () => {
  const harness = loadClientPluginWithHooks();
  const { plugin } = harness;
  const t = k => plugin.LOCALES.en[k] ?? k;

  assert.equal(plugin.sliceUtf16Safe('hello', -Infinity), '');
  assert.equal(plugin.normalizeStoredReplyTo({ metadata: { replyTo: { messageId: 'm1', quote: '   ', role: 'user' } } }), null);

  harness.beginRender();
  const btn = plugin.MessageReplyQuote({
    replyTo: { messageId: 'm1', quote: 'Deploy checklist', role: 'assistant' },
    botName: 'Prime',
    t,
    onJump: () => {},
  });
  assert.ok(btn.props['aria-label'].includes('Prime'), 'accessible name must include replied author');
  assert.ok(btn.props['aria-label'].includes('Deploy checklist'), 'accessible name must include quoted text');
});

test('a blocked or unconfirmed model change keeps the confirmed choice and explains the issue', async () => {
  const { plugin } = loadClientPluginWithHooks();
  const body = { botId: BOT_A.id, action: 'pin', target: { provider: 'example', model: 'alpha', reasoningEffort: 'off' } };
  for (const [result, message] of [
    [{ ok: false, action: 'blocked_preflight', policy: { pinnedRoute: body.target } }, /cost limit/i],
    [{ ok: false, action: 'blocked_route', policy: { pinnedRoute: body.target } }, /access/i],
    [{ ok: true }, /confirmed/i],
  ]) {
    const { store } = createBootstrappedStore(plugin, { fetchImpl: async () => createJsonResponse(result) });
    const initial = store.state.bots[0].modelRouting;
    await assert.rejects(store.switchRouting(body), message);
    assert.equal(store.state.bots[0].modelRouting, initial);
    assert.notEqual(store.state.toast?.tone, 'success');
  }
});

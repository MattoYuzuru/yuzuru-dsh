import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const react = {
  Fragment: Symbol(),
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useEffect() {},
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: current => ({ current }),
  useMemo: fn => fn(),
  useCallback: fn => fn,
  useSyncExternalStore: (_subscribe, get) => get(),
};

function plugin() {
  let api;
  const prefs = new Map();
  runInNewContext(client, {
    window: {
      __ModuleLoader__: { load(spec) { api = spec.factory(() => react); } },
      localStorage: {
        getItem: key => prefs.get(key) ?? null,
        setItem: (key, value) => prefs.set(key, value),
      },
    },
    navigator: { language: 'en-US' }, URL, URLSearchParams, structuredClone, setTimeout, clearTimeout,
  }, { filename: 'client.js' });
  return api;
}

function tree(node, renderComponents = true) {
  if (node == null || typeof node === 'boolean') return [];
  if (Array.isArray(node)) return node.flatMap(item => tree(item, renderComponents));
  if (typeof node.type === 'function' && renderComponents) {
    return tree(node.type({ ...node.props, children: node.children }));
  }
  return node.children ? [node, ...tree(node.children, renderComponents)] : [node];
}

const strings = node => tree(node).filter(v => typeof v === 'string').join(' ');

test('local language override survives reload without changing settings or editing custom descriptions', () => {
  const ui = plugin();
  const store = new ui.DotsClientStore();
  const original = store.state.settings;
  assert.equal(store.t('_lang'), 'en');
  store.setInterfaceLanguage('ru');
  assert.equal(store.t('_lang'), 'ru');
  const next = new ui.DotsClientStore();
  assert.equal(next.t('_lang'), 'ru');
  assert.match(strings(ui.DotsLanguagePicker({ store: next, t: next.t })), /Язык интерфейса/);
  const old = 'Max — personal Chief Meta-Dot for proactive automation, cognitive memory, multi-model swarms, and daily workflows.';
  const displayed = description => ui.dotsEmptyChatDescription({ name: 'Max', description }, {}, [], next.t);
  assert.match(displayed(old), /Напишите/);
  assert.equal(displayed(old + ' Edited.'), old + ' Edited.');
  next.setInterfaceLanguage('auto');
  assert.equal(next.t('_lang'), 'en');
  assert.equal(store.state.settings, original);
});

test('settings render rich Markdown safely and never activate embedded visual actions', () => {
  const ui = plugin();
  const store = new ui.DotsClientStore();
  const visual = ['```dsh-visual', '{"blocks":[{"type":"auth","domain":"example.test"}]}', '```'].join('\n');
  const text = [
    '### Guide', '', '**Heading** _emphasis_ ~~wrong~~ `code`', '',
    '| A | B |', '| --- | --- |', '| 1 | 2 |', '',
    '[ok](https://example.test/) [bad](javascript:alert) ![image](https://example.test/pixel)',
    '<img src=x onerror=alert()>', '', visual,
  ].join('\n');
  const nodes = tree(ui.SettingsMarkdown({ text, t: store.t }));
  for (const tag of ['strong', 'em', 'del', 'table', 'pre', 'code']) {
    assert.ok(nodes.some(node => node.type === tag), 'missing ' + tag);
  }
  const anchors = nodes.filter(node => node.type === 'a');
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].props.href, 'https://example.test/');
  assert.match(anchors[0].props.rel, /noopener/);
  assert.equal(nodes.some(node => node.type === 'img' || node.props?.dangerouslySetInnerHTML), false);
  assert.equal(nodes.some(node => node.props?.className === 'dots-visual'), false);
  assert.ok(nodes.includes('{"blocks":[{"type":"auth","domain":"example.test"}]}'));
  assert.equal(ui.extractDshVisualBlocks(visual)[0].kind, 'visual');
  const sample = ['````markdown', visual, '````'].join('\n');
  assert.equal(ui.extractDshVisualBlocks(sample)[0].kind, 'markdown');
});

test('server progress localizes by interface while retaining model, effort and the original start time', () => {
  const ui = plugin();
  const store = new ui.DotsClientStore();
  store.setInterfaceLanguage('ru');
  const send = payload => store.applyFrame({ type: 'bot.activity', payload: { botId: 'b', runId: 'r', phase: 'typing', ...payload } });
  send({ route: 'provider/model', effort: 'low', startedAtMs: 42 });
  send({ stage: 'search', label: 'Search requested · tool requests 2 · 32s', toolCount: 2 });
  const activity = store.state.botActivityByBot.b;
  assert.equal(activity.startedAtMs, 42);
  const progress = () => strings(ui.TypingIndicatorBubble({ activity, t: store.t, botName: 'Max' }));
  assert.match(progress(), /Запрошен поиск · запросов к инструментам 2/);
  assert.match(progress(), /model · low/);
  assert.doesNotMatch(progress(), /32s/);
  store.setInterfaceLanguage('en');
  assert.match(progress(), /Search requested/);
  send({ phase: 'idle' });
  send({ stage: 'reply' });
  assert.equal(store.state.botActivityByBot.b, undefined);
});

test('response diagnostics are opt-in and empty samples stay out of settings', async () => {
  const ui = plugin();
  const store = new ui.DotsClientStore();
  store.setInterfaceLanguage('ru');
  const render = () => ui.DotsResponsiveness({ routing: store.state.routing, t: store.t });
  assert.equal(render(), null);
  const row = { count: 3, p50Ms: 300, p95Ms: 1400, withinTarget: 2, targetMs: 1000 };
  store.api = async () => ({ responsiveness: { feedback: row, direct: { count: 0 } } });
  await store.loadRouting();
  assert.equal(render().type, 'details');
  assert.match(strings(render()), /Первый отклик.*300 мс.*1,4 с.*2\/3/);
  assert.doesNotMatch(strings(render()), /Быстрый ответ/);
  store.api = async () => ({ responsiveness: { feedback: { count: 0 } } });
  await store.loadRouting();
  assert.equal(render(), null);
});

test('profile honors per-bot chat settings and serializes changes against the last saved revision', async () => {
  const ui = plugin();
  const store = new ui.DotsClientStore();
  const manifest = { id: 'b', name: 'Max', revision: 4, chatConfig: { tone: 'direct', brevity: 'detailed' } };
  const detail = { manifest };
  store.state.botDetailsById.b = detail;
  const requests = [];
  store.updateBot = async (id, patch, revision) => {
    requests.push({ id, patch, revision });
    store.state.botDetailsById[id] = { manifest: { ...manifest, revision: revision + 1 } };
  };
  const props = { bot: manifest, manifest, detail, snap: store.state, store, t: store.t };
  const components = tree(ui.RightProfileCustomizeTab(props), false);
  const get = label => components.find(node => node.props?.label === store.t(label)).props;
  const tone = get('panel.toneTitle'), brevity = get('panel.brevityTitle');
  const inherited = { ...manifest, chatConfig: { tone: 'inherit', brevity: 'inherit' } };
  const shared = { ...store.state, settings: { responseBrevity: 'balanced', responseTone: 'playful' } };
  const common = tree(ui.RightProfileCustomizeTab({ ...props, manifest: inherited, snap: shared }), false);
  assert.equal(common.find(node => node.props?.label === store.t('panel.toneTitle')).props.value, 'playful');
  assert.equal(common.find(node => node.props?.label === store.t('panel.brevityTitle')).props.value, 'balanced');
  assert.equal(tone.value, 'direct');
  assert.equal(brevity.value, 'detailed');
  tone.onChange('calm');
  brevity.onChange('concise');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [
    { id: 'b', patch: { chatConfig: { tone: 'calm' } }, revision: 4 },
    { id: 'b', patch: { chatConfig: { brevity: 'concise' } }, revision: 5 },
  ]);
});

test('call status follows pending playback and closes only the matching call, including fallback after voice hang-up', async () => {
  const { DotsClientStore } = plugin();
  const store = new DotsClientStore();
  Object.assign(store.state.call, { active: true, callId: 'a', botId: 'b' });
  store.applyFrame({ type: 'call.fast.delta', payload: { callId: 'a', done: true, playbackPending: true, fullText: 'hi' } });
  assert.equal(store.state.call.state, 'speaking');
  store.applyFrame({ type: 'call.ending', payload: { callId: 'old' } });
  assert.equal(store.state.call.active, true);
  store.applyFrame({ type: 'call.ending', payload: { callId: 'a' } });
  assert.equal(store.state.call.active, false);
  Object.assign(store.state.call, { active: true, callId: 'new', botId: 'b', onHold: true });
  store.api = async (_, { body }) => {
    assert.equal(body.pushToTalk, true);
    return { ended: true, reason: 'voice_hangup' };
  };
  await store.sendCallAudioChunk({ audioBase64: 'aGk=', pushToTalk: true });
  assert.equal(store.state.call.active, false);
});

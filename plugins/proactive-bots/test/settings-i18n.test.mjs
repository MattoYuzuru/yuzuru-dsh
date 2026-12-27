import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = new URL('../client/src/', import.meta.url);
const read = file => readFileSync(new URL(file, src), 'utf8');
const locale = lang => JSON.parse(read('../../locale/' + lang + '.json')).ui;
const en = locale('en');
const ru = locale('ru');

test('both Dots languages include all static UI labels and matching template arguments', () => {
  const keys = Object.keys(en).sort();
  assert.deepEqual(Object.keys(ru).sort(), keys);
  for (const key of keys) {
    const params = text => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
    assert.deepEqual(params(ru[key]), params(en[key]), key);
    assert.doesNotMatch(en[key], /[а-яё]/iu, key);
  }
  for (const file of readdirSync(src).filter(f => f.endsWith('.js'))) {
    for (const [, key] of read(file).matchAll(/\b(?:t|tr)\(['"]([\w.]+)['"]\)/g)) {
      assert.ok(Object.hasOwn(en, key), file + ': ' + key);
    }
  }
});

// Render the modular source with just the host boundaries stubbed. State slots
// survive local rerenders so a language change exercises the same draft.
function renderFixture() {
  const state = [];
  let cursor = 0;
  const calls = [];
  const store = {
    state: {
      interfaceLanguage: 'ru', settings: { revision: 1, integrations: { mcp: { defaultServers: ['first'] } } },
      routing: { routes: [{ provider: 'example', model: 'test', billing: 'SUB' }] },
      call: {}, bots: [{ id: 'bot_prime' }], botDetailsById: {},
    },
    setPreviewAppearance() {},
    async saveSettings(patch) { calls.push(structuredClone(patch)); },
    async switchRouting(body) { calls.push(structuredClone(body)); },
    async loadBotRuntime() {},
  };
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useMemo: fn => fn(),
    useRef: current => ({ current }),
    useEffect() {},
  };
  const fixture = {
    en, ru, require: () => react, structuredClone, useStore: s => s.state,
    CallMicrophonePreference: 'microphone', DotsResponsiveness: 'speed',
    Badge: 'badge', SmallIcon: 'icon', Switch: 'switch', SettingsMarkdown: 'markdown', Segmented: 'segmented',
  };
  const parts = ['01-constants.js', '01b-localization.js', '02-helpers.js', '02b-mascots.js', '05b-onboarding-rhythm-auth.js', '07-global-views.js'];
  const settings = read('11-header-settings-mount.js').split('function DotsToast')[0];
  const ui = runInNewContext(parts.map(read).join('\n') + '\n' + settings
    + '\n({ DotsSettingsPage, MarineSpeciesPicker, FirstMeetOnboarding, LifeGraphView, dotsValueLabel })', fixture);
  const render = (screen = () => ui.DotsSettingsPage({ store, view: 'page' })) => {
    cursor = 0;
    const tree = screen();
    const nodes = [];
    function collect(node) {
      if (!node?.type) return;
      nodes.push(node);
      for (const child of node.children) collect(child);
    }
    collect(tree);
    return {
      tree, nodes,
      button: name => nodes.find(n => n.type === 'button' && n.children.includes(name)),
      control: name => nodes.find(n => n.props['aria-label'] === name),
    };
  };
  return { render, store, calls, ui };
}

test('invalid model JSON blocks saving, survives a language and revision change, and can be discarded', () => {
  const { render, store } = renderFixture();
  const first = render();
  assert.equal(first.tree.props.lang, 'ru');
  assert.ok(first.nodes.some(n => n.type === 'markdown' && n.props.text.includes('DSH_DOTS_DATA_DIR')));
  first.control(ru['settings.modelCatalog']).props.onChange({ target: { value: '[{' } });
  assert.equal(render().button(ru['actions.save']).props.disabled, true);
  store.state.settings.revision++;
  store.state.interfaceLanguage = 'en';
  const after = render();
  assert.equal(after.tree.props.lang, 'en');
  assert.equal(after.control(en['settings.modelCatalog']).props.value, '[{');
  assert.ok(after.nodes.some(n => n.props.role === 'alert' && n.children.includes(en['settings.catalogInvalid'])));
  after.button(en['actions.discard']).props.onClick();
  assert.equal(render().control(en['settings.modelCatalog']).props.value, '[]');
  assert.equal(render().button(en['actions.save']).props.disabled, true);
});

test('settings save merges typed lists with live integrations and never replays stale accounting data', async () => {
  const { render, store, calls } = renderFixture();
  const servers = ru['settings.mcpDefaultServers'];
  render().control(servers).props.onChange({ target: { value: 'first, ' } });
  assert.equal(render().control(servers).props.value, 'first, ');
  render().control(servers).props.onChange({ target: { value: 'first, second' } });
  store.state.settings.integrations.mcp.excludedServers = ['third'];
  store.state.settings.dailySpendLedger = { current: 3 };
  await render().button(ru['actions.save']).props.onClick();
  assert.deepEqual(calls, [{ integrations: { mcp: { defaultServers: ['first', 'second'], excludedServers: ['third'] } } }]);
  assert.equal(render().button(ru['actions.save']).props.disabled, true);
});

test('chat model selection preserves provider and model without forcing effort', async () => {
  const { render, calls } = renderFixture();
  const select = render().control(ru['settings.defaultChatModel']);
  assert.ok(select.children.some(n => n?.children?.includes('test · Подписка')));
  await select.props.onChange({ target: { value: 'example/test' } });
  assert.deepEqual(calls[0], { action: 'pin', botId: 'bot_prime', target: { provider: 'example', model: 'test' } });
});

test('dynamic palette labels, automatic avatar choice and server status values are localized', () => {
  const { ui } = renderFixture();
  for (const dict of [en, ru]) {
    const t = key => { assert.ok(Object.hasOwn(dict, key), key); return dict[key]; };
    const picker = ui.MarineSpeciesPicker({ allowAuto: true, styleValue: 'auto', paletteValue: 'sapphire', t });
    const automatic = picker.children[0].children[0];
    assert.equal(automatic.props['aria-pressed'], true);
    assert.equal(automatic.children[0].props.style, 'auto');
    const swatches = picker.children[1].children[0].children;
    assert.equal(swatches.filter(n => n.props['aria-pressed']).length, 1);
    assert.equal(swatches.filter(n => n.children[0]?.props?.kind === 'check').length, 1);
    let focused = false;
    swatches[1].props.onPointerDown({ button: 0, currentTarget: { focus() { focused = true; } } });
    assert.ok(focused);
    const updated = ui.MarineSpeciesPicker({ styleValue: 'manta', paletteValue: 'biolum', t }).children[1].children[0].children;
    assert.deepEqual(updated.map(n => n.props['aria-pressed']), [false, true, false, false, false, false, false, false]);
    assert.equal(updated[0].children[0], null);
    assert.equal(updated[1].children[0].props.kind, 'check');
    assert.equal(swatches[0].props['aria-label'], dict['palette.sapphire']);
    assert.equal(ui.dotsValueLabel(t, 'audit', 'approved_by_user'), dict['audit.approved_by_user']);
    assert.equal(ui.dotsValueLabel(t, 'cloud.capability', 'third_party.tool'), 'third_party.tool');
  }
});

test('onboarding respects current preferences and names in the chosen language', () => {
  for (const dict of [en, ru]) {
    const { ui, store } = renderFixture();
    const settings = { responseTone: 'calm', uiTheme: 'nordic_kelp', responseBrevity: 'detailed' };
    const t = key => { assert.ok(Object.hasOwn(dict, key), key); return dict[key]; };
    const tree = ui.FirstMeetOnboarding({ store, snap: { settings }, t });
    const text = JSON.stringify(tree);
    assert.equal(tree.props['data-dots-theme'], settings.uiTheme);
    assert.ok(text.includes(dict['onboard.names'].split(', ')[0]));
    assert.ok(text.includes(dict === ru ? 'спланировать день' : 'plan your day'));
    assert.ok(text.includes(dict === ru ? 'Создать и открыть чат' : 'Create and open chat'));
    assert.ok(text.includes(dict['onboard.subtitle']));
    assert.ok(text.includes('"value":"calm"'));
  }
});

test('only the selected first-run tasks use the chosen time zone', () => {
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const other = device === 'UTC' ? 'Europe/Berlin' : 'UTC';
  for (const [defaultTimezone, optIn] of [[other, false], [other, true], [device, false]]) {
    const { render, store, ui, calls } = renderFixture();
    store.state.settings.defaultTimezone = defaultTimezone;
    store.completeOnboarding = payload => calls.push(structuredClone(payload));
    const screen = () => render(() => ui.FirstMeetOnboarding({ store, snap: store.state, t: key => ru[key] }));
    const zoneChoice = () => screen().nodes.find(n => n.props.type === 'checkbox');
    const submit = () => screen().nodes.find(n => n.props.className?.includes('dots-onboard-cta'));
    assert.equal(submit().props.disabled, true);
    screen().button('Мира').props.onClick();
    assert.equal(submit().props.disabled, false);
    assert.equal(zoneChoice(), undefined);
    for (const index of [0, 2]) screen().nodes.filter(n => n.props.className?.startsWith('dots-rhythm-chip'))[index].props.onClick();
    if (device === defaultTimezone) assert.equal(zoneChoice(), undefined);
    else {
      assert.equal(zoneChoice().props.checked, false);
      if (optIn) zoneChoice().props.onChange({ target: { checked: true } });
    }
    const zone = optIn ? device : defaultTimezone;
    assert.ok(screen().nodes.find(n => n.props.id === 'dots-first-tasks').children.includes(zone));
    submit().props.onClick();
    assert.equal(calls.length, 1);
    assert.equal(store.state.settings.defaultTimezone, defaultTimezone);
    assert.equal(calls[0].defaultTimezone, undefined);
    assert.deepEqual(calls[0].rhythms.map(r => [r.cronExpr, r.timezone]), [['0 9 * * *', zone], ['0 21 * * *', zone]]);
  }
});

test('memory labels translate generated fields while preserving user content', () => {
  const { ui, store } = renderFixture();
  const t = key => { assert.ok(Object.hasOwn(ru, key), key); return ru[key]; };
  const entry = {
    id: 'link_1', fromEntityId: 'ent_user_self', fromLabel: 'User', toEntityId: 'ent_other',
    toLabel: 'My notes', relation: 'stated_fact', summaryText: 'My original text',
    trustTier: 'T0_USER_EXPLICIT', compartment: 'PERSONAL_PRIVATE',
  };
  const snap = { memory: { lifeGraphHits: [entry] } };
  const graph = ui.LifeGraphView({ store, snap, t });
  const text = JSON.stringify(graph, (key, value) => key === 'snap' || key === 'store' ? undefined : value);
  assert.ok(text.includes(ru['relation.stated_fact']));
  assert.ok(text.includes(ru['chat.userLabel']));
  assert.ok(text.includes('My notes'));
  assert.ok(text.includes('My original text'));
  assert.ok(!text.includes('stated_fact'));
});

test('effort belongs to the exact pinned model, supports off and never invents levels', async () => {
  const { render, store, calls } = renderFixture();
  const pin = { provider: 'example', model: 'test', reasoningEffort: 'high',
    fallback: { provider: 'local', model: 'backup' } };
  const bot = store.state.bots[0];
  const options = store.state.routing.routes;
  const levels = selector => selector.children.filter(c => c?.type === 'option').map(c => c.props.value);
  const control = () => render().control('Глубина рассуждения');
  assert.equal(control(), undefined);
  options.push({ provider: 'second', model: 'test', efforts: ['medium', 'ultra'] });
  options[0].efforts = ['off', 'high', 'max', 'bogus', 'high'];
  bot.modelRouting = { pinnedRoute: pin };
  assert.deepEqual(levels(control()), ['auto', 'off', 'high', 'max']);
  assert.equal(control().props.value, 'high');
  await control().props.onChange({ target: { value: 'medium' } });
  assert.equal(calls.length, 0);
  await control().props.onChange({ target: { value: 'off' } });
  assert.deepEqual(calls, [{ botId: bot.id, action: 'pin', target: { ...pin, reasoningEffort: 'off' } }]);
  assert.equal(pin.reasoningEffort, 'high');
  options[0].efforts = ['low', 'max'];
  const stale = control();
  assert.ok(stale.children.find(c => c?.props?.value === 'high').props.disabled);
  await stale.props.onChange({ target: { value: 'auto' } });
  assert.deepEqual(calls[1].target, { ...pin, reasoningEffort: 'auto' });
  assert.equal(render().control(ru['settings.defaultChatModel']).props.value, 'example/test');
  store.state.interfaceLanguage = 'en';
  assert.equal(render().control('Reasoning effort').props.value, 'high');
});

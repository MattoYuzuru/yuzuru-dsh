import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

// Exercise hooks and event handlers in the shipped module, without a browser,
// a user profile or network access. The optional tracks can be built separately.
function fixture(lang = 'en') {
  let factory;
  let cursor;
  const slots = [];
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef(initial) { return react.useState(() => ({ current: initial }))[0]; },
    useEffect() {}, useMemo: fn => fn(), useCallback: fn => fn(),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  const tracks = ['Autonomy', 'Trust', 'Remote', 'Surfaces', 'Dive', 'Performance'];
  runInNewContext(client, {
    window: { __ModuleLoader__: { load: spec => { factory = spec.factory; } } },
    ...Object.fromEntries(tracks.map(name => ['Dots' + name + 'Settings', () => null])),
    DotsAssignments() {}, DotsAnticipation() {},
    structuredClone, URL, URLSearchParams, setTimeout, clearTimeout,
  });
  const plugin = factory(name => {
    assert.equal(name, 'react');
    return react;
  });
  const t = key => plugin.LOCALES[lang][key] || key;
  const store = new plugin.DotsClientStore({ t, fetchImpl: null });
  const snap = store.state;
  const calls = [];
  Object.assign(snap, {
    interfaceLanguage: lang, loaded: true, loading: false, selectedBotId: 'b',
    bots: [{ id: 'b', name: 'Birch', status: 'active' }, { id: 'c', name: 'Cedar', status: 'paused' }],
  });
  store.setActiveView = (view, focus = null) => { snap.activeView = view; snap.dotsTodayFocus = focus; };
  store.openDotsSettings = section => { snap.activeView = 'settings'; snap.dotsSettingsSection = section; };
  store.abortBotRun = id => calls.push(['stop', id]);
  store.selectBot = id => calls.push(['chat', id]);
  store.requestStepUp = async id => { calls.push(['challenge', id]); return { stepUpToken: 'test-only' }; };
  store.decideApproval = async (...args) => calls.push(['decision', ...args]);
  store.saveSettings = async patch => calls.push(['save', structuredClone(patch)]);
  const render = (name, view) => {
    cursor = 0;
    const tree = plugin[name]({ store, t, snap, view });
    const nodes = [];
    function visit(node) {
      if (!node?.type) return;
      nodes.push(node);
      for (const child of node.children) visit(child);
    }
    visit(tree);
    return {
      tree, nodes,
      one: query => {
        const node = nodes.find(query);
        assert.ok(node, 'Expected control ' + query);
        return node;
      },
      has: label => nodes.some(n => n.children.includes(label)),
    };
  };
  return { plugin, store, snap, t, calls, render, reset: () => { slots.length = 0; } };
}

test('Today uses the scheduling day, filters stale requests, and keeps only actual work', () => {
  const { plugin, snap, t } = fixture('ru');
  const now = Date.parse('2026-03-08T07:45:00Z'); // US spring transition
  snap.settings.defaultTimezone = 'America/New_York';
  snap.deliveries = [
    { id: 'yesterday', createdAt: '2026-03-08T04:59:59Z' },
    { id: 'midnight', createdAt: '2026-03-08T05:00:00Z' },
    { id: 'muted', createdAt: '2026-03-08T06:00:00Z', userReaction: 'muted' },
    { id: 'bad-date', createdAt: 'not-a-date' },
    { id: 'future', createdAt: '2026-03-08T10:00:00Z' },
  ];
  snap.approvals = [
    { id: 'later', status: 'pending', expiresAt: '2026-03-08T12:00:00Z' },
    { id: 'expired', status: 'pending', expiresAt: '2026-03-08T07:45:00Z' },
    { id: 'soon', status: 'pending', expiresAt: '2026-03-08T08:00:00Z' },
    { id: 'failed', status: 'approved', applicationStatus: 'apply_failed', decidedAt: '2026-03-08T07:02:00Z' },
  ];
  const mission = {
    botId: 'b', id: 'work', status: 'active', updatedAt: '2026-03-08T07:01:00Z',
    nextCheckAt: '2026-03-08T08:11:00Z', deadlineAt: '2026-03-10T00:00:00Z',
    assignment: { lastOutcome: 'progress', latestNote: 'One item checked' },
  };
  snap.missions = [mission, { ...mission, id: 'old', status: 'completed', updatedAt: '2026-02-01T10:00:00Z' }];
  snap.runningBotIds = { b: 'r1', c: 'r2', missing: 'r3' };
  const board = () => plugin.dotsTodayData(snap, t, now);
  const data = board();
  assert.deepEqual(Array.from(data.changes, row => row.id), ['failed', 'work', 'midnight']);
  assert.equal(data.changes[0].label, 'Не удалось применить');
  assert.equal(data.changes[1].note, 'One item checked');
  assert.equal(data.changes[1].time, '03:01');
  assert.equal(data.changes[2].time, '00:00');
  assert.deepEqual(Array.from(data.pending, row => row.id), ['soon', 'later']);
  assert.deepEqual(Array.from(data.running, row => row.id), ['b']);
  assert.deepEqual(Array.from(data.active, row => row.id), ['work']);
  assert.equal(data.next.stamp, mission.nextCheckAt);
  snap.globalPaused = true;
  assert.equal(board().running.length, 0);
  assert.equal(board().next.stamp, mission.deadlineAt);
  snap.settings.defaultTimezone = 'not-an-IANA-timezone';
  assert.ok(board().zone);
});

test('Today links exact records, opens work, and never approves from a summary', async () => {
  const { snap, t, calls, render, reset } = fixture();
  snap.approvals = [
    { id: 'other', title: 'Unrelated request', status: 'pending' },
    { id: 'one', title: 'Run one action', status: 'pending', riskTier: 'L4', tainted: true },
  ];
  snap.deliveries = ['Bulletin', 'Report'].map(title => ({ id: title, title, createdAt: new Date().toISOString() }));
  snap.botActivityByBot.b = { stage: 'read' };
  const today = render('DotsTodayView');
  assert.ok(today.has('What changed'));
  assert.ok(today.has('Data read requested'));
  const button = name => today.one(n => n.type === 'button' && n.props['aria-label'] === name);
  button('Stop current work for Birch').props.onClick();
  assert.deepEqual(calls, [['stop', 'b']]);
  assert.ok(!today.has(t('actions.approveOnce')));
  const rows = today.nodes.filter(n => n.props.className === 'dots-today-row');
  rows.find(n => JSON.stringify(n.children).includes('Bulletin')).props.onClick();
  reset();
  const inbox = render('InboxFeedView');
  assert.ok(inbox.has('Bulletin'));
  assert.ok(!inbox.has('Report'));
  rows.find(n => JSON.stringify(n.children).includes('Run one action')).props.onClick();
  reset();
  const review = () => render('ApprovalsView');
  assert.equal(snap.dotsTodayFocus.id, 'one');
  assert.ok(review().has('Run one action'));
  assert.ok(!review().has('Unrelated request'));
  assert.ok(review().has(t('security.taintBanner')));
  const approve = () => review().one(n => n.type === 'button' && n.children.includes(t('actions.approveOnce')));
  assert.equal(approve().props.disabled, true);
  review().one(n => n.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  assert.equal(approve().props.disabled, false);
  approve().props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls[1], ['challenge', 'one']);
  assert.deepEqual(structuredClone(calls[2]), ['decision', 'one', 'approved', '', { stepUpToken: 'test-only' }]);
  snap.approvals[1].status = 'approved';
  assert.ok(!review().has(t('actions.approveOnce')));
  assert.ok(!review().has('Unrelated request'));
  assert.ok(review().has(t('approvalStatus.approved')));
});

test('Expired approvals cannot be acted on even when linked directly', () => {
  const { snap, t, render } = fixture();
  snap.approvals = [{ id: 'expired', status: 'pending', expiresAt: '2000-01-01T00:00:00Z' }];
  snap.dotsTodayFocus = { id: 'expired', view: 'approvals' };
  const page = render('ApprovalsView');
  assert.ok(page.has(t('approvalStatus.expired')));
  assert.ok(!page.has(t('actions.approveOnce')));
  assert.ok(!page.has(t('actions.reject')));
});

test('Settings exposes each optional track and keeps a model draft across views and languages', async () => {
  const { snap, calls, render, plugin } = fixture();
  const page = () => render('DotsSettingsPage', 'studio');
  const visible = () => page().nodes.filter(n => n.props['data-dots-pane'] && !n.props.hidden)
    .map(n => n.props['data-dots-pane']);
  const choose = id => page().one(n => n.props['data-dots-section'] === id).props.onClick({ currentTarget: {} });
  assert.deepEqual(visible(), ['general']);
  choose('integrations');
  page().one(n => n.type === 'textarea').props.onChange({ target: { value: '[{' } });
  const save = () => page().one(n => n.type === 'button' && n.children.includes(plugin.LOCALES[snap.interfaceLanguage]['actions.save']));
  for (const id of ['trust', 'dive', 'remote', 'performance', 'autonomy', 'surfaces', 'models', 'alerts', 'voice', 'reset']) {
    choose(id);
    assert.deepEqual(visible(), [id]);
    assert.ok(save().props.disabled);
  }
  snap.interfaceLanguage = 'ru';
  page().one(n => n.props.className === 'dots-select dots-settings-select')
    .props.onChange({ currentTarget: {}, target: { value: 'integrations' } });
  assert.deepEqual(visible(), ['integrations']);
  assert.equal(page().tree.props.lang, 'ru');
  assert.equal(page().one(n => n.type === 'textarea').props.value, '[{');
  assert.deepEqual(calls, []);
  page().one(n => n.type === 'textarea').props.onChange({ target: { value: '[]' } });
  await save().props.onClick();
  assert.deepEqual(calls, [['save', { integrations: { models: { catalog: [] } } }]]);
});

test('A resolved approval cannot be submitted after an asynchronous step-up', async () => {
  const { store, snap, t, calls, render } = fixture('ru');
  const request = { id: 'key', status: 'pending', riskTier: 'L4' };
  snap.approvals = [request];
  let release;
  store.requestStepUp = () => new Promise(resolve => { release = resolve; });
  const button = () => render('ApprovalsView').one(n => n.type === 'button' && n.children.includes(t('actions.approveOnce')));
  render('ApprovalsView').one(n => n.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  button().props.onClick();
  assert.ok(button().props.disabled);
  store.state = { ...snap, approvals: [{ ...request, status: 'rejected' }] };
  release({ stepUpToken: 'test-only' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
});

test('Voice settings explain synthesis and cloud processing in both languages', () => {
  for (const [lang, text] of [['ru', /ИИ.*облачного.*провайдеру/], ['en', /AI-generated.*Cloud.*provider/]]) {
    const { render } = fixture(lang);
    const page = render('DotsSettingsPage', 'page');
    const disclosure = page.one(n => n.type?.name === 'DotsVoiceDisclosure');
    assert.match(disclosure.type(disclosure.props).children.join(' '), text);
    const hint = id => disclosure.type({ ...disclosure.props, engineId: id }).children.join(' ');
    assert.match(hint('openai-gpt-realtime-2.1-mini'), lang === 'ru' ? /перефразировать/ : /rephrase/);
    assert.doesNotMatch(hint('browser-webspeech'), /Realtime/);
  }
});

test('First run can open preferences without creating a bot or enabling any feature', () => {
  const { snap, render, t, reset, calls } = fixture();
  snap.bots = [];
  snap.selectedBotId = null;
  const first = render('DotsStudioPage');
  assert.ok(first.nodes.some(n => n.type?.name === 'FirstMeetOnboarding'));
  first.one(n => n.type === 'button' && n.children.includes(t('settings.title'))).props.onClick();
  reset();
  const next = render('DotsStudioPage');
  assert.ok(next.nodes.some(n => n.type?.name === 'DotsSettingsPage'));
  assert.ok(!next.nodes.some(n => n.type === 'aside'));
  assert.deepEqual(calls, []);
});

test('Settings leaves no hidden vault panel when switching categories', () => {
  const { render } = fixture();
  const page = () => render('DotsSettingsPage', 'studio');
  const choose = id => page().one(n => n.props['data-dots-section'] === id).props.onClick({ currentTarget: {} });
  choose('integrations');
  page().one(n => n.type === 'details' && n.props.onToggle).props.onToggle({ currentTarget: { open: true } });
  assert.ok(page().nodes.some(n => n.type?.name === 'AuthVaultPanel'));
  choose('trust');
  assert.ok(!page().nodes.some(n => n.type?.name === 'AuthVaultPanel'));
  choose('general');
  assert.ok(!page().nodes.some(n => n.props.className === 'dots-settings-extension'));
});

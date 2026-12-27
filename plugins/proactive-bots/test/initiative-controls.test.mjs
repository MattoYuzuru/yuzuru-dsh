import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createInitiative } from '../core/autonomy/initiative.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';

const source = readFileSync(new URL('../client/src/05x-autonomy-initiative.js', import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the source components with minimal host hooks and the real owner handler.
// No browser, profile or React package required.
async function mount(name, props, document = {}) {
  const state = [];
  let i = 0;
  let initial = true;
  const effects = [];
  const scope = {
    h: (type, attrs, ...children) => ({ type, attrs, children }),
    SmallIcon() {}, document,
    useState(value) {
      const index = i++;
      if (initial) state[index] = value;
      return [state[index], x => { state[index] = typeof x === 'function' ? x(state[index]) : x; }];
    },
    useRef(value) { const index = i++; return state[index] ??= { current: value }; },
    useEffect(effect) { if (initial) effects.push(effect); },
    dotsText: (lang, en, ru) => lang === 'ru' ? ru : en,
    formatDateTime: iso => iso,
  };
  vm.runInNewContext(source, scope);
  scope[name](props);
  initial = false;
  const cleanup = effects.map(fn => fn());
  await flush();
  i = 0;
  const view = scope[name](props);
  for (const fn of cleanup) fn?.();
  function find(node, type) {
    if (!node?.type) return [];
    return [...(node.type === type ? [node] : []), ...node.children.flatMap(n => find(n, type))];
  }
  return { view, all: type => find(view, type) };
}

test('owner can enable local preparation, navigate, hide and restore from EN/RU controls', async t => {
  const sqliteStore = new SqliteDendremStore();
  const bots = [{ id: 'dot', status: 'active', name: 'Research' }];
  const missions = [{
    id: 'sample', botId: 'dot', title: 'Inspect design', revision: 1, status: 'active',
    assignment: { version: 1, cadenceMinutes: 60, activatedAt: '2025-01-01T10:00:00Z' },
    steps: [{ status: 'done', title: 'Find examples', artifactRefs: ['local'] },
      { status: 'pending', title: 'Compare designs' }, { status: 'pending', title: 'Write report' }],
    deadlineAt: '2025-01-01T15:00:00Z', nextCheckAt: '2025-01-01T14:00:00Z',
  }];
  const repository = { listBots: async () => bots, listMissions: async () => missions };
  const api = createInitiative({ sqliteStore, repository }, { clock: () => new Date('2025-01-01T13:00:00Z') });
  t.after(() => { api.dispose(); sqliteStore.close(); });
  const calls = [];
  const store = {
    api: async (path, request = {}) => {
      const url = new URL(path, 'http://localhost');
      calls.push([url.pathname, url.searchParams.get('area') ?? request.body?.area]);
      return api.handle({ method: 'GET', query: url.searchParams, ...request });
    },
  };
  const props = { snap: { bots, missions }, store, t: 'ru' };
  const controls = () => mount('DotsInitiative', props);
  assert.equal((await mount('DotsAnticipation', props)).view, null);
  const settings = await controls();
  assert.equal(settings.all('option').length, 5);
  assert.equal(settings.all('select')[0].attrs.value, 'off');
  settings.all('select')[0].attrs.onChange({ target: { value: 'prepare' } });
  await flush();
  assert.equal((await controls()).all('select')[0].attrs.value, 'prepare');
  const focus = [];
  const dashboard = await mount('DotsAnticipation', props, {
    getElementById(id) { return { focus() { focus.push(id); } }; },
  });
  assert.equal(dashboard.all('article').length, 1);
  assert.equal(dashboard.all('li').length, 3);
  assert.match(JSON.stringify(dashboard.view), /План и проверка/);
  assert.match(JSON.stringify(dashboard.view), /2025-01-01T14:00:00.000Z/);
  dashboard.all('button')[0].attrs.onClick();
  assert.deepEqual(focus, ['dots-assignment-sample']);
  dashboard.all('button')[1].attrs.onClick();
  await flush();
  assert.equal((await mount('DotsAnticipation', props)).view, null);
  const hidden = await controls();
  assert.match(JSON.stringify(hidden.view), /Вернуть скрытые/);
  hidden.all('button')[0].attrs.onClick();
  await flush();
  const restored = await mount('DotsAnticipation', { ...props, t: 'en' });
  assert.match(JSON.stringify(restored.view), /Draft plan and review/);
  assert.equal(restored.all('article').length, 1);
  assert.ok(calls.every(([url, area]) => url === '/api/proactive-bots/autonomy' && area === 'initiative'));
  const stale = await mount('DotsAnticipation', { ...props, snap: { bots, missions: [{ ...missions[0], revision: 2 }] } });
  assert.equal(stale.view, null);
  const paused = await mount('DotsAnticipation', { ...props, snap: { bots, missions, globalPaused: true } });
  assert.equal(paused.view, null);
});

test('owner sees localised failure without internal server error contents', async () => {
  const props = { store: { api: async () => { throw new Error('private payload'); } }, snap: {}, t: 'ru' };
  const rendered = await mount('DotsInitiative', props);
  assert.match(JSON.stringify(rendered.view), /Подсказки недоступны/);
  assert.doesNotMatch(JSON.stringify(rendered.view), /private payload/);
});

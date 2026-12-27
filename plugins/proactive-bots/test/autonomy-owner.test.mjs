import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { createFeature } from '../core/features/autonomy.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { instantiateTemplate } from '../core/domain/templates.js';

// Real component callbacks and owner requests, with host rendering replaced by
// a keyed hook store. Browser layout and provider quality require separate checks.
function mount(store, clock) {
  const state = new Map(), nodes = [];
  let component = '', cursor = 0, effects = [];
  function slot(initial) {
    const id = component + ':' + cursor++;
    if (!state.has(id)) state.set(id, typeof initial === 'function' ? initial() : initial);
    return id;
  }
  const dom = {
    Date: class extends Date { static now() { return +clock(); } },
    h(type, props, ...children) { return { type, props: props ?? {}, children }; },
    useState(initial) {
      const id = slot(initial);
      return [state.get(id), next => state.set(id, typeof next === 'function' ? next(state.get(id)) : next)];
    },
    useRef(value) { return state.get(slot({ current: value })); },
    useEffect(fn, deps) {
      const key = slot(null);
      if (JSON.stringify(deps) !== state.get(key)) { state.set(key, JSON.stringify(deps)); effects.push(fn); }
    },
    dotsText: (t, en, ru) => t === 'ru' ? ru : en,
    formatDateTime: value => value,
  };
  const load = name => readFileSync(new URL('../client/src/' + name, import.meta.url), 'utf8');
  const helper = load('04-store.js').split('function upsertById')[1].split('class DotsClientStore')[0];
  const ui = runInNewContext(load('02-helpers.js') + '\nfunction upsertById' + helper + load('05x-autonomy-assignments.js') + '\nDotsAssignments', dom);
  function visit(node) {
    if (!node?.type) return;
    if (typeof node.type === 'function') {
      component = node.type.name + (node.props.key || '');
      cursor = 0;
      return visit(node.type(node.props));
    }
    nodes.push(node);
    node.children.forEach(visit);
  }
  function render(props = {}) {
    nodes.length = 0;
    effects = [];
    visit(dom.h(ui, { store, snap: store.state, t: 'en', ...props }));
    effects.forEach(fn => fn());
    return {
      nodes,
      button(label) { return nodes.find(n => n.type === 'button' && n.children.includes(label)); },
      input(label) { return nodes.find(n => n.props['aria-label'] === label); },
      has(text) { return nodes.some(n => n.children.includes(text)); },
    };
  }
  return render;
}

async function setup(t, clock = () => new Date()) {
  const repository = new MemoryProactiveRepository({ clock });
  const eventBus = new ProactiveEventBus();
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:' });
  const result = 'Two variants differ in duration';
  const botRunner = { async executeTick({ runId, missionId, bot }) {
    return { run: { id: runId, missionId, botId: bot.id, status: 'completed' },
      assignmentOutput: JSON.stringify({ outcome: 'submitted', note: result, refs: [] }) };
  } };
  const runtime = createFeature({ repository, botRunner, eventBus, sqliteStore });
  const bot = await repository.saveBot(instantiateTemplate('choice-guide', { status: 'active' }).manifest);
  const store = {
    state: { bots: [bot], missions: [] },
    setState(fn) { this.state = fn(this.state); },
    async api(path, request = { method: 'GET' }) {
      const url = new URL(path, 'https://test.invalid');
      assert.equal(url.pathname, '/api/proactive-bots/autonomy');
      return runtime.handle({ ...structuredClone(request), query: url.searchParams });
    },
    async loadMissions() { this.state.missions = await repository.listMissions(); },
  };
  eventBus.subscribeTopic('mission/updated', ({ payload: { mission } }) => {
    store.state.missions = [mission, ...store.state.missions.filter(m => m.id !== mission.id)];
  });
  t.after(async () => { await runtime.dispose(); sqliteStore.close(); await repository.close(); });
  await runtime.start();
  return { runtime, store, render: mount(store, clock), result, bot };
}

test('Today owner screen drives creation, pause, edit, manual step and acceptance across a language switch', async t => {
  const { runtime, store, render, result } = await setup(t);
  const click = async label => {
    const button = render().button(label);
    assert.ok(button && !button.props.disabled, 'enabled ' + label);
    await button.props.onClick();
  };
  const fill = (label, value) => render().input(label).props.onChange({ target: { value } });
  await click('New assignment');
  assert.equal(render().button('Schedule').props.disabled, true);
  fill('Title', 'Compare');
  fill('Goal and constraints', 'Work only with these descriptions');
  fill('Acceptance criteria · one per line', 'Time difference\nTime difference');
  assert.equal(render().button('Schedule').props.disabled, true);
  fill('Acceptance criteria · one per line', 'Time difference');
  await click('Hourly');
  assert.equal(render({ t: 'ru' }).input('Название').props.value, 'Compare');
  await click('Schedule');
  const created = store.state.missions[0];
  assert.equal(created.assignment.cadenceMinutes, 60);
  assert.equal(created.status, 'active');
  assert.equal(render().nodes.filter(n => n.props.id === 'dots-assignment-' + created.id).length, 1);
  await click('Pause…');
  await click('Pause');
  await click('Edit');
  fill('Title', 'Updated');
  await click('Save changes');
  assert.equal(store.state.missions[0].title, 'Updated');
  await click('Resume');
  await click('Run one step');
  await runtime.assignments.idle();
  assert.ok(render().has(result));
  assert.equal(store.state.missions[0].assignment.lastOutcome, 'review');
  await click('Accept result');
  assert.ok(render().has('Accepted'));
  assert.equal(store.state.missions[0].status, 'completed');
  assert.equal(render().button('Resume'), undefined);
});

test('assignment editor, deadline, timed pause and subsequent edit all use the configured timezone', async t => {
  const { store, render } = await setup(t);
  store.state.settings = { defaultTimezone: 'Asia/Kathmandu' };
  const y = new Date().getUTCFullYear() + 2;
  const fill = (label, value) => render().input(label).props.onChange({ target: { value } });
  render().button('New assignment').props.onClick();
  fill('Title', 'Review');
  fill('Goal and constraints', 'Review the provided schedule');
  fill('Acceptance criteria · one per line', 'Confirm timing');
  fill('Start · blank for now', y + '-01-02T00:15');
  fill('Deadline (optional)', y + '-01-02T12:15');
  await render().button('Schedule').props.onClick();
  assert.equal(store.state.missions[0].assignment.startAt, y + '-01-01T18:30:00.000Z');
  assert.equal(store.state.missions[0].deadlineAt, y + '-01-02T06:30:00.000Z');
  render().button('Pause…').props.onClick();
  const pause = render().nodes.find(n => n.props.type === 'datetime-local');
  pause.props.onChange({ target: { value: y + '-01-02T04:15' } });
  await render().button('Pause').props.onClick();
  assert.equal(store.state.missions[0].assignment.pauseUntil, y + '-01-01T22:30:00.000Z');
  render().button('Edit').props.onClick();
  assert.equal(render().input('Start · blank for now').props.value, y + '-01-02T00:15');
  assert.equal(render().input('Deadline (optional)').props.value, y + '-01-02T12:15');
});

test('one API surface isolates assignments, lookahead and learning, with creation and cancellation through Today', async t => {
  const { runtime, store, render, bot } = await setup(t);
  const path = '/api/proactive-bots/autonomy';
  const post = body => store.api(path, { method: 'POST', body });
  assert.equal((await store.api(path + '?area=dreams&botId=' + bot.id)).enabled, false);
  assert.equal((await store.api(path + '?area=initiative')).profiles[0].style, 'off');
  await assert.rejects(post({ area: '__proto__', action: 'create' }), /Unknown autonomy area/);
  const created = await post({ area: 'assignments', action: 'create', title: 'Check a claim', botId: bot.id,
    objective: 'Check a draft', successCriteria: ['Clarify terminology'] });
  render({ focusMissionId: created.mission.id });
  render({ focusMissionId: created.mission.id }).button('Cancel assignment').props.onClick();
  await render({ focusMissionId: created.mission.id }).button('Confirm cancellation').props.onClick();
  assert.equal((await store.api(path + '?area=assignments')).assignments[0].status, 'cancelled');
  await runtime.reset();
  assert.equal((await store.api(path + '?area=initiative')).profiles[0].style, 'off');
  await runtime.dispose();
  await assert.rejects(post({ area: 'assignments', action: 'create' }), /disposed/);
});

test('timezone changes cannot silently reinterpret an open draft, edited instant or timed pause', async t => {
  const { store, render } = await setup(t);
  const year = new Date().getUTCFullYear() + 2;
  const zone = defaultTimezone => { store.state.settings = { defaultTimezone }; };
  const fill = (label, value) => render().input(label).props.onChange({ target: { value } });
  zone('Asia/Kathmandu');
  render().button('New assignment').props.onClick();
  fill('Title', 'Review');
  fill('Goal and constraints', 'Review the provided schedule');
  fill('Acceptance criteria · one per line', 'Confirm timing');
  fill('Start · blank for now', year + '-01-02T00:15');
  fill('Deadline (optional)', year + '-01-02T12:15');
  zone('UTC');
  await render().button('Schedule').props.onClick();
  const original = store.state.missions[0];
  assert.equal(original.assignment.startAt, year + '-01-01T18:30:00.000Z');
  assert.equal(original.deadlineAt, year + '-01-02T06:30:00.000Z');
  render().button('Edit').props.onClick();
  fill('Title', 'Updated');
  zone('Europe/Berlin');
  await render().button('Save changes').props.onClick();
  assert.equal(store.state.missions[0].assignment.startAt, original.assignment.startAt);
  assert.equal(store.state.missions[0].deadlineAt, original.deadlineAt);
  render().button('Pause…').props.onClick();
  render().nodes.find(n => n.props.type === 'datetime-local').props.onChange({ target: { value: year + '-01-02T02:00' } });
  zone('America/Chicago');
  await render().button('Pause').props.onClick();
  assert.equal(store.state.missions[0].assignment.pauseUntil, year + '-01-02T01:00:00.000Z');
});

test('Today warns when the last step cannot start before the deadline and explains disabled scheduling', async t => {
  const { store, render } = await setup(t);
  const year = new Date().getUTCFullYear() + 2;
  const fill = (label, value) => render().input(label).props.onChange({ target: { value } });
  render().button('New assignment').props.onClick();
  fill('Title', 'Review');
  fill('Goal and constraints', 'Review the schedule');
  fill('Acceptance criteria · one per line', 'Confirm timing\nCompare plans');
  fill('Start · blank for now', year + '-01-02T12:00');
  fill('Deadline (optional)', year + '-01-03T12:00');
  const warning = /last step cannot start/;
  const warns = () => render().nodes.some(n => n.props.role === 'alert' && warning.test(n.children.join(' ')));
  assert.ok(warns());
  render().button('Hourly').props.onClick();
  assert.equal(warns(), false);
  store.state.globalPaused = true;
  assert.equal(render().button('Schedule').props.disabled, true);
  assert.equal(render().button('Save draft').props.disabled, false);
  assert.ok(render().has('Runs paused. You can save a draft.'));
});

test('trip interval is a preview-only edit, with an exclusive deadline and a lower bound', async t => {
  const { store, render } = await setup(t);
  const year = new Date().getUTCFullYear() + 1;
  const fill = (label, value) => render().input(label).props.onChange({ target: { value } });
  const click = label => render().button(label).props.onClick();
  const interval = 'Minutes between steps · 15 to 43,200';
  const date = year + '-03-08T';
  const deadline = 'Deadline (optional)';
  click('New assignment');
  fill('Title', 'Trip');
  fill('Goal and constraints', 'Get ready');
  fill('Acceptance criteria · one per line', 'Packing list\nRoute\nDay plan');
  fill('Start · blank for now', date + '11:00');
  fill(deadline, date + '11:30');
  fill(interval, '120');
  const suggestions = () => render().nodes.filter(n => n.type === 'button' && /^Try /.test(n.children[0]));
  assert.equal(suggestions().length, 0, '15 + 15 would exactly hit the deadline');
  fill(deadline, date + '14:30');
  assert.equal(suggestions().length, 1);
  click('Try 90 min');
  assert.equal(render().input(interval).props.value, '90');
  assert.equal(suggestions().length, 0);
  assert.equal(store.state.missions.length, 0);
  fill(interval, '120');
  await click('Schedule');
  assert.equal(store.state.missions[0].assignment.cadenceMinutes, 120);
  assert.ok(render().has('Check the schedule'));
  if (!render().button('Edit')) click('Details');
  assert.ok(render().nodes.some(n => n.children.join(' ').includes('Last step starts no earlier than')));
  click('Edit');
  click('Try 90 min');
  assert.equal(store.state.missions[0].assignment.cadenceMinutes, 120);
  await click('Save changes');
  assert.equal(store.state.missions[0].assignment.cadenceMinutes, 90);
  assert.equal(render().has('Check the schedule'), false);
});

test('editing the last pending step previews the same start as the scheduler after submission and resume', async t => {
  const date = '2030-01-02T';
  let now = date + '10:00:00Z';
  const { runtime, store, render } = await setup(t, () => new Date(now));
  const click = label => render().button(label).props.onClick();
  const fill = (label, value) => render().input(label).props.onChange({ target: { value } });
  const alert = () => render().nodes.find(n => n.props.role === 'alert')?.children.join(' ');
  const start = 'Start · blank for now', due = 'Deadline (optional)';
  const next = () => store.state.missions[0].nextCheckAt;
  click('New assignment');
  fill('Title', 'Compare');
  fill('Goal and constraints', 'Compare two plans');
  fill('Acceptance criteria · one per line', 'Time\nPrice');
  fill(start, date + '09:00');
  await click('Schedule');
  await click('Run one step');
  await runtime.assignments.idle();
  now = date + '10:15:00Z';
  assert.equal(next(), '2030-01-03T10:00:00.000Z');
  click('Edit');
  fill(due, date + '18:00');
  assert.match(alert(), /last step cannot start.*10:00/);
  assert.equal(render().nodes.some(n => n.type === 'button' && /^Try /.test(n.children[0])), false);
  assert.equal(store.state.missions[0].deadlineAt, null);
  await click('Save changes');
  assert.equal(next(), '2030-01-03T10:00:00.000Z');
  assert.ok(render().has('Check the schedule'));
  click('Edit');
  click('Hourly');
  assert.equal(alert(), undefined);
  fill(due, date + '11:00');
  assert.match(alert(), /last step cannot start.*11:00/);
  fill(due, date + '11:01');
  assert.equal(alert(), undefined, 'count from submission, not the current time');
  assert.equal(next(), '2030-01-03T10:00:00.000Z');
  await click('Save changes');
  assert.equal(next(), date + '11:00:00.000Z');
  assert.equal(render().has('Check the schedule'), false);
  click('Edit');
  click('Daily');
  assert.match(alert(), /last step cannot start/);
  fill(start, date + '10:45');
  assert.equal(alert(), undefined, 'new start wins over a simultaneous cadence change');
  await click('Save changes');
  assert.equal(next(), date + '10:45:00.000Z');
  await click('Pause…');
  await click('Pause');
  await click('Resume');
  click('Edit');
  click('Every 6 h');
  assert.equal(alert(), undefined, 'resume cuts off the old submission');
  await click('Save changes');
  assert.equal(next(), date + '10:45:00.000Z');
});

test('with two steps left, count the interval after the saved next check, excluding the deadline itself', async t => {
  const date = '2030-01-02T';
  const { runtime, store, render, bot } = await setup(t, () => new Date(date + '10:00:00Z'));
  await store.api('/api/proactive-bots/autonomy', { method: 'POST', body: {
    area: 'assignments', action: 'create', botId: bot.id, activate: true, cadenceMinutes: 60,
    title: 'Plans', objective: 'Compare three plans', successCriteria: ['Price', 'Timing', 'Summary'],
  } });
  await runtime.assignments.tick();
  await runtime.assignments.idle();
  assert.equal(store.state.missions[0].nextCheckAt, date + '11:00:00.000Z');
  render().button('Details').props.onClick();
  render().button('Edit').props.onClick();
  const warnAt = time => {
    render().input('Deadline (optional)').props.onChange({ target: { value: date + time } });
    return render().nodes.some(n => n.props.role === 'alert' && n.children.join(' ').includes('last step cannot start'));
  };
  assert.equal(warnAt('12:00'), true);
  assert.equal(warnAt('12:01'), false);
  render().button('Every 6 h').props.onClick();
  assert.equal(warnAt('22:00'), true);
  assert.equal(warnAt('22:01'), false);
});

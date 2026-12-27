import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { LaneManager } from '../core/execution/lane-manager.js';

const source = (await Promise.all(['04-store', '06-bot-workspace']
  .map(name => readFile(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8')))).join('\n');
const botId = 'one';
const bot = { id: botId, modelRouting: { maxParallelWorkers: 1,
  pinnedRoute: { provider: 'qwen-token-plan-individual', model: 'deepseek-v4.1-flash' } } };

function client(now = Date.now, english = false) {
  const { DotsClientStore, ActiveResearchLanesBar } = runInNewContext(
    source + '\n({ DotsClientStore, ActiveResearchLanesBar })', {
      API: { LANES: '/lanes' }, DEFAULT_TTS_ENGINES: [], DOTS_LANGUAGE_PREF: '', normalizeDotsLanguage: lang => lang,
      Date: { now, parse: Date.parse },
      resolveDotsTranslator: (_, t) => t, dotsText: (_, en, ru) => english ? en : ru, tpl: text => text,
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect() {}, h: (type, props, ...children) => ({ type, props, children }),
      SmallIcon: 'icon', Badge: 'badge', formatDurationSec: n => n + ' с', dotsActivityName: (_, name) => name,
    });
  const t = key => key;
  const store = new DotsClientStore({ t });
  const draw = () => ActiveResearchLanesBar({ group: store.state.activeLanesByBot[botId], botId, store, t });
  return { store, draw };
}

test('work timers start at admission and queue, overlap and partial failures stay visible until the group ends', () => {
  let now = 15_000;
  const { store, draw } = client(() => now);
  const initial = {
    botId, groupId: 'live', status: 'running', createdAt: new Date(5000).toISOString(),
    targets: { queue: 2500, lane: 45000, research: 90000, synthesis: 20000 },
    lanes: [
      { laneId: 'a', title: 'Сроки', status: 'running', queuedAtMs: 8000, startedAtMs: 9000, admittedAtMs: null },
      { laneId: 'b', title: 'Цены', status: 'failed' },
      { laneId: 'c', title: 'Отзывы', status: 'cancelled', queuedAtMs: 12000, admittedAtMs: null, finishedAtMs: 14000 },
    ],
  };
  const update = changes => {
    store.applyFrame({ type: 'lanes/updated', payload: { group: { ...initial, ...changes } } });
    return JSON.stringify(draw());
  };
  const first = update({});
  assert.match(first, /Готово 0\/3 · Ошибок 1 · Отменено 1/);
  assert.match(first, /queued · 7 с/);
  assert.match(first, /Цель 2,5 с/);
  assert.match(first, /lanes.cancel · 1\. Сроки/);
  assert.match(first, /"role":"timer".*?"10 с"/);
  assert.doesNotMatch(first, /failed · 0 с|cancelled · 2 с/);
  now += 2000;
  const lanes = [...initial.lanes];
  lanes[0] = { ...lanes[0], admittedAtMs: 15000, queueMs: 7000 };
  const started = update({ lanes, createdAt: undefined });
  assert.match(started, /В очереди 7 с · В работе 2 с/);
  assert.match(started, /"role":"timer".*?"12 с"/);
  assert.doesNotMatch(started, /running · 8 с/);
  now += 46000;
  assert.match(JSON.stringify(draw()), /Цель 45 с/);
  lanes[0] = { ...lanes[0], status: 'completed', elapsedMs: 48000, finishedAtMs: now };
  const completed = update({ lanes });
  assert.match(completed, /Готово 1\/3 · Ошибок 1 · Отменено 1/);
  assert.equal(store.hasActiveLanes(botId), true);
  assert.match(update({ lanes, synthesizing: true, synthesisStartedAtMs: null }), /Жду очереди на общий ответ/);
  const synthesisStartedAtMs = now;
  now += 21000;
  const synthesizing = update({ lanes, synthesizing: true, synthesisStartedAtMs });
  assert.match(synthesizing, /Собираю общий ответ/);
  assert.match(synthesizing, /Сводка 21 с · Цель 20 с/);
  assert.match(synthesizing, /В очереди 7 с · В работе 48 с/);
  assert.doesNotMatch(update({ lanes, synthesizing: true, synthesisStartedAtMs: now }), /Дольше плана/);
  now += 12000;
  assert.match(JSON.stringify(draw()), /Всего · Цель 90 с/);
  assert.equal(update({ status: 'completed', lanes }), 'null');
});

test('legacy groups omit unmeasured timers, retain the English status and do not invent deadlines', () => {
  const { store, draw } = client(() => 15000, true);
  store.applyFrame({ type: 'lanes/updated', payload: { group: {
    groupId: 'legacy', botId, status: 'running', lanes: [
      { laneId: 'a', title: 'Cost', status: 'queued' },
      { laneId: 'b', title: 'Location', status: 'running', startedAtMs: 2000 },
      { laneId: 'c', title: 'Trip', status: 'cancelled' },
    ],
  } } });
  const shown = JSON.stringify(draw());
  assert.match(shown, /Subtasks · Done 0\/3 · Cancelled 1/);
  assert.match(shown, /running · 13 с/);
  assert.doesNotMatch(shown, /queued · 0|cancelled · 0|Goal|NaN/);
});

test('live lane events retain the synthesis phase and a new lane until actual terminal publication', { timeout: 3000 }, async t => {
  const { store, draw } = client();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const extra = Promise.withResolvers(), resume = Promise.withResolvers();
  let syntheses = 0;
  const manager = new LaneManager({
    botRunner: { async invokeIsolatedWorker({ runId }) {
      if (runId.includes('_synth_') && ++syntheses === 1) { entered.resolve(); await release.promise; }
      if (runId.includes('_L3_')) { extra.resolve(); await resume.promise; }
      return { text: 'Проверено' };
    } },
    eventBus: { publish(type, payload) { store.applyFrame({ type, payload }); } },
  });
  t.after(() => { manager.dispose(); release.resolve(); resume.resolve(); });
  const { group, donePromise } = await manager.launchGroup({ bot, originalPrompt: 'Сравни', lanes: ['Цена', 'Сроки'] });
  await entered.promise;
  assert.equal(store.hasActiveLanes(botId), true);
  assert.match(JSON.stringify(draw()), /Собираю общий ответ/);
  await manager.addLane({ botId, groupId: group.groupId, title: 'Гарантия', objective: 'Сравни гарантии' });
  release.resolve();
  await extra.promise;
  const revised = JSON.stringify(draw());
  assert.match(revised, /Гарантия/);
  assert.doesNotMatch(revised, /Собираю общий ответ/);
  resume.resolve();
  assert.equal((await donePromise).status, 'completed');
  assert.equal(syntheses, 2);
  assert.equal(store.hasActiveLanes(botId), false);
  assert.equal(draw(), null);
  store.applyFrame({ type: 'lanes/updated', payload: { group } });
  assert.equal(draw(), null);
});

test('a late cancellation receipt cannot replace synthesis with the old group state or mix queue and work time', async () => {
  const { store, draw } = client();
  const group = {
    botId, groupId: 'live', status: 'running',
    lanes: [{ laneId: 'lane_1', status: 'completed', elapsedMs: 2000, queueMs: 7000 },
      { laneId: 'lane_2', status: 'running' }],
  };
  const apply = group => store.applyFrame({ type: 'lanes/updated', payload: { group } });
  apply(group);
  const gate = Promise.withResolvers();
  store.api = () => gate.promise;
  const pending = store.cancelLane(botId, 'lane_2');
  const result = { ...group, lanes: [group.lanes[0], { ...group.lanes[1], status: 'cancelled' }] };
  apply({ ...result, synthesizing: true });
  gate.resolve({ group: result });
  await pending;
  const visible = JSON.stringify(draw());
  assert.match(visible, /Собираю общий ответ/);
  assert.match(visible, /В очереди 7 с · В работе 2 с/);
});

test('the Russian and English composer prompts address the displayed lane by its original number', async t => {
  const manager = new LaneManager({ botRunner: { invokeIsolatedWorker: () => new Promise(() => {}) } });
  t.after(() => manager.dispose());
  const { donePromise } = await manager.launchGroup({ bot, originalPrompt: 'Сравни', lanes: ['Цена', 'Сроки'] });
  for (const language of ['ru', 'en']) {
    const locale = JSON.parse(await readFile(new URL('../locale/' + language + '.json', import.meta.url), 'utf8'));
    const text = locale.ui['lanes.steerPrompt'].replace('{n}', '2') + '2027';
    const result = await manager.tryHandleMidFlightSteering({ bot, text });
    assert.equal(result.kind, 'steer');
    assert.equal(result.result.note.laneId, 'lane_2');
  }
  await manager.cancelAll();
  await donePromise;
});

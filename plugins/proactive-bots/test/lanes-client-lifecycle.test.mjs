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

function client() {
  const { DotsClientStore, ActiveResearchLanesBar } = runInNewContext(
    source + '\n({ DotsClientStore, ActiveResearchLanesBar })', {
      API: { LANES: '/lanes' }, DEFAULT_TTS_ENGINES: [], DOTS_LANGUAGE_PREF: '', normalizeDotsLanguage: lang => lang,
      resolveDotsTranslator: (_, t) => t, dotsText: (_, en, ru) => ru, tpl: text => text,
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect() {}, h: (type, props, ...children) => ({ type, props, children }),
      SmallIcon: 'icon', Badge: 'badge', formatDurationSec: n => n + ' с', dotsActivityName: (_, name) => name,
    });
  const t = key => key;
  const store = new DotsClientStore({ t });
  const draw = () => ActiveResearchLanesBar({ group: store.state.activeLanesByBot[botId], botId, store, t });
  return { store, draw };
}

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

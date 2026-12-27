// Called only by autonomy-restart.test.mjs. Each invocation has a fresh runtime,
// a synthetic file-backed DSH domain, the real Dots repository and real BotRunner.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFeature } from '../core/features/autonomy.js';
import { createProactiveBotsRuntime } from '../index.js';
import { DomainProactiveRepository } from '../core/storage/domain-repository.js';
import { instantiateTemplate } from '../core/domain/templates.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { CashGuard } from '../core/execution/cash-guard.js';

const day = Number(process.argv[2]);
const competition = process.argv[3] === 'competition';
const dir = process.env.HOME;
assert.ok(dir && existsSync(join(dir, 'fixture.json')) && Number.isInteger(day));
const epoch = Date.parse('2026-03-24T09:00:00Z');
const at = n => new Date(epoch + n * 86_400_000);
let elapsed = 0;
const clock = () => new Date(+at(day) + elapsed);
const domain = { table(name) {
  const path = join(dir, name + '.json');
  const records = new Map(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : []);
  const flush = () => writeFileSync(path, JSON.stringify([...records]), { mode: 0o600 });
  return {
    get: k => structuredClone(records.get(k)), keys: () => records.keys(), entries: () => records.entries(),
    async put(k, v) { records.set(k, structuredClone(v)); flush(); },
    async delete(k) { const result = records.delete(k); flush(); return result; },
  };
}, async close() {} };
const repository = new DomainProactiveRepository(domain, null, { clock });
const cashGuard = new CashGuard({ clock });
const runtime = await createProactiveBotsRuntime({}, { skipDefaultPrimeBootstrap: true }, {
  repository, clock, dbPath: join(dir, 'brain.sqlite'), env: { DSH_DOTS_DATA_DIR: dir },
  cashGuard, modelRouter: new ModelRouter({ cashGuard }),
  featureFactories: { autonomy: createFeature },
  async workerInvoker({ prompt, runId, readOnly }) {
    assert.equal(readOnly, true);
    const { currentCriterion: index, objective } = JSON.parse(prompt.split('\n')[1]);
    if (objective === 'Count a different series.') {
      assert.equal(competition, true);
      assert.equal(day, 4);
      assert.equal(elapsed, 0);
      assert.doesNotMatch(prompt, /Minimum 4|Maximum 19|Compute summary statistics/);
      const count = JSON.parse(readFileSync(join(dir, 'extra.json'), 'utf8')).length;
      appendFileSync(join(dir, 'runs.txt'), [day, 'count', runId].join(' ') + '\n');
      return { bodyMarkdown: JSON.stringify({ outcome: 'submitted', note: 'Count ' + count, refs: [] }),
        tokensIn: 100, tokensOut: 20 };
    }
    assert.doesNotMatch(prompt, /Count 3|Count a different series/);
    appendFileSync(join(dir, 'runs.txt'), [day, index, runId].join(' ') + '\n');
    if (day === 10) process.exit(62); // abrupt loss after admission, before a result
    const values = JSON.parse(readFileSync(join(dir, 'fixture.json'), 'utf8'));
    if (index >= 2) assert.match(prompt, /Minimum 4/);
    if (index >= 3) assert.match(prompt, /Maximum 19/);
    const low = Math.min(...values), high = Math.max(...values);
    const note = ['', 'Minimum ' + low, 'Maximum ' + high, 'Range ' + (high - low)][index];
    return { bodyMarkdown: JSON.stringify({ outcome: 'submitted', note, refs: [] }), tokensIn: 100, tokensOut: 20 };
  },
});
const feature = runtime.features?.autonomy ?? createFeature(runtime, { clock });
if (!runtime.features?.autonomy) await feature.start();
const api = body => feature.handle({ method: 'POST', body });
const control = (m, action, changes) => api({ action, missionId: m.id, expectedRevision: m.revision, ...changes });
try {
  if (day === 0) {
    const bundle = instantiateTemplate('choice-guide', { id: 'dot', status: 'active', schedule: 'manual',
      modelRouting: { primary: { provider: 'qwen-token-plan-individual', model: 'deepseek-v4.1-flash' } } }, { now: clock() });
    await repository.saveBot(bundle.manifest);
    await repository.saveSoul(bundle.soul);
    await api({ action: 'create', botId: 'dot', title: 'Compare the observations',
      objective: 'Compute summary statistics of a supplied synthetic series.',
      successCriteria: ['Minimum', 'Maximum', 'Range'], cadenceMinutes: 1440,
      activate: true, startAt: at(1).toISOString(), deadlineAt: at(14).toISOString() });
  }
  await feature.assignments.idle();
  const original = async () => (await repository.listMissions()).find(m => m.title === 'Compare the observations');
  let m = await original();
  if (competition && day === 1) {
    // Arrives after the first checkpoint. On the next restart the older job
    // has been due for two days, this one has just one polling slot left.
    await api({ action: 'create', botId: 'dot', title: 'Count observations',
      objective: 'Count a different series.', successCriteria: ['Number of measurements'],
      activate: true, startAt: at(3).toISOString(), deadlineAt: new Date(+at(4) + 25_000).toISOString() });
  }
  if (competition && day >= 4) {
    const extra = (await repository.listMissions()).find(m => m.title === 'Count observations');
    assert.equal(extra.assignment.runCount, 1);
    assert.equal(extra.steps[0].checkpointNote, 'Count 3');
    if (day === 4) {
      assert.equal(m.steps.filter(s => s.status === 'done').length, 1);
      await control(extra, 'accept');
      elapsed = 30_000;
      await feature.assignments.tick();
      await feature.assignments.idle();
      m = await original();
    } else assert.equal(extra.status, 'completed');
  }
  if (day === 4) {
    assert.equal(m.steps.filter(s => s.status === 'done').length, 2);
    await control(m, 'pause', { pauseUntil: at(9).toISOString() });
  }
  if (day === 6) assert.equal(m.status, 'paused');
  if (day === 11) {
    assert.equal(m.status, 'stalled');
    assert.equal(m.assignment.lastOutcome, 'interrupted');
    await control(m, 'resume');
  }
  if (day === 12) {
    assert.equal(m.assignment.lastOutcome, 'review');
    assert.deepEqual(m.steps.map(s => s.checkpointNote), ['Minimum 4', 'Maximum 19', 'Range 15']);
    await control(m, 'accept');
  }
  if (day === 18) {
    assert.equal(m.status, 'completed');
    assert.equal(m.runIds.length, 4);
    assert.equal((await repository.listRuns({ missionId: m.id })).length, 3);
    assert.equal((await repository.listDeliveries()).length, 0);
  }
  // Simulate multiple scheduler polls while awake.
  await Promise.all([feature.assignments.tick(), feature.assignments.tick(), feature.assignments.tick()]);
  await feature.assignments.idle();
} finally {
  if (!runtime.features?.autonomy) await feature.dispose();
  await runtime.dispose();
}

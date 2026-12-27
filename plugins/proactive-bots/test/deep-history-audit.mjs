// Local paired audit. Use the same authorized, in-memory records for both
// renderers. Only the scorer sees annotations, after both outputs are final.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { assembleContext, contextLimit } from '../core/execution/context-budget.js';
import { estimateTokens, sha256Hex } from '../core/shared/hash.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { buildRecallBlock as current } from '../core/memory/recall-engine.js';

const [path, baselineDir] = process.argv.slice(2);
if (!path || !baselineDir) throw new Error('See docs/deep-history.ru.md for the fixed corpus and baseline');
const raw = readFileSync(path);
const hash = sha256Hex(raw);
assert.equal(hash, '821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c');
const { buildRecallBlock: baseline } = await import(pathToFileURL(resolve(baselineDir, 'core/memory/recall-engine.js')));
const bot = { id: 'dot', memoryScope: {
  allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
  lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 90,
} };
const route = { provider: 'local', model: 'offline' };

function time(value) {
  const [, yr, month, day, hours, min] = /^(\d+)\/(\d+)\/(\d+) \(\w+\) (\d+):(\d+)$/u.exec(value);
  return Date.UTC(+yr, month - 1, +day, +hours, +min);
}

function exchanges(sample) {
  const pairs = [];
  for (const [index, turns] of sample.haystack_sessions.entries()) {
    const start = time(sample.haystack_dates[index]);
    for (let i = 0; i < turns.length;) {
      const ms = start + i;
      const user = turns[i].role === 'user' ? turns[i++] : null;
      const assistant = turns[i]?.role === 'assistant' ? turns[i++] : null;
      if (!user && !assistant) throw new Error('Unexpected exchange');
      pairs.push({ user, assistant, ms });
    }
  }
  return pairs.sort((a, b) => a.ms - b.ms);
}

const counters = () => ({ marked: 0, present: 0, before: 0, after: 0, gained: 0, lost: 0 });
const result = () => ({
  questions: 0, withEvidence: 0, any: 0, all: 0, completeBefore: 0, completeAfter: 0,
  user: counters(), assistant: counters(), sizeBefore: 0, sizeAfter: 0, clocks: 0,
});
const budgets = [240, 512, 1400, 3000];
const stats = Object.fromEntries(budgets.map(b => [b, result()]));
const timings = { ordinary: [[], []], explicit: [[], []] };
const byType = Object.create(null);
const baselineDates = { rows: 0, withMinute: 0, ellipsis: 0 };
const smallerWindow = { any: [0, 0], all: [0, 0], whole: [0, 0], gained: 0, lost: 0 };
const completeSpeakers = { before: 0, after: 0 };
const normalized = text => text.replace(/\s+/gu, ' ').trim()
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Stress the later worker packing stage separately. A deliberately small
// model, a neutral system prompt and no recent exchanges are a simulation.
function workerText(request, memory) {
  const model = { contextWindow: 4096 };
  const packed = assembleContext({ model, request, system: 'Answer from the supplied records.', memory, reserve: 2048 });
  assert.ok(packed.input + 2048 <= contextLimit(model));
  return packed.userText;
}

function score(summary, pairs, mapped, sample, request, before, after) {
  const lines = [before, after].map(block => block.markdown.split('\n').filter(line => line.startsWith('- ')));
  const ids = before.evidenceIds.map(id => mapped(id));
  assert.ok(ids.every(id => id !== undefined));
  assert.ok(lines.every(rows => rows.length === ids.length));
  summary.questions++;
  summary.sizeBefore += before.stats.tokenEstimate;
  summary.sizeAfter += after.stats.tokenEstimate;
  summary.clocks += Number(after.markdown.includes('[Question time:'));
  const packed = summary === stats[1400] && [before, after].map(block => workerText(request, block.markdown));
  if (packed) for (const line of lines[0]) {
    baselineDates.rows++;
    baselineDates.withMinute += Number(/^- \[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(line));
    baselineDates.ellipsis += Number(line.includes('…'));
  }
  const inside = [0, 0], visible = [0, 0];
  const abstain = sample.question_id.endsWith('_abs');
  let expected = 0, seen = 0, old = 0, revised = 0;
  for (const [index, pair] of pairs.entries()) {
    for (const role of ['user', 'assistant']) {
      if (!pair[role]) continue;
      const target = normalized(pair[role].content);
      const positions = lines.map(rows => rows.findIndex((line, i) => {
        if (ids[i] !== index) return false;
        const side = role === 'user' ? line.split('User: ')[1]?.split(' Dot: ')[0] : line.split('Dot: ')[1];
        return Boolean(target && side?.includes(target));
      }));
      const [was, now] = positions.map(i => i !== -1);
      // Also check unmarked exchanges. No previously whole side should be lost.
      assert.ok(!was || now, 'A complete speaker passage became partial');
      completeSpeakers.before += Number(was);
      completeSpeakers.after += Number(now);
      if (abstain || !pair[role].has_answer) continue;
      expected++;
      const count = summary[role];
      count.marked++;
      if (!ids.includes(index)) continue;
      seen++;
      count.present++;
      if (packed) packed.forEach((text, n) => {
        inside[n] += Number(lines[n].some((line, i) => ids[i] === index && text.includes(line)));
        visible[n] += Number(positions[n] >= 0 && text.includes(lines[n][positions[n]]));
      });
      old += Number(was);
      revised += Number(now);
      count.before += Number(was);
      count.after += Number(now);
      count.gained += Number(!was && now);
      count.lost += Number(was && !now);
    }
  }
  if (expected) {
    summary.withEvidence++;
    summary.any += Number(seen > 0);
    summary.all += Number(seen === expected);
    summary.completeBefore += Number(old === expected);
    summary.completeAfter += Number(revised === expected);
    if (packed) {
      const group = byType[sample.question_type] ??= { questions: 0, all: 0, before: 0, after: 0 };
      group.questions++;
      group.all += Number(seen === expected);
      group.before += Number(old === expected);
      group.after += Number(revised === expected);
      for (const n of [0, 1]) {
        smallerWindow.any[n] += Number(inside[n] > 0);
        smallerWindow.all[n] += Number(inside[n] === expected);
        smallerWindow.whole[n] += Number(visible[n] === expected);
      }
      smallerWindow.gained += Number(visible[0] !== expected && visible[1] === expected);
      smallerWindow.lost += Number(visible[0] === expected && visible[1] !== expected);
    }
  }
}

async function pair(memory, queryText, maxTokens, order, timing) {
  const results = [];
  for (const n of order) {
    const start = performance.now();
    results[n] = await [baseline, current][n](memory, { bot, queryText, route, maxTokens });
    timing?.[n].push(performance.now() - start);
    const block = results[n];
    assert.ok(block.stats.tokenEstimate <= maxTokens && block.evidenceIds.length <= 8);
    assert.equal(block.stats.tokenEstimate, estimateTokens(block.markdown));
    assert.ok(block.markdown === (block.injectPlan?.userTailInjection ?? ''));
  }
  assert.deepEqual(results[0].evidenceIds, results[1].evidenceIds);
  assert.equal(results[0].tainted, results[1].tainted);
  return results;
}

const data = JSON.parse(raw);
for (const [j, sample] of data.entries()) {
  const when = time(sample.question_date) + 59_999;
  let ms = when;
  const clock = () => new Date(ms);
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:', clock });
  try {
    const memory = new AutoMemoryIngestor({ clock, sqliteStore, botMemory: new BotMemoryService(sqliteStore, { clock }),
      dendrem: new DendremService(sqliteStore, { clock }) });
    const pairs = exchanges(sample).filter(p => p.ms <= when);
    const runs = new Map(), episodes = new Map();
    for (const [i, p] of pairs.entries()) {
      ms = p.ms;
      const runId = 'exchange-' + i;
      runs.set(runId, i);
      const { episodicId } = await memory.ingestTurn({ bot, route, runId, source: 'user_chat', trustedUserText: true,
        userText: p.user?.content ?? '', assistantText: p.assistant?.content ?? '' });
      if (episodicId) episodes.set(episodicId, i);
    }
    ms = when;
    const order = j % 2 ? [1, 0] : [0, 1];
    const ordinary = await pair(memory, sample.question, 1400, order, timings.ordinary);
    assert.ok(isDeepStrictEqual(ordinary[0], ordinary[1]), 'Ordinary response changed');
    const mapped = id => episodes.get(id) ?? runs.get(sqliteStore.getEdgeRaw(id)?.provenance?.runId);
    const request = 'Поищи в нашей переписке. ' + sample.question;
    for (const cap of budgets) {
      const blocks = await pair(memory, request, cap, order, cap === 1400 ? timings.explicit : null);
      score(stats[cap], pairs, mapped, sample, request, ...blocks);
    }
  } finally { sqliteStore.close(); }
}

function distribution(values) {
  values.sort((a, b) => a - b);
  return { medianMs: values[Math.floor(values.length / 2)], p95Ms: values[Math.ceil(values.length * .95) - 1] };
}
console.log(JSON.stringify({ hash, ordinaryIdentical: data.length, stats, completeSpeakers, baselineDates, byType, smallerWindow,
  ordinaryMs: timings.ordinary.map(distribution), explicitMs: timings.explicit.map(distribution) }, null, 2));

#!/usr/bin/env node
// Offline paired replay. Only digests, counts, timing and anonymous positions
// leave this process. No user profile, persistent database or remote inference.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256Hex } from '../core/shared/hash.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { bot, route, DATA_SHA, prepare, measure, summarize, compare } from './bench-memory-ru.mjs';

const modes = { direct: '', history: 'Поищи в нашей переписке. ' };
const budgets = [1400, 250];

function quantiles(samples) {
  const values = samples.slice().sort((a, b) => a - b);
  const at = p => values[Math.ceil(p * values.length) - 1];
  return { n: values.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) };
}

function summarizeGroups(dialogues) {
  const rows = dialogues.flat();
  return {
    positive: summarize(rows.filter(r => r.group === 'positive')),
    abstention: summarize(rows.filter(r => r.group === 'Abstention')),
    deletion: summarize(rows.filter(r => r.group === 'DeleteInfo')),
  };
}

async function replay({ pairs, queries }, cases, ranker) {
  let now = pairs[0].time;
  const clock = () => new Date(now);
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:', clock });
  try {
    const deps = { clock, sqliteStore, botMemory: new BotMemoryService(sqliteStore, { clock }),
      dendrem: new DendremService(sqliteStore, { clock }) };
    const readers = { before: new AutoMemoryIngestor(deps), after: new AutoMemoryIngestor(deps) };
    readers.after.semanticRanker = ranker;
    const sources = { sqliteStore, past: new Map(), episodes: new Map() };
    let cursor = 0;
    for (const c of cases) {
      c.before.push([]);
      c.after.push([]);
    }
    for (const [index, q] of queries.entries()) {
      while (cursor < pairs.length && pairs[cursor].time < q.time) {
        const runId = 'exchange-' + cursor;
        const pair = pairs[cursor++];
        now = pair.time;
        const result = await readers.before.ingestTurn({ bot, route, runId,
          source: 'user_chat', trustedUserText: true,
          userText: pair.userText, assistantText: pair.assistantText });
        sources.past.set(runId, pair);
        if (result.episodicId) sources.episodes.set(result.episodicId, runId);
      }
      now = q.time;
      // Reminder expiry can update trigger state during a read. Restore the
      // identical state for every variant and reject different write counts.
      const writes = sqliteStore.db.prepare('SELECT total_changes() AS n');
      for (const c of cases) {
        let changes;
        const options = { bot, route, maxTokens: c.budget, queryText: modes[c.mode] + q.queryText };
        for (const variant of index % 2 ? ['after', 'before'] : ['before', 'after']) {
          sqliteStore.db.exec('SAVEPOINT paired_recall');
          const start = writes.get().n;
          const t = performance.now();
          const block = await readers[variant].buildPromptMemoryBlock(options);
          c.ms[variant].push(performance.now() - t);
          const count = writes.get().n - start;
          sqliteStore.db.exec('ROLLBACK TO paired_recall; RELEASE paired_recall');
          changes ??= count;
          if (changes !== count) throw new Error('inconsistent writes');
          c[variant].at(-1).push(measure(block, sources, q, c.budget));
        }
      }
    }
  } finally { sqliteStore.close(); }
}

async function main() {
  const [directory, file, split] = process.argv.slice(2);
  if (!directory || !file || !['dev', 'holdout'].includes(split)) {
    console.error('Usage: node scripts/bench-memory-semantic.mjs MODEL_DIR RUMBA.json dev|holdout');
    process.exitCode = 2;
    return;
  }
  const initial = process.memoryUsage().rss;
  const t = performance.now();
  const { semanticRanker: ranker } = new AutoMemoryIngestor({ semanticModelDir: resolve(directory) });
  if (!await ranker?.ready) {
    console.error('Pinned Blink model unavailable. Verify both local files and their SHA-256 digests.');
    process.exitCode = 1;
    return;
  }
  const loadMs = performance.now() - t;
  const rssAtReady = process.memoryUsage().rss;
  await new Promise(done => setTimeout(done, 500));
  const rssAtRest = process.memoryUsage().rss;
  const data = readFileSync(file);
  if (sha256Hex(data) !== DATA_SHA) throw new Error('digest');
  const input = JSON.parse(data);
  const indices = input.map((_, i) => i).filter(i => (i % 3 === 0) === (split === 'dev'));
  const cases = Object.keys(modes).flatMap(mode => budgets.map(budget => ({
    mode, budget, before: [], after: [], ms: { before: [], after: [] },
  })));
  for (const i of indices) await replay(prepare(input[i]), cases, ranker);
  const report = { split, indices, dataSha: DATA_SHA, node: process.version,
    load: { loadMs, initial, rssAtReady, rssAtRest }, cases: [] };
  for (const c of cases) {
    report.cases.push({
      mode: c.mode, budget: c.budget,
      before: summarizeGroups(c.before), after: summarizeGroups(c.after),
      delta: compare(c.before, c.after), ms: { before: quantiles(c.ms.before), after: quantiles(c.ms.after) },
      ...process.argv.includes('--audit') && { rows: { before: c.before, after: c.after } },
    });
  }
  console.log(JSON.stringify(report));
}

main().catch(() => {
  console.error('Semantic replay failed. Check the RUMBA digest and prompt evidence invariants.');
  process.exitCode = 1;
});

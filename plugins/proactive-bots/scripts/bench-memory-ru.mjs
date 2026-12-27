#!/usr/bin/env node
/**
 * Fixed RUMBA retrieval replay. See docs/memory-ru-eval.ru.md.
 * Usage: node scripts/bench-memory-ru.mjs DATA.json PLUGIN_ROOT [BASELINE.json]
 * stdout contains only metrics and anonymous positional indices.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '../core/shared/hash.js';

const DATA_SHA = '60d5d3c8f16f61282e5e0c71eae96a013575376b49add4fc6ef888b25dfd3e9e';
const SCRIPT_SHA = sha256Hex(readFileSync(new URL(import.meta.url)));
const BUDGETS = [1400, 250];
const bot = { id: 'dot', memoryScope: {
  allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
  lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 90,
} };
const route = { provider: 'local', model: 'offline' };

class ProtocolError extends Error {}
function check(ok, code) {
  if (!ok) throw new ProtocolError(code);
}

function words(s) {
  const tokens = s.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu);
  return tokens ? ' ' + tokens.join(' ') + ' ' : '';
}

function evidenceWords(s) {
  return words(s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
}

function groupOf(qa) {
  const kind = qa.category.split(',')[0].trim();
  return kind === 'Abstention' || kind === 'DeleteInfo' ? kind : 'positive';
}

function prepare(dialogue) {
  const c = dialogue.conversation;
  check(c.speaker_a.toLowerCase() === 'assistant' && c.speaker_b.toLowerCase() === 'user', 'roles');
  const pairs = [];
  const times = new Map();
  for (const [key, turns] of Object.entries(c)) {
    const match = /^session_(\d+)$/.exec(key);
    if (!match) continue;
    const session = 'D' + match[1];
    const start = Date.parse(c[key + '_date_time']);
    check(Number.isFinite(start) && turns.length > 0 && turns.length % 2 === 0, 'session');
    times.set(session, start);
    for (let i = 0; i < turns.length; i += 2) {
      const user = turns[i], assistant = turns[i + 1];
      check(user.speaker === c.speaker_b && assistant.speaker === c.speaker_a
        && [user, assistant].every(t => t.dia_id.split(':')[0] === session), 'pair');
      pairs.push({
        session, time: start + i / 2, userText: user.text, assistantText: assistant.text,
        userWords: words(user.text), assistantWords: words(assistant.text),
      });
    }
  }
  pairs.sort((a, b) => a.time - b.time);
  const queries = dialogue.qa.map((q, index) => {
    const time = Date.parse(q.question_date);
    const gold = new Set(q.evidence);
    check(q.question && words(q.answer) && gold.size && Number.isFinite(time), 'question');
    check([...gold].every(id => times.get(id) < time), 'nonpast_evidence');
    // Within-session order only. Do not silently drop half a session at a boundary.
    check(!pairs.some(p => times.get(p.session) < time && p.time >= time), 'session_time_overlap');
    return { index, time, gold, queryText: q.question, answer: words(q.answer), group: groupOf(q) };
  });
  queries.sort((a, b) => a.time - b.time || a.index - b.index);
  return { pairs, queries };
}

const contains = (pair, answer) => pair.userWords.includes(answer) || pair.assistantWords.includes(answer);

function measure(block, sources, q, budget) {
  check(!block.stats?.memoryUnavailable, 'memory_unavailable');
  const lines = block.markdown.split('\n').filter(line => line.startsWith('- '));
  const tokens = block.stats.tokenEstimate;
  check(Number.isInteger(tokens) && tokens >= 0 && tokens <= budget && lines.length <= 8, 'budget');
  check(lines.length === block.evidenceIds.length, 'line_mapping');
  const returned = new Set(), sessions = new Set();
  let extra = 0, exact = false;
  const literal = q.group === 'positive' && [...sources.past.values()].some(p =>
    q.gold.has(p.session) && contains(p, q.answer));
  for (const [i, id] of block.evidenceIds.entries()) {
    const runId = sources.episodes.get(id) ?? sources.sqliteStore.getEdgeRaw(id)?.provenance?.runId;
    const pair = sources.past.get(runId);
    check(pair && pair.time < q.time, 'unknown_or_future_source');
    const marked = q.gold.has(pair.session);
    if (!marked && !returned.has(runId)) extra++;
    if (literal && marked && contains(pair, q.answer) && evidenceWords(lines[i]).includes(q.answer)) exact = true;
    returned.add(runId);
    sessions.add(pair.session);
  }
  const found = [...sessions].filter(id => q.gold.has(id)).length;
  return {
    q: q.index, group: q.group, marked: q.gold.size, found,
    first: Number(q.gold.has(sessions.values().next().value)),
    literal: Number(literal), exact: Number(exact),
    pairs: returned.size, extra, lines: lines.length, tokens,
  };
}

async function replay(api, { pairs, queries }, budget) {
  let now = pairs[0].time;
  const clock = () => new Date(now);
  const sqliteStore = new api.SqliteDendremStore({ dbPath: ':memory:', clock });
  try {
    const ingestor = new api.AutoMemoryIngestor({ clock, sqliteStore,
      botMemory: new api.BotMemoryService(sqliteStore, { clock }),
      dendrem: new api.DendremService(sqliteStore, { clock }) });
    const sources = { sqliteStore, past: new Map(), episodes: new Map() };
    const rows = [];
    let cursor = 0;
    for (const q of queries) {
      while (cursor < pairs.length && pairs[cursor].time < q.time) {
        const runId = 'exchange-' + cursor;
        const pair = pairs[cursor++];
        now = pair.time;
        const result = await ingestor.ingestTurn({ bot, route, runId,
          source: 'user_chat', trustedUserText: true,
          userText: pair.userText, assistantText: pair.assistantText });
        sources.past.set(runId, pair);
        if (result.episodicId) sources.episodes.set(result.episodicId, runId);
      }
      now = q.time;
      const block = await ingestor.buildPromptMemoryBlock({ bot, route, maxTokens: budget, queryText: q.queryText });
      rows.push(measure(block, sources, q, budget));
    }
    return rows;
  } finally { sqliteStore.close(); }
}

function summarize(rows) {
  check(rows.length > 0, 'empty_group');
  const sum = fn => rows.reduce((acc, r) => acc + fn(r), 0);
  const tokens = rows.map(r => r.tokens).sort((a, b) => a - b);
  const returned = sum(r => r.pairs);
  const any = sum(r => Number(r.found > 0));
  const nonempty = sum(r => Number(r.pairs > 0));
  const common = {
    n: rows.length, nonempty, nonemptyRate: nonempty / rows.length,
    any, anyRate: any / rows.length,
    meanTokens: sum(r => r.tokens) / rows.length,
    p95Tokens: tokens[Math.ceil(rows.length * 0.95) - 1], maxTokens: tokens.at(-1),
    maxLines: Math.max(...rows.map(r => r.lines)),
  };
  if (rows[0].group !== 'positive') return common;
  const literal = sum(r => r.literal);
  const exact = sum(r => r.exact);
  const extra = sum(r => r.extra);
  return {
    ...common,
    hitAt1: sum(r => r.first) / rows.length,
    allRate: sum(r => Number(r.found === r.marked)) / rows.length,
    meanRecall: sum(r => r.found / r.marked) / rows.length,
    literal, exact, exactRate: literal ? exact / literal : null,
    empty: rows.length - nonempty, wrongOnly: nonempty - any,
    sourceHitWithoutExact: sum(r => Number(r.literal && r.found > 0 && !r.exact)),
    returnedPairs: returned, extraPairs: extra, meanExtra: extra / rows.length,
    extraFraction: returned ? extra / returned : null,
  };
}

function report(dialogues) {
  const rows = dialogues.flat();
  check(dialogues.length === 85 && rows.length === 1543, 'incomplete');
  const positive = rows.filter(r => r.group === 'positive');
  return {
    positive: summarize(positive),
    single: summarize(positive.filter(r => r.marked === 1)),
    multi: summarize(positive.filter(r => r.marked > 1)),
    abstention: summarize(rows.filter(r => r.group === 'Abstention')),
    deletion: summarize(rows.filter(r => r.group === 'DeleteInfo')),
  };
}

function pairedDelta(before, after, select, value, binary) {
  let gains = 0, losses = 0;
  check(before.length === after.length, 'dialogue_count');
  const clusters = after.map((dialogue, i) => {
    let n = 0, delta = 0;
    check(before[i].length === dialogue.length, 'question_count');
    for (const [j, b] of dialogue.entries()) {
      const a = before[i][j];
      check(a.q === b.q && a.group === b.group && a.literal === b.literal && a.marked === b.marked, 'different_inputs');
      if (!select(b)) continue;
      const change = value(b) - value(a);
      n++;
      delta += change;
      gains += Number(change > 0);
      losses += Number(change < 0);
    }
    return { n, delta };
  });
  const n = clusters.reduce((s, c) => s + c.n, 0);
  if (!n) return null;
  let seed = 0x52554d42;
  const samples = [];
  for (let b = 0; b < 2000; b++) {
    let count = 0, sum = 0;
    for (let i = 0; i < clusters.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const cluster = clusters[Math.floor(seed / 4294967296 * clusters.length)];
      count += cluster.n;
      sum += cluster.delta;
    }
    if (count) samples.push(sum / count);
  }
  check(samples.length >= 1900, 'insufficient_resamples');
  samples.sort((a, b) => a - b);
  return { n, ...(binary ? { gains, losses } : {}),
    delta: clusters.reduce((s, c) => s + c.delta, 0) / n,
    ci95: [samples[Math.ceil(samples.length * 0.025) - 1], samples[Math.ceil(samples.length * 0.975) - 1]] };
}

function compare(before, after) {
  const positive = r => r.group === 'positive';
  const hit = r => Number(r.found > 0);
  return {
    anyRate: pairedDelta(before, after, positive, hit, true),
    hitAt1: pairedDelta(before, after, positive, r => r.first, true),
    allRate: pairedDelta(before, after, positive, r => Number(r.found === r.marked), true),
    exactRate: pairedDelta(before, after, r => positive(r) && r.literal, r => r.exact, true),
    meanExtra: pairedDelta(before, after, positive, r => r.extra, false),
    meanTokens: pairedDelta(before, after, positive, r => r.tokens, false),
    abstentionNonempty: pairedDelta(before, after, r => r.group === 'Abstention', r => r.pairs > 0, true),
    deletionNonempty: pairedDelta(before, after, r => r.group === 'DeleteInfo', r => r.pairs > 0, true),
  };
}

async function main() {
  const [file, root, previous] = process.argv.slice(2);
  check(file && root, 'usage: DATA.json PLUGIN_ROOT [BASELINE.json]');
  const data = readFileSync(file);
  check(sha256Hex(data) === DATA_SHA, 'unexpected_dataset');
  const input = JSON.parse(data);
  const baseline = previous && JSON.parse(readFileSync(previous));
  if (baseline) check(baseline.dataSha === DATA_SHA && baseline.scriptSha === SCRIPT_SHA, 'incompatible_baseline');
  // Select a trusted local product checkout. Do not copy or amend the product code.
  const load = path => import(pathToFileURL(resolve(root, 'core', path)).href);
  const { SqliteDendremStore } = await load('storage/sqlite-dendrem-store.js');
  const { AutoMemoryIngestor } = await load('memory/auto-memory-ingestor.js');
  const { BotMemoryService } = await load('memory/bot-memory-service.js');
  const { DendremService } = await load('memory/dendrem-service.js');
  const api = { SqliteDendremStore, AutoMemoryIngestor, BotMemoryService, DendremService };
  const output = { dataSha: DATA_SHA, scriptSha: SCRIPT_SHA, node: process.version, budgets: {} };
  for (const budget of BUDGETS) {
    const dialogues = [];
    for (const dialogue of input) dialogues.push(await replay(api, prepare(dialogue), budget));
    output.budgets[budget] = {
      summary: report(dialogues),
      ...(baseline ? { delta: compare(baseline.budgets[budget].dialogues, dialogues) } : {}),
      dialogues,
    };
  }
  console.log(JSON.stringify(output));
}

// The paired semantic replay reuses exactly the same data and evidence checks.
export { bot, route, DATA_SHA, prepare, measure, summarize, compare };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main().catch(error => {
  // A product exception might quote the original text. Never print it.
  console.error(error instanceof ProtocolError ? error.message : 'RUMBA replay failed (input or product API)');
  process.exitCode = 1;
});

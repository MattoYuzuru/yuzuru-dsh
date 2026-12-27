// Fixed local sample. Map exact, same-speaker spans only after ingest.
// This is an evidence audit, with no reader calls or raw dialogue output.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../core/shared/hash.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';

const dir = process.argv[2];
if (!dir) throw new Error('See docs/memory-speakers.ru.md for the pinned ConvoMem sample');
const sampleId = process.argv[3] ?? 'v1';
if (!['v1', 'v2', 'v3', 'changes', 'chronology', 'holdout'].includes(sampleId)) throw new Error('Unknown ConvoMem sample');
const manifest = JSON.parse(readFileSync(new URL('./convomem-' + sampleId + '.json', import.meta.url)));
const budget = 1400;
const bot = { id: 'dot', memoryScope: {
  allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
  lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 90,
} };
const route = { provider: 'local', model: 'offline' };

const normalize = text => String(text).replace(/\s+/gu, ' ').trim()
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function turns(item) {
  const turns = [];
  for (const { messages } of item.conversations) {
    for (let j = 0; j < messages.length;) {
      const User = messages[j].speaker === 'User' ? messages[j++] : null;
      const Assistant = messages[j]?.speaker === 'Assistant' ? messages[j++] : null;
      if (!User && !Assistant) throw new Error('Unexpected role');
      turns.push({ User, Assistant, runId: 'turn-' + turns.length });
    }
  }
  return turns;
}

function counters() {
  return { questions: 0, evidence: 0, found: 0, complete: 0, hitAt1: 0, exactSpans: 0,
    completeText: 0, anyText: 0, latestOnlyText: 0, unmarked: 0, returned: 0, tokens: 0,
    negatives: 0, negativeWithCandidates: 0, negativeReturned: 0, negativeTokens: 0 };
}
const group = () => ({ all: counters(), byType: {}, updates: {
  comparisons: 0, newestAtFirstMarked: 0, olderAtFirstMarked: 0,
  newestOnly: 0, both: 0, olderOnly: 0, neither: 0, unordered: 0,
  datedNewest: 0, datedOlder: 0,
} });
const results = { direct: group(), history: group() };
const totals = { questions: 0, excluded: 0, turns: 0, skipped: 0 };

function score(block, stats, episodes, store, gold, negative, updates) {
  const lines = block.markdown.split('\n').filter(line => line.startsWith('- '));
  const sources = block.evidenceIds.map(id => episodes.get(id) ?? store.getEdgeRaw(id)?.provenance?.runId);
  const returned = [...new Set(sources)];
  if (block.stats.memoryUnavailable || sources.length !== lines.length || sources.length > 8 || returned.includes(undefined)
      || block.stats.tokenEstimate > budget) throw new Error('Source or prompt budget invariant failed');
  if (negative) {
    stats.negatives++;
    stats.negativeWithCandidates += Number(Boolean(returned.length));
    stats.negativeReturned += returned.length;
    stats.negativeTokens += block.stats.tokenEstimate;
    return;
  }
  const positions = gold.map(({ runId, speaker, text }) => lines.findIndex((line, i) => {
    if (sources[i] !== runId) return false;
    const split = line.indexOf('Dot: ');
    if (speaker === 'Assistant') return split >= 0 && line.slice(split + 5).includes(text);
    return (split >= 0 ? line.slice(0, split) : line).includes(text);
  }));
  const spans = positions.map(i => i >= 0);
  if (updates) {
    // Use ordered, distinct source turns only. Excluded and ambiguous entries
    // remain in the file statistics. These are spans, not judged answers.
    if (gold.length < 2 || gold.some((g, i) => g.originalIndex !== i || (i && gold[i - 1].runId === g.runId))) {
      updates.unordered++;
    } else {
      const current = positions.at(-1);
      const prior = Math.min(...positions.slice(0, -1).filter(i => i >= 0));
      const old = Number.isFinite(prior);
      updates.comparisons++;
      updates[current >= 0 ? (old ? 'both' : 'newestOnly') : (old ? 'olderOnly' : 'neither')]++;
      if (current >= 0 && current < prior) updates.newestAtFirstMarked++;
      if (old && (current < 0 || current > prior)) updates.olderAtFirstMarked++;
      if (current >= 0 && /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/u.test(lines[current])) updates.datedNewest++;
      if (old && /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/u.test(lines[prior])) updates.datedOlder++;
    }
  }
  const relevant = returned.filter(id => gold.some(g => g.runId === id));
  stats.questions++;
  stats.evidence += gold.length;
  stats.found += Number(Boolean(relevant.length));
  stats.complete += Number(gold.every(g => returned.includes(g.runId)));
  stats.hitAt1 += Number(gold.some(g => g.runId === returned[0]));
  stats.exactSpans += spans.filter(Boolean).length;
  stats.completeText += Number(spans.every(Boolean));
  stats.anyText += Number(spans.some(Boolean));
  if (gold.length > 1) stats.latestOnlyText += Number(spans.at(-1) && !spans.slice(0, -1).some(Boolean));
  stats.unmarked += returned.length - relevant.length;
  stats.returned += returned.length;
  stats.tokens += block.stats.tokenEstimate;
}

async function measure(item, type) {
  let ms = Date.UTC(2025, 0, 1);
  const clock = () => new Date(ms);
  const store = new SqliteDendremStore({ dbPath: ':memory:', clock });
  try {
    totals.questions++;
    const rows = turns(item);
    const ingestor = new AutoMemoryIngestor({ clock, sqliteStore: store,
      botMemory: new BotMemoryService(store, { clock }), dendrem: new DendremService(store, { clock }) });
    const episodes = new Map();
    for (const { runId, User, Assistant } of rows) {
      ms += 60_000;
      const res = await ingestor.ingestTurn({ bot, route, runId, source: 'user_chat', trustedUserText: true,
        userText: User?.text ?? '', assistantText: Assistant?.text ?? '' });
      totals.turns++;
      if (res.episodicId) episodes.set(res.episodicId, runId);
      else totals.skipped++;
    }
    const negative = type.startsWith('abstention_evidence/');
    const gold = item.message_evidences.map(({ speaker, text }, originalIndex) => {
      const span = normalize(text);
      const matches = rows.filter(row => row[speaker] && span && normalize(row[speaker].text).includes(span));
      return matches.length === 1 ? { speaker, text: span, originalIndex, runId: matches[0].runId } : null;
    });
    if (!negative && (!gold.length || gold.includes(null))) { totals.excluded++; return; }
    if (!negative) gold.sort((a, b) => Number(a.runId.slice(5)) - Number(b.runId.slice(5)));
    for (const [mode, prefix] of [['direct', ''], ['history', 'Recall our conversation. ']]) {
      const block = await ingestor.buildPromptMemoryBlock({ bot, route, queryText: prefix + item.question, maxTokens: budget });
      const { all, byType, updates } = results[mode];
      score(block, all, episodes, store, gold, negative, type.startsWith('changing_evidence/') ? updates : null);
      score(block, byType[type] ??= counters(), episodes, store, gold, negative, null);
    }
  } finally { store.close(); }
}

for (const { file, path, sha256 } of manifest) {
  const raw = readFileSync(join(dir, file));
  if (sha256Hex(raw) !== sha256) throw new Error('Wrong file for ' + file);
  const { evidence_items: items } = JSON.parse(raw);
  const sample = items.map((item, index) => ({ item, rank: sha256Hex('dots-cv1|' + path + '|' + index) }))
    .sort((a, b) => a.rank.localeCompare(b.rank)).slice(0, 12);
  for (const { item } of sample) await measure(item, path.split('/').slice(2, 4).join('/'));
}
console.log(JSON.stringify({ dataset: 'ConvoMem fixed sample ' + sampleId, budget, totals, results }, null, 2));

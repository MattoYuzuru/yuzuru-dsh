// Local, model-free retrieval audit. Accept only the published oracle file.
// No answers, question classes or has_answer labels enter the memory services.
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../core/shared/hash.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';

const expected = '821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c';
if (!process.argv[2]) throw new Error('See docs/memory-benchmark.ru.md for the pinned LongMemEval Oracle file');
const raw = readFileSync(process.argv[2]);
if (sha256Hex(raw) !== expected) throw new Error('Expected the published LongMemEval Oracle file, SHA-256 ' + expected);
const data = JSON.parse(raw);
const bot = { id: 'dot', memoryScope: {
  allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
  lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 90,
} };
const route = { provider: 'local', model: 'offline' };

function date(text) {
  const match = /^(\d{4})\/(\d\d)\/(\d\d) \(\w+\) (\d\d):(\d\d)$/.exec(text);
  if (!match) throw new Error('Unexpected LongMemEval date');
  const [, y, m, d, h, min] = match;
  return Date.UTC(+y, +m - 1, +d, +h, +min);
}

// A Dots source is one exchange, not necessarily a whole session. Preserve
// standalone messages rather than pairing them with a neighbouring session.
function exchanges(item) {
  const records = [];
  for (const [i, session] of item.haystack_sessions.entries()) {
    const start = date(item.haystack_dates[i]);
    for (let j = 0; j < session.length;) {
      const ms = start + j;
      const user = session[j].role === 'user' ? session[j++] : null;
      const assistant = session[j]?.role === 'assistant' ? session[j++] : null;
      if (!user && !assistant) throw new Error('Unknown LongMemEval role');
      records.push({ ms, user, assistant });
    }
  }
  return records.sort((a, b) => a.ms - b.ms);
}

const totals = { questions: data.length, futureQuestions: 0, pairs: 0, futurePairs: 0,
  abstention: 0, abstentionWithEvidence: 0, abstentionReturned: 0, abstentionTokens: 0, noPastGold: 0 };
const byType = {};
const all = counters();
const roleStats = () => ({ marked: 0, over600: 0, over1600: 0, storedWhole: 0,
  found: 0, renderedExcerpt: 0, renderedWhole: 0, partnerOnly: 0 });
const byMarkedRole = { user: roleStats(), assistant: roleStats() };
function counters() {
  return { questions: 0, gold: 0, returned: 0, unmarked: 0, tokens: 0, hits: 0, excerpt: 0, whole: 0, hitAt1: 0, any: 0, complete: 0,
    recentHits: 0, recentAny: 0, recentComplete: 0, recentAt1: 0, latestGold: 0, latestRecent: 0 };
}

// Exact containment is stricter than source retrieval. Cropping a question,
// extracting a fact or truncating an answer may still preserve the useful part.
const normalized = text => text.replace(/\s+/gu, ' ').trim()
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function containsExcerpt(line, text) {
  const words = text.split(' ');
  const span = Math.min(8, words.length);
  for (let i = 0; i + span <= words.length; i++) {
    if (line.includes(words.slice(i, i + span).join(' '))) return true;
  }
  return false;
}

async function measure(item) {
  const queryAt = date(item.question_date) + 59_999;
  let now = queryAt;
  const clock = () => new Date(now);
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:', clock });
  try {
    const ingestor = new AutoMemoryIngestor({ clock, sqliteStore,
      botMemory: new BotMemoryService(sqliteStore, { clock }), dendrem: new DendremService(sqliteStore, { clock }) });
    const records = exchanges(item);
    const past = records.filter(r => r.ms <= queryAt);
    totals.pairs += past.length;
    totals.futurePairs += records.length - past.length;
    totals.futureQuestions += Number(records.length !== past.length);
    const runIds = new Map(), gold = new Set(), marked = new Map(), sourceData = new Map();
    for (const [i, { ms, user, assistant }] of past.entries()) {
      now = ms;
      const runId = 'exchange-' + i;
      const result = await ingestor.ingestTurn({ bot, route, runId,
        source: 'user_chat', trustedUserText: true,
        userText: user?.content ?? '', assistantText: assistant?.content ?? '' });
      if (result.episodicId) runIds.set(result.episodicId, runId);
      if (user?.has_answer || assistant?.has_answer) {
        gold.add(runId);
        marked.set(runId, [user, assistant].filter(turn => turn?.has_answer).map(turn => normalized(turn.content)));
        sourceData.set(runId, { user, assistant, episodeId: result.episodicId });
      }
    }
    now = queryAt;
    const block = await ingestor.buildPromptMemoryBlock({ bot, route, queryText: item.question });
    if (block.stats.memoryUnavailable) throw new Error('Memory unavailable');
    if (block.stats.tokenEstimate > 1400 || block.evidenceIds.length > 8) throw new Error('Prompt overflow');
    // Count each source pair at most once, even when both fact and episode appear.
    const sources = block.evidenceIds.map(id => runIds.get(id) ?? sqliteStore.getEdgeRaw(id)?.provenance?.runId);
    const returned = [...new Set(sources)];
    if (returned.includes(undefined)) throw new Error('Missing source mapping');
    const lines = block.markdown.split('\n').filter(line => line.startsWith('- '));
    if (lines.length !== sources.length) throw new Error('Evidence lines do not match source IDs');
    if (item.question_id.endsWith('_abs')) {
      totals.abstention++;
      totals.abstentionWithEvidence += Number(returned.length > 0);
      totals.abstentionReturned += returned.length;
      totals.abstentionTokens += block.stats.tokenEstimate;
      return;
    }
    if (!gold.size) { totals.noPastGold++; return; }

    // A matched exchange can still omit the marked speaker. Score each marked
    // side separately after retrieval, with no labels exposed to the engine.
    for (const [id, source] of sourceData) {
      const episode = source.episodeId && sqliteStore.getBotMemoryRaw(source.episodeId, { botId: bot.id });
      const visible = lines.filter((_, i) => sources[i] === id);
      for (const [role, partner] of [['user', 'assistant'], ['assistant', 'user']]) {
        const turn = source[role];
        if (!turn?.has_answer) continue;
        const original = turn.content.replace(/\s+/gu, ' ').trim();
        const text = normalized(original);
        const other = source[partner] && normalized(source[partner].content);
        const stats = byMarkedRole[role];
        stats.marked++;
        stats.over600 += Number(original.length > 600);
        stats.over1600 += Number(original.length > 1600);
        stats.storedWhole += Number(Boolean(text && episode && normalized(episode.content).includes(text)));
        if (!visible.length) continue;
        const hit = Boolean(text && visible.some(line => containsExcerpt(line, text)));
        stats.found++;
        stats.renderedExcerpt += Number(hit);
        stats.renderedWhole += Number(Boolean(text && visible.some(line => line.includes(text))));
        stats.partnerOnly += Number(Boolean(!hit && other && visible.some(line => containsExcerpt(line, other))));
      }
    }

    // Matched count, same stored, unsuppressed and unexpired episodes. This
    // measures ranking against recency, not whether a model answers correctly.
    const recent = sqliteStore.listBotMemoriesRaw(bot.id, { layer: 'episodic_run', promptOnly: true })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(e => e.sourceRunId);
    const hits = returned.filter(id => gold.has(id)).length;
    const coverage = matches => returned.filter(id => gold.has(id) && marked.get(id).every(text =>
      text && lines.some((line, i) => sources[i] === id && matches(line, text)))).length;
    const whole = coverage((line, text) => line.includes(text));
    const excerpt = coverage(containsExcerpt);
    const control = recent.slice(0, returned.length);
    const recentHits = control.filter(id => gold.has(id)).length;
    const latest = [...gold].at(-1);
    const group = byType[item.question_type] ??= counters();
    for (const stats of [all, group]) {
      stats.questions++;
      stats.gold += gold.size;
      stats.returned += returned.length;
      stats.unmarked += returned.length - hits;
      stats.tokens += block.stats.tokenEstimate;
      stats.hits += hits;
      stats.whole += whole;
      stats.excerpt += excerpt;
      stats.hitAt1 += Number(gold.has(returned[0]));
      stats.any += Number(hits > 0);
      stats.complete += Number(hits === gold.size);
      stats.recentHits += recentHits;
      stats.recentAt1 += Number(gold.has(recent[0]));
      stats.recentAny += Number(recentHits > 0);
      stats.recentComplete += Number(recentHits === gold.size);
      stats.latestGold += Number(returned.includes(latest));
      stats.latestRecent += Number(control.includes(latest));
    }
  } finally { sqliteStore.close(); }
}

for (const item of data) await measure(item);
console.log(JSON.stringify({ dataset: 'LongMemEval Oracle', sha256: expected, totals, all, byType, byMarkedRole }, null, 2));

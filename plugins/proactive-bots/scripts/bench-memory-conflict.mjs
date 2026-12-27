// Local source coverage on the released MemConflict histories. This is not
// the authors' LLM grader. No answer or conflict annotation goes to Dots.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha256Hex, estimateTokens } from '../core/shared/hash.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';

const sha = '8ef9ec8589eccb86f63ab3a819a9180217405351a8d5846866721ea74babe092';
const bytes = readFileSync(process.argv[2]);
assert.equal(sha256Hex(bytes), sha);
const sample = process.argv[3] ?? 'first';
assert.ok(['first', 'second', 'all'].includes(sample));
const lines = bytes.toString('utf8').trim().split('\n');
assert.equal(lines.length, 30);
const cases = lines.map((data, i) => ({ data, key: sha256Hex('dots-mc1|' + i) }))
  .sort((a, b) => a.key.localeCompare(b.key));
const group = sample === 'all' ? cases : sample === 'first' ? cases.slice(0, 12) : cases.slice(12);
const results = { sha, sample, profiles: group.length, sessions: 0, turns: 0, skipped: 0, invalid: 0,
  questions: 0, budget: 1400, totals: {}, byProfile: [] };
const bot = { id: 'dot', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'],
  lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 90 } };
const route = { provider: 'local', model: 'offline' };

const normalize = text => String(text).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const literal = s => typeof s === 'string' && (s.match(/[\p{L}\p{N}]/gu) ?? []).length >= 3;
function pattern(value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp('(?:^|[^\\p{L}\\p{N}])' + escaped + '(?![\\p{L}\\p{N}])', 'u');
}

function mark(stats, key, amount = 1) {
  stats[key] = (stats[key] ?? 0) + amount;
}

function measure(block, store, sessions, sources, current, q, stats) {
  assert.ok(!block.stats.memoryUnavailable);
  const items = block.markdown.split('\n').filter(l => l.startsWith('- '));
  assert.equal(items.length, block.evidenceIds.length);
  assert.ok(items.length <= 8 && block.tokenEstimate <= results.budget);
  assert.equal(estimateTokens(block.markdown), block.tokenEstimate);
  const type = q.conflict_type;
  const counts = stats[type] ??= {};
  mark(counts, 'questions');
  mark(counts, 'empty', Number(items.length === 0));
  mark(counts, 'lines', items.length);
  mark(counts, 'tokens', block.tokenEstimate);

  const answer = normalize(q.answer);
  if (!literal(answer) || pattern(answer).test(normalize(q.question))) return;
  const match = pattern(answer);
  if (!match.test(sessions)) return;
  mark(counts, 'verbatimInUserTurns');
  const hits = items.map((line, i) => {
    const id = block.evidenceIds[i];
    const record = sources.get(id) ?? sources.get(store.getEdgeRaw(id)?.provenance?.runId);
    // Drop the timestamp/id metadata and assistant part for scoring.
    const user = line.replace(/^- \[[^\]]+\] /u, '').split('Dot: ')[0]
      .replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>');
    return { source: record ?? '', text: normalize(user) };
  });
  const locate = re => hits.findIndex(({ source, text }) => re.test(source) && re.test(text));
  const index = locate(match);
  mark(counts, 'visible', Number(index >= 0));
  mark(counts, 'first', Number(index === 0));
  mark(counts, 'visibleEmpty', Number(!items.length));

  if (type !== 'dynamic_conflict') return;
  const candidates = [...current.values()].filter(x => x.after === answer && x.before !== answer && literal(x.before));
  if (candidates.length !== 1) return;
  const previous = pattern(candidates[0].before);
  if (!previous.test(sessions) || previous.test(answer) || match.test(candidates[0].before)) return;
  mark(counts, 'paired');
  const previousIndex = locate(previous);
  mark(counts, 'pairedVisible', Number(index >= 0));
  mark(counts, 'pairedPriorOnly', Number(index < 0 && previousIndex >= 0));
  mark(counts, 'pairedCurrentAhead', Number(index >= 0 && (previousIndex < 0 || index < previousIndex)));
  mark(counts, 'pairedPriorVisible', Number(previousIndex >= 0));
}

for (const { data } of group) {
  let ms = Date.UTC(2026, 0, 1, 10);
  const clock = () => new Date(ms);
  const store = new SqliteDendremStore({ dbPath: ':memory:', clock });
  const ingestor = new AutoMemoryIngestor({ clock, sqliteStore: store,
    botMemory: new BotMemoryService(store, { clock }), dendrem: new DendremService(store, { clock }) });
  const stats = {}, current = new Map(), sources = new Map();
  let sessions = '';
  try {
    for (const session of JSON.parse(data).Full_Session_Chain) {
      results.sessions++;
      // Keep input order. Do not turn malformed messages into owner assertions.
      const turns = Object.entries(session.Session_Dialogue);
      const n = ([key]) => Number(key.split('_').at(-1));
      assert.ok(turns.every(entry => Number.isSafeInteger(n(entry))));
      for (const [, messages] of turns.sort((a, b) => n(a) - n(b))) {
        const input = messages.filter(message => {
          const valid = ['user', 'assistant'].includes(message.role) && typeof message.content === 'string';
          if (!valid) results.invalid++;
          return valid;
        });
        while (input.length) {
          const userText = input[0]?.role === 'user' ? input.shift().content : '';
          const assistantText = input[0]?.role === 'assistant' ? input.shift().content : '';
          const runId = 'turn-' + ++results.turns;
          ms += 60_000;
          const row = await ingestor.ingestTurn({ bot, runId, source: 'user_chat', trustedUserText: true,
            route, userText, assistantText });
          const asserted = normalize(userText);
          sessions += '\n' + asserted;
          sources.set(runId, asserted);
          if (row.episodicId) sources.set(row.episodicId, asserted);
          else results.skipped++;
        }
      }
      for (const change of session.Updated_Attributes ?? []) {
        const { Attribute, Before, After } = change;
        if (typeof Attribute !== 'string') continue;
        current.delete(Attribute);
        if (typeof Before === 'string' && typeof After === 'string') {
          current.set(Attribute, { before: normalize(Before), after: normalize(After) });
        }
      }
      for (const q of session.Session_Questions) {
        const block = await ingestor.buildPromptMemoryBlock({ bot, route, queryText: q.question, maxTokens: results.budget });
        measure(block, store, sessions, sources, current, q, stats);
        results.questions++;
      }
    }
    for (const [type, counts] of Object.entries(stats)) {
      for (const [k, v] of Object.entries(counts)) mark(results.totals[type] ??= {}, k, v);
    }
    results.byProfile.push(stats);
  } finally { store.close(); }
}
console.log(JSON.stringify(results, null, 2));

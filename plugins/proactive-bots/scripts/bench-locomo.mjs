// Independent, model-free retrieval test. The official CC BY-NC 4.0 data
// must be supplied locally. No dialogues, names, links or answers are emitted.
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../core/shared/hash.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { shouldSkipMemory } from '../core/memory/fact-extractor.js';

const expected = '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4';
if (!process.argv[2]) throw new Error('See docs/memory-retrieval.ru.md for the pinned LoCoMo file');
const raw = readFileSync(process.argv[2]);
if (sha256Hex(raw) !== expected) throw new Error('Expected the published locomo10.json, SHA-256 ' + expected);
const data = JSON.parse(raw);
const budget = 1400;
const bot = { id: 'dot', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'], lifeGraphReadSlices: [] } };
const route = { provider: 'local', model: 'offline' };

const normalize = text => String(text).replace(/\s+/gu, ' ').trim()
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function counters() {
  return { questions: 0, gold: 0, returned: 0, hits: 0, whole: 0, hitAt1: 0, any: 0, complete: 0,
    otherSpeaker: 0, unmarked: 0, tokens: 0, recentAny: 0, recentComplete: 0, recentAt1: 0, recentHits: 0 };
}
const totals = { dialogues: data.length, turns: 0, withheld: 0, questions: 0, invalidGold: 0,
  adversarial: 0, adversarialWithCandidates: 0, adversarialReferenced: 0,
  adversarialReturned: 0, adversarialTokens: 0 };
const byCategory = {}, byDialogue = [];
const all = counters();

async function measure(sample) {
  // Only speaker and utterance text are imported, one dated untrusted episode
  // per message. Neither speaker is treated as an authenticated owner.
  let instant = Date.UTC(2025, 0, 1);
  const clock = () => new Date(instant);
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:', clock });
  try {
    const botMemory = new BotMemoryService(sqliteStore, { clock });
    const ingestor = new AutoMemoryIngestor({ clock, sqliteStore, botMemory,
      dendrem: new DendremService(sqliteStore, { clock }) });
    const messages = new Map(), recent = [];
    const dialog = counters();
    byDialogue.push(dialog);
    const sessions = Object.keys(sample.conversation).filter(key => /^session_\d+$/.test(key))
      .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
    for (const key of sessions) {
      for (const message of sample.conversation[key]) {
        const { dia_id: id, speaker, text } = message;
        if (messages.has(id) || !speaker || !text) throw new Error('Invalid data shape');
        messages.set(id, message);
        totals.turns++;
        instant += 60_000;
        if (shouldSkipMemory(text)) { totals.withheld++; continue; }
        botMemory.upsert({ id, botId: bot.id, layer: 'episodic_run', title: speaker, content: text,
          compartment: 'PERSONAL_PRIVATE', trustTier: 'T3_EXTERNAL_UNTRUSTED', tainted: true,
          createdAt: clock().toISOString() }, { caller: 'agent' });
        recent.push(id);
      }
    }
    recent.reverse();
    for (const item of sample.qa) {
      totals.questions++;
      // The original questions are written in the third person. Supply the
      // same explicit request for conversation history to every implementation.
      const block = await ingestor.buildPromptMemoryBlock({ bot, route,
        queryText: 'Recall our conversation. ' + item.question, maxTokens: budget });
      const ids = block.evidenceIds;
      const lines = block.markdown.split('\n').filter(line => line.startsWith('- '));
      if (block.stats.memoryUnavailable || ids.length > 8 || ids.length !== lines.length || block.stats.tokenEstimate > budget
        || ids.some(id => !messages.has(id)) || (ids.length && !block.stats.tainted)) throw new Error('Recall invariant failed');
      const gold = new Set(item.evidence);
      if (item.category === 5) {
        totals.adversarial++;
        totals.adversarialWithCandidates += Number(ids.length > 0);
        totals.adversarialReferenced += Number(ids.some(id => gold.has(id)));
        totals.adversarialReturned += ids.length;
        totals.adversarialTokens += block.stats.tokenEstimate;
        continue;
      }
      if (!gold.size || [...gold].some(id => !messages.has(id))) {
        totals.invalidGold++;
        continue;
      }
      const relevant = ids.filter(id => gold.has(id));
      const whole = ids.filter((id, i) => gold.has(id) && lines[i].includes(normalize(messages.get(id).text))).length;
      const speakers = new Set([...gold].map(id => messages.get(id).speaker));
      const other = ids.filter(id => !speakers.has(messages.get(id).speaker)).length;
      const control = recent.slice(0, ids.length).filter(id => gold.has(id));
      const group = byCategory[item.category] ??= counters();
      for (const stats of [all, group, dialog]) {
        stats.questions++;
        stats.gold += gold.size;
        stats.tokens += block.stats.tokenEstimate;
        stats.returned += ids.length;
        stats.hits += relevant.length;
        stats.whole += whole;
        stats.unmarked += ids.length - relevant.length;
        stats.otherSpeaker += other;
        stats.hitAt1 += Number(gold.has(ids[0]));
        stats.any += Number(relevant.length > 0);
        stats.complete += Number(relevant.length === gold.size);
        stats.recentHits += control.length;
        stats.recentAt1 += Number(gold.has(recent[0]));
        stats.recentAny += Number(control.length > 0);
        stats.recentComplete += Number(control.length === gold.size);
      }
    }
  } finally { sqliteStore.close(); }
}

for (const sample of data) await measure(sample);
console.log(JSON.stringify({ dataset: 'LoCoMo 10 text-only retrieval', sha256: expected, budget,
  totals, all, byCategory, byDialogue }, null, 2));

#!/usr/bin/env node
// Run from a checkout. Only a synthetic conversation in an in-memory store.
import { resolve } from 'node:path';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';

async function main() {
  if (!process.argv[2]) {
    console.error('Usage: node scripts/check-memory-semantic.mjs MODEL_DIR');
    process.exitCode = 2;
    return;
  }
  let now = Date.UTC(2026, 0, 1);
  const clock = () => new Date(now);
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:', clock });
  try {
    const deps = { clock, sqliteStore, botMemory: new BotMemoryService(sqliteStore, { clock }) };
    const before = new AutoMemoryIngestor(deps);
    const after = new AutoMemoryIngestor({ ...deps, semanticModelDir: resolve(process.argv[2]) });
    const bot = { id: 'dot', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'], lifeGraphWritePolicy: 'disabled' } };
    async function say(userText, options = {}) {
      now += 1000;
      const result = await before.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
        userText, runId: 'exchange-' + now, ...options });
      if (!result.episodicId) throw new Error('test setup');
      return result.episodicId;
    }
    const a = await say('На выходные забронировал отель у реки.');
    const b = await say('На выходные собирался посмотреть выставку в музее.');
    await say('На выходные забронировал гостиницу в другом городе.', { trustedUserText: false });
    await say('На выходные забронировал гостиницу в лесу.', { bot: { ...bot, id: 'other' } });
    const queryText = 'Какую гостиницу я выбрал на выходные?';
    const ask = async reader => (await reader.buildPromptMemoryBlock({ bot, queryText })).evidenceIds;
    if (!await after.semanticRanker?.ready) {
      console.error('Pinned Blink model unavailable. Verify both local files and their SHA-256 digests.');
      process.exitCode = 1;
      return;
    }
    const direct = await ask(before);
    const ranked = await ask(after);
    if (direct.length !== 2 || ranked.length !== 2 || direct[0] !== b || direct[1] !== a
        || ranked[0] !== a || ranked[1] !== b) throw new Error('unexpected rank or scope');
    console.log('Blink ready. The Russian paraphrase ranked the hotel first. Both readers excluded unverified and foreign messages.');
  } finally { sqliteStore.close(); }
}

main().catch(() => {
  console.error('Local semantic smoke test failed. Check the isolated prompt path and retry.');
  process.exitCode = 1;
});

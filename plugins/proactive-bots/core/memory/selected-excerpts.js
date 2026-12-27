import { canReuseChatMessage } from '../shared/chat-reply.js';
import { sha256Hex } from '../shared/hash.js';
import { hasBorrowedSpeech, disownedRevision } from './attribution.js';
import { turnWindow } from './auto-memory-ingestor.js';
import { propagateTaint } from './dendrem-service.js';
import { shouldBypassMemory, shouldSkipMemory } from './fact-extractor.js';
import { formatRecallBlock } from './inject-plan.js';
import { permitted } from './recall-engine.js';
import { currentOwnMemoryGrant, ownMemoryRequester } from './route-policy.js';

const overhead = Buffer.byteLength(formatRecallBlock([''])) - 3;
const clean = text => text.replace(/\s+/gu, ' ').trim();

function ownerTurn(row, botId, memory, now) {
  if (row.role !== 'user' || !row.id || !row.runId || row.dryRun || row.source || row.tainted ||
    row.metadata?.source || row.metadata?.tainted || row.metadata?.replyTo || row.metadata?.beat ||
    row.attachments?.length || row.metadata?.attachments?.length || row.callId || row.callMeta ||
    !(Date.parse(row.createdAt) <= now.getTime()) || !canReuseChatMessage(row, botId, memory)) return false;
  const text = row.text;
  return typeof text === 'string' && text.trim() && text.isWellFormed() &&
    !shouldBypassMemory(text) && !shouldSkipMemory(text) && !hasBorrowedSpeech(text) &&
    !disownedRevision(text) && memory._scrub(text) === text;
}

// Both the original chat row and its corresponding trusted, still-eligible
// episode must be visible. Never recover a missing author from generated prose,
// even when the owner knows a run ID. Read the store after any awaited I/O.
export async function selectionCandidates(services, bot, local) {
  const memory = services.memoryIngestor;
  const store = memory?.sqliteStore;
  const requester = ownMemoryRequester(bot);
  if (!store?.listBotMemoriesRaw || !memory.isHistorySuppressed || !memory._scrub ||
    !requester.allowedCompartments.includes('PERSONAL_PRIVATE')) return [];
  const rows = await services.repository.listChatMessages(bot.id, { limit: 400, contextChannel: null });
  if (bot.ownMemoryGrant && !(await currentOwnMemoryGrant(services.repository, bot))) return [];
  const now = services.clock();
  const records = store.listBotMemoriesRaw(bot.id, {
    layer: 'episodic_run', promptOnly: true, isLocalRoute: local, limit: 500,
    allowedCompartments: requester.allowedCompartments,
  });
  const episodes = new Map();
  for (const record of records) {
    if (record.botId !== bot.id || !record.sourceRunId || !record.id || record.layer !== 'episodic_run' ||
      record.compartment !== 'PERSONAL_PRIVATE' || record.trustTier !== 'T1_VERIFIED_LOCAL' ||
      !record.tags?.includes('conversation_turn') || !record.tags?.includes('user_chat') ||
      record.tags.includes('disowned_revision') || propagateTaint([record]) ||
      !(Date.parse(record.createdAt) <= now.getTime()) || !(Date.parse(record.expiresAt) > now.getTime()) ||
      !permitted(record, requester, local, now)) continue;
    episodes.set(record.sourceRunId, episodes.has(record.sourceRunId) ? null : record);
  }
  const eligible = [];
  for (const row of rows) {
    const record = episodes.get(row.runId);
    if (!record || !ownerTurn(row, bot.id, memory, now)) continue;
    const original = clean(row.text);
    const stored = String(record.content).split('\n', 2)[1];
    if (stored !== 'User: ' + turnWindow(original, true)) continue;
    const shortened = original.length > 600;
    const user = shortened ? original.slice(0, 600).replace(/\S+$/u, '').trimEnd() : original;
    if (!user || !stored.startsWith('User: ' + user) || shouldSkipMemory(user) || memory._scrub(user) !== user) continue;
    const date = new Date(row.createdAt).toISOString();
    const slice = { id: record.id, runId: row.runId, date, kind: 'chat', user };
    const line = '[' + date + '] User: ' + user;
    const bytes = Buffer.byteLength(formatRecallBlock([line])) - overhead;
    eligible.push({ key: sha256Hex([row.id, slice, shortened]), line, slice, shortened, bytes });
    episodes.delete(row.runId);
  }
  return eligible.reverse().sort((a, b) => b.slice.date.localeCompare(a.slice.date));
}

export function selectionBlock(rows) {
  return {
    markdownBlock: formatRecallBlock(rows.map(r => r.line)),
    historySlices: rows.map(r => r.slice),
    stats: { episodicCount: rows.length, prospectiveCount: 0 },
  };
}

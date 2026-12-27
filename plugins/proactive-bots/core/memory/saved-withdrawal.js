import { aboutOwner, ownerObservations } from './recall-policy.js';
import { exactClaim, withdrawalSlot } from './recall-updates.js';
import { retractEdges } from './memory-lineage.js';
import { memoryRequester, isLocalFreeRoute } from './route-policy.js';

export function savedStatement(record, corrected = true) {
  return record.content?.match(/^User: (?:запомни(?:,? что)?|remember(?: that)?)[,:\s]+(.+)$/imu)?.[1]
    || (corrected && record.content?.match(/^User: (?:поправка|исправление|correction)[,:\s]+(.+)$/imu)?.[1]);
}

// The local command and the chat ingestor must agree about exactly which
// statement the owner can amend. Never pick one of several possible matches.
export function matchingStatements(ingestor, bot, route, slot) {
  const { sqliteStore: store, dendrem: graph } = ingestor;
  if (!slot || !aboutOwner(slot) || !store || !graph || !bot?.id) return [];
  const requester = memoryRequester(bot);
  return store.listEdgesRaw({ fromEntityId: 'ent_user_self', relation: 'stated_fact' })
    .filter(edge => edge.provenance?.botId === bot.id && edge.provenance.sourceKind === 'user_chat'
      && edge.trustTier === 'T0_USER_EXPLICIT' && edge.status === 'confirmed' && !edge.tainted && !edge.expiredAt
      && edge.compartment === 'PERSONAL_PRIVATE' && edge.domainSlice === 'personal' && graph.canRead(requester, edge)
      && (edge.syncPolicy !== 'mac_only' || isLocalFreeRoute(route)) && exactClaim(edge.summaryText)?.slot === slot);
}

export function findSavedStatement(ingestor, bot, route, slot, at) {
  const active = matchingStatements(ingestor, bot, route, slot);
  if (active.length !== 1 || at > ingestor.clock().toISOString()) return;
  const store = ingestor.sqliteStore;
  const [edge] = active;
  if (!(edge.validFrom < at) || edge.provenance.lastSeenAt >= at || withdrawalSlot(edge.summaryText)
      || ownerObservations(edge.summaryText) !== edge.summaryText
      || !store.getEntityRaw(edge.toEntityId)?.attributes?.autoFact) return;

  // The graph strips "remember". Check the original(s) before changing any
  // state so a compound turn cannot lose a different statement with it.
  const sources = store.db.prepare('SELECT * FROM memory_evidence WHERE edge_id=?').all(edge.id);
  if (!sources.length || sources.length !== edge.proofCount) return;
  for (const source of sources) {
    if (source.bot_id !== bot.id || !source.run_id) return;
    const episode = store.getBotMemoryRaw(source.episode_id, { botId: bot.id });
    if (!episode || episode.botId !== bot.id || episode.sourceRunId !== source.run_id
        || episode.trustTier !== 'T1_VERIFIED_LOCAL' || episode.tainted || episode.compartment !== edge.compartment
        || !episode.tags.includes('conversation_turn') || !episode.tags.includes('user_chat')
        || (episode.syncPolicy === 'mac_only' && !isLocalFreeRoute(route))) return;
    const saved = savedStatement(episode, Boolean(edge.supersedesId) || episode.tags.includes('verified_correction'));
    if (!saved || saved.replace(/[.!]+$/u, '').toLowerCase() !== edge.summaryText.toLowerCase()) return;
  }
  return { edge, sources };
}

// A cancellation is not a request to pin a new fact or extend the
// lifetime of the user's message.
export function withdrawSavedStatement(ingestor, bot, route, text, at) {
  const saved = findSavedStatement(ingestor, bot, route, withdrawalSlot(text), at);
  if (!saved) return;
  const { edge, sources } = saved;
  const store = ingestor.sqliteStore;
  retractEdges(store, [edge], at, null, sources);
  store.appendForensicEvent({
    actor: 'user', botId: bot.id, eventType: 'life_graph.edge.withdraw',
    compartment: edge.compartment, trustTier: edge.trustTier, payload: { id: edge.id },
  });
}

import { aboutOwner, ownerObservations } from './recall-policy.js';
import { exactClaim, withdrawalSlot } from './recall-updates.js';
import { retractEdges } from './memory-lineage.js';
import { memoryRequester, isLocalFreeRoute } from './route-policy.js';

export function savedStatement(record) {
  return record.content?.match(/^User: (?:запомни(?:,? что)?|remember(?: that)?)[,:\s]+(.+)$/imu)?.[1];
}

// Only withdraw a single, previously saved value. A cancellation is not a
// request to pin a new fact or extend the lifetime of the user's message.
export function withdrawSavedStatement(ingestor, bot, route, text, at) {
  const slot = withdrawalSlot(text);
  const { sqliteStore: store, dendrem: graph } = ingestor;
  if (!slot || !aboutOwner(slot) || !store || !graph || !bot?.id || at > ingestor.clock().toISOString()) return;
  const requester = memoryRequester(bot);
  const active = store.listEdgesRaw({ fromEntityId: 'ent_user_self', relation: 'stated_fact' })
    .filter(edge => edge.provenance?.botId === bot.id && edge.provenance.sourceKind === 'user_chat'
      && edge.trustTier === 'T0_USER_EXPLICIT' && edge.status === 'confirmed' && !edge.tainted && !edge.expiredAt
      && edge.compartment === 'PERSONAL_PRIVATE' && edge.domainSlice === 'personal' && graph.canRead(requester, edge)
      && (edge.syncPolicy !== 'mac_only' || isLocalFreeRoute(route)) && exactClaim(edge.summaryText)?.slot === slot);
  if (active.length !== 1) return;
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
    const saved = savedStatement(episode);
    if (!saved || saved.replace(/[.!]+$/u, '').toLowerCase() !== edge.summaryText.toLowerCase()) return;
  }
  retractEdges(store, [edge], at, null, sources);
  store.appendForensicEvent({
    actor: 'user', botId: bot.id, eventType: 'life_graph.edge.withdraw',
    compartment: edge.compartment, trustTier: edge.trustTier, payload: { id: edge.id },
  });
}

import { autoEntityId, extractUserFacts, shouldBypassMemory, shouldSkipMemory } from './fact-extractor.js';
import { aboutOwner, ownerObservations } from './recall-policy.js';
import { exactClaim, withdrawalSlot } from './recall-updates.js';
import { findSavedStatement, matchingStatements } from './saved-withdrawal.js';
import { retractEdges, retireMemory } from './memory-lineage.js';
import { memoryRequester, isLocalFreeRoute } from './route-policy.js';
import { permitted } from './recall-engine.js';

const request = /^(запомни(?:,? что)?|remember(?: that)?|поправка|исправление|correction)[,: ]+(.+)$/iu;
const uncertain = /(?:^| )(?:если|например|допустим|возможно|наверное|кажется|может|или|и|но|не|ли|maybe|probably|if|suppose|example|perhaps|or|and|but|not)(?: |$)/iu;

function parse(text) {
  if (typeof text !== 'string' || text.length > 240 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)
      || shouldSkipMemory(text) || shouldBypassMemory(text)) return null;
  const withdrawn = withdrawalSlot(text);
  if (withdrawn && aboutOwner(withdrawn)) return { slot: withdrawn, action: 'withdraw' };
  const match = request.exec(text.trim().replace(/[.!]$/u, ''));
  if (!match) return null;
  const [, prefix, body] = match;
  if (!/^[\p{L}\d][\p{L}\d —-]*$/u.test(body) || uncertain.test(body) || withdrawalSlot(body)
      || ownerObservations(body) !== body) return null;
  const facts = extractUserFacts(text);
  const [fact] = facts;
  if (facts.length !== 1 || fact.summaryText !== body || fact.domainSlice !== 'personal') return null;
  const edit = /^(?:поправка|исправление|correction)$/iu.test(prefix);
  if (fact.relation === 'stated_fact') {
    const slot = exactClaim(body)?.slot;
    if (!slot || !aboutOwner(slot) || !/^(?:my|мой|моя|мое) /u.test(slot)) return null;
    return { fact, slot, action: edit ? 'edit' : 'save' };
  }
  if (edit || !['name_is', 'lives_in', 'prefers'].includes(fact.relation)) return null;
  return { fact, action: 'save' };
}

function verify(ok) {
  if (!ok) throw new Error('memory_write_unverified');
}

// The life graph is shared. A new profile value must not implicitly
// retract a fact in a different bot, slice or route.
function checkProfile(store, fact, botId) {
  const target = autoEntityId(botId, fact, 'T0_USER_EXPLICIT');
  const peers = store.listEdgesRaw({ fromEntityId: 'ent_user_self',
    relation: fact.exclusivityKey ? null : fact.relation });
  for (const edge of peers) {
    if (fact.exclusivityKey && edge.exclusivityKey !== fact.exclusivityKey) continue;
    verify(edge.toEntityId === target && edge.provenance?.botId === botId);
  }
}

function verifiedFact(memory, requester, local, runId, episodeId, fact) {
  // Re-read through the same bounded, ACL-filtered index used by recall.
  // A matching old value alone does not establish a successful write.
  const { botId } = requester;
  const evidence = memory.sqliteStore.db.prepare(
    'SELECT edge_id FROM memory_evidence WHERE bot_id=? AND run_id=? AND episode_id=?',
  ).all(botId, runId, episodeId);
  verify(evidence.length === 1);
  const now = memory.clock();
  const hit = memory.dendrem.search({ ...requester, automaticRecall: true }, fact.summaryText, {
    limit: 32, promptOnly: true, isLocalRoute: local, now,
  }).find(({ edge }) => edge.id === evidence[0].edge_id)?.edge;
  verify(hit && permitted(hit, requester, local, now) && hit.status === 'confirmed' && !hit.tainted
    && hit.summaryText.toLowerCase() === fact.summaryText.toLowerCase()
    && hit.trustTier === 'T0_USER_EXPLICIT' && hit.provenance?.sourceKind === 'user_chat'
    && hit.provenance.botId === botId && hit.relation === fact.relation
    && hit.fromEntityId === 'ent_user_self' && hit.toEntityId === autoEntityId(botId, fact, 'T0_USER_EXPLICIT'));
  return hit;
}

// An ordinary statement can exist solely as a dated chat episode. Only
// a single, complete, same-bot assertion can be the source of a correction.
// Do not guess from the assistant's answer, join several turns, amend a
// private graph entry via a more permissive episode, or scan old chat logs.
function priorEpisode(memory, bot, requester, local, slot, at) {
  const store = memory.sqliteStore;
  const graph = store.listEdgesRaw({ fromEntityId: 'ent_user_self', relation: 'stated_fact' });
  if (graph.some(edge => edge.provenance?.botId === bot.id && edge.status === 'confirmed'
      && !edge.expiredAt && exactClaim(edge.summaryText)?.slot === slot)) return;
  const limit = 128;
  const terms = slot.split('|')[0].split(' ').slice(1);
  const rows = store.listBotMemoriesRaw(bot.id, { layer: 'episodic_run', promptOnly: true,
    allowedCompartments: ['PERSONAL_PRIVATE'], isLocalRoute: local, recallTerms: terms, limit });
  if (rows.length === limit) return;
  let previous;
  for (const row of rows) {
    if (row.botId !== bot.id || !row.sourceRunId || row.tainted || row.trustTier !== 'T1_VERIFIED_LOCAL'
        || !row.tags.includes('conversation_turn') || !row.tags.includes('user_chat')
        || row.tags.includes('disowned_revision') || row.createdAt >= at
        || !permitted(row, requester, local, memory.clock()) || memory.isHistorySuppressed(bot.id, row.sourceRunId)) continue;
    const user = row.content.match(/^\[[^\]\n]+\] \(user_chat\)\nUser: ([^\n]+)(?:\nDot: [\s\S]*)?$/u)?.[1];
    if (!user || ownerObservations(user) !== user || memory._scrub(user) !== user) continue;
    const claim = exactClaim(user);
    if (claim?.slot !== slot) continue;
    if (previous || claim.amended || claim.text !== user || user.length > 240
        || !/^[\p{L}\d][\p{L}\d —-]*[.!]?$/u.test(user) || extractUserFacts(user).length) return;
    previous = row;
  }
  return previous;
}

function addTag(store, episode, tag) {
  store.upsertBotMemory({ ...episode, tags: [...episode.tags, tag], revision: episode.revision + 1 });
  verify(store.getBotMemoryRaw(episode.id, { botId: episode.botId })?.tags?.includes(tag));
}

// Called only by the direct, authenticated owner-chat path after PolicyGate.
// The caller wraps this synchronous function in a single SQLite transaction.
export function savedStatementCommand(prompt) {
  const command = parse(prompt);
  if (!command) return null;
  const { fact, action, slot } = command;
  const ru = /^[а-яё]/iu.test(prompt.trim());
  return ({ memory, bot, runId, userText, now }) => {
    const store = memory?.sqliteStore;
    const requester = memoryRequester(bot);
    const route = bot?.modelRouting?.pinnedRoute ?? null;
    const local = isLocalFreeRoute(route);
    verify(bot?.id && bot.status === 'active' && bot.governance?.defaultMode !== 'dry_run' && runId
      && store?._txDepth > 0 && memory.dendrem?.store === store && memory.botMemory?.store === store
      && userText === prompt && memory._scrub(userText) === userText
      && bot.memoryScope?.lifeGraphWritePolicy !== 'disabled' && requester.allowedCompartments.includes('PERSONAL_PRIVATE')
      && requester.lifeGraphReadSlices?.some(slice => slice === 'personal' || slice === '*'));

    const at = now.toISOString();
    const previous = action !== 'save' && findSavedStatement(memory, bot, route, slot, at);
    const earlier = action === 'edit' && !previous && priorEpisode(memory, bot, requester, local, slot, at);
    if (action !== 'save' && !previous && !earlier) return {
      changed: false, text: ru ? 'Не удалось однозначно определить запись. Ничего не изменил.'
        : 'I could not identify a single saved entry. Nothing changed.',
    };
    if (slot && fact) {
      const target = autoEntityId(bot.id, fact, 'T0_USER_EXPLICIT');
      if (action === 'save' && matchingStatements(memory, bot, route, slot).some(edge => edge.toEntityId !== target)) {
        return { changed: false, text: ru ? 'Для этого предмета есть другое значение. Чтобы заменить его, начните с «Поправка».'
          : 'There is a different value for this item. Start with “Correction” to replace it.' };
      }
      if (action === 'edit' && previous?.edge.toEntityId === target) {
        return { changed: false, text: ru ? 'Значение совпадает. Ничего не изменил.' : 'The value matches. Nothing changed.' };
      }
    } else if (fact) checkProfile(store, fact, bot.id);
    const result = memory._writeTurn({ bot, runId, userText, trustedUserText: true, source: 'user_chat', route, now });
    verify(!result.skipped && result.episodicId && result.extractedCount === (fact ? 1 : 0));
    const episode = store.findTurn(bot.id, runId);
    verify(episode?.id === result.episodicId && episode.botId === bot.id && episode.sourceRunId === runId
      && !episode.tainted && episode.trustTier === 'T1_VERIFIED_LOCAL' && permitted(episode, requester, local, memory.clock())
      && !memory.isHistorySuppressed(bot.id, runId));
    if (fact) {
      const current = verifiedFact(memory, requester, local, runId, episode.id, fact);
      if (action === 'edit') addTag(store, episode, 'verified_correction');
      if (earlier) {
        addTag(store, earlier, 'superseded_observation');
        // This revision has no predecessor edge. Keep its origin across
        // snapshot rollback even after the underlying chat turn expires.
        store.upsertEdge({ ...current, revision: current.revision + 1,
          provenance: { ...current.provenance, supersedesEpisodeId: earlier.id } });
        retireMemory(store, { memories: [earlier], past: [{
          bot_id: bot.id, episode_id: earlier.id, run_id: earlier.sourceRunId,
        }] });
        verify(memory.isHistorySuppressed(bot.id, earlier.sourceRunId) && !memory.isHistorySuppressed(bot.id, runId));
        store.appendForensicEvent({ actor: 'user', botId: bot.id, eventType: 'life_graph.edge.supersede',
          compartment: current.compartment, trustTier: current.trustTier, payload: { id: current.id, episodeId: earlier.id } });
      } else if (action === 'edit') {
        verify(current.id !== previous.edge.id);
        retractEdges(store, [previous.edge], at, current, previous.sources);
        store.upsertEdge({ ...current, supersedesId: previous.edge.id, revision: current.revision + 1 });
        store.appendForensicEvent({ actor: 'user', botId: bot.id, eventType: 'life_graph.edge.supersede',
          compartment: current.compartment, trustTier: current.trustTier,
          payload: { id: current.id, revokedIds: [previous.edge.id] } });
      }
      return { changed: true, text: ru ? 'Сохранил и проверил запись в памяти этого бота.'
        : 'Saved and verified the entry in this bot’s memory.' };
    }
    const prior = store.getEdgeRaw(previous.edge.id);
    verify(prior?.status === 'retracted' && prior.validTo === at);
    addTag(store, episode, 'verified_withdrawal');
    return { changed: true, text: ru ? 'Отметил запись как недействующую.' : 'Marked the saved entry as inactive.' };
  };
}

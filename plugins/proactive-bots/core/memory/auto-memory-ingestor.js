/**
 * Automatic Cognitive Memory Ingestor (`AutoMemoryIngestor`).
 *
 * Bridges chat turns (`BotRunner`) and live voice calls (`VoiceCallManager`) with:
 *  - `SqliteDendremStore` (Layer A forensic events + Layer B bi-temporal Life Graph)
 *  - `DendremService` (ACL-guarded hybrid search + contradiction-before-dedup upserts)
 *  - `BotMemoryService` (per-bot `working_core`, `episodic_run`, `procedural_skill`, `semantic_note`)
 *  - `buildInjectPlan` (KV-cache-safe prompt assembly)
 */

import { ValidationError } from '../shared/errors.js';
import { sha256Hex } from '../shared/hash.js';
import { propagateTaint } from './dendrem-service.js';
import { observeDreamTurn } from './dream-patterns.js';
import { hasBorrowedSpeech, disownedRevision } from './attribution.js';
import { localSemanticRanker } from './semantic-ranker.js';
import { buildRecallBlock, unavailableRecall } from './recall-engine.js';
import { autoEntityId, extractUserFacts, shouldBypassMemory, shouldSkipMemory } from './fact-extractor.js';
import { pastTurn, recordEvidence, retireMemory } from './memory-lineage.js';
import { withdrawSavedStatement } from './saved-withdrawal.js';
import { confirmReminderReply, planReminderReply, recallCommitments, trackCommitments } from '../governor/contextual-reminders.js';
import { topicReminderCommand } from '../governor/reminder-command.js';

const USER_SELF_ENTITY_ID = 'ent_user_self';

const TRIVIAL_GREETING_RE = /^(?:привет|приветик|хай|хелло|здравствуй(?:те)?|ку|йоу|hi|hello|hey|ok|okay|ок|окей|да|нет|ага|угу|спс|спасибо|thanks|thank you|thx|пока|bye|good morning|доброе утро|добрый день|добрый вечер)[\s!.?,…]*$/i;

function clip(text, maxLen = 240) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

// Only retain a larger, two-ended window for authenticated, untainted chat.
// Check the complete scrubbed turn for opt-out and secrets BEFORE shortening.
export function turnWindow(text, trusted) {
  if (!trusted) return clip(text, 600);
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= 1600) return clean;
  const head = clean.slice(0, 960).replace(/\S+$/u, '');
  const tail = clean.slice(-630).replace(/^\S+/u, '');
  // Avoid joining two clauses or cropping through a number. For very long
  // unbroken strings omit the clipped word rather than preserving a suffix.
  return head + ' […] ' + tail;
}

export class AutoMemoryIngestor {
  /**
   * @param {object} [options]
   * @param {import('../storage/sqlite-dendrem-store.js').SqliteDendremStore | null} [options.sqliteStore]
   * @param {import('./dendrem-service.js').DendremService | null} [options.dendrem]
   * @param {import('./bot-memory-service.js').BotMemoryService | null} [options.botMemory]
   * @param {import('../security/redactor.js').RedactionEngine | null} [options.redactor]
   * @param {string | null} [options.semanticModelDir] Local, operator-selected Blink directory.
   * @param {object | null} [options.services]
   * @param {() => Date} [options.clock]
   */
  constructor({
    sqliteStore = null,
    dendrem = null,
    botMemory = null,
    redactor = null,
    services = null,
    semanticModelDir = null,
    clock = () => new Date(),
  } = {}) {
    this.sqliteStore = sqliteStore;
    this.dendrem = dendrem;
    this.botMemory = botMemory;
    this.redactor = redactor;
    this.services = services;
    this.semanticRanker = localSemanticRanker(semanticModelDir);
    // Prompt assembly may retry or switch provider. Never cache chat text.
    this._preparedCues = new Map();
    this._pendingReminderWrites = new Set();
    this.clock = clock;
  }

  _scrub(text) {
    const s = String(text ?? '');
    if (!this.redactor) return s;
    const safe = this.redactor.scrubString?.(s);
    if (typeof safe !== 'string') throw new ValidationError('Memory redaction unavailable');
    return safe;
  }

  _isTrivialTurn(userText, assistantText) {
    const u = String(userText ?? '').trim();
    const a = String(assistantText ?? '').trim();
    if (!u && !a) return true;
    if (u && TRIVIAL_GREETING_RE.test(u) && u.split(/\s+/).length <= 2 && a.length < 180) {
      return true;
    }
    return false;
  }

  extractFacts(userText) {
    return extractUserFacts(this._scrub(userText).trim());
  }

  isHistorySuppressed(botId, runId, { history = false } = {}) {
    return this.sqliteStore?.isHistorySuppressed?.(botId, runId) || (!history && pastTurn(this.sqliteStore, botId, runId));
  }

  _cueKey(botId, runId, route) {
    return JSON.stringify([botId, runId, route?.provider, route?.model]);
  }

  // The final model window can be smaller than the retrieval budget.
  // Only narrow the very same selection, never add or reassign a cue.
  retainPreparedCues({ botId, runId, route, stats, positions }) {
    if (!runId || !stats?.prospectiveEdgeIds?.length) return;
    const key = this._cueKey(botId, runId, route);
    const prepared = this._preparedCues.get(key);
    if (prepared?.stats !== stats) return;
    const ids = stats.prospectiveEdgeIds.filter((_, i) => positions.includes(i));
    this._preparedCues.set(key, { ...prepared, stats: { ...stats, prospectiveCount: ids.length, prospectiveEdgeIds: ids } });
  }

  // The runner supplies only a completed, direct owner answer. Recheck the
  // current profile and source immediately before writing the chat row.
  async withReminderReply({ repository, bot, runId, route, userText, assistantText }, append) {
    const key = this._cueKey(bot.id, runId, route);
    const prepared = this._preparedCues.get(key);
    if (!runId || !prepared) return append();
    const idsForReply = [...prepared.localIds, ...prepared.stats.prospectiveEdgeIds];
    if (!idsForReply.length) return append();
    let plan;
    try {
      const current = await repository.getBot(bot.id);
      if (current?.id === bot.id && current.createdAt === bot.createdAt && current.status === 'active'
        && current.governance?.defaultMode !== 'dry_run' && this._preparedCues.get(key) === prepared
        && !this.isHistorySuppressed(bot.id, runId) && !shouldBypassMemory(userText) && !shouldSkipMemory(userText)
        && !shouldSkipMemory(assistantText) && !hasBorrowedSpeech(userText) && !disownedRevision(userText)) {
        plan = planReminderReply({
          store: this.sqliteStore, dendrem: this.dendrem, bot: current, route, now: this.clock(), userText, assistantText,
          preparedEdgeIds: idsForReply.filter(id => !this._pendingReminderWrites.has(id)),
          localIds: prepared.localIds,
          signatures: prepared.signatures,
        });
        if (plan && (this._scrub(plan.text) !== plan.text || shouldSkipMemory(plan.text))) plan = null;
      }
    } catch {
      plan = null;
    }
    if (!plan) return append();

    // Concurrent replies cannot both add the same local line. A failed
    // append releases the reservation without changing the persistent state.
    const ids = plan.shown.map(trigger => trigger.linkedEdgeIds[0]);
    for (const id of ids) this._pendingReminderWrites.add(id);
    try {
      // The reply itself may already say the complete action. Keep that
      // reply visible to the owner without making it a fresh automatic cue.
      const message = await append(plan.text, plan.mentioned.length > 0);
      if (message?.id && plan.mentioned.length) prepared.mentioned = plan.mentioned;
      try {
        confirmReminderReply({ store: this.sqliteStore, botId: bot.id, runId, message, plan, now: this.clock() });
      } catch {
        // Optional memory must never discard or retry an already saved reply.
      }
      return message;
    } finally {
      for (const id of ids) this._pendingReminderWrites.delete(id);
    }
  }

  async buildPromptMemoryBlock(options = {}) {
    const { bot, route, runId, queryText = '' } = options;
    let result;
    let signatures;
    let localIds = [];
    try {
      if (!bot?.id || typeof bot.id !== 'string' || !bot.id.trim()) return unavailableRecall();
      const select = reminderRuns => recallCommitments({
        store: this.sqliteStore, dendrem: this.dendrem, bot, route, queryText, now: this.clock(), reminderRuns,
      });
      let prospectiveCues = options.historyOnly || shouldBypassMemory(queryText) ? [] : select();
      if (options.reminderRuns && prospectiveCues.some(cue => !cue.localOnly && topicReminderCommand(cue.summaryText))) {
        // The source may have been withdrawn while the receipt lookup ran.
        prospectiveCues = select(await options.reminderRuns());
      }
      // An edited task can keep its ID. Never append a replacement which
      // was not in this run's admitted cue.
      if (prospectiveCues.length) signatures = new Map(prospectiveCues.map(c => [c.edgeId, sha256Hex(c.summaryText)]));
      // The model must never translate or repeat the locally delivered
      // action. Keep only the IDs and signatures across generation.
      result = await buildRecallBlock(this, { ...options, prospectiveCues: prospectiveCues.filter(c => !c.localOnly) });
      localIds = prospectiveCues.filter(c => c.localOnly && !result.stats.evidenceIds.includes(c.edgeId)).map(c => c.edgeId);
    } catch {
      // Memory is optional. Do not retry with weaker scope or raw content.
      // Replacing a previous cue selection for this run prevents false delivery.
      result = unavailableRecall();
    }
    // A read-only chat search does not ingest the turn or deliver cues.
    if (runId && !options.historyOnly) {
      this._preparedCues.set(this._cueKey(bot?.id, runId, route), { stats: result.stats, signatures, localIds });
      while (this._preparedCues.size > 256) this._preparedCues.delete(this._preparedCues.keys().next().value);
    }
    return result;
  }

  _ensureUserSelfEntity(botId, tainted, nowIso) {
    if (!this.dendrem || !this.sqliteStore) return null;
    const existing = this.sqliteStore.getEntityRaw(USER_SELF_ENTITY_ID);
    if (existing && (tainted || existing.status === 'confirmed')) return existing;
    try {
      return this.dendrem.upsertEntity({
        id: USER_SELF_ENTITY_ID,
        kind: 'person',
        canonicalName: 'User',
        domainSlice: 'personal',
        compartment: 'PERSONAL_PRIVATE',
        trustTier: tainted ? 'T2_PROPOSED' : 'T0_USER_EXPLICIT',
        status: tainted ? 'proposed' : 'confirmed',
        decayClass: 'PinnedHard',
        summary: 'Primary DeepSeek Harness user.',
        createdAt: nowIso,
      }, { caller: tainted ? 'agent' : 'user', actor: tainted ? 'bot_worker' : 'user', botId });
    } catch {
      return null;
    }
  }

  _upsertFactsToLifeGraph({ botId, facts, tainted, source, runId, nowIso, episodicId, allowUserExplicitTier = false }) {
    if (!this.dendrem || !this.sqliteStore || !facts?.length) return [];
    const explicit = allowUserExplicitTier === true && source === 'user_chat' && !tainted;
    const trustTier = explicit ? 'T0_USER_EXPLICIT' : 'T2_PROPOSED';
    const options = { caller: explicit ? 'user' : 'agent', actor: explicit ? 'user' : 'bot_worker', botId };
    const user = this._ensureUserSelfEntity(botId, !explicit, nowIso);
    if (!user) return [];
    const edges = [];
    for (const f of facts.slice(0, 12)) {
      const summaryText = clip(this._scrub(f?.summaryText ?? f?.content ?? f?.canonicalName ?? ''), 300);
      if (!summaryText || shouldSkipMemory(summaryText)) continue;
      const relation = String(f.relation || 'stated_fact').trim().slice(0, 64);
      const provenance = { sourceKind: source, botId, runId: runId ?? null, observedAt: nowIso, episodicId };
      const labels = {
        trustTier, tainted: Boolean(tainted), status: explicit ? 'confirmed' : 'proposed',
        decayClass: f.decayClass || 'Semantic', domainSlice: f.domainSlice || 'personal',
        compartment: explicit ? 'PERSONAL_PRIVATE' : f.compartment || 'PERSONAL_PRIVATE',
        syncPolicy: f.syncPolicy,
      };
      try {
        const edge = this.sqliteStore._runInTransaction(() => {
          const id = autoEntityId(botId, { ...f, relation, summaryText }, trustTier);
          let target = this.sqliteStore.getEntityRaw(id);
          if (!target || (target.status === 'retracted' && explicit)) {
            target = this.dendrem.upsertEntity({
              id, ...labels, validFrom: nowIso, kind: f.kind || 'observation', summary: summaryText,
              canonicalName: clip(this._scrub(f.canonicalName || summaryText), 120),
              attributes: { autoFact: true }, provenance: [provenance],
            }, options);
          }
          const result = this.dendrem.upsertEdge({
            // Use one timestamp for the source and trigger eligibility, even across a clock tick.
            ...labels, validFrom: nowIso, fromEntityId: user.id, toEntityId: target.id, relation, summaryText,
            exclusivityKey: explicit ? f.exclusivityKey : null,
            polarity: f.polarity || 'positive', confidence: explicit ? 0.95 : 0.65,
            weight: explicit ? 0.9 : 0.6, provenance,
          }, options);
          recordEvidence(this.sqliteStore, result.edge, { botId, runId, episodicId });
          return result.edge;
        });
        edges.push(edge);
      } catch (error) {
        if (error?.details?.staleObservation === true) {
          // Also fence the obsolete transcript and its potential dream input.
          const episode = episodicId && this.sqliteStore.getBotMemoryRaw(episodicId, { botId });
          if (episode) retireMemory(this.sqliteStore, { memories: [episode] });
          else this.sqliteStore.suppressHistory(botId, runId);
        }
        // A forgotten record or unsupported proposed fact cannot block other facts.
        if (!['PolicyDeniedError', 'ValidationError', 'SecurityInvariantError'].includes(error?.name)) throw error;
      }
    }
    return edges;
  }

  _updateWorkingCoreDigest({ botId, botWorkingCoreBudget = 4000, nowIso, latestLine, tainted, episodicId }) {
    if (!this.botMemory || !this.sqliteStore) return false;
    const existing = this.sqliteStore.listBotMemoriesRaw(botId, { layer: 'working_core', promptOnly: true })
      .find(row => row.id.startsWith(`mem_digest_${botId}`) && row.tags.includes('auto_digest'));
    const episode = episodicId && this.sqliteStore.getBotMemoryRaw(episodicId, { botId });
    const expiresAt = [existing?.expiresAt, episode?.expiresAt].filter(Boolean).sort()[0];
    const digestId = existing?.id ?? `mem_digest_${botId}_${episodicId ?? nowIso}`;
    const prevLines = existing?.content
      ? existing.content.split('\n').map(l => l.trim()).filter(Boolean)
      : [];
    const nextLines = [...prevLines, `- [${nowIso.slice(0, 10)}] ${clip(latestLine, 260)}`].slice(-8);
    const mergedTainted = propagateTaint(existing ? [existing] : [], tainted);
    try {
      this.botMemory.upsert({
        id: digestId,
        botId,
        layer: 'working_core',
        title: 'Active Context Digest',
        content: nextLines.join('\n'),
        tags: ['auto_digest', 'rolling_context'], expiresAt,
        lineageEventIds: [...(existing?.lineageEventIds ?? []), episodicId].filter(Boolean).slice(-8),
        pinned: true,
        compartment: 'PERSONAL_PRIVATE',
        trustTier: mergedTainted ? 'T3_EXTERNAL_UNTRUSTED' : 'T1_VERIFIED_LOCAL',
        tainted: mergedTainted,
        decayClass: 'Semantic',
        importance: 0.75,
        createdAt: existing?.createdAt ?? nowIso,
      }, { workingCoreTokenBudget: botWorkingCoreBudget, caller: 'agent' });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Automatically persist substantive chat turns into DendrEM episodic + Life Graph memory.
   */
  async ingestTurn(options = {}) {
    const run = () => this._writeTurn(options);
    return this.sqliteStore?._runInTransaction ? this.sqliteStore._runInTransaction(run) : run();
  }

  _writeTurn({
    bot,
    runId = null,
    userText = '',
    assistantText = '',
    source = 'proactive_tick',
    tainted = false,
    extractedFacts = null,
    trustedUserText = undefined,
    localReminder = false,
    route = null,
    expectedEpoch = undefined,
    now = this.clock(),
  } = {}) {
    if (expectedEpoch !== undefined && (this.services?.resetEpoch ?? 0) !== expectedEpoch) {
      return { skipped: 'reset_epoch_mismatch', episodicId: null, extractedCount: 0, digestUpdated: false };
    }
    const botId = bot?.id || 'system';
    const userClean = this._scrub(userText).trim();
    const assistantClean = this._scrub(assistantText).trim();
    const hasExplicitFacts = Array.isArray(extractedFacts) && extractedFacts.length > 0;
    // Lack of a source-taint signal is not proof of authorship. Keep the
    // caller's explicit denial through storage, restart and digest creation.
    const unverifiedSpeaker = source === 'user_chat' && (trustedUserText === false || hasBorrowedSpeech(userClean));
    if (unverifiedSpeaker) tainted = true;
    const isUserOrigin = source === 'user_chat' && !unverifiedSpeaker
      && (trustedUserText ?? !tainted) === true && Boolean(userClean);
    const learnFromUser = isUserOrigin && !disownedRevision(userClean);
    const cueKey = this._cueKey(botId, runId, route);
    const selection = this._preparedCues.get(cueKey);
    const prepared = selection?.stats;
    const reminderHistory = localReminder || Boolean(selection?.mentioned);
    this._preparedCues.delete(cueKey);
    const previous = this.sqliteStore?.findTurn?.(botId, runId);
    if (previous || this.isHistorySuppressed(botId, runId)) {
      return { skipped: 'already_ingested', episodicId: previous?.id ?? null, extractedCount: 0, digestUpdated: false };
    }
    if (shouldSkipMemory(userClean) || shouldSkipMemory(assistantClean)) {
      this.sqliteStore?.suppressHistory?.(botId, runId);
      return { skipped: 'private_turn', episodicId: null, extractedCount: 0, digestUpdated: false };
    }
    const graphEnabled = bot?.memoryScope?.lifeGraphWritePolicy !== 'disabled';
    const autoFacts = learnFromUser && graphEnabled ? this.extractFacts(userClean) : [];
    const commitment = autoFacts.some(f => f.relation === 'commitment');

    if (!hasExplicitFacts && !prepared?.prospectiveEdgeIds?.length && this._isTrivialTurn(userClean, assistantClean)) {
      return { skipped: true, episodicId: null, extractedCount: 0, digestUpdated: false };
    }

    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const dayKey = nowIso.slice(0, 10);

    const summaryParts = [];
    const trustedTurn = isUserOrigin && trustedUserText === true && !tainted;
    // Retire the earlier statement before storing this independent owner
    // turn. Its prompt may itself have cited the now obsolete source.
    if (learnFromUser && trustedTurn && graphEnabled && runId) {
      withdrawSavedStatement(this, bot, route, userClean, nowIso);
    }
    if (userClean) summaryParts.push('User: ' + turnWindow(userClean, trustedTurn));
    if (assistantClean) summaryParts.push('Dot: ' + turnWindow(assistantClean, trustedTurn));
    const content = `[${nowIso}] (${source})\n${summaryParts.join('\n')}`;
    const title = clip(`${dayKey} ${source}: ${userClean || assistantClean}`, 96);

    let episodicId = null;
    if (this.botMemory) {
      try {
        const rec = this.botMemory.upsert({
          botId,
          layer: 'episodic_run',
          title,
          content,
          tags: [source, dayKey, 'conversation_turn', ...(commitment ? ['contextual_commitment'] : []),
            ...(reminderHistory ? ['local_reminder'] : []),
            ...(tainted ? ['tainted'] : []),
            ...(isUserOrigin && !learnFromUser ? ['disowned_revision'] : []),
            ...(tainted && isUserOrigin && trustedUserText === true ? ['verified_user_input'] : [])],
          compartment: 'PERSONAL_PRIVATE',
          trustTier: tainted ? 'T3_EXTERNAL_UNTRUSTED' : 'T1_VERIFIED_LOCAL',
          tainted: Boolean(tainted),
          decayClass: 'Episodic',
          importance: hasExplicitFacts ? 0.8 : 0.55,
          sourceRunId: runId ?? null,
          lineageEventIds: [...(prepared?.evidenceIds ?? []), ...(selection?.mentioned ?? [])],
          expiresAt: new Date(nowDate.getTime() + (bot?.memoryScope?.episodicRetentionDays ?? 90) * 86_400_000).toISOString(),
          createdAt: nowIso,
        }, { workingCoreTokenBudget: bot?.memoryScope?.workingCoreTokenBudget ?? 4000, caller: 'agent' });
        episodicId = rec.id;
        if (!reminderHistory && learnFromUser && trustedUserText === true && !tainted) {
          observeDreamTurn(this.sqliteStore, bot, rec, userClean);
        }
      } catch {
        // non-fatal
      }
    }

    if (this.sqliteStore) {
      try {
        this.sqliteStore.appendForensicEvent({
          actor: 'bot_worker',
          botId,
          eventType: `${source}.turn`,
          compartment: 'PERSONAL_PRIVATE',
          trustTier: tainted ? 'T3_EXTERNAL_UNTRUSTED' : 'T1_VERIFIED_LOCAL',
          tainted: Boolean(tainted),
          timestamp: nowIso,
          payload: {
            runId,
            episodicId,
            userLength: userClean.length,
            assistantLength: assistantClean.length,
          },
        });
      } catch {
        // non-fatal
      }
    }

    const origin = { botId, source, runId, nowIso, episodicId };
    const edges = this._upsertFactsToLifeGraph({
      ...origin, facts: autoFacts, tainted: false, allowUserExplicitTier: true,
    });
    // Model-suggested facts never inherit user provenance, even on a typed chat turn.
    const proposals = graphEnabled && hasExplicitFacts ? this._upsertFactsToLifeGraph({
      ...origin, source: 'model_proposal', facts: extractedFacts, tainted: true,
    }) : [];
    const extractedCount = edges.length + proposals.length;
    if (this.isHistorySuppressed(botId, runId)) {
      return { skipped: 'superseded_turn', episodicId, extractedCount, digestUpdated: false };
    }
    if (learnFromUser) {
      trackCommitments({
        store: this.sqliteStore, dendrem: this.dendrem, bot, edges,
        userText: userClean, route, localReminder, now: nowDate,
      });
    }

    const digestLine = userClean
      ? `${unverifiedSpeaker ? 'Unverified speaker' : 'User'} asked "${clip(userClean, 110)}" → ${clip(assistantClean || '(no reply)', 110)}`
      : clip(assistantClean, 200);
    // TMA-NM M2: never fold tainted turns into the clean Active Context Digest (`mem_digest_*`).
    const digestUpdated = !reminderHistory && !tainted && this._updateWorkingCoreDigest({
      botId, episodicId,
      botWorkingCoreBudget: bot?.memoryScope?.workingCoreTokenBudget ?? 4000,
      nowIso,
      latestLine: digestLine,
      tainted: false,
    });

    return {
      skipped: false,
      episodicId,
      extractedCount,
      digestUpdated,
    };
  }

  /**
   * Persist a finished voice call transcript & extracted user facts into DendrEM.
   * TMA-NM / MEM-8: Never fold `tainted: true` call transcripts into `Active Context Digest`
   * (`mem_digest_*` `working_core`). Persist full call summaries (no 16-line truncation cap)
   * as separate `episodic_run` / `semantic_note` records (`tainted: true`, `T3_EXTERNAL_UNTRUSTED`, `origin: 'voice_call'`).
   */
  async ingestVoiceCall({ bot, callRecord, now = this.clock() } = {}) {
    if (!callRecord) {
      return { skipped: true, episodicId: null, semanticNoteId: null, extractedCount: 0, digestUpdated: false };
    }
    const botId = bot?.id || callRecord.botId || 'system';
    const callId = callRecord.callId ?? callRecord.id;
    if (this.isHistorySuppressed(botId, callId)) {
      return { skipped: 'private_turn', episodicId: null, semanticNoteId: null, extractedCount: 0, digestUpdated: false };
    }
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const dayKey = nowIso.slice(0, 10);

    const startedMs = Date.parse(callRecord.startedAt ?? '');
    const endedMs = Date.parse(callRecord.endedAt ?? nowIso);
    const durationSec = Number.isFinite(startedMs) && Number.isFinite(endedMs)
      ? Math.max(0, Math.round((endedMs - startedMs) / 1000))
      : Number(callRecord.durationSec ?? 0);

    const turns = Array.isArray(callRecord.turns ?? callRecord.transcript)
      ? (callRecord.turns ?? callRecord.transcript)
      : [];
    const userUtterances = [];
    const transcriptLines = [];
    for (const t of turns) {
      const role = String(t?.role || '').toLowerCase();
      const text = this._scrub(t?.text ?? t?.content ?? '').trim();
      if (!text) continue;
      // Check the full utterance before clipping the displayed transcript.
      if (shouldSkipMemory(text)) {
        this.sqliteStore?.suppressHistory?.(botId, callId);
        return { skipped: 'private_turn', episodicId: null, semanticNoteId: null, extractedCount: 0, digestUpdated: false };
      }
      transcriptLines.push(`${role === 'user' ? 'User' : 'Dot'}: ${text}`);
      if (role === 'user') userUtterances.push(text);
    }

    const summary = this._scrub(callRecord.summary ?? '').trim();
    if (shouldSkipMemory(summary)) {
      this.sqliteStore?.suppressHistory?.(botId, callId);
      return { skipped: 'private_turn', episodicId: null, semanticNoteId: null, extractedCount: 0, digestUpdated: false };
    }
    const contentParts = [
      `[${nowIso}] Voice call (${durationSec}s, callId=${callRecord.callId ?? callRecord.id ?? 'unknown'})`,
    ];
    if (summary) contentParts.push(`Summary: ${summary}`);
    if (transcriptLines.length > 0) {
      contentParts.push(`Transcript:\n${transcriptLines.join('\n')}`);
    }
    const content = contentParts.join('\n').slice(0, 32_000);
    const title = clip(`${dayKey} voice call (${durationSec}s)${summary ? `: ${summary}` : ''}`, 96);
    const retentionExpiresAt = new Date(nowDate.getTime() + (bot?.memoryScope?.episodicRetentionDays ?? 90) * 86_400_000).toISOString();

    let episodicId = null;
    let semanticNoteId = null;
    if (this.botMemory) {
      try {
        const rec = this.botMemory.upsert({
          botId,
          layer: 'episodic_run',
          title,
          content,
          tags: ['voice_call', 'origin:voice_call', dayKey, 'conversation_turn'],
          sourceRunId: callId ?? null,
          expiresAt: retentionExpiresAt,
          compartment: 'PERSONAL_PRIVATE',
          trustTier: 'T3_EXTERNAL_UNTRUSTED',
          tainted: true,
          decayClass: 'Episodic',
          importance: 0.75,
          metadata: { origin: 'voice_call', callId: callId ?? null, durationSec },
          createdAt: nowIso,
        }, { workingCoreTokenBudget: bot?.memoryScope?.workingCoreTokenBudget ?? 4000, caller: 'agent' });
        episodicId = rec.id;

        if (summary) {
          const note = this.botMemory.upsert({
            botId,
            layer: 'semantic_note',
            title: clip(`${dayKey} voice call summary (${durationSec}s)`, 96),
            content: `[${nowIso}] (voice_call, callId=${callId ?? 'unknown'})\n${summary}`.slice(0, 32_000),
            tags: ['voice_call', 'voice_call_summary', 'origin:voice_call', dayKey],
            sourceRunId: callId ?? null,
            lineageEventIds: episodicId ? [episodicId] : [],
            expiresAt: retentionExpiresAt,
            compartment: 'PERSONAL_PRIVATE',
            trustTier: 'T3_EXTERNAL_UNTRUSTED',
            tainted: true,
            decayClass: 'Semantic',
            importance: 0.7,
            metadata: { origin: 'voice_call', callId: callId ?? null, durationSec },
            createdAt: nowIso,
          }, { workingCoreTokenBudget: bot?.memoryScope?.workingCoreTokenBudget ?? 4000, caller: 'agent' });
          semanticNoteId = note.id;
        }
      } catch {
        // non-fatal
      }
    }

    const facts = bot?.memoryScope?.lifeGraphWritePolicy === 'disabled'
      ? [] : userUtterances.flatMap(u => this.extractFacts(u));
    const extractedCount = this._upsertFactsToLifeGraph({
      botId,
      facts,
      // Unverified speech transcription is untrusted external input: facts stay proposed,
      // tainted and can never auto-promote to T0_USER_EXPLICIT.
      tainted: true,
      source: 'voice_call_user', episodicId,
      runId: callId ?? null,
      nowIso,
      allowUserExplicitTier: false,
    }).length;

    const digestUpdated = false;

    if (this.sqliteStore) {
      try {
        this.sqliteStore.appendForensicEvent({
          actor: 'bot_worker',
          botId,
          eventType: 'voice_call.ingested',
          compartment: 'PERSONAL_PRIVATE',
          trustTier: 'T3_EXTERNAL_UNTRUSTED',
          tainted: true,
          timestamp: nowIso,
          payload: {
            callId: callId ?? null,
            durationSec,
            episodicId,
            semanticNoteId,
            extractedCount,
          },
        });
      } catch {}
    }

    return { skipped: false, episodicId, semanticNoteId, extractedCount, digestUpdated };
  }

  /**
   * Delete bot memory records (filtered by optional botId/layer/scope) and optionally wipe Life Graph.
   * Fails closed if no scope filter is provided.
   */
  async clearMemory(opts = {}) {
    const botId = opts?.botId ? String(opts.botId).trim() : null;
    const validLayers = ['working_core', 'episodic_run', 'procedural_skill', 'semantic_note'];
    const layer = opts?.layer
      ? String(opts.layer).trim()
      : (validLayers.includes(opts?.scope) ? opts.scope : null);
    const includeLifeGraph = opts?.includeLifeGraph === true;
    const clearAll = opts?.clearAll === true;
    const reason = opts?.reason ?? 'user_requested';

    if (opts?.botId != null && !botId) throw new ValidationError('Invalid bot ID');
    if (Object.hasOwn(opts, 'targetId')) {
      if (!this.dendrem) throw new ValidationError('Memory deletion is unavailable');
      const result = this.dendrem.hardForget(opts.targetId, { botId, reason });
      return { ...result, clearedLifeGraph: false };
    }
    if (opts?.scope && ![...validLayers, 'all', 'bot_memory', 'life_graph'].includes(opts.scope)) {
      throw new ValidationError('Invalid memory scope');
    }
    if (opts?.scope === 'life_graph' && !includeLifeGraph) throw new ValidationError('Graph clearing requires explicit inclusion');
    if ((opts?.layer != null && !layer) || (layer && !validLayers.includes(layer))) {
      throw new ValidationError(`Invalid memory layer: ${JSON.stringify(layer)} (allowed: ${validLayers.join(', ')})`);
    }
    if (!botId && !layer && !includeLifeGraph && !clearAll) {
      throw new ValidationError('clearMemory requires at least one explicit filter (botId, layer/scope, includeLifeGraph, or clearAll)');
    }

    if (!this.sqliteStore) {
      return { deletedBotMemories: 0, clearedLifeGraph: false };
    }

    const query = String(opts?.query ?? '').trim().toLowerCase();
    if (opts?.query != null && !query) throw new ValidationError('An empty query is not a deletion selector');
    if (query && includeLifeGraph) throw new ValidationError('Use a graph record ID to forget a specific fact');
    let deletedBotMemories = 0;
    this.sqliteStore._runInTransaction(() => {
      if (opts?.scope !== 'life_graph' && (botId || layer || clearAll)) {
        const select = m => (!botId || m.botId === botId) && (!layer || m.layer === layer)
          && (!query || [m.title, m.content].some(text => String(text).toLowerCase().includes(query)));
        const memories = this.sqliteStore.listBotMemoriesRaw(botId, { layer, includeSuppressed: true }).filter(select);
        deletedBotMemories = memories.length;
        retireMemory(this.sqliteStore, { memories, forget: true, reason, clearScope: select });
      }
      if (includeLifeGraph && botId) this.dendrem.clearBotGraph(botId);
      if (includeLifeGraph && !botId) {
        retireMemory(this.sqliteStore, {
          edges: this.sqliteStore.listEdgesRaw({ includeRevoked: true }),
          entities: this.sqliteStore.listEntitiesRaw({ includeRevoked: true }).filter(e => e.id !== USER_SELF_ENTITY_ID),
          forget: true, reason,
        });
        this.sqliteStore.deleteEntityRaw(USER_SELF_ENTITY_ID);
        this.sqliteStore.db.exec('DELETE FROM prospective_triggers;');
      }
    });

    try {
      this.sqliteStore.appendForensicEvent({
        actor: 'user',
        botId: botId || 'fleet',
        eventType: 'memory.cleared',
        compartment: 'INTERNAL',
        trustTier: 'T0_USER_EXPLICIT',
        tainted: false,
        payload: { botId, layer, includeLifeGraph, clearAll, deletedBotMemories, reason },
      });
    } catch {}

    return {
      deletedBotMemories,
      clearedLifeGraph: includeLifeGraph,
    };
  }
}

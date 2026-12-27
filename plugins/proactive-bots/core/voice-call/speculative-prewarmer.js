/**
 * Speculative Pre-Warm Engine (`speculative-prewarmer.js`).
 *
 * Receives rolling partial transcripts every 1.5-2.0s while the user is still speaking,
 * extracts RU+EN entities & technical keywords, and runs strictly READ-ONLY parallel
 * lookups against DendrEM Life Graph and Bot Memory so context retrieval at EOU takes 0-20 ms.
 *
 * Security Invariant: NEVER invokes mutating tools! All registered probes MUST declare
 * `readOnly: true`.
 */

import { SecurityInvariantError } from '../shared/errors.js';
import { isLocalFreeRoute, memoryRequester } from '../memory/route-policy.js';
import { buildInjectPlan } from '../memory/inject-plan.js';
import { shouldBypassMemory } from '../memory/fact-extractor.js';

const STOPWORDS = new Set([
  // Russian common stopwords
  'это', 'как', 'что', 'для', 'или', 'при', 'про', 'под', 'над', 'без', 'все', 'всё', 'его', 'её',
  'они', 'она', 'оно', 'там', 'тут', 'где', 'куда', 'когда', 'если', 'тоже', 'также', 'очень',
  'просто', 'нужно', 'надо', 'можно', 'давай', 'пожалуйста', 'скажи', 'расскажи', 'покажи',
  'сделай', 'проверь', 'хочу', 'будет', 'было', 'были', 'есть', 'меня', 'тебя', 'себя', 'этот',
  'этой', 'этом', 'этих', 'которые', 'который', 'которая', 'которое', 'между', 'через', 'после',
  'перед', 'чтобы', 'потому', 'сейчас', 'потом', 'теперь', 'здесь', 'вот', 'ещё', 'уже', 'только',
  // English common stopwords
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had',
  'not', 'but', 'you', 'your', 'our', 'their', 'what', 'when', 'where', 'which', 'about', 'into',
  'over', 'after', 'before', 'just', 'like', 'some', 'more', 'most', 'very', 'also', 'then', 'than',
  'please', 'could', 'would', 'should', 'can', 'will', 'show', 'tell', 'check', 'make', 'need', 'want',
]);

/**
 * Extract salient RU+EN technical terms, entities, and keywords with zero LLM tokens.
 */
export function extractEntitiesAndKeywords(text, maxKeywords = 12) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];

  const tokens = raw.match(/[A-Za-zА-Яа-яЁё0-9][A-Za-zА-Яа-яЁё0-9._:/-]{1,48}/gu) ?? [];
  const scored = new Map();

  for (const token of tokens) {
    const clean = token.replace(/^[.:/-]+|[.,!?;:)"'»-]+$/g, '');
    if (!clean || clean.length < 2) continue;
    const lower = clean.toLowerCase();
    if (STOPWORDS.has(lower)) continue;
    if (/^\d+$/.test(clean)) continue;
    // Skip short non-acronym Cyrillic filler words (< 4 chars unless uppercase acronym)
    const isAllCaps = clean === clean.toUpperCase() && /[A-ZА-ЯЁ]/u.test(clean);
    const hasLatin = /[A-Za-z]/.test(clean);
    const hasTechPunct = /[._:/-]/.test(clean);
    if (!hasLatin && !isAllCaps && !hasTechPunct && clean.length < 4) continue;

    let weight = 1;
    if (hasLatin) weight += 1.5; // Tech terms / product names in Russian speech
    if (hasTechPunct) weight += 1.5; // Node.js, gpt-6.3, v0.7.1, etc.
    if (isAllCaps && clean.length >= 2) weight += 1.5;
    if (/^[A-ZА-ЯЁ]/u.test(clean)) weight += 0.8;
    if (clean.length >= 6) weight += 0.5;

    const prev = scored.get(lower);
    if (!prev || weight > prev.weight) {
      scored.set(lower, { term: clean, lower, weight });
    }
  }

  return [...scored.values()]
    .sort((a, b) => b.weight - a.weight || a.lower.localeCompare(b.lower))
    .slice(0, maxKeywords)
    .map(item => item.term);
}

function countWords(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed ? trimmed.split(/\s+/u).length : 0;
}

export class SpeculativePrewarmer {
  /**
   * @param {{
   *   dendrem?: import('../memory/dendrem-service.js').DendremService | null,
   *   botMemory?: import('../memory/bot-memory-service.js').BotMemoryService | null,
   *   readOnlyProbes?: Array<{ id: string, readOnly: true, fn: Function }>,
   *   minNewWords?: number,
   *   debounceMs?: number,
   *   maxCacheEntries?: number,
   *   clock?: () => number
   * }} [options]
   */
  constructor({
    dendrem = null,
    botMemory = null,
    hotBeliefState = null,
    readOnlyProbes = [],
    minNewWords = 5,
    debounceMs = 1500,
    maxCacheEntries = 32,
    clock = () => Date.now(),
  } = {}) {
    this.dendrem = dendrem;
    this.botMemory = botMemory;
    this.hotBeliefState = hotBeliefState;
    this.minNewWords = Math.max(1, Number(minNewWords) || 5);
    this.debounceMs = Math.max(50, Number(debounceMs) || 1500);
    this.maxCacheEntries = Math.max(4, Number(maxCacheEntries) || 32);
    this.clock = clock;

    this._probes = [];
    for (const probe of readOnlyProbes) {
      this.registerReadOnlyProbe(probe);
    }

    this._cache = new Map(); // `${callId}:${turnId}` -> hot bundle
    this._meta = new Map(); // `${callId}:${turnId}` -> { lastWordCount, lastRunAtMs, inFlight }
  }

  /**
   * Register a strictly READ-ONLY probe (e.g. cached Daily Tasks or quota snapshot).
   * Rejects any probe not explicitly flagged `readOnly: true`!
   */
  registerReadOnlyProbe(probe) {
    if (!probe || typeof probe !== 'object' || probe.readOnly !== true || typeof probe.fn !== 'function') {
      throw new SecurityInvariantError(
        'SpeculativePrewarmer refuses non-read-only probe: every speculative probe must explicitly set readOnly: true',
        { probeId: probe?.id ?? null },
      );
    }
    this._probes.push({ id: String(probe.id || `probe_${this._probes.length + 1}`), readOnly: true, fn: probe.fn });
  }

  _key(callId, turnId) {
    return `${callId || 'default'}:${turnId || 'turn_0'}`;
  }

  _pruneCache() {
    while (this._cache.size > this.maxCacheEntries) {
      const oldestKey = this._cache.keys().next().value;
      this._cache.delete(oldestKey);
      this._meta.delete(oldestKey);
    }
  }

  async _executeReadOnlyFetch({ callId, turnId, botId, requester, text, keywords, signal, bot = null, routingPolicy = null, route = null }) {
    const startedAt = this.clock();
    const query = keywords.length > 0 ? keywords.join(' ') : String(text ?? '').trim();
    const effectiveRequester = requester
      ? { ...requester }
      : (bot
          ? (() => {
              const built = memoryRequester(bot);
              if (!(bot?.memoryScope?.lifeGraphReadSlices?.length > 0)) {
                delete built.lifeGraphReadSlices;
              }
              return built;
            })()
          : {
              botId: botId ?? 'bot_prime',
              allowedCompartments: ['PUBLIC', 'INTERNAL'],
            });
    const rawAllowed = Array.isArray(effectiveRequester?.allowedCompartments) && effectiveRequester.allowedCompartments.length > 0
      ? effectiveRequester.allowedCompartments
      : (Array.isArray(bot?.memoryScope?.allowedCompartments) && bot.memoryScope.allowedCompartments.length > 0
          ? bot.memoryScope.allowedCompartments
          : ['PUBLIC', 'INTERNAL']);
    const allowedCompartments = new Set(rawAllowed.filter(c => c !== 'SECRET_NO_MEMORY'));
    const effectivePolicy = routingPolicy ?? bot?.modelRouting ?? null;
    const effectiveRoute = route ?? effectivePolicy?.selected ?? effectivePolicy?.pinnedRoute ?? null;
    const isLocalRoute = Boolean(
      isLocalFreeRoute(effectiveRoute)
      || effectivePolicy?.billingPolicy === 'free_only'
      || isLocalFreeRoute(effectivePolicy?.primary),
    );
    const memoryPermitted = (rec) => {
      if (!rec || typeof rec !== 'object') return false;
      if (rec.tainted === true || rec.trustTier === 'T3_EXTERNAL_UNTRUSTED') return false;
      const comp = rec.compartment || 'INTERNAL';
      if (comp === 'SECRET_NO_MEMORY' || !allowedCompartments.has(comp)) return false;
      if (!isLocalRoute && (rec.syncPolicy === 'mac_only' || comp === 'CONFIDENTIAL_NDA')) return false;
      return true;
    };

    const lifeGraphPromise = (async () => {
      if (!this.dendrem || typeof this.dendrem.search !== 'function' || !query) return { hits: [], rawEdges: [] };
      try {
        const hits = await Promise.resolve(
          this.dendrem.search({ ...effectiveRequester, automaticRecall: true }, query, {
            limit: 6,
            promptOnly: true,
            isLocalRoute,
          }),
        );
        const permitted = (hits ?? []).filter(hit => memoryPermitted(hit.edge ?? hit));
        return {
          rawEdges: permitted.map(hit => hit.edge ?? hit),
          hits: permitted.map(hit => ({
            id: hit.edge?.id ?? hit.id ?? null,
            relation: hit.edge?.relation ?? null,
            summary: hit.edge?.summaryText ?? hit.summary ?? '',
            score: hit.score ?? 0,
          })),
        };
      } catch {
        return { hits: [], rawEdges: [] };
      }
    })();

    const botMemoryPromise = (async () => {
      const hasPrewarmHelper = typeof this.botMemory?.listRecentForPrewarm === 'function';
      const hasListHelper = typeof this.botMemory?.list === 'function';
      if (!hasPrewarmHelper && !hasListHelper) {
        return { workingCore: [], recentEpisodes: [], rawWorkingCore: [], rawEpisodes: [] };
      }
      try {
        const queryOpts = {
          limit: 16,
          promptOnly: true,
          allowedCompartments: [...allowedCompartments],
          isLocalRoute,
          recallTerms: keywords,
        };
        const records = hasPrewarmHelper
          ? await Promise.resolve(this.botMemory.listRecentForPrewarm(botId ?? 'bot_prime', queryOpts))
          : await Promise.resolve(this.botMemory.list(botId ?? 'bot_prime', queryOpts));
        const lowerKeywords = new Set(keywords.map(k => k.toLowerCase()));
        const workingCore = [];
        const rawWorkingCore = [];
        const episodes = [];
        const rawEpisodes = [];

        for (const rec of records ?? []) {
          if (!memoryPermitted(rec)) continue;
          const item = {
            id: rec.id,
            layer: rec.layer,
            title: rec.title,
            content: String(rec.content ?? '').slice(0, 400),
            importance: rec.importance ?? 0.5,
          };
          if (rec.layer === 'working_core') {
            workingCore.push(item);
            rawWorkingCore.push(rec);
          } else {
            const hay = `${rec.title ?? ''} ${rec.content ?? ''} ${(rec.tags ?? []).join(' ')}`.toLowerCase();
            let overlap = 0;
            for (const kw of lowerKeywords) {
              if (hay.includes(kw)) overlap += 1;
            }
            episodes.push({ ...item, overlap });
            rawEpisodes.push({ rec, overlap });
          }
        }

        episodes.sort((a, b) => b.overlap - a.overlap || b.importance - a.importance);
        rawEpisodes.sort((a, b) => b.overlap - a.overlap || (b.rec?.importance ?? 0.5) - (a.rec?.importance ?? 0.5));
        return {
          workingCore: workingCore.slice(0, 6),
          recentEpisodes: episodes.slice(0, 5),
          rawWorkingCore: rawWorkingCore.slice(0, 6),
          rawEpisodes: rawEpisodes.slice(0, 5).map(e => e.rec),
        };
      } catch {
        return { workingCore: [], recentEpisodes: [], rawWorkingCore: [], rawEpisodes: [] };
      }
    })();

    const hotBeliefs = (() => {
      if (!this.hotBeliefState) return [];
      try {
        const raw = typeof this.hotBeliefState.getForRoute === 'function'
          ? this.hotBeliefState.getForRoute(botId ?? 'bot_prime', {
              isLocalRoute,
              allowedCompartments: [...allowedCompartments],
              includeTainted: false,
            })
          : this.hotBeliefState.get?.(botId ?? 'bot_prime');
        const list = Array.isArray(raw)
          ? raw
          : [
              ...(Array.isArray(raw?.beliefs) ? raw.beliefs : []),
              ...(Array.isArray(raw?.items) ? raw.items : []),
              ...(raw?.summary ? [{ text: raw.summary, summary: raw.summary }] : []),
            ];
        return list.filter(item => !item?.compartment ? (!item?.tainted && (isLocalRoute || !item?.localOnly)) : memoryPermitted(item)).slice(0, 8);
      } catch {
        return [];
      }
    })();

    const probesPromise = Promise.all(
      this._probes.map(async (probe) => {
        try {
          const data = await probe.fn({ callId, turnId, botId, query, keywords, signal });
          return { id: probe.id, ok: true, data };
        } catch (error) {
          return { id: probe.id, ok: false, error: String(error?.message ?? error).slice(0, 120) };
        }
      }),
    );

    const [lifeGraphData, memBundle, probeResults] = await Promise.all([
      lifeGraphPromise,
      botMemoryPromise,
      probesPromise,
    ]);

    const rawUserText = String(text ?? '').trim();
    const injectPlan = buildInjectPlan({
      botSoul: bot?.soul ?? null,
      workingCoreRecords: memBundle.rawWorkingCore ?? [],
      episodicRecords: memBundle.rawEpisodes ?? [],
      recalledEdges: lifeGraphData.rawEdges ?? [],
      userQuery: rawUserText,
      forcePersonalRecall: !shouldBypassMemory(rawUserText)
        && ((memBundle.rawWorkingCore?.length ?? 0) > 0 || (lifeGraphData.rawEdges?.length ?? 0) > 0),
    });

    const latencyMs = Math.max(0, this.clock() - startedAt);
    return {
      query,
      keywords,
      lifeGraphHits: lifeGraphData.hits,
      workingCore: memBundle.workingCore,
      recentEpisodes: memBundle.recentEpisodes,
      hotBeliefs,
      injectPlan,
      probeResults,
      latencyMs,
    };
  }

  /**
   * Process a rolling partial transcript. Debounces by `>= 5` new words or `>= 1500 ms`.
   */
  async onPartialTranscript({
    callId = 'default',
    turnId = 'turn_0',
    botId = 'bot_prime',
    requester = null,
    text = '',
    force = false,
    signal = undefined,
    bot = null,
    routingPolicy = null,
    route = null,
  } = {}) {
    const cleanText = String(text ?? '').trim();
    if (!cleanText) return { triggered: false, reason: 'empty', bundle: this.getHotContext(callId, turnId) };

    const key = this._key(callId, turnId);
    const nowMs = this.clock();
    const wordCount = countWords(cleanText);
    const prevMeta = this._meta.get(key) ?? { lastWordCount: 0, lastRunAtMs: 0, prewarmCount: 0, inFlight: null };

    const newWords = Math.max(0, wordCount - prevMeta.lastWordCount);
    const elapsedMs = prevMeta.lastRunAtMs > 0 ? nowMs - prevMeta.lastRunAtMs : Number.POSITIVE_INFINITY;
    const isInitial = prevMeta.prewarmCount === 0 && wordCount >= 2;
    const shouldTrigger = force
      || isInitial
      || newWords >= this.minNewWords
      || (elapsedMs >= this.debounceMs && newWords > 0);

    if (!shouldTrigger) {
      return {
        triggered: false,
        reason: 'debounced',
        bundle: this.getHotContext(callId, turnId),
      };
    }

    const keywords = extractEntitiesAndKeywords(cleanText);
    const nextMeta = {
      ...prevMeta,
      lastWordCount: wordCount,
      lastRunAtMs: nowMs,
      prewarmCount: prevMeta.prewarmCount + 1,
    };

    const runPromise = this._executeReadOnlyFetch({
      callId,
      turnId,
      botId,
      requester,
      text: cleanText,
      keywords,
      signal,
      bot,
      routingPolicy,
      route,
    }).then((fetched) => {
      // Discard late completions after hangup, eviction or a newer partial.
      if (signal?.aborted || this._meta.get(key) !== nextMeta) return null;
      const existing = this._cache.get(key);
      const mergedKeywords = [...new Set([...(existing?.keywords ?? []), ...fetched.keywords])].slice(0, 16);
      const bundle = {
        callId: callId || 'default',
        turnId: turnId || 'turn_0',
        botId,
        queryText: cleanText,
        keywords: mergedKeywords,
        lifeGraphHits: fetched.lifeGraphHits,
        workingCore: fetched.workingCore,
        recentEpisodes: fetched.recentEpisodes,
        hotBeliefs: fetched.hotBeliefs,
        injectPlan: fetched.injectPlan ?? null,
        probeResults: fetched.probeResults,
        prewarmCount: nextMeta.prewarmCount,
        updatedAtMs: this.clock(),
        latencyMs: fetched.latencyMs,
      };
      this._cache.set(key, bundle);
      this._pruneCache();
      return bundle;
    });

    nextMeta.inFlight = runPromise;
    this._meta.set(key, nextMeta);

    const bundle = await runPromise;
    if (this._meta.get(key)?.inFlight === runPromise) {
      this._meta.get(key).inFlight = null;
    }
    return { triggered: true, bundle };
  }

  /**
   * Synchronous O(1) read of the hot pre-warmed context bundle (0 ms at EOU!).
   */
  getHotContext(callId = 'default', turnId = 'turn_0') {
    const bundle = this._cache.get(this._key(callId, turnId));
    return bundle ? structuredClone(bundle) : null;
  }

  /**
   * At EOU: reuse hot bundle immediately (0 ms cache hit) unless final tail introduced new keywords.
   */
  async finalizeForTurn({
    callId = 'default',
    turnId = 'turn_0',
    botId = 'bot_prime',
    requester = null,
    finalText = '',
    signal = undefined,
    bot = null,
    routingPolicy = null,
    route = null,
  } = {}) {
    const key = this._key(callId, turnId);
    const meta = this._meta.get(key);
    if (meta?.inFlight) {
      await meta.inFlight.catch(() => {});
      if (signal?.aborted || !this._meta.has(key)) return { cacheHit: false, deltaFetched: false, bundle: null };
    }

    const existing = this._cache.get(key);
    const finalKeywords = extractEntitiesAndKeywords(finalText);
    const prevSet = new Set((existing?.keywords ?? []).map(k => k.toLowerCase()));
    const unseenKeywords = finalKeywords.filter(k => !prevSet.has(k.toLowerCase()));

    if (existing && unseenKeywords.length === 0) {
      return { cacheHit: true, deltaFetched: false, bundle: structuredClone(existing) };
    }

    const res = await this.onPartialTranscript({
      callId,
      turnId,
      botId,
      requester,
      text: finalText,
      force: true,
      signal,
      bot,
      routingPolicy,
      route,
    });
    return { cacheHit: Boolean(existing), deltaFetched: true, bundle: res.bundle };
  }

  clearTurn(callId = 'default', turnId = 'turn_0') {
    const key = this._key(callId, turnId);
    this._cache.delete(key);
    this._meta.delete(key);
  }

  clearCall(callId = 'default') {
    const prefix = `${callId || 'default'}:`;
    for (const key of [...this._cache.keys()]) {
      if (key.startsWith(prefix)) this._cache.delete(key);
    }
    for (const key of [...this._meta.keys()]) {
      if (key.startsWith(prefix)) this._meta.delete(key);
    }
  }
}

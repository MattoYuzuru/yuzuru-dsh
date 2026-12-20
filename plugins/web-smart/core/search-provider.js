import { SmartWebCache } from './cache.js';
import { normalizeConfig } from './config.js';
import { SmartWebError, toWebError } from './errors.js';

export const SMART_SEARCH_PROVIDER_ID = 'smart-search';

/**
 * Project a source object strictly to DSH `WebSource` fields so tool schema
 * validation (`additionalProperties: false`) never rejects extra keys.
 */
function sanitizeSource(source) {
  if (!source || typeof source !== 'object' || typeof source.url !== 'string' || !source.url.trim()) {
    return null;
  }
  const trimmedUrl = source.url.trim();
  try {
    const parsed = new URL(trimmedUrl);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username.length > 0 ||
      parsed.password.length > 0
    ) {
      return null;
    }
  } catch {
    return null;
  }
  const out = { url: trimmedUrl };
  if (typeof source.title === 'string' && source.title.trim().length > 0) {
    out.title = source.title.trim();
  }
  if (typeof source.snippet === 'string' && source.snippet.trim().length > 0) {
    out.snippet = source.snippet.trim();
  }
  if (typeof source.summary === 'string' && source.summary.trim().length > 0) {
    out.summary = source.summary.trim();
  }
  if (typeof source.publishedAt === 'string' && source.publishedAt.trim().length > 0) {
    out.publishedAt = source.publishedAt.trim();
  }
  return out;
}

function normalizeSearchResult(raw) {
  const sources = Array.isArray(raw?.sources)
    ? raw.sources.map(sanitizeSource).filter(Boolean)
    : [];
  const content = typeof raw?.content === 'string' && raw.content.trim().length > 0
    ? raw.content.trim()
    : undefined;
  return {
    ...(content !== undefined ? { content } : {}),
    sources,
    truncated: Boolean(raw?.truncated),
  };
}

function capSearchResult(result, maxResults) {
  const normalized = normalizeSearchResult(result);
  if (typeof maxResults !== 'number' || !Number.isFinite(maxResults) || maxResults <= 0) {
    return normalized;
  }
  const cap = Math.trunc(maxResults);
  if (normalized.sources.length <= cap) {
    return normalized;
  }
  return {
    ...(normalized.content !== undefined ? { content: normalized.content } : {}),
    sources: normalized.sources.slice(0, cap),
    truncated: true,
  };
}

function mergeRoundRobin(primaryResult, secondaryResult, maxResults) {
  const results = [primaryResult, secondaryResult];
  const seen = new Set();
  const sources = [];
  let maxLen = 0;
  for (const res of results) {
    maxLen = Math.max(maxLen, res.sources.length);
  }

  let dropped = false;
  outer: for (let rank = 0; rank < maxLen; rank += 1) {
    for (const res of results) {
      const source = res.sources[rank];
      if (!source) continue;
      const key = SmartWebCache.normalizeUrlKey(source.url) || source.url;
      if (seen.has(key)) continue;
      seen.add(key);
      if (typeof maxResults === 'number' && maxResults > 0 && sources.length >= maxResults) {
        dropped = true;
        break outer;
      }
      sources.push(source);
    }
  }

  const content = primaryResult.content || secondaryResult.content;
  return {
    ...(content !== undefined ? { content } : {}),
    sources,
    truncated: Boolean(primaryResult.truncated || secondaryResult.truncated || dropped),
  };
}

/**
 * `@deepseek-ai/dsh-web` `WebSearchProvider` implementation combining free-first
 * Google Search Grounding (Gemini), two-tier caching, concurrent request coalescing,
 * and automatic fallback/parallel-merge with registered DSH search providers.
 */
export class SmartSearchProvider {
  /**
   * @param {{
   *   config?: Record<string, any>,
   *   cache?: SmartWebCache | null,
   *   telemetry?: import('./telemetry.js').TelemetryStore | null,
   *   geminiClient?: import('./gemini-client.js').GeminiWebClient | null,
   *   webService?: { searchProviders?: Map<string, any> } | null,
   *   logger?: { warn?: (...args: any[]) => void, debug?: (...args: any[]) => void } | null,
   * }} [deps={}]
   */
  constructor({ config, cache = null, telemetry = null, geminiClient = null, webService = null, logger = null } = {}) {
    this.id = SMART_SEARCH_PROVIDER_ID;
    this.title = 'Smart Web Search';
    this.description = {
      en: 'Free-first Google Grounding search with persistent caching, subagent coalescing, and automatic provider fallback.',
      ru: 'Бесплатный поиск Google Grounding в приоритете с общим кэшем, объединением запросов субагентов и автоматическим резервом.',
    };

    this.config = normalizeConfig(config);
    this.cache = cache;
    this.telemetry = telemetry;
    this.geminiClient = geminiClient;
    this.webService = webService;
    this.logger = logger;
  }

  /**
   * Update runtime configuration.
   *
   * @param {Record<string, any>} nextConfig
   */
  updateConfig(nextConfig) {
    this.config = normalizeConfig(nextConfig);
  }

  _isGeminiConfigured() {
    return Boolean(
      this.config.search.googleGrounding.enabled &&
        this.geminiClient &&
        this.geminiClient.isConfigured()
    );
  }

  _canUseGeminiNow() {
    if (!this._isGeminiConfigured()) return false;
    const status = this.geminiClient.getQuotaStatus();
    if (status.inCooldown) return false;
    if (!status.unlimited && status.dailyLimit > 0 && (status.remainingToday ?? 0) <= 0) return false;
    return true;
  }

  _getFallbackProviders() {
    const store = this.webService?.searchProviders;
    if (!store || typeof store.get !== 'function') return [];

    const providers = [];
    for (const providerId of this.config.search.fallbackProviders) {
      if (providerId === SMART_SEARCH_PROVIDER_ID || providerId === this.id) continue;
      const candidate = store.get(providerId);
      if (!candidate) continue;
      try {
        if (typeof candidate.available === 'function' ? candidate.available() : true) {
          providers.push(candidate);
        }
      } catch {
        // Ignore broken provider availability checks.
      }
    }
    return providers;
  }

  /**
   * Synchronous provider availability check required by DSH `WebSearchProvider`.
   *
   * @returns {boolean}
   */
  available() {
    return this._isGeminiConfigured() || this._getFallbackProviders().length > 0;
  }

  /**
   * Async authentication & quota readiness check required by DSH `WebSearchProvider`.
   *
   * @param {string} [llmProvider]
   * @returns {Promise<boolean>}
   */
  async ready(llmProvider) {
    if (this._canUseGeminiNow()) return true;
    const fallbacks = this._getFallbackProviders();
    for (const provider of fallbacks) {
      try {
        const isReady = typeof provider.ready === 'function' ? await provider.ready(llmProvider) : true;
        if (isReady !== false) return true;
      } catch {
        // Continue checking remaining fallback providers.
      }
    }
    return false;
  }

  /**
   * Execute a web search request with caching, in-flight coalescing, and policy routing.
   *
   * @param {{ query: string, maxResults?: number, llmProvider?: string }} request
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ content?: string, sources: Array<Record<string, string>>, truncated: boolean }>}
   */
  async search(request, signal) {
    const meta = await this.searchWithMeta(request, signal);
    return meta.result;
  }

  /**
   * Full search pipeline returning both the strict DSH `result` and execution metadata.
   *
   * @param {{ query: string, maxResults?: number, llmProvider?: string }} request
   * @param {AbortSignal} [signal]
   */
  async searchWithMeta(request, signal) {
    const startedAt = Date.now();
    const query = typeof request?.query === 'string' ? request.query.trim() : '';
    if (!query) {
      throw new SmartWebError('Search query must be a non-empty string', 'WEB_INVALID_REQUEST');
    }
    if (query.length > 4000) {
      throw new SmartWebError('Search query exceeds maximum length of 4000 characters', 'WEB_INVALID_REQUEST');
    }
    if (signal?.aborted) {
      throw new SmartWebError('Search aborted', 'WEB_ABORTED', { cause: signal.reason });
    }

    const policy = this.config.search.policy;
    const requestedMaxResults =
      typeof request?.maxResults === 'number' && Number.isFinite(request.maxResults) && request.maxResults > 0
        ? Math.min(50, Math.trunc(request.maxResults))
        : this.config.search.maxResults;
    const fetchMaxResults = Math.max(requestedMaxResults, this.config.search.maxResults);
    const cacheKey = SmartWebCache.normalizeQueryKey(
      query,
      `${policy}:${this.config.search.googleGrounding.lang}:${fetchMaxResults}`
    );

    const isUsableCachedSearch = (val) =>
      Boolean(
        val &&
        !(val.truncated && Array.isArray(val.sources) && val.sources.length < requestedMaxResults)
      );

    // 1. Check L1 memory synchronously first so concurrent callers coalesce deterministically
    // without launching N redundant disk reads.
    if (this.cache) {
      const memCached =
        typeof this.cache.getMemory === 'function'
          ? this.cache.getMemory('search', cacheKey)
          : (typeof this.cache.getAsync !== 'function' ? this.cache.get('search', cacheKey) : { hit: false });
      if (memCached.hit && isUsableCachedSearch(memCached.value)) {
        const result = capSearchResult(memCached.value, requestedMaxResults);
        const latencyMs = Date.now() - startedAt;
        this.telemetry?.recordSearch({
          query,
          provider: 'cache',
          cacheHit: true,
          coalesced: false,
          sourceCount: result.sources.length,
          contentChars: result.content?.length ?? 0,
          latencyMs,
          ok: true,
          fallbackUsed: false,
        });
        return {
          result,
          provider: 'cache',
          cacheHit: true,
          coalesced: false,
          fallbackUsed: false,
          latencyMs,
        };
      }
    }

    // 2. Coalesce concurrent requests (checking L2 disk cache ONCE inside the coalesced leader!)
    const executeNetwork = async (sharedSignal) => {
      if (this.cache && typeof this.cache.getAsync === 'function') {
        const diskCached = await this.cache.getAsync('search', cacheKey);
        if (diskCached.hit && isUsableCachedSearch(diskCached.value)) {
          return {
            result: diskCached.value,
            provider: 'cache',
            fallbackUsed: false,
            fromDiskCache: true,
          };
        }
      }
      const res = await this._executePolicy({
        query,
        request,
        policy,
        fetchMaxResults,
        signal: sharedSignal,
      });
      if (this.cache && this.config.search.cacheTtlMs > 0 && res.cacheable !== false) {
        if (typeof this.cache.setAsync === 'function') {
          await this.cache.setAsync('search', cacheKey, res.result, this.config.search.cacheTtlMs);
        } else {
          this.cache.set('search', cacheKey, res.result, this.config.search.cacheTtlMs);
        }
      }
      return res;
    };

    try {
      const outcome = this.cache
        ? await this.cache.coalesce('search', cacheKey, executeNetwork, signal)
        : { value: await executeNetwork(signal), coalesced: false };

      const { result: rawResult, provider, fallbackUsed, fromDiskCache } = outcome.value;
      const capped = capSearchResult(rawResult, requestedMaxResults);
      const latencyMs = Date.now() - startedAt;
      const isDiskHit = Boolean(fromDiskCache);
      this.telemetry?.recordSearch({
        query,
        provider: isDiskHit ? 'cache' : provider,
        cacheHit: isDiskHit,
        coalesced: isDiskHit ? false : outcome.coalesced,
        sourceCount: capped.sources.length,
        contentChars: capped.content?.length ?? 0,
        latencyMs,
        ok: true,
        fallbackUsed: Boolean(fallbackUsed),
      });

      return {
        result: capped,
        provider: isDiskHit ? 'cache' : provider,
        cacheHit: isDiskHit,
        coalesced: isDiskHit ? false : outcome.coalesced,
        fallbackUsed: Boolean(fallbackUsed),
        latencyMs,
      };
    } catch (err) {
      const webErr = toWebError(err, 'WEB_PROVIDER_ERROR');
      this.telemetry?.recordSearch({
        query,
        provider: 'none',
        cacheHit: false,
        coalesced: false,
        sourceCount: 0,
        contentChars: 0,
        latencyMs: Date.now() - startedAt,
        ok: false,
        errorCode: webErr.code,
        fallbackUsed: false,
      });
      throw webErr;
    }
  }

  async _executePolicy({ query, request, policy, fetchMaxResults, signal }) {
    if (policy === 'deepseek-first') {
      return this._runDeepseekFirst({ query, request, fetchMaxResults, signal });
    }
    if (policy === 'parallel-merge') {
      return this._runParallelMerge({ query, request, fetchMaxResults, signal });
    }
    return this._runFreeFirst({ query, request, fetchMaxResults, signal });
  }

  async _tryGemini(query, fetchMaxResults, signal) {
    const res = await this.geminiClient.groundedSearch(
      {
        query,
        maxSources: Math.min(fetchMaxResults, this.config.search.googleGrounding.maxSources),
      },
      signal
    );
    return {
      result: normalizeSearchResult({
        content: res.content,
        sources: res.sources,
        truncated: false,
      }),
      groundingObserved: Boolean(res.groundingObserved),
    };
  }

  async _tryFallbacks(request, query, fetchMaxResults, signal, providers = this._getFallbackProviders()) {
    let lastError = null;
    for (const provider of providers) {
      if (signal?.aborted) {
        throw new SmartWebError('Search aborted', 'WEB_ABORTED', { cause: signal.reason });
      }
      if (typeof provider.ready === 'function') {
        let isReady = false;
        try {
          isReady = (await provider.ready(request?.llmProvider)) !== false;
        } catch {
          isReady = false;
        }
        if (signal?.aborted) {
          throw new SmartWebError('Search aborted', 'WEB_ABORTED', { cause: signal.reason });
        }
        if (!isReady) continue;
      }
      try {
        const res = await provider.search(
          {
            ...request,
            query,
            maxResults: fetchMaxResults,
          },
          signal
        );
        const normalized = normalizeSearchResult(res);
        if (normalized.sources.length === 0 && normalized.content === undefined) {
          lastError = new SmartWebError(
            `Fallback provider "${provider.id}" returned no usable results`,
            'WEB_PROVIDER_ERROR'
          );
          continue;
        }
        return {
          result: normalized,
          provider: provider.id,
        };
      } catch (err) {
        const webErr = toWebError(err, 'WEB_PROVIDER_ERROR');
        if (webErr.code === 'WEB_ABORTED' || signal?.aborted) {
          throw webErr;
        }
        lastError = webErr;
        this.logger?.warn?.(`smart-search: fallback provider "${provider.id}" failed: ${webErr.message}`);
      }
    }
    return { error: lastError };
  }

  async _runFreeFirst({ query, request, fetchMaxResults, signal }) {
    let lastError = null;
    let ungroundedGeminiResult = null;

    if (this._canUseGeminiNow()) {
      try {
        const gemini = await this._tryGemini(query, fetchMaxResults, signal);
        if (gemini.groundingObserved || gemini.result.sources.length > 0) {
          return {
            result: gemini.result,
            provider: 'gemini-grounding',
            fallbackUsed: false,
          };
        }
        ungroundedGeminiResult = gemini.result;
        this.logger?.warn?.('smart-search: Gemini returned no grounding sources; trying fallback providers');
      } catch (err) {
        const webErr = toWebError(err, 'WEB_PROVIDER_ERROR');
        if (webErr.code === 'WEB_ABORTED' || signal?.aborted) {
          throw webErr;
        }
        lastError = webErr;
        this.logger?.warn?.(`smart-search: Gemini Grounding failed (${webErr.code}); trying fallback providers`);
      }
    }

    const fb = await this._tryFallbacks(request, query, fetchMaxResults, signal);
    if (fb.result) {
      return {
        result: fb.result,
        provider: fb.provider,
        fallbackUsed: true,
      };
    }

    if (ungroundedGeminiResult && ungroundedGeminiResult.content) {
      return {
        result: ungroundedGeminiResult,
        provider: 'gemini-grounding',
        fallbackUsed: false,
        cacheable: false,
      };
    }

    throw toWebError(
      fb.error ?? lastError ?? new SmartWebError('No usable search provider available', 'WEB_PROVIDER_UNAVAILABLE')
    );
  }

  async _runDeepseekFirst({ query, request, fetchMaxResults, signal }) {
    const fb = await this._tryFallbacks(request, query, fetchMaxResults, signal);
    if (fb.result) {
      return {
        result: fb.result,
        provider: fb.provider,
        fallbackUsed: false,
      };
    }

    let geminiError = null;
    if (this._canUseGeminiNow()) {
      try {
        const gemini = await this._tryGemini(query, fetchMaxResults, signal);
        const geminiHasSources = gemini.groundingObserved || gemini.result.sources.length > 0;
        return {
          result: gemini.result,
          provider: 'gemini-grounding',
          fallbackUsed: true,
          cacheable: geminiHasSources,
        };
      } catch (err) {
        const webErr = toWebError(err, 'WEB_PROVIDER_ERROR');
        if (webErr.code === 'WEB_ABORTED' || signal?.aborted) {
          throw webErr;
        }
        geminiError = webErr;
      }
    }

    throw toWebError(
      geminiError ?? fb.error ?? new SmartWebError('No usable search provider available', 'WEB_PROVIDER_UNAVAILABLE')
    );
  }

  async _runParallelMerge({ query, request, fetchMaxResults, signal }) {
    const canGemini = this._canUseGeminiNow();
    const fallbacks = this._getFallbackProviders();
    const readyFallbacks = [];
    for (const candidate of fallbacks) {
      if (typeof candidate.ready === 'function') {
        try {
          if ((await candidate.ready(request?.llmProvider)) === false) continue;
        } catch {
          continue;
        }
      }
      readyFallbacks.push(candidate);
    }
    if (signal?.aborted) {
      throw new SmartWebError('Search aborted', 'WEB_ABORTED', { cause: signal.reason });
    }
    const primaryFallback = readyFallbacks[0] ?? null;

    if (!canGemini && !primaryFallback) {
      throw new SmartWebError('No usable search provider available', 'WEB_PROVIDER_UNAVAILABLE');
    }

    const tasks = [];
    if (canGemini) {
      tasks.push(
        this._tryGemini(query, fetchMaxResults, signal).then((res) => ({
          kind: 'gemini',
          provider: 'gemini-grounding',
          result: res.result,
          groundingObserved: res.groundingObserved,
        }))
      );
    }
    if (primaryFallback) {
      tasks.push(
        primaryFallback
          .search({ ...request, query, maxResults: fetchMaxResults }, signal)
          .then((res) => {
            const normalized = normalizeSearchResult(res);
            if (normalized.sources.length === 0 && normalized.content === undefined) {
              throw new SmartWebError(
                `Fallback provider "${primaryFallback.id}" returned no usable results`,
                'WEB_PROVIDER_ERROR'
              );
            }
            return {
              kind: 'fallback',
              provider: primaryFallback.id,
              result: normalized,
            };
          })
      );
    }

    const settled = await Promise.allSettled(tasks);
    if (signal?.aborted) {
      throw new SmartWebError('Search aborted', 'WEB_ABORTED', { cause: signal.reason });
    }

    let geminiOutcome = null;
    let fallbackOutcome = null;
    let firstError = null;

    for (const item of settled) {
      if (item.status === 'fulfilled') {
        if (item.value.kind === 'gemini') geminiOutcome = item.value;
        else fallbackOutcome = item.value;
      } else {
        const webErr = toWebError(item.reason, 'WEB_PROVIDER_ERROR');
        if (webErr.code === 'WEB_ABORTED') throw webErr;
        if (!firstError) firstError = webErr;
      }
    }

    if (geminiOutcome && fallbackOutcome) {
      const merged = mergeRoundRobin(geminiOutcome.result, fallbackOutcome.result, fetchMaxResults);
      return {
        result: merged,
        provider: `parallel-merge(${geminiOutcome.provider}+${fallbackOutcome.provider})`,
        fallbackUsed: false,
      };
    }

    if (geminiOutcome) {
      const geminiHasSources = geminiOutcome.groundingObserved || geminiOutcome.result.sources.length > 0;
      if (!geminiHasSources && readyFallbacks.length > 1) {
        const extraFb = await this._tryFallbacks(
          request,
          query,
          fetchMaxResults,
          signal,
          readyFallbacks.slice(1)
        );
        if (extraFb.result) {
          const merged = mergeRoundRobin(geminiOutcome.result, extraFb.result, fetchMaxResults);
          return {
            result: merged,
            provider: `parallel-merge(${geminiOutcome.provider}+${extraFb.provider})`,
            fallbackUsed: true,
          };
        }
      }
      return {
        result: geminiOutcome.result,
        provider: geminiOutcome.provider,
        fallbackUsed: false,
        cacheable: geminiHasSources,
      };
    }

    if (fallbackOutcome) {
      return {
        result: fallbackOutcome.result,
        provider: fallbackOutcome.provider,
        fallbackUsed: true,
      };
    }

    // If primary fallback and Gemini both failed, try any remaining fallbacks.
    if (readyFallbacks.length > 1) {
      const extraFb = await this._tryFallbacks(
        request,
        query,
        fetchMaxResults,
        signal,
        readyFallbacks.slice(1)
      );
      if (extraFb.result) {
        return {
          result: extraFb.result,
          provider: extraFb.provider,
          fallbackUsed: true,
        };
      }
    }

    throw toWebError(
      firstError ?? new SmartWebError('No usable search provider available', 'WEB_PROVIDER_UNAVAILABLE')
    );
  }
}

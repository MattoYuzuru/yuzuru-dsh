import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { SmartWebCache } from '../core/cache.js';
import { DEFAULT_CONFIG, normalizeConfig, resolveGeminiConfigDir } from '../core/config.js';
import { SmartWebError, toWebError } from '../core/errors.js';
import { GeminiWebClient } from '../core/gemini-client.js';
import { SMART_SEARCH_PROVIDER_ID, SmartSearchProvider } from '../core/search-provider.js';
import { TelemetryStore } from '../core/telemetry.js';

const tempDirs = [];

function makeTempDir(prefix = 'web-smart-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
  }
});

describe('core/errors', () => {
  it('constructs SmartWebError with WebError name, code, and optional cause', () => {
    const rootCause = new Error('socket hang up');
    const err = new SmartWebError('fetch failed', 'WEB_TIMEOUT', { cause: rootCause });
    assert.equal(err instanceof Error, true);
    assert.equal(err.name, 'WebError');
    assert.equal(err.code, 'WEB_TIMEOUT');
    assert.equal(err.message, 'fetch failed');
    assert.equal(err.cause, rootCause);

    const def = new SmartWebError('oops');
    assert.equal(def.code, 'WEB_PROVIDER_ERROR');
    assert.equal('cause' in def, false);
  });

  it('toWebError preserves WEB_* errors, maps AbortError, and wraps arbitrary errors', () => {
    const existing = new SmartWebError('rate limited', 'WEB_RATE_LIMITED');
    assert.equal(toWebError(existing), existing);

    const foreignWebErr = Object.assign(new Error('already typed'), { code: 'WEB_CUSTOM_CODE' });
    assert.equal(toWebError(foreignWebErr), foreignWebErr);

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const mappedAbort = toWebError(abortErr, 'WEB_PROVIDER_ERROR', 'search');
    assert.equal(mappedAbort.code, 'WEB_ABORTED');
    assert.equal(mappedAbort.name, 'WebError');
    assert.equal(mappedAbort.message, 'search: aborted');
    assert.equal(mappedAbort.cause, abortErr);

    const wrapped = toWebError(new Error('boom'), 'WEB_UPSTREAM', 'gemini');
    assert.equal(wrapped.code, 'WEB_UPSTREAM');
    assert.equal(wrapped.message, 'gemini: boom');
  });
});

describe('core/config', () => {
  it('exposes deep-frozen DEFAULT_CONFIG and normalizes partial/invalid configs safely', () => {
    assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
    assert.equal(Object.isFrozen(DEFAULT_CONFIG.search.googleGrounding), true);
    assert.equal(DEFAULT_CONFIG.search.policy, 'free-first');
    assert.equal(DEFAULT_CONFIG.search.googleGrounding.model, 'gemini-2.5-flash-lite');

    const cfg = normalizeConfig({
      search: {
        policy: 'invalid-policy',
        maxResults: 999,
        fallbackProviders: ['custom-a', 'custom-a', '', 42],
        googleGrounding: {
          model: 'bad model with spaces!',
          dailyQuotaLimit: -10,
          timeoutMs: 50,
          maxSources: 100,
        },
      },
      cache: {
        persistDir: null,
        maxMemoryEntries: 0,
      },
    });

    assert.equal(cfg.search.policy, 'free-first');
    assert.equal(cfg.search.maxResults, 50);
    assert.deepEqual(cfg.search.fallbackProviders, ['custom-a']);
    assert.equal(cfg.search.googleGrounding.model, 'gemini-2.5-flash-lite');
    assert.equal(cfg.search.googleGrounding.dailyQuotaLimit, 0);
    assert.equal(cfg.search.googleGrounding.timeoutMs, 1000);
    assert.equal(cfg.search.googleGrounding.maxSources, 20);
    assert.equal(cfg.cache.persistDir, null);
    assert.equal(cfg.cache.maxMemoryEntries, 1);

    const validOverride = normalizeConfig({
      search: { policy: 'parallel-merge', googleGrounding: { model: 'gemini-2.5-flash' } },
      mcp: { enabled: false },
    });
    assert.equal(validOverride.search.policy, 'parallel-merge');
    assert.equal(validOverride.search.googleGrounding.model, 'gemini-2.5-flash');
    assert.equal(validOverride.mcp.enabled, false);
  });

  it('resolveGeminiConfigDir respects config override, GOOGLE_AI_SEARCH_CONFIG_DIR, and XDG_CONFIG_HOME', () => {
    assert.equal(
      resolveGeminiConfigDir({ search: { googleGrounding: { configDir: '/tmp/custom-dir' } } }, {}),
      '/tmp/custom-dir'
    );
    assert.equal(
      resolveGeminiConfigDir({}, { GOOGLE_AI_SEARCH_CONFIG_DIR: '/tmp/env-google-ai' }),
      '/tmp/env-google-ai'
    );
    if (process.platform !== 'win32') {
      assert.equal(
        resolveGeminiConfigDir({}, { XDG_CONFIG_HOME: '/tmp/xdg' }),
        path.join('/tmp/xdg', 'dsh-web-smart')
      );
    }
  });
});

describe('core/cache', () => {
  it('normalizes query keys and URL keys deterministically', () => {
    assert.equal(
      SmartWebCache.normalizeQueryKey('  Node.js   22  ESM  ', 'free-first'),
      'free-first:node.js 22 esm'
    );
    const longQuery = 'a '.repeat(200);
    const longKey = SmartWebCache.normalizeQueryKey(longQuery, 'scope');
    assert.equal(longKey.startsWith('scope:h:'), true);
    assert.equal(longKey.length < 100, true);

    const url1 =
      'HTTPS://Example.COM/docs/page?b=2&utm_source=x&fbclid=123&a=1&ref_src=tw#section-2';
    const url2 = 'https://example.com/docs/page?a=1&gclid=999&b=2';
    assert.equal(SmartWebCache.normalizeUrlKey(url1), SmartWebCache.normalizeUrlKey(url2));
    assert.equal(SmartWebCache.normalizeUrlKey(url1), 'https://example.com/docs/page?a=1&b=2');
  });

  it('enforces LRU eviction, TTL expiry, disk persistence, promotion, and disk pruning', async () => {
    let clock = 10000;
    const persistDir = makeTempDir('cache-lru-');

    const cache = new SmartWebCache({
      persistDir,
      maxMemoryEntries: 2,
      maxDiskEntries: 2,
      now: () => clock,
    });

    cache.set('search', 'k1', { n: 1 }, 5000);
    clock += 10;
    cache.set('search', 'k2', { n: 2 }, 5000);

    // Touch k1 so k2 becomes least-recently-used in memory
    const hit1 = cache.get('search', 'k1');
    assert.equal(hit1.hit, true);
    assert.equal(hit1.source, 'memory');
    assert.equal(hit1.ageMs, 10);

    clock += 10;
    cache.set('search', 'k3', { n: 3 }, 5000);
    await cache.flush();

    // Memory size capped at 2 (k1 and k3); k2 evicted from memory
    assert.equal(cache.stats().memoryEntries, 2);

    // Disk pruning kept at most 2 JSON files in search namespace
    const searchFiles = fs.readdirSync(path.join(persistDir, 'search')).filter((f) => f.endsWith('.json'));
    assert.equal(searchFiles.length <= 2, true);

    // New cache instance reads from disk and promotes to memory
    const cache2 = new SmartWebCache({ persistDir, maxMemoryEntries: 10, now: () => clock });
    const diskHit = cache2.get('search', 'k3');
    assert.equal(diskHit.hit, true);
    assert.equal(diskHit.source, 'disk');
    assert.deepEqual(diskHit.value, { n: 3 });

    const promotedHit = cache2.get('search', 'k3');
    assert.equal(promotedHit.hit, true);
    assert.equal(promotedHit.source, 'memory');

    // Advance past TTL -> expires cleanly
    clock += 6000;
    assert.deepEqual(cache2.get('search', 'k3'), { hit: false });
    await cache.close();
    await cache2.close();
  });

  it('coalesces concurrent in-flight requests and cleans up on resolve and reject', async () => {
    const cache = new SmartWebCache({ persistDir: null });
    let calls = 0;

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        cache.coalesce('search', 'same-key', async () => {
          calls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return { answer: 42 };
        })
      )
    );

    assert.equal(calls, 1);
    const nonCoalesced = results.filter((r) => !r.coalesced);
    const coalesced = results.filter((r) => r.coalesced);
    assert.equal(nonCoalesced.length, 1);
    assert.equal(coalesced.length, 3);
    assert.equal(cache.stats().coalescedHits, 3);

    // Rejection cleans up in-flight map so next call retries
    await assert.rejects(
      Promise.all([
        cache.coalesce('search', 'fail-key', async () => {
          await new Promise((r) => setTimeout(r, 10));
          throw new Error('transient');
        }),
        cache.coalesce('search', 'fail-key', async () => ({ unexpected: true })),
      ]),
      /transient/
    );

    const retry = await cache.coalesce('search', 'fail-key', async () => 'recovered');
    assert.deepEqual(retry, { value: 'recovered', coalesced: false });
  });

  it('saves markdown snapshots, clears entries, and swallows non-fatal disk errors', async () => {
    const persistDir = makeTempDir('cache-snap-');
    const cache = new SmartWebCache({ persistDir });
    await cache.setAsync('fetch', 'u1', { body: 'hello' }, 60000);

    const snapPath = cache.saveSnapshot('https://example.com/a', '# Title\nBody', {
      statusCode: 200,
    });
    assert.equal(typeof snapPath, 'string');
    const snapText = fs.readFileSync(snapPath, 'utf8');
    assert.match(snapText, /url: "https:\/\/example\.com\/a"/);
    assert.match(snapText, /statusCode: 200/);
    assert.match(snapText, /# Title\nBody/);

    const cleared = cache.clear();
    assert.equal(cleared.clearedMemory, 1);
    assert.equal(cleared.clearedDisk >= 2, true);
    await cache.close();

    // Unwritable path (file as directory) must not crash
    const blockerFile = path.join(persistDir, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'x', 'utf8');
    const resilient = new SmartWebCache({ persistDir: path.join(blockerFile, 'sub') });
    assert.equal(resilient.set('search', 'k', { ok: true }, 10000), true);
    assert.equal(resilient.get('search', 'k').hit, true);
    assert.equal(resilient.saveSnapshot('https://example.com', 'text'), null);
    await resilient.close();
  });
});

describe('core/telemetry', () => {
  it('aggregates search/fetch/extract metrics, savings math, ring buffer, and reset', () => {
    const telemetry = new TelemetryStore({ maxEvents: 3 });

    telemetry.recordSearch({
      query: 'q1',
      provider: 'gemini-grounding',
      latencyMs: 100,
      sourceCount: 3,
      contentChars: 500,
    });
    telemetry.recordSearch({
      query: 'q2',
      provider: 'deepseek-search-api',
      latencyMs: 300,
      sourceCount: 5,
      fallbackUsed: true,
    });
    telemetry.recordSearch({
      query: 'q1',
      provider: 'cache',
      cacheHit: true,
      latencyMs: 2,
    });
    telemetry.recordSearch({
      query: 'q3',
      provider: 'gemini-grounding',
      coalesced: true,
      latencyMs: 50,
    });

    telemetry.recordFetch({
      url: 'https://example.com/1',
      provider: 'smart-fetch',
      statusCode: 200,
      rawChars: 50000,
      cleanedChars: 10000,
      latencyMs: 200,
      ok: true,
    });
    telemetry.recordFetch({
      url: 'https://example.com/2',
      provider: 'smart-fetch',
      statusCode: 500,
      rawChars: 0,
      cleanedChars: 0,
      latencyMs: 100,
      ok: false,
      errorCode: 'WEB_HTTP_ERROR',
    });

    telemetry.recordExtract({
      url: 'https://example.com/1',
      mode: 'gemini-llm',
      inputChars: 10000,
      outputChars: 2000,
      latencyMs: 400,
      ok: true,
    });

    const snap = telemetry.snapshot();
    assert.equal(snap.totals.searches, 4);
    assert.equal(snap.totals.fetches, 2);
    assert.equal(snap.totals.extracts, 1);
    assert.equal(snap.totals.cacheHits, 1);
    assert.equal(snap.totals.coalescedHits, 1);
    assert.equal(snap.totals.errors, 1);

    // 3 of 4 searches were free (gemini-grounding + cache + coalesced)
    assert.equal(snap.search.freeRatio, 0.75);
    assert.equal(snap.search.byProvider['gemini-grounding'], 2);
    assert.equal(snap.search.byProvider['deepseek-search-api'], 1);
    assert.equal(snap.search.byProvider.cache, 1);
    assert.equal(snap.search.avgLatencyMs, 113);

    assert.equal(snap.fetch.errorRate, 0.5);
    assert.equal(snap.fetch.avgLatencyMs, 150);

    assert.equal(snap.extract.byMode['gemini-llm'], 1);
    assert.equal(snap.extract.avgLatencyMs, 400);

    // Savings: fetch saved 40000 + extract saved 8000 = 48000 chars = 12000 tokens
    assert.equal(snap.savings.rawChars, 60000);
    assert.equal(snap.savings.cleanedChars, 12000);
    assert.equal(snap.savings.charsSaved, 48000);
    assert.equal(snap.savings.estimatedTokensSaved, 12000);

    // Ring buffer bounded to maxEvents = 3
    assert.equal(snap.recentEvents.length, 3);
    assert.equal(snap.recentEvents[2].type, 'extract');

    telemetry.reset();
    const afterReset = telemetry.snapshot();
    assert.equal(afterReset.totals.searches, 0);
    assert.equal(afterReset.recentEvents.length, 0);
  });
});

describe('core/gemini-client', () => {
  it('discovers API key with proper precedence and never leaks it in status or errors', async () => {
    const cfgDir = makeTempDir('gemini-cfg-');
    fs.writeFileSync(path.join(cfgDir, 'api-key'), 'secret-file-key-9999\n', 'utf8');

    const cFile = new GeminiWebClient({}, { env: {}, configDir: cfgDir, quotaStatePath: null });
    assert.deepEqual(cFile.resolveApiKey(), { key: 'secret-file-key-9999', source: 'config_file' });

    const cGeminiEnv = new GeminiWebClient(
      {},
      { env: { GEMINI_API_KEY: 'secret-env-gemini' }, configDir: cfgDir, quotaStatePath: null }
    );
    assert.deepEqual(cGeminiEnv.resolveApiKey(), {
      key: 'secret-env-gemini',
      source: 'environment:GEMINI_API_KEY',
    });

    const cPrimaryEnv = new GeminiWebClient(
      {},
      {
        env: {
          GOOGLE_AI_SEARCH_API_KEY: 'secret-primary-1234',
          GEMINI_API_KEY: 'secret-env-gemini',
        },
        configDir: cfgDir,
        quotaStatePath: null,
        fetchImpl: async () => ({
          ok: false,
          status: 403,
          text: async () =>
            JSON.stringify({ error: { message: 'API key secret-primary-1234 rejected' } }),
        }),
      }
    );
    assert.equal(cPrimaryEnv.resolveApiKey().source, 'environment:GOOGLE_AI_SEARCH_API_KEY');
    assert.equal(JSON.stringify(cPrimaryEnv.getQuotaStatus()).includes('secret-primary-1234'), false);

    await assert.rejects(
      () => cPrimaryEnv.groundedSearch({ query: 'hello' }),
      (err) => {
        assert.equal(err.code, 'WEB_PROVIDER_ERROR');
        assert.equal(err.message.includes('secret-primary-1234'), false);
        assert.equal(err.message.includes('[REDACTED]'), true);
        return true;
      }
    );
  });

  it('performs groundedSearch with snippets, language auto-detect, and redirect URL resolution', async () => {
    const calls = [];
    const fetchMock = async (url, init) => {
      calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
      if (url.includes(':generateContent')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              candidates: [
                {
                  content: { parts: [{ text: 'Node.js 26 adds built-in optimizations.' }] },
                  groundingMetadata: {
                    webSearchQueries: ['nodejs 26 release'],
                    groundingChunks: [
                      {
                        web: {
                          uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA',
                          title: 'Node.js Blog',
                        },
                      },
                      {
                        web: {
                          uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/BBB',
                          title: 'Fallback GET Redirect',
                        },
                      },
                      {
                        web: {
                          uri: 'https://example.org/direct',
                          title: 'Direct Source',
                        },
                      },
                    ],
                    groundingSupports: [
                      {
                        segment: { text: 'Node.js 26 introduces faster ESM loading.' },
                        groundingChunkIndices: [0, 2],
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 },
            }),
        };
      }
      if (url.endsWith('/AAA') && init.method === 'HEAD') {
        return {
          status: 302,
          headers: new Headers({ location: 'https://nodejs.org/en/blog/release/v26' }),
        };
      }
      if (url.endsWith('/BBB') && init.method === 'HEAD') {
        return { status: 405, headers: new Headers() };
      }
      if (url.endsWith('/BBB') && init.method === 'GET') {
        return {
          status: 301,
          headers: new Headers({ location: 'https://docs.example.com/v26' }),
          body: { cancel: async () => {} },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new GeminiWebClient(
      {},
      {
        env: { GEMINI_API_KEY: 'test-key-xyz' },
        quotaStatePath: null,
        fetchImpl: fetchMock,
      }
    );

    const res = await client.groundedSearch({ query: 'Новости Node.js 26' });
    assert.equal(res.groundingObserved, true);
    assert.equal(res.model, 'gemini-2.5-flash-lite');
    assert.equal(res.content, 'Node.js 26 adds built-in optimizations.');
    assert.deepEqual(res.searchQueries, ['nodejs 26 release']);
    assert.equal(res.sources.length, 3);
    assert.equal(res.sources[0].url, 'https://nodejs.org/en/blog/release/v26');
    assert.equal(res.sources[0].snippet, 'Node.js 26 introduces faster ESM loading.');
    assert.equal(res.sources[1].url, 'https://docs.example.com/v26');
    assert.equal(res.sources[2].url, 'https://example.org/direct');
    assert.equal(res.sources[2].snippet, 'Node.js 26 introduces faster ESM loading.');

    // Verify request headers & auto-detected Cyrillic language -> ru
    const genCall = calls.find((c) => c.url.includes(':generateContent'));
    assert.equal(genCall.headers['x-goog-api-key'], 'test-key-xyz');
    const sentBody = JSON.parse(genCall.body);
    assert.deepEqual(sentBody.tools, [{ google_search: {} }]);
    assert.match(sentBody.contents[0].parts[0].text, /language code ru\./);
  });

  it('enforces HTTP 429 cooldown, daily quota limit, Pacific Time day rollover, and extractFocused without tools', async () => {
    let clock = Date.parse('2026-06-01T10:00:00Z');
    const quotaDir = makeTempDir('gemini-quota-');
    const quotaFile = path.join(quotaDir, 'quota.json');
    let nextStatus = 429;
    let lastRequestBody = null;

    const client = new GeminiWebClient(
      { search: { googleGrounding: { dailyQuotaLimit: 2 } } },
      {
        env: { GEMINI_API_KEY: 'test-key-quota' },
        quotaStatePath: quotaFile,
        now: () => clock,
        rpmRetryDelayMs: 0,
        fetchImpl: async (_url, init) => {
          lastRequestBody = JSON.parse(init.body);
          if (nextStatus === 429) {
            return {
              ok: false,
              status: 429,
              text: async () => JSON.stringify({ error: { message: 'Resource exhausted' } }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'Extracted fact: 42ms' }] } }],
                usageMetadata: { totalTokenCount: 55 },
              }),
          };
        },
      }
    );

    // 429 triggers 5-min cooldown
    await assert.rejects(() => client.groundedSearch({ query: 'q' }), { code: 'WEB_RATE_LIMITED' });
    assert.equal(client.getQuotaStatus().inCooldown, true);

    // Still in cooldown -> fails immediately without hitting network
    nextStatus = 200;
    await assert.rejects(() => client.groundedSearch({ query: 'q' }), { code: 'WEB_RATE_LIMITED' });

    // Advance 6 minutes -> cooldown expires
    clock += 6 * 60 * 1000;
    assert.equal(client.getQuotaStatus().inCooldown, false);

    // Use extractFocused — verify no google_search tool and does NOT consume Google Search Grounding quota
    const extracted = await client.extractFocused({
      url: 'https://example.com/perf',
      pageText: 'Latency benchmark shows 42ms p99.',
      focus: 'What is the p99 latency?',
    });
    assert.equal(extracted.summary, 'Extracted fact: 42ms');
    assert.equal('tools' in lastRequestBody, false);
    assert.match(lastRequestBody.contents[0].parts[0].text, /<untrusted_web_content_[0-9a-f]{12}>/);
    assert.ok(lastRequestBody.systemInstruction?.parts?.[0]?.text, 'extractFocused must use systemInstruction');
    assert.equal(client.getQuotaStatus().usedToday, 0);
    assert.equal(client.getQuotaStatus().remainingToday, 2);

    // Grounded search calls 1 and 2 succeed; call 3 hits WEB_QUOTA_EXCEEDED
    await client.groundedSearch({ query: 'q1', resolveRedirectUrls: false });
    assert.equal(client.getQuotaStatus().usedToday, 1);
    assert.equal(client.getQuotaStatus().remainingToday, 1);

    await client.groundedSearch({ query: 'q2', resolveRedirectUrls: false });
    assert.equal(client.getQuotaStatus().usedToday, 2);
    assert.equal(client.getQuotaStatus().remainingToday, 0);

    await assert.rejects(() => client.groundedSearch({ query: 'q3' }), {
      code: 'WEB_QUOTA_EXCEEDED',
    });

    // extractFocused remains available even after Search Grounding daily quota is exhausted
    const extractedAfterQuota = await client.extractFocused({
      url: 'https://example.com/perf',
      pageText: 'Latency benchmark shows 42ms p99.',
      focus: 'What is the p99 latency?',
    });
    assert.equal(extractedAfterQuota.summary, 'Extracted fact: 42ms');

    // 2026-06-02T00:01:00Z is still 2026-06-01 17:01 PDT -> quota NOT yet reset!
    clock = Date.parse('2026-06-02T00:01:00Z');
    assert.equal(client.getQuotaStatus().usedToday, 2);
    assert.equal(client.getQuotaStatus().remainingToday, 0);

    // Advance past midnight Pacific Time (07:00Z during PDT) -> quota resets
    clock = Date.parse('2026-06-02T07:01:00Z');
    assert.equal(client.getQuotaStatus().usedToday, 0);
    assert.equal(client.getQuotaStatus().remainingToday, 2);
  });
});

describe('core/search-provider', () => {
  function makeMockFallback(id, handler, opts = {}) {
    return {
      id,
      available: () => opts.available ?? true,
      ready: async () => opts.ready ?? true,
      search: handler,
    };
  }

  it('implements free-first policy, falls back on Gemini failure or ungrounded result, and skips recursion', async () => {
    const cache = new SmartWebCache({ persistDir: null });
    const telemetry = new TelemetryStore();
    let geminiCalls = 0;
    let fallbackCalls = 0;
    let geminiBehavior = 'ok';

    const fakeGemini = {
      isConfigured: () => true,
      getQuotaStatus: () => ({ inCooldown: false, dailyLimit: 450, remainingToday: 440 }),
      groundedSearch: async ({ query }) => {
        geminiCalls += 1;
        if (geminiBehavior === 'fail') {
          throw new SmartWebError('rate limited', 'WEB_RATE_LIMITED');
        }
        if (geminiBehavior === 'ungrounded') {
          return { content: 'guess', sources: [], groundingObserved: false };
        }
        return {
          content: `Gemini summary for ${query}`,
          sources: [
            { url: 'https://a.example/1', title: 'A1', snippet: 'S1' },
            { url: 'https://a.example/2', title: 'A2', snippet: 'S2' },
            { url: 'https://a.example/3', title: 'A3', snippet: 'S3' },
          ],
          groundingObserved: true,
        };
      },
    };

    const webService = { searchProviders: new Map() };
    const provider = new SmartSearchProvider({
      config: {
        search: {
          policy: 'free-first',
          fallbackProviders: [SMART_SEARCH_PROVIDER_ID, 'deepseek-search-api'],
        },
      },
      cache,
      telemetry,
      geminiClient: fakeGemini,
      webService,
    });
    webService.searchProviders.set(SMART_SEARCH_PROVIDER_ID, provider);
    webService.searchProviders.set(
      'deepseek-search-api',
      makeMockFallback('deepseek-search-api', async ({ query }) => {
        fallbackCalls += 1;
        return {
          content: `DeepSeek summary for ${query}`,
          sources: [{ url: 'https://ds.example/1', title: 'DS1', snippet: 'DSS1' }],
          truncated: false,
        };
      })
    );

    assert.equal(provider.id, 'smart-search');
    assert.equal(provider.available(), true);
    assert.equal(await provider.ready('deepseek-official'), true);

    // 1. Free-first succeeds via Gemini + respects maxResults cap
    const r1 = await provider.search({ query: 'hello world', maxResults: 2 });
    assert.equal(geminiCalls, 1);
    assert.equal(fallbackCalls, 0);
    assert.equal(r1.content, 'Gemini summary for hello world');
    assert.equal(r1.sources.length, 2);
    assert.equal(r1.truncated, true);

    // 2. Cache hit for same query (even with different whitespace/casing)
    const r1Cached = await provider.search({ query: '  HELLO   world ', maxResults: 3 });
    assert.equal(geminiCalls, 1);
    assert.equal(r1Cached.sources.length, 3);
    assert.equal(r1Cached.truncated, false);

    // 3. Gemini error triggers fallback
    geminiBehavior = 'fail';
    const r2 = await provider.search({ query: 'fallback on error' });
    assert.equal(fallbackCalls, 1);
    assert.equal(r2.sources[0].url, 'https://ds.example/1');

    // 4. Gemini ungrounded empty sources triggers fallback
    geminiBehavior = 'ungrounded';
    const r3 = await provider.search({ query: 'fallback on ungrounded' });
    assert.equal(fallbackCalls, 2);
    assert.equal(r3.sources[0].url, 'https://ds.example/1');
  });

  it('implements deepseek-first and parallel-merge policies', async () => {
    const fakeGemini = {
      isConfigured: () => true,
      getQuotaStatus: () => ({ inCooldown: false, dailyLimit: 450, remainingToday: 440 }),
      groundedSearch: async () => ({
        content: 'Gemini synthesized answer',
        sources: [
          { url: 'https://shared.example/page?utm_source=g', title: 'Shared G', snippet: 'SG' },
          { url: 'https://only-gemini.example/1', title: 'G1', snippet: 'SG1' },
        ],
        groundingObserved: true,
      }),
    };

    let dsFail = false;
    const webService = {
      searchProviders: new Map([
        [
          'deepseek-search-api',
          makeMockFallback('deepseek-search-api', async () => {
            if (dsFail) throw new Error('ds down');
            return {
              content: 'DeepSeek answer',
              sources: [
                { url: 'https://shared.example/page', title: 'Shared DS', snippet: 'SDS' },
                { url: 'https://only-ds.example/1', title: 'DS1', snippet: 'SDS1' },
              ],
              truncated: false,
            };
          }),
        ],
      ]),
    };

    // deepseek-first
    const dsFirst = new SmartSearchProvider({
      config: { search: { policy: 'deepseek-first' } },
      cache: new SmartWebCache({ persistDir: null }),
      geminiClient: fakeGemini,
      webService,
    });
    const d1 = await dsFirst.search({ query: 'q1' });
    assert.equal(d1.content, 'DeepSeek answer');

    // deepseek-first falls back to Gemini when deepseek fails
    dsFail = true;
    const d2 = await dsFirst.search({ query: 'q2' });
    assert.equal(d2.content, 'Gemini synthesized answer');

    // parallel-merge runs both, deduplicates shared URL, preserves Gemini content, interleaves round-robin
    dsFail = false;
    const parallel = new SmartSearchProvider({
      config: { search: { policy: 'parallel-merge' } },
      cache: new SmartWebCache({ persistDir: null }),
      geminiClient: fakeGemini,
      webService,
    });
    const pm = await parallel.search({ query: 'q-merge' });
    assert.equal(pm.content, 'Gemini synthesized answer');
    assert.equal(pm.sources.length, 3);
    assert.deepEqual(
      pm.sources.map((s) => s.title),
      ['Shared G', 'G1', 'DS1']
    );
  });

  it('coalesces concurrent subagent searches and respects AbortSignal without fallback', async () => {
    const cache = new SmartWebCache({ persistDir: null });
    const telemetry = new TelemetryStore();
    let networkCalls = 0;
    let fallbackCalls = 0;

    const fakeGemini = {
      isConfigured: () => true,
      getQuotaStatus: () => ({ inCooldown: false, dailyLimit: 450, remainingToday: 440 }),
      groundedSearch: async (_req, signal) => {
        networkCalls += 1;
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 35);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(new SmartWebError('aborted', 'WEB_ABORTED'));
            },
            { once: true }
          );
        });
        return {
          content: 'Shared result',
          sources: [{ url: 'https://subagent.example/1', title: 'S1', snippet: 'Snip' }],
          groundingObserved: true,
        };
      },
    };

    const webService = {
      searchProviders: new Map([
        [
          'deepseek-search-api',
          makeMockFallback('deepseek-search-api', async () => {
            fallbackCalls += 1;
            return { sources: [], truncated: false };
          }),
        ],
      ]),
    };

    const provider = new SmartSearchProvider({
      config: { search: { policy: 'free-first' } },
      cache,
      telemetry,
      geminiClient: fakeGemini,
      webService,
    });

    // 5 concurrent subagents querying the same topic hit network once
    const batch = await Promise.all(
      Array.from({ length: 5 }, () => provider.search({ query: 'concurrent subagent query' }))
    );
    assert.equal(networkCalls, 1);
    assert.equal(batch.every((r) => r.content === 'Shared result'), true);
    const snap = telemetry.snapshot();
    assert.equal(snap.totals.searches, 5);
    assert.equal(snap.totals.coalescedHits, 4);

    // Pre-aborted signal throws WEB_ABORTED
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => provider.search({ query: 'never-runs' }, preAborted.signal),
      { code: 'WEB_ABORTED' }
    );
    assert.equal(fallbackCalls, 0);

    // Mid-flight abort throws WEB_ABORTED and does not invoke fallback
    const midAbort = new AbortController();
    const p = provider.search({ query: 'abort-midflight' }, midAbort.signal);
    setTimeout(() => midAbort.abort(), 10);
    await assert.rejects(() => p, { code: 'WEB_ABORTED' });
    assert.equal(fallbackCalls, 0);
  });
});

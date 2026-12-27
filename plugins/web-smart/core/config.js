import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SEARCH_POLICIES = new Set(['free-first', 'deepseek-first', 'parallel-merge']);
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

export const DEFAULT_CONFIG = deepFreeze({
  search: {
    policy: 'free-first',
    maxResults: 10,
    cacheTtlMs: 1800000,
    fallbackProviders: ['deepseek-search-api', 'deepseek-official'],
    googleGrounding: {
      enabled: true,
      model: 'gemini-2.5-flash-lite',
      dailyQuotaLimit: 450,
      timeoutMs: 25000,
      resolveRedirectUrls: true,
      maxSources: 10,
      maxOutputTokens: 2048,
      maxAnswerChars: 5000,
      lang: 'auto',
    },
  },
  fetch: {
    cacheTtlMs: 1800000,
    timeoutMs: 25000,
    maxResponseBytes: 10000000,
    maxBodyChars: 28000,
    snapshotMaxChars: 150000,
    maxRedirects: 8,
    allowCrossOriginRedirects: true,
    allowLocalhost: false,
    allowProxyDnsDefer: false,
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
    enableGithubRewrite: true,
    enableArxivAdapter: true,
    enablePdfExtract: true,
    enableReadability: true,
    enableSpaFallback: true,
    enableJinaFallback: false,
    fallbackProviders: ['deepseek-fetch-api'],
  },
  extract: {
    enabled: true,
    cacheTtlMs: 1800000,
    maxInputChars: 60000,
    maxOutputChars: 8000,
    useLlmWhenAvailable: true,
    timeoutMs: 25000,
  },
  cache: {
    enabled: true,
    persistDir: path.join(os.homedir(), '.dsh', 'cache', 'web-smart'),
    maxMemoryEntries: 256,
    maxDiskEntries: 512,
  },
  mcp: {
    enabled: true,
  },
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively copy a config patch/value while dropping prototype-pollution
 * keys (`__proto__`, `constructor`, `prototype`). Only own enumerable
 * properties are copied.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function sanitizeConfigObject(value) {
  if (Array.isArray(value)) {
    return value.map((item) => (item && typeof item === 'object' ? sanitizeConfigObject(item) : item));
  }
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_CONFIG_KEYS.has(key)) continue;
    out[key] = entry && typeof entry === 'object' ? sanitizeConfigObject(entry) : entry;
  }
  return out;
}

function asBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function asInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function asString(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function asStringList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function expandHome(inputPath) {
  if (typeof inputPath !== 'string') return inputPath;
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Deep-merge and validate partial user/plugin configuration safely without throwing.
 *
 * @param {Record<string, unknown>} [raw={}]
 */
export function normalizeConfig(raw = {}) {
  const input = isPlainObject(raw) ? /** @type {Record<string, any>} */ (sanitizeConfigObject(raw)) : {};
  const rawSearch = isPlainObject(input.search) ? input.search : {};
  const rawGrounding = isPlainObject(rawSearch.googleGrounding) ? rawSearch.googleGrounding : {};
  const rawFetch = isPlainObject(input.fetch) ? input.fetch : {};
  const rawExtract = isPlainObject(input.extract) ? input.extract : {};
  const rawCache = isPlainObject(input.cache) ? input.cache : {};
  const rawMcp = isPlainObject(input.mcp) ? input.mcp : {};

  const policyCandidate = typeof rawSearch.policy === 'string' ? rawSearch.policy.trim() : '';
  const policy = SEARCH_POLICIES.has(policyCandidate)
    ? policyCandidate
    : DEFAULT_CONFIG.search.policy;

  const modelCandidate =
    typeof rawGrounding.model === 'string' ? rawGrounding.model.trim() : '';
  const model = MODEL_PATTERN.test(modelCandidate)
    ? modelCandidate
    : DEFAULT_CONFIG.search.googleGrounding.model;

  let persistDir = DEFAULT_CONFIG.cache.persistDir;
  if (rawCache.persistDir === null || rawCache.persistDir === '') {
    persistDir = null;
  } else if (typeof rawCache.persistDir === 'string' && rawCache.persistDir.trim().length > 0) {
    persistDir = expandHome(rawCache.persistDir.trim());
  }

  const googleGrounding = {
    enabled: asBool(rawGrounding.enabled, DEFAULT_CONFIG.search.googleGrounding.enabled),
    model,
    dailyQuotaLimit: asInt(
      rawGrounding.dailyQuotaLimit,
      DEFAULT_CONFIG.search.googleGrounding.dailyQuotaLimit,
      0,
      100000
    ),
    timeoutMs: asInt(
      rawGrounding.timeoutMs,
      DEFAULT_CONFIG.search.googleGrounding.timeoutMs,
      1000,
      180000
    ),
    resolveRedirectUrls: asBool(
      rawGrounding.resolveRedirectUrls,
      DEFAULT_CONFIG.search.googleGrounding.resolveRedirectUrls
    ),
    maxSources: asInt(
      rawGrounding.maxSources,
      DEFAULT_CONFIG.search.googleGrounding.maxSources,
      1,
      20
    ),
    maxOutputTokens: asInt(
      rawGrounding.maxOutputTokens,
      DEFAULT_CONFIG.search.googleGrounding.maxOutputTokens,
      128,
      8192
    ),
    maxAnswerChars: asInt(
      rawGrounding.maxAnswerChars,
      DEFAULT_CONFIG.search.googleGrounding.maxAnswerChars,
      200,
      20000
    ),
    lang: asString(rawGrounding.lang, DEFAULT_CONFIG.search.googleGrounding.lang),
  };

  if (typeof rawGrounding.configDir === 'string' && rawGrounding.configDir.trim().length > 0) {
    googleGrounding.configDir = expandHome(rawGrounding.configDir.trim());
  }

  const maxBodyChars = asInt(rawFetch.maxBodyChars, DEFAULT_CONFIG.fetch.maxBodyChars, 1000, 500000);
  const rawSnapshotMax = asInt(
    rawFetch.snapshotMaxChars,
    DEFAULT_CONFIG.fetch.snapshotMaxChars,
    2000,
    500000
  );
  const snapshotMaxChars = Math.max(maxBodyChars, rawSnapshotMax);

  return {
    search: {
      policy,
      maxResults: asInt(rawSearch.maxResults, DEFAULT_CONFIG.search.maxResults, 1, 50),
      cacheTtlMs: asInt(
        rawSearch.cacheTtlMs,
        DEFAULT_CONFIG.search.cacheTtlMs,
        0,
        7 * 24 * 60 * 60 * 1000
      ),
      fallbackProviders: asStringList(
        rawSearch.fallbackProviders,
        DEFAULT_CONFIG.search.fallbackProviders
      ),
      googleGrounding,
    },
    fetch: {
      cacheTtlMs: asInt(
        rawFetch.cacheTtlMs,
        DEFAULT_CONFIG.fetch.cacheTtlMs,
        0,
        7 * 24 * 60 * 60 * 1000
      ),
      timeoutMs: asInt(rawFetch.timeoutMs, DEFAULT_CONFIG.fetch.timeoutMs, 1000, 180000),
      maxResponseBytes: asInt(
        rawFetch.maxResponseBytes,
        DEFAULT_CONFIG.fetch.maxResponseBytes,
        1024,
        100000000
      ),
      maxBodyChars,
      snapshotMaxChars,
      maxRedirects: asInt(rawFetch.maxRedirects, DEFAULT_CONFIG.fetch.maxRedirects, 0, 20),
      allowCrossOriginRedirects: asBool(
        rawFetch.allowCrossOriginRedirects,
        DEFAULT_CONFIG.fetch.allowCrossOriginRedirects
      ),
      allowLocalhost: asBool(rawFetch.allowLocalhost, DEFAULT_CONFIG.fetch.allowLocalhost),
      allowProxyDnsDefer: asBool(
        rawFetch.allowProxyDnsDefer,
        DEFAULT_CONFIG.fetch.allowProxyDnsDefer
      ),
      userAgent: asString(rawFetch.userAgent, DEFAULT_CONFIG.fetch.userAgent)
        .replace(/[\r\n]+/g, ' ')
        .trim() || DEFAULT_CONFIG.fetch.userAgent,
      enableGithubRewrite: asBool(
        rawFetch.enableGithubRewrite,
        DEFAULT_CONFIG.fetch.enableGithubRewrite
      ),
      enableArxivAdapter: asBool(
        rawFetch.enableArxivAdapter,
        DEFAULT_CONFIG.fetch.enableArxivAdapter
      ),
      enablePdfExtract: asBool(rawFetch.enablePdfExtract, DEFAULT_CONFIG.fetch.enablePdfExtract),
      enableReadability: asBool(rawFetch.enableReadability, DEFAULT_CONFIG.fetch.enableReadability),
      enableSpaFallback: asBool(rawFetch.enableSpaFallback, DEFAULT_CONFIG.fetch.enableSpaFallback),
      enableJinaFallback: asBool(
        rawFetch.enableJinaFallback,
        DEFAULT_CONFIG.fetch.enableJinaFallback
      ),
      fallbackProviders: asStringList(
        rawFetch.fallbackProviders,
        DEFAULT_CONFIG.fetch.fallbackProviders
      ),
    },
    extract: {
      enabled: asBool(rawExtract.enabled, DEFAULT_CONFIG.extract.enabled),
      cacheTtlMs: asInt(
        rawExtract.cacheTtlMs,
        DEFAULT_CONFIG.extract.cacheTtlMs,
        0,
        7 * 24 * 60 * 60 * 1000
      ),
      maxInputChars: asInt(
        rawExtract.maxInputChars,
        DEFAULT_CONFIG.extract.maxInputChars,
        1000,
        500000
      ),
      maxOutputChars: asInt(
        rawExtract.maxOutputChars,
        DEFAULT_CONFIG.extract.maxOutputChars,
        200,
        100000
      ),
      useLlmWhenAvailable: asBool(
        rawExtract.useLlmWhenAvailable,
        DEFAULT_CONFIG.extract.useLlmWhenAvailable
      ),
      timeoutMs: asInt(rawExtract.timeoutMs, DEFAULT_CONFIG.extract.timeoutMs, 1000, 180000),
    },
    cache: {
      enabled: asBool(rawCache.enabled, DEFAULT_CONFIG.cache.enabled),
      persistDir,
      maxMemoryEntries: asInt(
        rawCache.maxMemoryEntries,
        DEFAULT_CONFIG.cache.maxMemoryEntries,
        1,
        10000
      ),
      maxDiskEntries: asInt(rawCache.maxDiskEntries, DEFAULT_CONFIG.cache.maxDiskEntries, 0, 50000),
    },
    mcp: {
      enabled: asBool(rawMcp.enabled, DEFAULT_CONFIG.mcp.enabled),
    },
  };
}

/**
 * Resolve the Gemini API config directory:
 * 1. Explicit `config.search.googleGrounding.configDir` or `config.configDir`
 * 2. `DSH_WEB_SMART_CONFIG_DIR` (preferred) or `GOOGLE_AI_SEARCH_CONFIG_DIR` environment variable
 * 3. `$XDG_CONFIG_HOME/dsh-web-smart` / `~/.config/dsh-web-smart` (or `%LOCALAPPDATA%/dsh-web-smart` on Windows)
 *
 * @param {Record<string, any>} [config={}]
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string}
 */
export function resolveGeminiConfigDir(config = {}, env = process.env) {
  const safeConfig = isPlainObject(config) ? /** @type {Record<string, any>} */ (sanitizeConfigObject(config)) : {};
  const configuredDir =
    safeConfig?.search?.googleGrounding?.configDir ||
    safeConfig?.googleGrounding?.configDir ||
    safeConfig?.configDir;
  if (typeof configuredDir === 'string' && configuredDir.trim().length > 0) {
    return expandHome(configuredDir.trim());
  }

  for (const variable of ['DSH_WEB_SMART_CONFIG_DIR', 'GOOGLE_AI_SEARCH_CONFIG_DIR']) {
    const envOverride = env?.[variable];
    if (typeof envOverride === 'string' && envOverride.trim().length > 0) {
      return expandHome(envOverride.trim());
    }
  }

  let base;
  if (process.platform === 'win32') {
    base = env?.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  } else {
    base = env?.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  }
  return path.join(expandHome(base), 'dsh-web-smart');
}

function stripUndefinedDeep(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== undefined).map(stripUndefinedDeep);
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = stripUndefinedDeep(v);
    }
    return out;
  }
  return value;
}

/**
 * Produce a clean, undefined-free plain object suitable for `ctx.configEditor.edit`
 * YAML round-trips and `runtime-config.json` persistence.
 *
 * When `omitMachineDefaults` is enabled (for `cordis.patch.yml` persistence),
 * machine-specific defaults like `cache.persistDir` and `fetch.userAgent` are
 * omitted unless explicitly overridden (`keepPersistDir` / `keepUserAgent`).
 *
 * @param {Record<string, unknown>} config
 * @param {{ omitMachineDefaults?: boolean, keepPersistDir?: boolean, keepUserAgent?: boolean }} [options={}]
 */
export function serializeConfigForPatch(
  config,
  { omitMachineDefaults = false, keepPersistDir = false, keepUserAgent = false } = {},
) {
  const normalized = normalizeConfig(config);
  const out = stripUndefinedDeep(normalized);
  if (omitMachineDefaults) {
    if (!keepPersistDir && out.cache && typeof out.cache === 'object') {
      delete out.cache.persistDir;
    }
    if (!keepUserAgent && out.fetch && typeof out.fetch === 'object') {
      delete out.fetch.userAgent;
    }
  }
  return out;
}

const DEFAULT_RELOAD_THROTTLE_MS = 500;

export function readRuntimeConfigMirror(persistDir, { strict = false } = {}) {
  if (!persistDir) return strict ? { ok: true, data: {} } : {};
  try {
    const raw = fs.readFileSync(path.join(persistDir, 'runtime-config.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return strict ? { ok: true, data: parsed } : parsed;
    }
    return strict ? { ok: false, data: null } : {};
  } catch (err) {
    if (strict) {
      if (err && err.code === 'ENOENT') return { ok: true, data: {} };
      return { ok: false, data: null };
    }
    return {};
  }
}

export function buildConfigWithMirrored(env = process.env, mirrored = {}) {
  const persistDir = env.DSH_WEB_SMART_CACHE_DIR || path.join(os.homedir(), '.dsh', 'cache', 'web-smart');
  const safeMirrored =
    mirrored && typeof mirrored === 'object' && !Array.isArray(mirrored)
      ? sanitizeConfigObject(mirrored)
      : {};
  const raw = {
    ...safeMirrored,
    cache: {
      ...(safeMirrored.cache ?? {}),
      persistDir,
    },
  };
  if (env.DSH_WEB_SMART_SEARCH_POLICY) {
    raw.search = {
      ...(raw.search ?? {}),
      policy: env.DSH_WEB_SMART_SEARCH_POLICY,
    };
  }
  if (env.DSH_WEB_SMART_GEMINI_MODEL) {
    raw.search = {
      ...(raw.search ?? {}),
      googleGrounding: {
        ...(raw.search && typeof raw.search === 'object' ? (raw.search.googleGrounding ?? {}) : {}),
        model: env.DSH_WEB_SMART_GEMINI_MODEL,
      },
    };
  }
  return normalizeConfig(raw);
}

export function buildConfigFromEnv(env = process.env) {
  const persistDir = env.DSH_WEB_SMART_CACHE_DIR || path.join(os.homedir(), '.dsh', 'cache', 'web-smart');
  const mirrored = readRuntimeConfigMirror(persistDir);
  return buildConfigWithMirrored(env, mirrored);
}

/**
 * Lightweight, stat-throttled live config reloader for standalone MCP processes.
 * Watches `<persistDir>/runtime-config.json` by `${ino}:${mtimeMs}:${size}` (and
 * handles `ENOENT` removal back to env defaults), coalescing concurrent reload checks.
 */
export class RuntimeConfigReloader {
  /**
   * @param {{
   *   env?: Record<string, string | undefined>,
   *   initialConfig?: object,
   *   minCheckIntervalMs?: number,
   *   onUpdate?: (nextConfig: object) => void,
   * }} [options={}]
   */
  constructor({ env = process.env, initialConfig, minCheckIntervalMs = DEFAULT_RELOAD_THROTTLE_MS, onUpdate } = {}) {
    this._env = env;
    this._config = initialConfig ? normalizeConfig(initialConfig) : buildConfigFromEnv(env);
    this._minCheckIntervalMs = Math.max(0, Math.trunc(minCheckIntervalMs));
    this._onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this._mirrorPath = this._config.cache.persistDir
      ? path.join(this._config.cache.persistDir, 'runtime-config.json')
      : null;
    this._lastStatKey = this._readStatKeySync();
    this._lastCheckedAt = Date.now();
    this._inflightCheck = null;
  }

  _readStatKeySync() {
    if (!this._mirrorPath) return null;
    try {
      const st = fs.statSync(this._mirrorPath);
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      return 'ENOENT';
    }
  }

  getConfig() {
    return this._config;
  }

  /**
   * Check whether `runtime-config.json` changed and reload cleanly if so.
   *
   * @param {{ force?: boolean }} [options={}]
   * @returns {Promise<boolean>} true if configuration was reloaded
   */
  async checkAndReload({ force = false } = {}) {
    if (!this._mirrorPath) return false;
    const now = Date.now();
    if (!force && this._minCheckIntervalMs > 0 && now - this._lastCheckedAt < this._minCheckIntervalMs) {
      return false;
    }
    if (this._inflightCheck) {
      return await this._inflightCheck;
    }

    this._inflightCheck = (async () => {
      this._lastCheckedAt = Date.now();
      let nextKey = 'ENOENT';
      try {
        const st = await fs.promises.stat(this._mirrorPath);
        nextKey = `${st.ino}:${st.mtimeMs}:${st.size}`;
      } catch {
        nextKey = 'ENOENT';
      }

      if (nextKey === this._lastStatKey) {
        return false;
      }

      if (nextKey === 'ENOENT') {
        this._lastStatKey = 'ENOENT';
        const nextCfg = buildConfigWithMirrored(this._env, {});
        this._config = nextCfg;
        this._onUpdate?.(nextCfg);
        return true;
      }

      // Guard against transient/partial writes: if JSON fails to parse while the file exists,
      // preserve the last-known-good config and keep `_lastStatKey` so the next check retries.
      const strictRead = readRuntimeConfigMirror(this._config.cache.persistDir, { strict: true });
      if (!strictRead.ok) {
        return false;
      }

      this._lastStatKey = nextKey;
      const nextCfg = buildConfigWithMirrored(this._env, strictRead.data);
      this._config = nextCfg;
      this._onUpdate?.(nextCfg);
      return true;
    })().finally(() => {
      this._inflightCheck = null;
    });

    return await this._inflightCheck;
  }
}

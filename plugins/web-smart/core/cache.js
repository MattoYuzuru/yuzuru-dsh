import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG } from './config.js';

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'ref_src',
  'ref_url',
  'mc_cid',
  'mc_eid',
  'igshid',
  '_hsenc',
  '_hsmi',
]);

const DEFAULT_PRUNE_INTERVAL_MS = 30_000;
const DEFAULT_STARTUP_SWEEP_DELAY_MS = 1500;
const DEFAULT_SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_TMP_AGE_MS = 5 * 60 * 1000;
const JSON_NAMESPACES = new Set(['search', 'fetch', 'extract']);
const CACHE_SUBDIRS = new Set([...JSON_NAMESPACES, 'snapshots']);

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function sanitizeNamespace(namespace) {
  // Dots are intentionally excluded so values like ".." or "." can never
  // escape the persist directory via path.join for programmatic callers.
  const cleaned = String(namespace || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned : 'default';
}

function isTrackingParam(name) {
  const lower = name.toLowerCase();
  return lower.startsWith('utm_') || TRACKING_PARAMS.has(lower);
}

/**
 * Two-tier (in-memory LRU + non-blocking async persistent disk JSON) cache with
 * 1-hop redirect alias deduplication, TTL expiration & corrupt-JSON sweeping,
 * in-flight request coalescing, and markdown snapshot export.
 */
export class SmartWebCache {
  /**
   * @param {{
   *   enabled?: boolean,
   *   persistDir?: string | null,
   *   maxMemoryEntries?: number,
   *   maxDiskEntries?: number,
   *   pruneIntervalMs?: number,
   *   startupSweepDelayMs?: number,
   *   now?: () => number,
   * }} [options={}]
   */
  constructor(options = {}) {
    this.enabled = options.enabled !== undefined ? Boolean(options.enabled) : DEFAULT_CONFIG.cache.enabled;
    if (options.persistDir === null || options.persistDir === '') {
      this.persistDir = null;
    } else if (typeof options.persistDir === 'string') {
      this.persistDir = options.persistDir;
    } else {
      this.persistDir = DEFAULT_CONFIG.cache.persistDir;
    }
    this.maxMemoryEntries =
      typeof options.maxMemoryEntries === 'number' && options.maxMemoryEntries > 0
        ? Math.trunc(options.maxMemoryEntries)
        : DEFAULT_CONFIG.cache.maxMemoryEntries;
    this.maxDiskEntries =
      typeof options.maxDiskEntries === 'number' && options.maxDiskEntries >= 0
        ? Math.trunc(options.maxDiskEntries)
        : DEFAULT_CONFIG.cache.maxDiskEntries;
    this.snapshotTtlMs =
      typeof options.snapshotTtlMs === 'number' && Number.isFinite(options.snapshotTtlMs) && options.snapshotTtlMs >= 0
        ? Math.trunc(options.snapshotTtlMs)
        : DEFAULT_SNAPSHOT_TTL_MS;
    this._now = typeof options.now === 'function' ? options.now : () => Date.now();
    this._pruneIntervalMs =
      typeof options.pruneIntervalMs === 'number' && options.pruneIntervalMs >= 0
        ? Math.trunc(options.pruneIntervalMs)
        : DEFAULT_PRUNE_INTERVAL_MS;
    const startupSweepDelayMs =
      typeof options.startupSweepDelayMs === 'number'
        ? Math.trunc(options.startupSweepDelayMs)
        : DEFAULT_STARTUP_SWEEP_DELAY_MS;

    /** @type {Map<string, { value?: unknown, aliasOf?: string, createdAt: number, expiresAt: number }>} */
    this._memory = new Map();
    /** @type {Map<string, { controller: AbortController, waiters: number, settled: boolean, promise: Promise<unknown> | null }>} */
    this._inflight = new Map();

    /** @type {Set<Promise<unknown>>} */
    this._pendingOps = new Set();
    /** @type {Map<string, Promise<unknown>>} */
    this._pathWriteChains = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this._pruneInFlight = new Map();
    /** @type {Set<string>} */
    this._pruneDirty = new Set();
    /** @type {Map<string, number>} */
    this._lastPruneAt = new Map();
    /** @type {Map<string, number>} */
    this._writesSincePrune = new Map();

    this._clearGen = 0;
    this._closed = false;
    Object.defineProperty(this, '_startupSweepTimer', {
      value: null,
      writable: true,
      enumerable: false,
      configurable: true,
    });

    this._hits = 0;
    this._misses = 0;
    this._coalescedHits = 0;

    if (this.enabled && this.persistDir && this.maxDiskEntries > 0 && startupSweepDelayMs >= 0) {
      this._startupSweepTimer = setTimeout(() => {
        this._startupSweepTimer = null;
        if (!this._closed && this.enabled && this.persistDir) {
          void this.pruneDiskAll();
        }
      }, startupSweepDelayMs);
      this._startupSweepTimer.unref?.();
    }
  }

  /**
   * Normalize a search query into a deterministic cache key.
   *
   * @param {string} query
   * @param {string} [scope='']
   * @returns {string}
   */
  static normalizeQueryKey(query, scope = '') {
    const normalized = String(query ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/gu, ' ');
    const body = normalized.length > 128 ? `h:${sha256(normalized)}` : normalized;
    const prefix = typeof scope === 'string' && scope.trim().length > 0 ? `${scope.trim()}:` : '';
    return `${prefix}${body}`;
  }

  /**
   * Normalize a URL into a canonical cache key by lowercasing scheme/host,
   * stripping hash fragments and common tracking query parameters, and sorting
   * remaining parameters.
   *
   * @param {string} url
   * @returns {string}
   */
  static normalizeUrlKey(url) {
    const raw = String(url ?? '').trim();
    if (!raw) return '';
    try {
      const parsed = new URL(raw);
      parsed.hash = '';
      const kept = [];
      for (const [k, v] of parsed.searchParams.entries()) {
        if (!isTrackingParam(k)) {
          kept.push([k, v]);
        }
      }
      kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
      parsed.search = '';
      for (const [k, v] of kept) {
        parsed.searchParams.append(k, v);
      }
      return parsed.toString();
    } catch {
      return raw;
    }
  }

  _compositeKey(namespace, key) {
    return `${sanitizeNamespace(namespace)}\0${key}`;
  }

  _diskFilePath(namespace, key) {
    if (!this.persistDir) return null;
    const ns = sanitizeNamespace(namespace);
    return path.join(this.persistDir, ns, `${sha256(key)}.json`);
  }

  _putMemory(compositeKey, entry) {
    if (this._memory.has(compositeKey)) {
      this._memory.delete(compositeKey);
    }
    this._memory.set(compositeKey, entry);
    while (this._memory.size > this.maxMemoryEntries) {
      const oldestKey = this._memory.keys().next().value;
      if (oldestKey === undefined) break;
      this._memory.delete(oldestKey);
    }
  }

  _trackOp(promise) {
    const wrapped = promise.catch(() => {}).finally(() => {
      this._pendingOps.delete(wrapped);
    });
    this._pendingOps.add(wrapped);
    return wrapped;
  }

  _scheduleUnlinkAsync(filePath) {
    if (!filePath) return;
    this._trackOp(fs.promises.unlink(filePath).catch(() => {}));
  }

  _lookupRawSync(namespace, key, allowAlias) {
    const now = this._now();
    const ns = sanitizeNamespace(namespace);
    const cKey = this._compositeKey(ns, key);

    const memEntry = this._memory.get(cKey);
    if (memEntry !== undefined) {
      if (memEntry.expiresAt <= now) {
        this._memory.delete(cKey);
        this._scheduleUnlinkAsync(this._diskFilePath(ns, key));
        return { hit: false };
      }
      // Promote to most-recently-used position.
      this._memory.delete(cKey);
      this._memory.set(cKey, memEntry);

      if (typeof memEntry.aliasOf === 'string') {
        if (!allowAlias || memEntry.aliasOf === key) {
          this._memory.delete(cKey);
          this._scheduleUnlinkAsync(this._diskFilePath(ns, key));
          return { hit: false };
        }
        const target = this._lookupRawSync(ns, memEntry.aliasOf, false);
        if (!target.hit) {
          this._memory.delete(cKey);
          this._scheduleUnlinkAsync(this._diskFilePath(ns, key));
          return { hit: false };
        }
        return target;
      }

      return {
        hit: true,
        value: memEntry.value,
        source: 'memory',
        ageMs: Math.max(0, now - memEntry.createdAt),
      };
    }

    const filePath = this._diskFilePath(ns, key);
    if (filePath) {
      let raw = null;
      try {
        raw = fs.readFileSync(filePath, 'utf8');
      } catch {
        return { hit: false };
      }
      try {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.key === key &&
          parsed.namespace === ns &&
          typeof parsed.createdAt === 'number' &&
          typeof parsed.expiresAt === 'number'
        ) {
          if (parsed.expiresAt <= now) {
            this._scheduleUnlinkAsync(filePath);
            return { hit: false };
          }
          if (typeof parsed.aliasOf === 'string') {
            if (!allowAlias || parsed.aliasOf === key) {
              this._scheduleUnlinkAsync(filePath);
              return { hit: false };
            }
            const target = this._lookupRawSync(ns, parsed.aliasOf, false);
            if (!target.hit) {
              this._scheduleUnlinkAsync(filePath);
              return { hit: false };
            }
            this._putMemory(cKey, {
              aliasOf: parsed.aliasOf,
              createdAt: parsed.createdAt,
              expiresAt: parsed.expiresAt,
            });
            return target;
          }
          const promoted = {
            value: parsed.value,
            createdAt: parsed.createdAt,
            expiresAt: parsed.expiresAt,
          };
          this._putMemory(cKey, promoted);
          return {
            hit: true,
            value: promoted.value,
            source: 'disk',
            ageMs: Math.max(0, now - promoted.createdAt),
          };
        }
        // Invalid envelope structure -> auto-unlink corrupt cache file
        this._scheduleUnlinkAsync(filePath);
      } catch {
        // Corrupted JSON -> auto-unlink asynchronously so disk self-heals
        this._scheduleUnlinkAsync(filePath);
      }
    }

    return { hit: false };
  }

  async _lookupRawAsync(namespace, key, allowAlias) {
    const now = this._now();
    const ns = sanitizeNamespace(namespace);
    const cKey = this._compositeKey(ns, key);

    const memEntry = this._memory.get(cKey);
    if (memEntry !== undefined) {
      if (memEntry.expiresAt <= now) {
        this._memory.delete(cKey);
        this._scheduleUnlinkAsync(this._diskFilePath(ns, key));
        return { hit: false };
      }
      this._memory.delete(cKey);
      this._memory.set(cKey, memEntry);

      if (typeof memEntry.aliasOf === 'string') {
        if (!allowAlias || memEntry.aliasOf === key) {
          this._memory.delete(cKey);
          this._scheduleUnlinkAsync(this._diskFilePath(ns, key));
          return { hit: false };
        }
        const target = await this._lookupRawAsync(ns, memEntry.aliasOf, false);
        if (!target.hit) {
          this._memory.delete(cKey);
          this._scheduleUnlinkAsync(this._diskFilePath(ns, key));
          return { hit: false };
        }
        return target;
      }

      return {
        hit: true,
        value: memEntry.value,
        source: 'memory',
        ageMs: Math.max(0, now - memEntry.createdAt),
      };
    }

    const filePath = this._diskFilePath(ns, key);
    if (filePath) {
      let raw = null;
      try {
        raw = await fs.promises.readFile(filePath, 'utf8');
      } catch {
        return { hit: false };
      }
      try {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.key === key &&
          parsed.namespace === ns &&
          typeof parsed.createdAt === 'number' &&
          typeof parsed.expiresAt === 'number'
        ) {
          if (parsed.expiresAt <= now) {
            this._scheduleUnlinkAsync(filePath);
            return { hit: false };
          }
          if (typeof parsed.aliasOf === 'string') {
            if (!allowAlias || parsed.aliasOf === key) {
              this._scheduleUnlinkAsync(filePath);
              return { hit: false };
            }
            const target = await this._lookupRawAsync(ns, parsed.aliasOf, false);
            if (!target.hit) {
              this._scheduleUnlinkAsync(filePath);
              return { hit: false };
            }
            this._putMemory(cKey, {
              aliasOf: parsed.aliasOf,
              createdAt: parsed.createdAt,
              expiresAt: parsed.expiresAt,
            });
            return target;
          }
          const promoted = {
            value: parsed.value,
            createdAt: parsed.createdAt,
            expiresAt: parsed.expiresAt,
          };
          this._putMemory(cKey, promoted);
          return {
            hit: true,
            value: promoted.value,
            source: 'disk',
            ageMs: Math.max(0, now - promoted.createdAt),
          };
        }
        this._scheduleUnlinkAsync(filePath);
      } catch {
        this._scheduleUnlinkAsync(filePath);
      }
    }

    return { hit: false };
  }

  /**
   * Fast synchronous L1-memory-only lookup (never touches disk).
   * Resolves 1-hop memory aliases cleanly without double-counting stats.
   *
   * @param {string} namespace
   * @param {string} key
   * @returns {{ hit: true, value: any, source: 'memory', ageMs: number } | { hit: false }}
   */
  getMemory(namespace, key) {
    if (!this.enabled) return { hit: false };
    const res = this._lookupMemoryOnly(namespace, key, true);
    if (res.hit) this._hits += 1;
    return res;
  }

  _lookupMemoryOnly(namespace, key, allowAlias) {
    const now = this._now();
    const ns = sanitizeNamespace(namespace);
    const cKey = this._compositeKey(ns, key);
    const memEntry = this._memory.get(cKey);
    if (memEntry === undefined) return { hit: false };
    if (memEntry.expiresAt <= now) {
      this._memory.delete(cKey);
      this._scheduleUnlinkAsync(this._diskFilePath(ns, key));
      return { hit: false };
    }
    this._memory.delete(cKey);
    this._memory.set(cKey, memEntry);

    if (typeof memEntry.aliasOf === 'string') {
      if (!allowAlias || memEntry.aliasOf === key) {
        this._memory.delete(cKey);
        this._scheduleUnlinkAsync(this._diskFilePath(ns, key));
        return { hit: false };
      }
      return this._lookupMemoryOnly(ns, memEntry.aliasOf, false);
    }
    return {
      hit: true,
      value: memEntry.value,
      source: 'memory',
      ageMs: Math.max(0, now - memEntry.createdAt),
    };
  }

  /**
   * Synchronous lookup in memory LRU first, then persistent disk JSON (following 1-hop aliases).
   *
   * @param {string} namespace
   * @param {string} key
   * @returns {{ hit: true, value: any, source: 'memory' | 'disk', ageMs: number } | { hit: false }}
   */
  get(namespace, key) {
    if (!this.enabled) {
      return { hit: false };
    }
    const res = this._lookupRawSync(namespace, key, true);
    if (res.hit) this._hits += 1;
    else this._misses += 1;
    return res;
  }

  /**
   * Non-blocking async lookup in memory LRU first, then persistent disk JSON (following 1-hop aliases).
   *
   * @param {string} namespace
   * @param {string} key
   * @returns {Promise<{ hit: true, value: any, source: 'memory' | 'disk', ageMs: number } | { hit: false }>}
   */
  async getAsync(namespace, key) {
    if (!this.enabled) {
      return { hit: false };
    }
    const res = await this._lookupRawAsync(namespace, key, true);
    if (res.hit) this._hits += 1;
    else this._misses += 1;
    return res;
  }

  _queueDiskWrite(ns, targetPath, payload, extension = '.json') {
    if (!this.persistDir || this.maxDiskEntries <= 0 || this._closed) {
      return Promise.resolve(false);
    }
    const dir = path.dirname(targetPath);
    const gen = this._clearGen;
    const prev = this._pathWriteChains.get(targetPath) ?? Promise.resolve();

    const writePromise = prev
      .catch(() => {})
      .then(async () => {
        if (this._closed || gen !== this._clearGen) return false;
        const ok = await this._atomicWriteAsyncBestEffort(dir, targetPath, payload, gen);
        if (ok && !this._closed && gen === this._clearGen) {
          this._maybeTriggerPrune(ns, dir, extension);
        }
        return ok;
      });

    const tracked = this._trackOp(writePromise);
    this._pathWriteChains.set(targetPath, tracked);
    tracked.finally(() => {
      if (this._pathWriteChains.get(targetPath) === tracked) {
        this._pathWriteChains.delete(targetPath);
      }
    });
    return writePromise;
  }

  /**
   * Store a value in memory LRU synchronously and persist atomically to disk via non-blocking async I/O.
   *
   * @param {string} namespace
   * @param {string} key
   * @param {unknown} value
   * @param {number} ttlMs
   * @param {{ memoryOnly?: boolean }} [options={}]
   * @returns {boolean}
   */
  set(namespace, key, value, ttlMs, { memoryOnly = false } = {}) {
    if (!this.enabled) return false;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;

    const now = this._now();
    const ns = sanitizeNamespace(namespace);
    const entry = {
      value,
      createdAt: now,
      expiresAt: now + ttlMs,
    };

    this._putMemory(this._compositeKey(ns, key), entry);

    if (!memoryOnly && this.persistDir && this.maxDiskEntries > 0 && !this._closed) {
      const targetPath = path.join(this.persistDir, ns, `${sha256(key)}.json`);
      const payload = JSON.stringify({
        namespace: ns,
        key,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        value,
      });
      void this._queueDiskWrite(ns, targetPath, payload, '.json');
    }

    return true;
  }

  /**
   * Store a value in memory LRU and await its non-blocking async atomic disk write.
   *
   * @param {string} namespace
   * @param {string} key
   * @param {unknown} value
   * @param {number} ttlMs
   * @param {{ memoryOnly?: boolean }} [options={}]
   * @returns {Promise<boolean>}
   */
  async setAsync(namespace, key, value, ttlMs, { memoryOnly = false } = {}) {
    if (!this.enabled) return false;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;

    const now = this._now();
    const ns = sanitizeNamespace(namespace);
    const entry = {
      value,
      createdAt: now,
      expiresAt: now + ttlMs,
    };

    this._putMemory(this._compositeKey(ns, key), entry);

    if (!memoryOnly && this.persistDir && this.maxDiskEntries > 0 && !this._closed) {
      const targetPath = path.join(this.persistDir, ns, `${sha256(key)}.json`);
      const payload = JSON.stringify({
        namespace: ns,
        key,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        value,
      });
      await this._queueDiskWrite(ns, targetPath, payload, '.json');
    }

    return true;
  }

  /**
   * Store a compact 1-hop redirect alias (`aliasKey -> targetKey`) instead of duplicating
   * a large cached payload on disk.
   *
   * @param {string} namespace
   * @param {string} aliasKey
   * @param {string} targetKey
   * @param {number} ttlMs
   * @returns {boolean}
   */
  setAlias(namespace, aliasKey, targetKey, ttlMs) {
    if (!this.enabled) return false;
    if (!aliasKey || !targetKey || aliasKey === targetKey) return false;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;

    const now = this._now();
    const ns = sanitizeNamespace(namespace);
    const entry = {
      aliasOf: targetKey,
      createdAt: now,
      expiresAt: now + ttlMs,
    };

    this._putMemory(this._compositeKey(ns, aliasKey), entry);

    if (this.persistDir && this.maxDiskEntries > 0 && !this._closed) {
      const targetPath = path.join(this.persistDir, ns, `${sha256(aliasKey)}.json`);
      const payload = JSON.stringify({
        namespace: ns,
        key: aliasKey,
        aliasOf: targetKey,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      });
      void this._queueDiskWrite(ns, targetPath, payload, '.json');
    }

    return true;
  }

  /**
   * Async version of `setAlias` awaiting the non-blocking disk write.
   *
   * @param {string} namespace
   * @param {string} aliasKey
   * @param {string} targetKey
   * @param {number} ttlMs
   * @returns {Promise<boolean>}
   */
  async setAliasAsync(namespace, aliasKey, targetKey, ttlMs) {
    if (!this.enabled) return false;
    if (!aliasKey || !targetKey || aliasKey === targetKey) return false;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;

    const now = this._now();
    const ns = sanitizeNamespace(namespace);
    const entry = {
      aliasOf: targetKey,
      createdAt: now,
      expiresAt: now + ttlMs,
    };

    this._putMemory(this._compositeKey(ns, aliasKey), entry);

    if (this.persistDir && this.maxDiskEntries > 0 && !this._closed) {
      const targetPath = path.join(this.persistDir, ns, `${sha256(aliasKey)}.json`);
      const payload = JSON.stringify({
        namespace: ns,
        key: aliasKey,
        aliasOf: targetKey,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      });
      await this._queueDiskWrite(ns, targetPath, payload, '.json');
    }

    return true;
  }

  /**
   * Deduplicate concurrent in-flight async calls sharing the same `(namespace, key)`.
   * Supports per-caller `AbortSignal` isolation via a ref-counted shared `AbortController`:
   * aborting one caller rejects only that caller immediately without cancelling sibling
   * callers; the upstream call is aborted only if all active callers abort.
   *
   * @template T
   * @param {string} namespace
   * @param {string} key
   * @param {(sharedSignal: AbortSignal) => Promise<T>} fn
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ value: T, coalesced: boolean }>}
   */
  async coalesce(namespace, key, fn, signal) {
    if (signal?.aborted) {
      const err = new Error('Operation aborted');
      err.name = 'AbortError';
      err.code = 'WEB_ABORTED';
      if (signal.reason !== undefined) err.cause = signal.reason;
      throw err;
    }

    const cKey = this._compositeKey(namespace, key);
    let entry = this._inflight.get(cKey);
    const coalesced = entry !== undefined;

    if (coalesced) {
      this._coalescedHits += 1;
      entry.waiters += 1;
    } else {
      const controller = new AbortController();
      const currentEntry = {
        controller,
        waiters: 1,
        settled: false,
        promise: null,
      };
      const promise = Promise.resolve()
        .then(() => fn(controller.signal))
        .finally(() => {
          currentEntry.settled = true;
          if (this._inflight.get(cKey) === currentEntry) {
            this._inflight.delete(cKey);
          }
        });
      // Prevent unhandledRejection when all waiting callers detach via abort before rejection.
      promise.catch(() => {});
      currentEntry.promise = promise;
      this._inflight.set(cKey, currentEntry);
      entry = currentEntry;
    }

    if (!signal) {
      const value = /** @type {T} */ (await entry.promise);
      return { value, coalesced };
    }

    return await new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (entry.waiters === 0 && !entry.settled) {
          if (this._inflight.get(cKey) === entry) {
            this._inflight.delete(cKey);
          }
          entry.controller.abort(signal.reason);
        }
        const err = new Error('Operation aborted');
        err.name = 'AbortError';
        err.code = 'WEB_ABORTED';
        if (signal.reason !== undefined) err.cause = signal.reason;
        reject(err);
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      entry.promise.then(
        (value) => {
          if (done) return;
          done = true;
          cleanup();
          resolve({ value: /** @type {T} */ (value), coalesced });
        },
        (err) => {
          if (done) return;
          done = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  _buildSnapshotMarkdown(url, text, meta) {
    const headerLines = [
      '---',
      `url: ${JSON.stringify(String(url ?? ''))}`,
      `savedAt: ${JSON.stringify(new Date(this._now()).toISOString())}`,
    ];
    if (meta && typeof meta === 'object') {
      for (const [k, v] of Object.entries(meta)) {
        if (v === undefined) continue;
        const safeKey = String(k).replace(/[^a-zA-Z0-9_-]/g, '_');
        headerLines.push(`${safeKey}: ${JSON.stringify(v)}`);
      }
    }
    headerLines.push('---', '', String(text ?? ''));
    return headerLines.join('\n');
  }

  /**
   * Synchronously persist a cleaned markdown snapshot (kept for sync callers/tests).
   *
   * @param {string} url
   * @param {string} text
   * @param {Record<string, unknown>} [meta={}]
   * @returns {string | null}
   */
  saveSnapshot(url, text, meta = {}) {
    if (!this.enabled || !this.persistDir || this._closed) return null;
    const normalizedUrl = SmartWebCache.normalizeUrlKey(url) || String(url ?? '');
    const snapshotsDir = path.join(this.persistDir, 'snapshots');
    const targetPath = path.join(snapshotsDir, `${sha256(normalizedUrl)}.md`);
    const content = this._buildSnapshotMarkdown(url, text, meta);

    const ok = this._atomicWriteSyncBestEffort(snapshotsDir, targetPath, content);
    if (ok) {
      this._pruneDiskSyncBestEffort(snapshotsDir, '.md');
    }
    return ok ? path.resolve(targetPath) : null;
  }

  /**
   * Non-blocking async snapshot export used by `SmartFetchProvider`.
   *
   * @param {string} url
   * @param {string} text
   * @param {Record<string, unknown>} [meta={}]
   * @returns {Promise<string | null>}
   */
  async saveSnapshotAsync(url, text, meta = {}) {
    if (!this.enabled || !this.persistDir || this._closed) return null;
    const normalizedUrl = SmartWebCache.normalizeUrlKey(url) || String(url ?? '');
    const snapshotsDir = path.join(this.persistDir, 'snapshots');
    const targetPath = path.join(snapshotsDir, `${sha256(normalizedUrl)}.md`);
    const content = this._buildSnapshotMarkdown(url, text, meta);

    const ok = await this._queueDiskWrite('snapshots', targetPath, content, '.md');
    return ok ? path.resolve(targetPath) : null;
  }

  /**
   * Await all queued async disk writes, unlinks, and background prunes.
   */
  async flush() {
    while (this._pendingOps.size > 0) {
      await Promise.allSettled([...this._pendingOps]);
    }
  }

  /**
   * Asynchronously sweep expired JSON entries, corrupt JSON files, stale `.tmp-*` files,
   * and oldest entries beyond `maxDiskEntries` in a single cache namespace subdirectory.
   *
   * @param {string} namespace
   * @param {string} [extension]
   * @returns {Promise<{ sweptExpired: number, sweptCorrupt: number, sweptTemp: number, trimmed: number }>}
   */
  async pruneDisk(namespace, extension) {
    const empty = { sweptExpired: 0, sweptCorrupt: 0, sweptTemp: 0, trimmed: 0 };
    if (!this.persistDir || this.maxDiskEntries <= 0) return empty;
    const ns = sanitizeNamespace(namespace);
    const ext = extension ?? (ns === 'snapshots' ? '.md' : '.json');
    const existing = this._pruneInFlight.get(ns);
    if (existing) {
      this._pruneDirty.add(ns);
      return existing;
    }

    const nsDir = path.join(this.persistDir, ns);
    const run = (async () => {
      const totals = { sweptExpired: 0, sweptCorrupt: 0, sweptTemp: 0, trimmed: 0 };
      do {
        this._pruneDirty.delete(ns);
        let entries;
        try {
          entries = await fs.promises.readdir(nsDir);
        } catch {
          break;
        }

        const realNow = Date.now();
        const cacheNow = this._now();
        const validFiles = [];

        for (const name of entries) {
          const fullPath = path.join(nsDir, name);

          if (name.startsWith('.tmp-')) {
            try {
              const st = await fs.promises.stat(fullPath);
              if (realNow - st.mtimeMs > STALE_TMP_AGE_MS) {
                await fs.promises.unlink(fullPath);
                totals.sweptTemp += 1;
              }
            } catch {
              // Ignore concurrently removed temp files.
            }
            continue;
          }

          if (!name.endsWith(ext)) continue;

          let st;
          try {
            st = await fs.promises.stat(fullPath);
          } catch {
            continue;
          }

          let sortKey = st.mtimeMs;
          if (ext === '.json') {
            try {
              const raw = await fs.promises.readFile(fullPath, 'utf8');
              const parsed = JSON.parse(raw);
              if (
                !parsed ||
                typeof parsed !== 'object' ||
                typeof parsed.expiresAt !== 'number' ||
                typeof parsed.key !== 'string'
              ) {
                await fs.promises.unlink(fullPath).catch(() => {});
                totals.sweptCorrupt += 1;
                continue;
              }
              if (parsed.expiresAt <= cacheNow) {
                await fs.promises.unlink(fullPath).catch(() => {});
                totals.sweptExpired += 1;
                continue;
              }
              if (typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)) {
                sortKey = parsed.createdAt;
              }
            } catch {
              await fs.promises.unlink(fullPath).catch(() => {});
              totals.sweptCorrupt += 1;
              continue;
            }
          } else if (ext === '.md' && this.snapshotTtlMs > 0) {
            const effectiveNow = Math.max(realNow, cacheNow);
            if (effectiveNow - st.mtimeMs >= this.snapshotTtlMs) {
              await fs.promises.unlink(fullPath).catch(() => {});
              totals.sweptExpired += 1;
              continue;
            }
          }

          validFiles.push({ fullPath, sortKey, mtimeMs: st.mtimeMs });
        }

        if (validFiles.length > this.maxDiskEntries) {
          validFiles.sort((a, b) => (a.sortKey !== b.sortKey ? a.sortKey - b.sortKey : a.mtimeMs - b.mtimeMs));
          const excess = validFiles.length - this.maxDiskEntries;
          for (let i = 0; i < excess; i += 1) {
            try {
              await fs.promises.unlink(validFiles[i].fullPath);
              totals.trimmed += 1;
            } catch {
              // Ignore concurrently removed files.
            }
          }
        }
      } while (this._pruneDirty.has(ns) && !this._closed);

      return totals;
    })();

    const tracked = this._trackOp(run);
    this._pruneInFlight.set(ns, run);
    tracked.finally(() => {
      if (this._pruneInFlight.get(ns) === run) {
        this._pruneInFlight.delete(ns);
      }
    });
    return run;
  }

  /**
   * Sweep the known cache namespace subdirectories (`search`, `fetch`, `extract`, `snapshots`)
   * under `persistDir` without ever touching root state files or unrelated directories.
   */
  async pruneDiskAll() {
    if (!this.persistDir || this.maxDiskEntries <= 0) {
      return { sweptExpired: 0, sweptCorrupt: 0, sweptTemp: 0, trimmed: 0 };
    }
    let dirents;
    try {
      dirents = await fs.promises.readdir(this.persistDir, { withFileTypes: true });
    } catch {
      return { sweptExpired: 0, sweptCorrupt: 0, sweptTemp: 0, trimmed: 0 };
    }
    const totals = { sweptExpired: 0, sweptCorrupt: 0, sweptTemp: 0, trimmed: 0 };
    const tasks = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      if (!CACHE_SUBDIRS.has(dirent.name)) continue;
      const ext = dirent.name === 'snapshots' ? '.md' : '.json';
      tasks.push(this.pruneDisk(dirent.name, ext));
    }
    const results = await Promise.allSettled(tasks);
    for (const item of results) {
      if (item.status === 'fulfilled' && item.value) {
        totals.sweptExpired += item.value.sweptExpired;
        totals.sweptCorrupt += item.value.sweptCorrupt;
        totals.sweptTemp += item.value.sweptTemp;
        totals.trimmed += item.value.trimmed;
      }
    }
    return totals;
  }

  /**
   * Clear in-memory cache entries, cancel background sweep timer, abort in-flight coalesced
   * requests synchronously, and return `flush()` so both sync `cache.close()` and `await cache.close()` work.
   * Safe to invoke multiple times (idempotent).
   */
  close() {
    this._closed = true;
    if (this._startupSweepTimer !== null) {
      clearTimeout(this._startupSweepTimer);
      this._startupSweepTimer = null;
    }
    this._memory.clear();
    for (const entry of this._inflight.values()) {
      if (!entry.settled) {
        try {
          entry.controller.abort(new Error('Cache closed'));
        } catch {
          // Ignore abort listener errors during shutdown.
        }
      }
    }
    this._inflight.clear();
    return this.flush();
  }

  /**
   * Synchronously clear all memory and persisted disk entries inside namespace subdirectories
   * (preserving root state files like `gemini-quota.json` and `runtime-config.json`),
   * invalidating any in-flight async writes via `_clearGen`.
   *
   * @returns {{ clearedMemory: number, clearedDisk: number }}
   */
  clear() {
    this._clearGen += 1;
    const clearedMemory = this._memory.size;
    this._memory.clear();

    let clearedDisk = 0;
    if (this.persistDir) {
      try {
        const entries = fs.readdirSync(this.persistDir, { withFileTypes: true });
        for (const dirent of entries) {
          if (!dirent.isDirectory()) continue;
          if (!CACHE_SUBDIRS.has(dirent.name)) continue;
          const subDir = path.join(this.persistDir, dirent.name);
          try {
            const files = fs.readdirSync(subDir);
            for (const file of files) {
              if (!file.endsWith('.json') && !file.endsWith('.md') && !file.startsWith('.tmp-')) continue;
              if (this._unlinkSyncBestEffort(path.join(subDir, file))) {
                if (file.endsWith('.json') || file.endsWith('.md')) clearedDisk += 1;
              }
            }
          } catch {
            // Ignore unreadable subdirectory.
          }
        }
      } catch {
        // Directory may not exist or be inaccessible.
      }
    }

    return { clearedMemory, clearedDisk };
  }

  /**
   * Non-blocking async clear awaiting any invalidated in-flight writes before removing
   * namespace cache files on disk.
   *
   * @returns {Promise<{ clearedMemory: number, clearedDisk: number }>}
   */
  async clearAsync() {
    this._clearGen += 1;
    const clearedMemory = this._memory.size;
    this._memory.clear();
    await this.flush();

    let clearedDisk = 0;
    if (this.persistDir) {
      try {
        const entries = await fs.promises.readdir(this.persistDir, { withFileTypes: true });
        for (const dirent of entries) {
          if (!dirent.isDirectory()) continue;
          if (!CACHE_SUBDIRS.has(dirent.name)) continue;
          const subDir = path.join(this.persistDir, dirent.name);
          try {
            const files = await fs.promises.readdir(subDir);
            for (const file of files) {
              if (!file.endsWith('.json') && !file.endsWith('.md') && !file.startsWith('.tmp-')) continue;
              try {
                await fs.promises.unlink(path.join(subDir, file));
                if (file.endsWith('.json') || file.endsWith('.md')) clearedDisk += 1;
              } catch {
                // Ignore concurrently deleted file.
              }
            }
          } catch {
            // Ignore unreadable subdirectory.
          }
        }
      } catch {
        // Directory may not exist or be inaccessible.
      }
    }

    return { clearedMemory, clearedDisk };
  }

  /**
   * Return cache runtime counters and configuration summary.
   */
  stats() {
    return {
      enabled: this.enabled,
      memoryEntries: this._memory.size,
      hits: this._hits,
      misses: this._misses,
      coalescedHits: this._coalescedHits,
      pendingDiskOps: this._pendingOps.size,
      persistDir: this.persistDir,
    };
  }

  _maybeTriggerPrune(ns, _dir, extension) {
    if (this.maxDiskEntries <= 0 || this._closed) return;
    const writes = (this._writesSincePrune.get(ns) ?? 0) + 1;
    const threshold = Math.min(16, Math.max(1, Math.floor(this.maxDiskEntries / 2)));
    const now = Date.now();
    if (!this._lastPruneAt.has(ns)) {
      this._lastPruneAt.set(ns, now);
    }
    const elapsed = now - (this._lastPruneAt.get(ns) ?? now);

    if (writes >= threshold || elapsed >= this._pruneIntervalMs) {
      this._writesSincePrune.set(ns, 0);
      this._lastPruneAt.set(ns, now);
      void this.pruneDisk(ns, extension);
    } else {
      this._writesSincePrune.set(ns, writes);
    }
  }

  async _atomicWriteAsyncBestEffort(dir, targetPath, content, gen) {
    const tmpPath = path.join(
      dir,
      `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );
    try {
      if (this._closed || gen !== this._clearGen) return false;
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      if (this._closed || gen !== this._clearGen) return false;
      await fs.promises.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      if (this._closed || gen !== this._clearGen) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        return false;
      }
      await fs.promises.rename(tmpPath, targetPath);
      return true;
    } catch {
      await fs.promises.unlink(tmpPath).catch(() => {});
      return false;
    }
  }

  _atomicWriteSyncBestEffort(dir, targetPath, content) {
    const tmpPath = path.join(
      dir,
      `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, targetPath);
      return true;
    } catch {
      this._unlinkSyncBestEffort(tmpPath);
      return false;
    }
  }

  _unlinkSyncBestEffort(filePath) {
    if (!filePath) return false;
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }

  _pruneDiskSyncBestEffort(nsDir, extension = '.json') {
    if (this.maxDiskEntries <= 0) return;
    try {
      const files = fs
        .readdirSync(nsDir)
        .filter((name) => name.endsWith(extension) && !name.startsWith('.tmp-'));
      if (files.length <= this.maxDiskEntries) return;

      const withStats = [];
      for (const name of files) {
        const fullPath = path.join(nsDir, name);
        try {
          const stat = fs.statSync(fullPath);
          withStats.push({ fullPath, mtimeMs: stat.mtimeMs });
        } catch {
          // File may have been deleted concurrently.
        }
      }
      if (withStats.length <= this.maxDiskEntries) return;

      withStats.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = withStats.length - this.maxDiskEntries;
      for (let i = 0; i < excess; i += 1) {
        this._unlinkSyncBestEffort(withStats[i].fullPath);
      }
    } catch {
      // Non-fatal disk pruning failure.
    }
  }
}

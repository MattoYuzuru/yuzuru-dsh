const FREE_SEARCH_PROVIDERS = new Set([
  'gemini-grounding',
  'google-grounding',
  'cache',
  'coalesced',
]);

function round2(value) {
  return Math.round(value * 100) / 100;
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function truncateField(value, maxLen = 500) {
  if (typeof value !== 'string') return '';
  return value.length <= maxLen ? value : `${value.slice(0, maxLen)}…`;
}

/**
 * In-memory telemetry store tracking search/fetch/extract counts, latencies,
 * cache/coalescing efficiency, free-tier usage ratio, and token/character savings.
 */
export class TelemetryStore {
  /**
   * @param {{ maxEvents?: number }} [options={}]
   */
  constructor({ maxEvents = 100 } = {}) {
    this._maxEvents =
      typeof maxEvents === 'number' && Number.isFinite(maxEvents) && maxEvents >= 0
        ? Math.trunc(maxEvents)
        : 100;
    this.reset();
  }

  reset() {
    this._startedAt = new Date().toISOString();
    this._totals = {
      searches: 0,
      fetches: 0,
      extracts: 0,
      cacheHits: 0,
      coalescedHits: 0,
      errors: 0,
    };
    this._search = {
      byProvider: Object.create(null),
      latencySum: 0,
      freeCount: 0,
    };
    this._fetch = {
      byProvider: Object.create(null),
      latencySum: 0,
      errorCount: 0,
    };
    this._extract = {
      byMode: Object.create(null),
      latencySum: 0,
    };
    this._savings = {
      rawChars: 0,
      cleanedChars: 0,
      charsSaved: 0,
    };
    this._recentEvents = [];
  }

  _pushEvent(event) {
    if (this._maxEvents <= 0) return;
    this._recentEvents.push(event);
    if (this._recentEvents.length > this._maxEvents) {
      this._recentEvents.splice(0, this._recentEvents.length - this._maxEvents);
    }
  }

  /**
   * Record a search operation.
   */
  recordSearch({
    query = '',
    provider = 'unknown',
    cacheHit = false,
    coalesced = false,
    sourceCount = 0,
    contentChars = 0,
    latencyMs = 0,
    ok = true,
    errorCode = null,
    fallbackUsed = false,
  } = {}) {
    const prov = typeof provider === 'string' && provider.length > 0 ? provider : 'unknown';
    const latency = nonNegativeNumber(latencyMs);

    this._totals.searches += 1;
    if (cacheHit) this._totals.cacheHits += 1;
    if (coalesced) this._totals.coalescedHits += 1;
    if (!ok) this._totals.errors += 1;

    this._search.byProvider[prov] = (this._search.byProvider[prov] ?? 0) + 1;
    this._search.latencySum += latency;

    if (ok && (cacheHit || coalesced || FREE_SEARCH_PROVIDERS.has(prov))) {
      this._search.freeCount += 1;
    }

    this._pushEvent({
      type: 'search',
      timestamp: new Date().toISOString(),
      query: truncateField(query, 300),
      provider: prov,
      cacheHit: Boolean(cacheHit),
      coalesced: Boolean(coalesced),
      sourceCount: nonNegativeNumber(sourceCount),
      contentChars: nonNegativeNumber(contentChars),
      latencyMs: latency,
      ok: Boolean(ok),
      errorCode: errorCode ?? null,
      fallbackUsed: Boolean(fallbackUsed),
    });
  }

  /**
   * Record a URL fetch operation.
   */
  recordFetch({
    url = '',
    provider = 'unknown',
    cacheHit = false,
    coalesced = false,
    statusCode = 0,
    rawChars = 0,
    cleanedChars = 0,
    latencyMs = 0,
    ok = true,
    errorCode = null,
    fallbackUsed = false,
  } = {}) {
    const prov = typeof provider === 'string' && provider.length > 0 ? provider : 'unknown';
    const latency = nonNegativeNumber(latencyMs);
    const raw = nonNegativeNumber(rawChars);
    const cleaned = nonNegativeNumber(cleanedChars);

    this._totals.fetches += 1;
    if (cacheHit) this._totals.cacheHits += 1;
    if (coalesced) this._totals.coalescedHits += 1;
    if (!ok) {
      this._totals.errors += 1;
      this._fetch.errorCount += 1;
    }

    this._fetch.byProvider[prov] = (this._fetch.byProvider[prov] ?? 0) + 1;
    this._fetch.latencySum += latency;

    this._savings.rawChars += raw;
    this._savings.cleanedChars += cleaned;
    this._savings.charsSaved += Math.max(0, raw - cleaned);

    this._pushEvent({
      type: 'fetch',
      timestamp: new Date().toISOString(),
      url: truncateField(url, 500),
      provider: prov,
      cacheHit: Boolean(cacheHit),
      coalesced: Boolean(coalesced),
      statusCode: typeof statusCode === 'number' ? statusCode : 0,
      rawChars: raw,
      cleanedChars: cleaned,
      latencyMs: latency,
      ok: Boolean(ok),
      errorCode: errorCode ?? null,
      fallbackUsed: Boolean(fallbackUsed),
    });
  }

  /**
   * Record a focused extraction operation.
   */
  recordExtract({
    url = '',
    mode = 'unknown',
    inputChars = 0,
    outputChars = 0,
    latencyMs = 0,
    cacheHit = false,
    coalesced = false,
    ok = true,
    errorCode = null,
  } = {}) {
    const modeName = typeof mode === 'string' && mode.length > 0 ? mode : 'unknown';
    const latency = nonNegativeNumber(latencyMs);
    const input = nonNegativeNumber(inputChars);
    const output = nonNegativeNumber(outputChars);

    this._totals.extracts += 1;
    if (cacheHit) this._totals.cacheHits += 1;
    if (coalesced) this._totals.coalescedHits += 1;
    if (!ok) this._totals.errors += 1;

    this._extract.byMode[modeName] = (this._extract.byMode[modeName] ?? 0) + 1;
    this._extract.latencySum += latency;

    if (ok && input > 0 && !cacheHit && !coalesced) {
      this._savings.rawChars += input;
      this._savings.cleanedChars += output;
      this._savings.charsSaved += Math.max(0, input - output);
    }

    this._pushEvent({
      type: 'extract',
      timestamp: new Date().toISOString(),
      url: truncateField(url, 500),
      mode: modeName,
      cacheHit: Boolean(cacheHit),
      coalesced: Boolean(coalesced),
      inputChars: input,
      outputChars: output,
      latencyMs: latency,
      ok: Boolean(ok),
      errorCode: errorCode ?? null,
    });
  }

  /**
   * Return a detached snapshot of all aggregated telemetry metrics and recent events.
   */
  snapshot() {
    const searches = this._totals.searches;
    const fetches = this._totals.fetches;
    const extracts = this._totals.extracts;
    const totalOps = searches + fetches + extracts;
    const totalLatency = this._search.latencySum + this._fetch.latencySum + this._extract.latencySum;
    const charsSaved = this._savings.charsSaved;

    return {
      startedAt: this._startedAt,
      totals: { ...this._totals },
      weightedAvgLatencyMs: totalOps > 0 ? round2(totalLatency / totalOps) : 0,
      search: {
        byProvider: { ...this._search.byProvider },
        avgLatencyMs: searches > 0 ? round2(this._search.latencySum / searches) : 0,
        freeRatio: searches > 0 ? round2(this._search.freeCount / searches) : 0,
      },
      fetch: {
        byProvider: { ...this._fetch.byProvider },
        avgLatencyMs: fetches > 0 ? round2(this._fetch.latencySum / fetches) : 0,
        errorRate: fetches > 0 ? round2(this._fetch.errorCount / fetches) : 0,
      },
      extract: {
        byMode: { ...this._extract.byMode },
        avgLatencyMs: extracts > 0 ? round2(this._extract.latencySum / extracts) : 0,
      },
      savings: {
        rawChars: this._savings.rawChars,
        cleanedChars: this._savings.cleanedChars,
        charsSaved,
        estimatedTokensSaved: Math.round(charsSaved / 4),
      },
      recentEvents: this._recentEvents.map((ev) => ({ ...ev })),
    };
  }
}

function addCounts(target, source) {
  if (!source || typeof source !== 'object') return;
  for (const [key, val] of Object.entries(source)) {
    const n = typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0;
    if (n > 0) target[key] = (target[key] ?? 0) + n;
  }
}

/**
 * Merge multiple telemetry snapshots (e.g. per-PID MCP telemetry shards) into a
 * single aggregated snapshot without losing counts or recent events.
 *
 * @param {Array<Record<string, any>>} snapshots
 * @param {{ maxEvents?: number }} [options={}]
 */
export function mergeTelemetrySnapshots(snapshots, { maxEvents = 100 } = {}) {
  const valid = (Array.isArray(snapshots) ? snapshots : []).filter(
    (s) => s && typeof s === 'object' && !Array.isArray(s),
  );
  if (valid.length === 0) return null;
  if (valid.length === 1) {
    const single = valid[0];
    return {
      ...single,
      totals: { ...(single.totals ?? {}) },
      search: single.search ? { ...single.search, byProvider: { ...(single.search.byProvider ?? {}) } } : undefined,
      fetch: single.fetch ? { ...single.fetch, byProvider: { ...(single.fetch.byProvider ?? {}) } } : undefined,
      extract: single.extract ? { ...single.extract, byMode: { ...(single.extract.byMode ?? {}) } } : undefined,
      savings: single.savings ? { ...single.savings } : undefined,
      recentEvents: Array.isArray(single.recentEvents) ? single.recentEvents.map((ev) => ({ ...ev })) : [],
    };
  }

  const totals = {
    searches: 0,
    fetches: 0,
    extracts: 0,
    cacheHits: 0,
    coalescedHits: 0,
    errors: 0,
  };
  const searchByProvider = Object.create(null);
  const fetchByProvider = Object.create(null);
  const extractByMode = Object.create(null);
  let searchLatencyWeighted = 0;
  let searchFreeWeighted = 0;
  let fetchLatencyWeighted = 0;
  let fetchErrorWeighted = 0;
  let extractLatencyWeighted = 0;
  let rawChars = 0;
  let cleanedChars = 0;
  let charsSaved = 0;
  let startedAt = null;
  let updatedAt = null;
  let version = null;
  let latestPid = null;
  const pids = new Set();
  const events = [];

  for (const snap of valid) {
    const t = snap.totals ?? {};
    const sCount = nonNegativeNumber(t.searches);
    const fCount = nonNegativeNumber(t.fetches);
    const eCount = nonNegativeNumber(t.extracts);

    totals.searches += sCount;
    totals.fetches += fCount;
    totals.extracts += eCount;
    totals.cacheHits += nonNegativeNumber(t.cacheHits);
    totals.coalescedHits += nonNegativeNumber(t.coalescedHits);
    totals.errors += nonNegativeNumber(t.errors);

    addCounts(searchByProvider, snap.search?.byProvider);
    addCounts(fetchByProvider, snap.fetch?.byProvider);
    addCounts(extractByMode, snap.extract?.byMode);

    searchLatencyWeighted += nonNegativeNumber(snap.search?.avgLatencyMs) * sCount;
    searchFreeWeighted += nonNegativeNumber(snap.search?.freeRatio) * sCount;
    fetchLatencyWeighted += nonNegativeNumber(snap.fetch?.avgLatencyMs) * fCount;
    fetchErrorWeighted += nonNegativeNumber(snap.fetch?.errorRate) * fCount;
    extractLatencyWeighted += nonNegativeNumber(snap.extract?.avgLatencyMs) * eCount;

    rawChars += nonNegativeNumber(snap.savings?.rawChars);
    cleanedChars += nonNegativeNumber(snap.savings?.cleanedChars);
    charsSaved += nonNegativeNumber(snap.savings?.charsSaved);

    if (typeof snap.pid === 'number' && Number.isFinite(snap.pid)) {
      pids.add(snap.pid);
    }
    if (typeof snap.startedAt === 'string' && (!startedAt || snap.startedAt < startedAt)) {
      startedAt = snap.startedAt;
    }
    if (typeof snap.updatedAt === 'string' && (!updatedAt || snap.updatedAt >= updatedAt)) {
      updatedAt = snap.updatedAt;
      if (typeof snap.pid === 'number') latestPid = snap.pid;
      if (typeof snap.version === 'string') version = snap.version;
    } else if (!version && typeof snap.version === 'string') {
      version = snap.version;
    }

    if (Array.isArray(snap.recentEvents)) {
      for (const ev of snap.recentEvents) {
        if (ev && typeof ev === 'object') events.push({ ...ev });
      }
    }
  }

  events.sort((a, b) => {
    const ta = typeof a.timestamp === 'string' ? a.timestamp : '';
    const tb = typeof b.timestamp === 'string' ? b.timestamp : '';
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });
  const limit = typeof maxEvents === 'number' && maxEvents >= 0 ? Math.trunc(maxEvents) : 100;
  const recentEvents = limit === 0 ? [] : (events.length > limit ? events.slice(events.length - limit) : events);

  const totalOps = totals.searches + totals.fetches + totals.extracts;
  const totalLatency = searchLatencyWeighted + fetchLatencyWeighted + extractLatencyWeighted;

  return {
    ...(latestPid !== null ? { pid: latestPid } : {}),
    ...(pids.size > 0 ? { pids: [...pids] } : {}),
    ...(version ? { version } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    totals,
    weightedAvgLatencyMs: totalOps > 0 ? round2(totalLatency / totalOps) : 0,
    search: {
      byProvider: { ...searchByProvider },
      avgLatencyMs: totals.searches > 0 ? round2(searchLatencyWeighted / totals.searches) : 0,
      freeRatio: totals.searches > 0 ? round2(searchFreeWeighted / totals.searches) : 0,
    },
    fetch: {
      byProvider: { ...fetchByProvider },
      avgLatencyMs: totals.fetches > 0 ? round2(fetchLatencyWeighted / totals.fetches) : 0,
      errorRate: totals.fetches > 0 ? round2(fetchErrorWeighted / totals.fetches) : 0,
    },
    extract: {
      byMode: { ...extractByMode },
      avgLatencyMs: totals.extracts > 0 ? round2(extractLatencyWeighted / totals.extracts) : 0,
    },
    savings: {
      rawChars,
      cleanedChars,
      charsSaved,
      estimatedTokensSaved: Math.round(charsSaved / 4),
    },
    recentEvents,
  };
}

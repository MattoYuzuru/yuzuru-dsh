import { fail, plainObject } from './errors.js';

/**
 * Local text-only journal of what Whisper produced for each dictation fragment. The audit compares
 * it with what the user actually sent and how the conversation went. No audio is ever stored.
 */
export const LOG_LIMITS = Object.freeze({ retentionDays: 90, maxSegments: 1500, maxTotalChars: 3000000, maxTextChars: 20000 });

const id = (value, max = 200) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const text = value => typeof value === 'string' && value.length <= LOG_LIMITS.maxTextChars;
const cleanMeta = (value, max = 240) => {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/gu, ' ').trim().slice(0, max);
};

const countWords = value => {
  const trimmed = String(value ?? '').trim();
  return trimmed ? trimmed.split(/\s+/u).length : 0;
};

function validEntry(entry) {
  return plainObject(entry) && id(entry.dictationId, 128) && Number.isSafeInteger(entry.segment) && entry.segment >= 0 && entry.segment < 100000
    && id(entry.sessionId) && id(entry.projectId) && Number.isFinite(entry.at) && text(entry.raw) && text(entry.text)
    && Number.isFinite(entry.seconds) && entry.seconds >= 0 && Array.isArray(entry.hits) && entry.hits.length <= 200
    && entry.hits.every(hit => plainObject(hit) && id(hit.entryId, 128) && id(hit.to, 120) && id(hit.from, 120))
    && (entry.modelId === undefined || id(entry.modelId, 80))
    && (entry.inferSeconds === undefined || (Number.isFinite(entry.inferSeconds) && entry.inferSeconds >= 0))
    && (entry.loadSeconds === undefined || (Number.isFinite(entry.loadSeconds) && entry.loadSeconds >= 0))
    && (entry.words === undefined || (Number.isSafeInteger(entry.words) && entry.words >= 0))
    && (entry.polishMs === undefined || (Number.isFinite(entry.polishMs) && entry.polishMs >= 0))
    && (entry.polishMode === undefined || id(entry.polishMode, 32))
    && (entry.polishModel === undefined || id(entry.polishModel, 160))
    && (entry.polishAttempted === undefined || typeof entry.polishAttempted === 'boolean')
    && (entry.polishApplied === undefined || typeof entry.polishApplied === 'boolean')
    && (entry.polishChanged === undefined || typeof entry.polishChanged === 'boolean')
    && (entry.polishFallbackReason === undefined || id(entry.polishFallbackReason, 200))
    && (entry.polishedPreview === undefined || id(entry.polishedPreview, 240));
}

export class DictationLog {
  constructor({ load, save, now = Date.now, limits = {} } = {}) {
    if (typeof load !== 'function' || typeof save !== 'function') fail('INVALID_CONFIG', 'Dictation log requires load/save functions');
    this.load = load; this.save = save; this.now = now; this.limits = { ...LOG_LIMITS, ...limits };
    this.entries = null; this.loading = null; this.tail = Promise.resolve();
  }

  async ready() {
    if (this.entries) return;
    this.loading ??= Promise.resolve().then(() => this.load()).then(value => {
      // A damaged journal is dropped rather than blocking dictation: it is only a learning aid.
      this.entries = Array.isArray(value?.entries) ? value.entries.filter(validEntry) : [];
    }).catch(error => { this.loading = null; throw error; });
    await this.loading;
  }

  prune() {
    const earliest = this.now() - this.limits.retentionDays * 86400000;
    let entries = this.entries.filter(entry => entry.at >= earliest).slice(-this.limits.maxSegments);
    let total = entries.reduce((sum, entry) => sum + entry.raw.length + entry.text.length, 0);
    while (entries.length && total > this.limits.maxTotalChars) { total -= entries[0].raw.length + entries[0].text.length; entries = entries.slice(1); }
    this.entries = entries;
  }

  write(change) {
    const operation = this.tail.then(async () => { await this.ready(); change(); this.prune(); await this.save({ schemaVersion: 1, entries: this.entries }); });
    this.tail = operation.catch(() => {});
    return operation;
  }

  append(input) {
    const rawStr = String(input.raw ?? '').slice(0, this.limits.maxTextChars);
    const textStr = String(input.text ?? '').slice(0, this.limits.maxTextChars);
    const entry = { dictationId: input.dictationId, segment: input.segment ?? 0, sessionId: input.sessionId, projectId: input.projectId, at: this.now(),
      seconds: Number.isFinite(input.seconds) ? Math.max(0, input.seconds) : 0,
      raw: rawStr, text: textStr,
      hits: (input.hits ?? []).slice(0, 200).map(hit => ({ entryId: hit.entryId, from: String(hit.from).slice(0, 120), to: String(hit.to).slice(0, 120) })),
      ...(typeof input.modelId === 'string' && input.modelId.trim() ? { modelId: input.modelId.trim().slice(0, 80) } : {}),
      ...(Number.isFinite(input.inferSeconds) && input.inferSeconds >= 0 ? { inferSeconds: Math.round(input.inferSeconds * 1000) / 1000 } : {}),
      ...(Number.isFinite(input.loadSeconds) && input.loadSeconds > 0 ? { loadSeconds: Math.round(input.loadSeconds * 1000) / 1000 } : {}),
      words: Number.isSafeInteger(input.words) && input.words >= 0 ? input.words : countWords(textStr)
    };
    if (!validEntry(entry)) fail('INVALID_LOG_ENTRY', 'Invalid dictation log entry');
    return this.write(() => { this.entries.push(entry); });
  }

  recordPolish({
    dictationId, segment, segments, polishMs, polishMode, polishModel,
    polishAttempted, polishApplied, polishChanged, polishFallbackReason, polishedPreview
  }) {
    if (!id(dictationId, 128)) return Promise.resolve();
    const safeMode = cleanMeta(polishMode, 32);
    const safeModel = cleanMeta(polishModel, 160);
    const safeFallback = cleanMeta(polishFallbackReason, 200);
    const safePreview = cleanMeta(polishedPreview, 240);
    const ms = Number.isFinite(polishMs) && polishMs >= 0 ? Math.round(polishMs) : null;
    const stampMeta = (target, { includeMs = false, includePreview = false } = {}) => {
      const next = { ...target };
      if (includeMs && ms !== null) next.polishMs = (Number.isFinite(next.polishMs) ? next.polishMs : 0) + ms;
      if (safeMode) next.polishMode = safeMode;
      if (safeModel) next.polishModel = safeModel;
      if (typeof polishAttempted === 'boolean') next.polishAttempted = polishAttempted;
      if (typeof polishApplied === 'boolean') next.polishApplied = polishApplied;
      if (typeof polishChanged === 'boolean') next.polishChanged = polishChanged;
      if (safeFallback) next.polishFallbackReason = safeFallback;
      else if (polishApplied === true || polishFallbackReason === null) delete next.polishFallbackReason;
      if (includePreview && safePreview) next.polishedPreview = safePreview;
      if (validEntry(next)) {
        Object.assign(target, next);
        if (!('polishFallbackReason' in next)) delete target.polishFallbackReason;
      }
    };
    return this.write(() => {
      if (Number.isSafeInteger(segment) && segment >= 0) {
        for (let i = this.entries.length - 1; i >= 0; i--) {
          if (this.entries[i].dictationId === dictationId && this.entries[i].segment === segment) {
            stampMeta(this.entries[i], { includeMs: true, includePreview: true });
            return;
          }
        }
      }
      if (Array.isArray(segments) && segments.length > 0) {
        const wanted = new Set(segments.filter(s => Number.isSafeInteger(s) && s >= 0));
        const matched = this.entries.filter(entry => entry.dictationId === dictationId && wanted.has(entry.segment));
        if (matched.length > 0) {
          matched.sort((a, b) => a.segment - b.segment);
          matched.forEach((target, idx) => stampMeta(target, { includeMs: idx === 0, includePreview: idx === 0 }));
          return;
        }
      }
      for (let i = this.entries.length - 1; i >= 0; i--) {
        if (this.entries[i].dictationId === dictationId) {
          stampMeta(this.entries[i], { includeMs: true, includePreview: true });
          break;
        }
      }
    });
  }

  clear() { return this.write(() => { this.entries = []; }); }

  async list({ since = 0, sessionIds } = {}) {
    await this.ready(); await this.tail;
    const wanted = sessionIds ? new Set(sessionIds) : null;
    return this.entries.filter(entry => entry.at > since && (!wanted || wanted.has(entry.sessionId))).map(entry => structuredClone(entry));
  }

  /** Whole dictations (fragments joined in order), newest last. */
  async dictations(options) {
    const groups = new Map();
    for (const entry of await this.list(options)) {
      const group = groups.get(entry.dictationId) ?? {
        dictationId: entry.dictationId, sessionId: entry.sessionId, projectId: entry.projectId,
        at: entry.at, seconds: 0, inferSeconds: 0, hasInfer: false, loadSeconds: 0, hasLoad: false, words: 0,
        modelId: entry.modelId ?? null, polishMs: null, polishMode: null, polishModel: null,
        polishAttempted: false, polishApplied: false, polishChanged: false, polishFallbackReason: null, parts: []
      };
      group.parts.push(entry);
      group.seconds += entry.seconds;
      group.at = Math.min(group.at, entry.at);
      group.words += Number.isSafeInteger(entry.words) ? entry.words : countWords(entry.text);
      if (Number.isFinite(entry.inferSeconds)) { group.inferSeconds += entry.inferSeconds; group.hasInfer = true; }
      if (Number.isFinite(entry.loadSeconds)) { group.loadSeconds += entry.loadSeconds; group.hasLoad = true; }
      if (entry.modelId) group.modelId = entry.modelId;
      if (Number.isFinite(entry.polishMs)) group.polishMs = (group.polishMs ?? 0) + entry.polishMs;
      if (entry.polishMode) group.polishMode = entry.polishMode;
      if (entry.polishModel) group.polishModel = entry.polishModel;
      if (entry.polishAttempted || Number.isFinite(entry.polishMs)) group.polishAttempted = true;
      if (entry.polishApplied) group.polishApplied = true;
      if (entry.polishChanged) group.polishChanged = true;
      if (entry.polishFallbackReason) group.polishFallbackReason = entry.polishFallbackReason;
      groups.set(entry.dictationId, group);
    }
    return [...groups.values()].sort((a, b) => a.at - b.at).map(({ parts, hasInfer, hasLoad, ...group }) => {
      parts.sort((a, b) => a.segment - b.segment);
      const join = key => parts.map(part => part[key].trim()).filter(Boolean).join(' ');
      return {
        ...group,
        inferSeconds: hasInfer ? Math.round(group.inferSeconds * 1000) / 1000 : null,
        loadSeconds: hasLoad ? Math.round(group.loadSeconds * 1000) / 1000 : null,
        segmentCount: parts.length,
        raw: join('raw'),
        text: join('text'),
        hits: parts.flatMap(part => part.hits)
      };
    });
  }

  async summary(since = 0) {
    const items = await this.dictations({ since });
    const fixes = new Map();
    for (const item of items) for (const hit of item.hits) fixes.set(hit.to, (fixes.get(hit.to) ?? 0) + 1);
    return { dictations: items.length, seconds: Math.round(items.reduce((sum, item) => sum + item.seconds, 0)),
      fixes: [...fixes.values()].reduce((sum, value) => sum + value, 0), fixedDictations: items.filter(item => item.hits.length).length,
      topFixes: [...fixes].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([term, count]) => ({ term, count })) };
  }

  async hitCounts(since = 0) {
    const counts = new Map();
    for (const entry of await this.list({ since })) {
      for (const hit of entry.hits) counts.set(hit.to, (counts.get(hit.to) ?? 0) + 1);
    }
    return counts;
  }

  /** Single-pass status snapshot avoiding redundant list() clones in Settings status(). */
  async statusBundle({ since = 0, days = 90 } = {}) {
    await this.ready(); await this.tail;
    const segments = this.entries.length;
    const allItems = await this.dictations({ since: 0 });
    const sinceFixes = new Map();
    let sinceDictations = 0, sinceSeconds = 0, sinceFixedDictations = 0;
    for (const item of allItems) {
      if (item.at > since) {
        sinceDictations++;
        sinceSeconds += item.seconds;
        if (item.hits.length) sinceFixedDictations++;
        for (const hit of item.hits) sinceFixes.set(hit.to, (sinceFixes.get(hit.to) ?? 0) + 1);
      }
    }
    const sinceLastAudit = {
      dictations: sinceDictations,
      seconds: Math.round(sinceSeconds),
      fixes: [...sinceFixes.values()].reduce((sum, value) => sum + value, 0),
      fixedDictations: sinceFixedDictations,
      topFixes: [...sinceFixes].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([term, count]) => ({ term, count }))
    };
    const analytics = this._computeAnalytics(allItems, days);
    return { segments, sinceLastAudit, analytics };
  }

  async analytics({ days = 30 } = {}) {
    const allItems = await this.dictations({ since: 0 });
    return this._computeAnalytics(allItems, days);
  }

  _computeAnalytics(allItems, days = 30) {
    const cutoff = days > 0 ? this.now() - days * 86400000 : 0;
    const byDayMap = new Map();
    const byModelMap = new Map();
    const fixMap = new Map();

    let totalSeconds = 0, totalWords = 0, totalFixes = 0, totalSegments = 0;
    let rtfxAudio = 0, rtfxInfer = 0, polishTotalMs = 0, polishCount = 0, polishAppliedCount = 0;

    for (const item of allItems) {
      totalSeconds += item.seconds;
      totalWords += item.words;
      totalFixes += item.hits.length;
      totalSegments += item.segmentCount;
      if (item.inferSeconds && item.inferSeconds > 0 && item.seconds > 0) {
        rtfxAudio += item.seconds;
        rtfxInfer += item.inferSeconds;
      }
      if (Number.isFinite(item.polishMs) && item.polishMs > 0) {
        polishTotalMs += item.polishMs;
        polishCount++;
        if (item.polishApplied) polishAppliedCount++;
      }
      for (const hit of item.hits) fixMap.set(hit.to, (fixMap.get(hit.to) ?? 0) + 1);

      const mKey = item.modelId || 'whisper-turbo';
      const mRow = byModelMap.get(mKey) ?? { modelId: mKey, dictations: 0, seconds: 0, words: 0, rtfxAudio: 0, rtfxInfer: 0 };
      mRow.dictations++;
      mRow.seconds += item.seconds;
      mRow.words += item.words;
      if (item.inferSeconds && item.inferSeconds > 0 && item.seconds > 0) {
        mRow.rtfxAudio += item.seconds;
        mRow.rtfxInfer += item.inferSeconds;
      }
      byModelMap.set(mKey, mRow);

      if (item.at >= cutoff) {
        const day = new Date(item.at).toISOString().slice(0, 10);
        const dRow = byDayMap.get(day) ?? { date: day, dictations: 0, seconds: 0, words: 0, fixes: 0, models: {} };
        dRow.dictations++;
        dRow.seconds += item.seconds;
        dRow.words += item.words;
        dRow.fixes += item.hits.length;
        dRow.models[mKey] = (dRow.models[mKey] ?? 0) + Math.round(item.seconds);
        byDayMap.set(day, dRow);
      }
    }

    const byDay = [...byDayMap.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(d => ({ ...d, seconds: Math.round(d.seconds) }));

    const byModel = [...byModelMap.values()]
      .sort((a, b) => b.seconds - a.seconds)
      .map(m => ({
        modelId: m.modelId,
        dictations: m.dictations,
        seconds: Math.round(m.seconds),
        words: m.words,
        avgRtfx: m.rtfxInfer > 0 ? Math.round((m.rtfxAudio / m.rtfxInfer) * 10) / 10 : null
      }));

    const topFixes = [...fixMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([term, count]) => ({ term, count }));

    const recent = allItems.slice(-20).reverse().map(item => ({
      dictationId: item.dictationId,
      at: item.at,
      seconds: Math.round(item.seconds * 10) / 10,
      words: item.words,
      modelId: item.modelId || 'whisper-turbo',
      sttMs: item.inferSeconds !== null ? Math.round(item.inferSeconds * 1000) : null,
      loadMs: item.loadSeconds !== null ? Math.round(item.loadSeconds * 1000) : null,
      polishMs: item.polishMs,
      polishMode: item.polishMode,
      polishModel: item.polishModel,
      polishAttempted: item.polishAttempted,
      polishApplied: item.polishApplied,
      polishChanged: item.polishChanged,
      polishFallbackReason: item.polishFallbackReason,
      fixes: item.hits.length
    }));

    return {
      totals: {
        dictations: allItems.length,
        segments: totalSegments,
        seconds: Math.round(totalSeconds),
        words: totalWords,
        fixes: totalFixes,
        fixedDictations: allItems.filter(i => i.hits.length).length,
        avgRtfx: rtfxInfer > 0 ? Math.round((rtfxAudio / rtfxInfer) * 10) / 10 : null,
        avgPolishMs: polishCount > 0 ? Math.round(polishTotalMs / polishCount) : null,
        polishCount,
        polishAppliedCount
      },
      byDay,
      byModel,
      topFixes,
      recent
    };
  }

  async size() { await this.ready(); await this.tail; return this.entries.length; }
}

import { randomUUID } from 'node:crypto';
import { CoreError, clone, fail, plainObject } from './errors.js';
import { VOCABULARY_LIMITS, REVIEW_STATUSES, validateScope, validateCandidate, compactSourceRefs, scopeKey, fingerprint, initialVocabularyState, termKey } from './vocabulary-model.js';
import { normalizeWithEntries } from './normalization.js';

const ACTIONS = ['stage', 'review', 'promote', 'undo', 'apply', 'move', 'update', 'remove'];

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i]);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function validateId(id) {
  if (typeof id !== 'string' || !/^[\w:-]{1,128}$/u.test(id)) fail('INVALID_ID', 'Invalid identifier');
  return id;
}

function validateEntry(entry, limits) {
  if (!plainObject(entry) || !REVIEW_STATUSES.includes(entry.status)
    || typeof entry.createdAt !== 'string' || entry.createdAt.length > 64
    || typeof entry.updatedAt !== 'string' || entry.updatedAt.length > 64) fail('INVALID_STATE', 'Invalid vocabulary entry');
  return { id: validateId(entry.id), scope: validateScope(entry.scope), ...validateCandidate(entry, limits),
    status: entry.status, createdAt: entry.createdAt, updatedAt: entry.updatedAt };
}

const CONTEXT_KEY = /^(?:global|project:[\p{L}\p{N}_:./@-]{1,256})$/u;
export function validateContextText(text, limits = VOCABULARY_LIMITS) {
  if (typeof text !== 'string') fail('INVALID_CONTEXT', 'Context must be text');
  const value = text.replace(/\s+/gu, ' ').trim();
  if (value.length > limits.maxContextChars || /[\x00-\x1f\x7f]/.test(value)) fail('INVALID_CONTEXT', 'Context is too long or contains control characters');
  return value.normalize('NFC');
}
function validateContexts(contexts, limits) {
  if (contexts === undefined) return {};
  if (!plainObject(contexts) || Object.keys(contexts).length > 64) fail('INVALID_STATE', 'Invalid contexts');
  const result = {};
  for (const [key, value] of Object.entries(contexts)) {
    if (!CONTEXT_KEY.test(key) || !plainObject(value) || typeof value.updatedAt !== 'string' || value.updatedAt.length > 64) fail('INVALID_STATE', 'Invalid context');
    const text = validateContextText(value.text, limits);
    if (text) result[key] = { text, updatedAt: value.updatedAt };
  }
  return result;
}
const contextText = (state, key) => state.contexts[key]?.text ?? null;

const HASH_RE = /^[a-f0-9]{64}$/;

function dedupeScopes(list) {
  const seen = new Set();
  const out = [];
  for (const scope of list) {
    if (!scope) continue;
    const valid = validateScope(scope);
    const key = scopeKey(valid);
    if (!seen.has(key)) { seen.add(key); out.push(valid); }
  }
  return out;
}

function compactChange(change) {
  const before = change.before ?? null;
  const after = change.after ?? null;
  const afterHash = change.afterHash !== undefined ? change.afterHash : (after ? fingerprint(after) : null);
  const scopes = dedupeScopes(change.scopes ?? [before?.scope, after?.scope].filter(Boolean));
  return { id: change.id, before: before ? clone(before) : null, after: null, afterHash, scopes };
}

function pruneJournal(journal, limits) {
  let list = journal.slice(-limits.maxJournal).map(record => ({
    ...record,
    changes: record.changes.map(compactChange)
  }));
  const maxBytes = limits.maxJournalBytes ?? VOCABULARY_LIMITS.maxJournalBytes;
  const byteSize = items => Buffer.byteLength(JSON.stringify(items), 'utf8');
  if (byteSize(list) <= maxBytes) return list;
  // Prune already-undone records first (oldest first).
  while (list.length > 1 && byteSize(list) > maxBytes) {
    const undoneIdx = list.findIndex(item => item.undoneBy !== undefined);
    if (undoneIdx === -1) break;
    list.splice(undoneIdx, 1);
  }
  // Then prune oldest active records while ALWAYS preserving the newest active record for immediate Undo.
  while (list.length > 1 && byteSize(list) > maxBytes) {
    list.shift();
  }
  return list;
}

function validateState(state, limits) {
  if (!plainObject(state) || state.schemaVersion !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0
    || !Array.isArray(state.entries) || state.entries.length > limits.maxEntries
    || !Array.isArray(state.journal) || state.journal.length > limits.maxJournal
    || !Array.isArray(state.requests) || state.requests.length > limits.maxRequests) fail('INVALID_STATE', 'Invalid vocabulary state');
  const entries = state.entries.map(entry => validateEntry(entry, limits));
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) fail('INVALID_STATE', 'Duplicate vocabulary entry ids');
  const journal = state.journal.map(record => {
    if (!plainObject(record) || !Number.isSafeInteger(record.revision) || record.revision < 1 || record.revision > state.revision
      || !ACTIONS.includes(record.action) || !Array.isArray(record.changes)
      || record.changes.length > limits.maxEntries || typeof record.at !== 'string' || record.at.length > 64
      || (record.undoneBy !== undefined && (!Number.isSafeInteger(record.undoneBy) || record.undoneBy > state.revision))
      || (record.contextChanges !== undefined && (!Array.isArray(record.contextChanges) || record.contextChanges.length > 64))) fail('INVALID_STATE', 'Invalid journal');
    const contextChanges = (record.contextChanges ?? []).map(change => {
      if (!plainObject(change) || !CONTEXT_KEY.test(change.key) || ![change.before, change.after].every(value => value === null || typeof value === 'string')) fail('INVALID_STATE', 'Invalid journal context change');
      return { key: change.key, before: change.before === null ? null : validateContextText(change.before, limits), after: change.after === null ? null : validateContextText(change.after, limits) };
    });
    return { id: validateId(record.id), revision: record.revision, action: record.action, at: record.at,
      ...(record.undoneBy === undefined ? {} : { undoneBy: record.undoneBy }), changes: record.changes.map(change => {
        if (!plainObject(change) || !('before' in change) || !('after' in change)) fail('INVALID_STATE', 'Invalid journal change');
        const before = change.before === null ? null : validateEntry(change.before, limits);
        const after = change.after === null ? null : validateEntry(change.after, limits);
        const id = validateId(change.id);
        const hasCompactHash = 'afterHash' in change;
        const afterHash = hasCompactHash ? change.afterHash : undefined;
        if (hasCompactHash && afterHash !== null && (typeof afterHash !== 'string' || !HASH_RE.test(afterHash))) {
          fail('INVALID_STATE', 'Invalid journal change hash');
        }
        if ((!before && !after && !afterHash) || (before && before.id !== id) || (after && after.id !== id)) fail('INVALID_STATE', 'Invalid journal change id');
        const scopes = Array.isArray(change.scopes)
          ? dedupeScopes(change.scopes)
          : dedupeScopes([before?.scope, after?.scope].filter(Boolean));
        if (!scopes.length) fail('INVALID_STATE', 'Invalid journal change scope');
        return hasCompactHash
          ? { id, before, after, afterHash, scopes }
          : { id, before, after, scopes };
      }), ...(contextChanges.length ? { contextChanges } : {}) };
  });
  const requests = state.requests.map(request => {
    if (!plainObject(request) || typeof request.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(request.fingerprint)
      || !Number.isSafeInteger(request.revision) || request.revision < 1 || request.revision > state.revision) fail('INVALID_STATE', 'Invalid idempotency record');
    return { requestId: validateId(request.requestId), fingerprint: request.fingerprint, revision: request.revision, journalId: validateId(request.journalId) };
  });
  return { schemaVersion: 1, revision: state.revision, entries, journal, requests, contexts: validateContexts(state.contexts, limits) };
}

/** A single-process transactional store. Adapter save must atomically replace the whole state. */
export class VocabularyStore {
  constructor({ load, save, now = () => new Date().toISOString(), limits = {} } = {}) {
    if (typeof load !== 'function' || typeof save !== 'function' || typeof now !== 'function') fail('INVALID_CONFIG', 'Vocabulary requires load/save functions');
    this.load = load;
    this.save = save;
    this.now = now;
    this.limits = { ...VOCABULARY_LIMITS };
    for (const [key, value] of Object.entries(limits)) {
      if (!Object.hasOwn(VOCABULARY_LIMITS, key) || !Number.isSafeInteger(value) || value < 1 || value > VOCABULARY_LIMITS[key]) fail('INVALID_CONFIG', 'Vocabulary limits can only lower hard caps');
      this.limits[key] = value;
    }
    this.state = null;
    this._cachedSnapshot = null;
    this.loading = null;
    this.tail = Promise.resolve();
  }

  async ready() {
    if (this.state) return;
    if (!this.loading) this.loading = Promise.resolve().then(() => this.load()).then(value => {
      this.state = value == null ? initialVocabularyState() : validateState(value, this.limits);
      this._cachedSnapshot = null;
    }).catch(error => { this.loading = null; throw error; });
    await this.loading;
  }

  async snapshot() {
    await this.ready();
    await this.tail;
    if (!this._cachedSnapshot || this._cachedSnapshot.revision !== this.state.revision) {
      this._cachedSnapshot = deepFreeze(clone(this.state));
    }
    return this._cachedSnapshot;
  }

  mutate(action, options, apply) {
    const operation = async () => {
      await this.ready();
      if (!plainObject(options)) fail('INVALID_REQUEST', 'Mutation options required');
      const requestId = validateId(options.requestId);
      const { expectedRevision, requestId: ignored, ...payload } = options;
      const hash = fingerprint({ action, ...payload });
      const previous = this.state.requests.find(request => request.requestId === requestId);
      if (previous) {
        if (previous.fingerprint !== hash) fail('IDEMPOTENCY_CONFLICT', 'requestId was already used for different content');
        return { state: clone(this.state), journalId: previous.journalId, replayed: true };
      }
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== this.state.revision) {
        throw new CoreError('STALE_REVISION', `Expected vocabulary revision ${this.state.revision}`);
      }
      const next = clone(this.state);
      const oldEntries = new Map(next.entries.map(entry => [entry.id, clone(entry)]));
      const oldContexts = clone(next.contexts);
      const at = this.now();
      if (typeof at !== 'string' || at.length > 64) fail('INVALID_CONFIG', 'now() must return an ISO timestamp string');
      const summary = apply(next, at) ?? undefined;
      if (next.entries.length > this.limits.maxEntries) fail('VOCABULARY_LIMIT', 'Vocabulary entry limit exceeded');
      next.revision++;
      const newEntries = new Map(next.entries.map(entry => [entry.id, entry]));
      const changes = [...new Set([...oldEntries.keys(), ...newEntries.keys()])].flatMap(id => {
        const before = oldEntries.get(id) ?? null;
        const after = newEntries.get(id) ?? null;
        return fingerprint(before) === fingerprint(after)
          ? []
          : [compactChange({ id, before, after })];
      });
      const contextChanges = [...new Set([...Object.keys(oldContexts), ...Object.keys(next.contexts)])].flatMap(key => {
        const before = oldContexts[key]?.text ?? null, after = next.contexts[key]?.text ?? null;
        return before === after ? [] : [{ key, before, after }];
      });
      const journalId = randomUUID();
      next.journal.push({ id: journalId, action, revision: next.revision, at, changes, ...(contextChanges.length ? { contextChanges } : {}) });
      next.journal = pruneJournal(next.journal, this.limits);
      next.requests.push({ requestId, fingerprint: hash, revision: next.revision, journalId });
      next.requests = next.requests.slice(-this.limits.maxRequests);
      // Never expose a partially committed mutation, and never hand an adapter our live state.
      await this.save(clone(next));
      this.state = next;
      this._cachedSnapshot = null;
      return { state: clone(next), journalId, replayed: false, ...(summary ? { summary } : {}) };
    };
    const result = this.tail.then(operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  stage(options) {
    return this.mutate('stage', options, (state, at) => {
      const scope = validateScope(options.scope);
      if (!Array.isArray(options.candidates) || !options.candidates.length || options.candidates.length > 250) fail('INVALID_CANDIDATE', 'Stage between 1 and 250 candidates');
      for (const candidate of options.candidates) {
        state.entries.push({ id: randomUUID(), scope, ...validateCandidate(candidate, this.limits), status: 'pending', createdAt: at, updatedAt: at });
      }
    });
  }

  /**
   * Merge-aware write used by the user, the agent tool and audits. An item whose canonical already
   * exists (case-insensitively) in the same scope, or globally, extends that entry instead of
   * duplicating it. Disabled (rejected) terms are never revived unless the user adds them by hand.
   */
  apply(options) {
    return this.mutate('apply', options, (state, at) => {
      const items = options.items ?? [];
      if (!Array.isArray(items) || items.length > 1000) fail('INVALID_CANDIDATE', 'Apply at most 1000 items');
      if (options.contexts !== undefined && (!plainObject(options.contexts) || Object.keys(options.contexts).length > 64)) fail('INVALID_CONTEXT', 'Invalid contexts');
      const summary = { added: [], merged: [], skipped: 0 };
      for (const item of items) {
        if (!plainObject(item) || !['pending', 'confirmed'].includes(item.status ?? 'pending')) fail('INVALID_CANDIDATE', 'Invalid item');
        const scope = validateScope(item.scope);
        const { scope: ignoredScope, status: ignoredStatus, ...rest } = item;
        const candidate = validateCandidate(rest, this.limits);
        const status = item.status ?? 'pending';
        const key = termKey(candidate.canonical);
        const target = state.entries.find(entry => termKey(entry.canonical) === key && scopeKey(entry.scope) === scopeKey(scope))
          ?? (scope.global ? undefined : state.entries.find(entry => entry.scope.global && termKey(entry.canonical) === key));
        if (!target) {
          const entry = { id: randomUUID(), scope, ...candidate, status, createdAt: at, updatedAt: at };
          state.entries.push(entry); summary.added.push(entry.id); continue;
        }
        if (target.status === 'rejected' && options.revive !== true) { summary.skipped++; continue; }
        const aliases = [...target.aliases];
        for (const alias of candidate.aliases) if (aliases.length < this.limits.maxAliases && !aliases.some(other => termKey(other) === termKey(alias))) aliases.push(alias);
        const nextStatus = target.status === 'confirmed' || status === 'confirmed' ? 'confirmed' : target.status === 'rejected' ? status : target.status;
        const merged = validateCandidate({ canonical: target.canonical, aliases, kind: target.kind,
          evidenceStrength: candidate.evidenceStrength === 'user_edit' ? 'user_edit' : target.evidenceStrength,
          sourceRefs: compactSourceRefs([...target.sourceRefs, ...candidate.sourceRefs], this.limits.maxSources) }, this.limits);
        if (fingerprint({ ...merged, status: nextStatus }) === fingerprint({ ...validateCandidate(target, this.limits), status: target.status })) { summary.skipped++; continue; }
        Object.assign(target, merged, { status: nextStatus, updatedAt: at }); summary.merged.push(target.id);
      }
      for (const [key, text] of Object.entries(options.contexts ?? {})) {
        if (!CONTEXT_KEY.test(key)) fail('INVALID_CONTEXT', 'Invalid context scope');
        const value = text === null ? '' : validateContextText(text, this.limits);
        if (value) state.contexts[key] = { text: value, updatedAt: at }; else delete state.contexts[key];
      }
      return summary;
    });
  }

  /** Move entries between a project and the shared dictionary, merging into an existing term there. */
  move(options) {
    return this.mutate('move', options, (state, at) => {
      const scope = validateScope(options.scope);
      for (const entry of this.select(state, options.ids)) {
        if (scopeKey(entry.scope) === scopeKey(scope)) continue;
        const target = state.entries.find(other => other !== entry && scopeKey(other.scope) === scopeKey(scope) && termKey(other.canonical) === termKey(entry.canonical));
        if (!target) { entry.scope = scope; entry.updatedAt = at; continue; }
        const aliases = [...target.aliases];
        for (const alias of entry.aliases) if (aliases.length < this.limits.maxAliases && !aliases.some(other => termKey(other) === termKey(alias))) aliases.push(alias);
        Object.assign(target, validateCandidate({ ...target, aliases, sourceRefs: compactSourceRefs([...target.sourceRefs, ...entry.sourceRefs], this.limits.maxSources) }, this.limits),
          { status: target.status === 'confirmed' || entry.status === 'confirmed' ? 'confirmed' : target.status, updatedAt: at });
        state.entries = state.entries.filter(other => other !== entry);
      }
    });
  }

  /** Update canonical spelling and/or aliases of an existing dictionary entry. */
  update(options) {
    return this.mutate('update', options, (state, at) => {
      const [entry] = this.select(state, [options.id]);
      const canonical = options.canonical !== undefined ? options.canonical : entry.canonical;
      const aliases = options.aliases !== undefined ? options.aliases : entry.aliases;
      const kind = aliases.length ? (entry.kind === 'term' ? 'correction' : entry.kind) : (entry.kind === 'correction' ? 'term' : entry.kind);
      const next = validateCandidate({
        canonical,
        aliases,
        kind,
        evidenceStrength: 'user_edit',
        sourceRefs: compactSourceRefs([...entry.sourceRefs, 'manual:edit'], this.limits.maxSources)
      }, this.limits);
      Object.assign(entry, next, { updatedAt: at });
    });
  }

  /** Remove entries by id (transactional, recorded in journal for undo). */
  removeIds(options) {
    return this.mutate('remove', options, state => {
      const selected = new Set(this.select(state, options.ids).map(entry => entry.id));
      state.entries = state.entries.filter(entry => !selected.has(entry.id));
    });
  }

  select(state, ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > this.limits.maxEntries || new Set(ids).size !== ids.length) fail('INVALID_ID', 'Select unique entry ids');
    return ids.map(id => {
      validateId(id);
      const entry = state.entries.find(item => item.id === id);
      if (!entry) fail('NOT_FOUND', 'Vocabulary entry not found');
      return entry;
    });
  }

  review(options) {
    return this.mutate('review', options, (state, at) => {
      if (!REVIEW_STATUSES.includes(options.status)) fail('INVALID_STATUS', 'Invalid review status');
      for (const entry of this.select(state, options.ids)) { entry.status = options.status; entry.updatedAt = at; }
    });
  }

  promote(options) {
    return this.mutate('promote', options, (state, at) => {
      const selected = this.select(state, options.ids);
      for (const entry of selected) {
        if (entry.scope.global || entry.status !== 'confirmed') fail('INVALID_PROMOTION', 'Only confirmed project entries can be explicitly promoted');
        if (state.entries.some(other => other.scope.global && other.canonical === entry.canonical)) fail('DUPLICATE_GLOBAL', 'A global entry with this canonical term already exists');
        state.entries.push({ ...clone(entry), id: randomUUID(), scope: { global: true }, createdAt: at, updatedAt: at });
      }
    });
  }

  undo(options) {
    return this.mutate('undo', options, (state, at) => {
      const record = state.journal.find(item => item.id === options.journalId);
      if (!record || record.undoneBy !== undefined) fail('UNDO_UNAVAILABLE', 'Journal entry is unavailable or already undone');
      for (const change of record.changes) {
        const current = state.entries.find(entry => entry.id === change.id) ?? null;
        const expectedHash = change.afterHash !== undefined ? change.afterHash : (change.after ? fingerprint(change.after) : null);
        const actualHash = current ? fingerprint(current) : null;
        if (actualHash !== expectedHash) fail('UNDO_CONFLICT', 'A newer edit changed an affected entry');
      }
      for (const change of record.contextChanges ?? []) if (contextText(state, change.key) !== change.after) fail('UNDO_CONFLICT', 'A newer edit changed the recognition context');
      for (const change of record.changes) {
        state.entries = state.entries.filter(entry => entry.id !== change.id);
        if (change.before) state.entries.push(clone(change.before));
      }
      for (const change of record.contextChanges ?? []) {
        if (change.before === null) delete state.contexts[change.key]; else state.contexts[change.key] = { text: change.before, updatedAt: at };
      }
      record.undoneBy = state.revision + 1;
    });
  }

  /** Compacts legacy bloated journal entries and duplicate sourceRefs on disk without bumping revision. */
  compact() {
    const operation = async () => {
      await this.ready();
      const beforeBytes = Buffer.byteLength(JSON.stringify(this.state), 'utf8');
      const next = clone(this.state);
      next.entries = next.entries.map(entry => ({
        ...entry,
        sourceRefs: compactSourceRefs(entry.sourceRefs, this.limits.maxSources)
      }));
      next.journal = pruneJournal(next.journal, this.limits);
      const afterBytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
      if (afterBytes < beforeBytes) {
        await this.save(clone(next));
        this.state = next;
        this._cachedSnapshot = null;
      }
      return { beforeBytes, afterBytes, savedBytes: Math.max(0, beforeBytes - afterBytes), revision: this.state.revision };
    };
    const result = this.tail.then(operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async normalize(text, options = {}) {
    const state = await this.snapshot();
    return normalizeWithEntries(text, state.entries, options);
  }

  async hints({ projectId, maxTerms = 32, maxChars = 1024 } = {}) {
    if (!Number.isSafeInteger(maxTerms) || maxTerms < 0 || maxTerms > 64 || !Number.isSafeInteger(maxChars) || maxChars < 0 || maxChars > 2048) fail('INVALID_HINTS', 'Invalid hint limits');
    const { entries } = await this.snapshot();
    const selected = entries.filter(entry => entry.status === 'confirmed' && (entry.scope.global || (projectId && entry.scope.projectId === projectId)))
      .sort((a, b) => Number(Boolean(a.scope.global)) - Number(Boolean(b.scope.global)) || a.canonical.localeCompare(b.canonical));
    const result = [];
    for (const entry of selected) {
      const term = entry.canonical;
      if (!result.includes(term) && result.length < maxTerms && [...result, term].join(', ').length <= maxChars) result.push(term);
    }
    return result;
  }
}

export { scopeKey };

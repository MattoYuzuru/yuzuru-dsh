/**
 * Tamper-Evident SHA-256 Hash-Chained Audit Ledger (`AuditLedger`).
 *
 * Every event:
 *  - Has its `redactedSummary` scrubbed through `RedactionEngine` before hashing & storage.
 *  - Chains `prevHash` to the previous event's `hash` (genesis = 64 zeros).
 *  - Computes `hash = sha256Hex(canonicalJson(eventWithoutHash))`.
 *  - `verifyChain()` detects any tampering, deletion, insertion, or sequence gap.
 */

import { canonicalJson, sha256Hex } from '../shared/hash.js';
import { validateAuditEvent } from '../domain/schemas.js';

export const GENESIS_HASH = '0'.repeat(64);

function computeEventHash(eventWithoutHash) {
  const copy = { ...eventWithoutHash };
  delete copy.hash;
  return sha256Hex(canonicalJson(copy));
}

export class AuditLedger {
  /**
   * @param {{ repository: any, redactor?: import('./redactor.js').RedactionEngine, clock?: () => Date }} options
   */
  constructor({ repository, redactor = null, clock = () => new Date() } = {}) {
    this.repository = repository;
    this.redactor = redactor;
    this.clock = clock;
    this._appendChain = Promise.resolve();
    this._lastEvent = undefined;
  }

  resetCache() {
    this._lastEvent = undefined;
  }

  async append(rawEvent) {
    const task = this._appendChain.then(async () => {
      if (this._lastEvent === undefined) {
        this._lastEvent = await this.repository.getLastAuditEvent();
      }
      const checkpoint = typeof this.repository.getAuditCheckpoint === 'function'
        ? await this.repository.getAuditCheckpoint()
        : null;
      const cpSeq = Number(checkpoint?.lastPrunedSeq ?? checkpoint?.seq ?? 0);
      const last = this._lastEvent;
      const seq = Math.max(cpSeq, last?.seq ?? 0) + 1;
      const prevHash = last && last.seq >= cpSeq
        ? last.hash
        : (checkpoint?.hash ?? GENESIS_HASH);
      const now = this.clock();
      const timestamp = rawEvent.timestamp ?? now.toISOString();
      const dayKey = rawEvent.dayKey ?? timestamp.slice(0, 10);

      const scrubbedSummary = this.redactor
        ? this.redactor.scrubString(rawEvent.redactedSummary ?? '')
        : String(rawEvent.redactedSummary ?? '');

      const baseEvent = validateAuditEvent({
        ...rawEvent,
        seq,
        dayKey,
        timestamp,
        redactedSummary: scrubbedSummary,
        prevHash,
        hash: '',
      }, { now });

      const hash = computeEventHash(baseEvent);
      const signed = { ...baseEvent, hash };
      const saved = await this.repository.appendAuditEvent(signed);
      this._lastEvent = saved ?? signed;
      return saved;
    });
    this._appendChain = task.catch(() => {});
    return task;
  }

  async query(filters = {}) {
    return this.repository.listAuditEvents(filters);
  }

  /**
   * Verify full cryptographic hash-chain integrity across all retained AuditEvents,
   * anchored cleanly to any retention pruning checkpoint.
   */
  async verifyChain() {
    const checkpoint = typeof this.repository.getAuditCheckpoint === 'function'
      ? await this.repository.getAuditCheckpoint()
      : null;
    const cpSeq = Number(checkpoint?.lastPrunedSeq ?? checkpoint?.seq ?? 0);
    const events = await this.repository.listAuditEvents({ limit: 1_000_000 });
    events.sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0));

    let expectedPrevHash = checkpoint?.hash ?? GENESIS_HASH;
    let expectedSeq = cpSeq > 0 ? cpSeq + 1 : 1;
    let checked = 0;

    // Handle interrupted prune cleanly: if records exist at or before cpSeq,
    // verify chain continuity across those retained rows and verify anchor hash at cpSeq.
    if (cpSeq > 0 && events.length > 0 && events[0].seq <= cpSeq) {
      expectedSeq = events[0].seq;
      expectedPrevHash = events[0].seq === 1 ? GENESIS_HASH : events[0].prevHash;
    }

    for (const ev of events) {
      if (ev.seq !== expectedSeq) {
        return {
          valid: false,
          checkedCount: checked,
          checkpointSeq: cpSeq,
          brokenAtSeq: ev.seq,
          reason: `Sequence gap/mismatch: expected seq=${expectedSeq}, got seq=${ev.seq}`,
        };
      }
      if (ev.prevHash !== expectedPrevHash) {
        return {
          valid: false,
          checkedCount: checked,
          checkpointSeq: cpSeq,
          brokenAtSeq: ev.seq,
          reason: `Broken prevHash link at seq=${ev.seq}`,
        };
      }
      const recomputed = computeEventHash(ev);
      if (ev.hash !== recomputed) {
        return {
          valid: false,
          checkedCount: checked,
          checkpointSeq: cpSeq,
          brokenAtSeq: ev.seq,
          reason: `Hash tamper detected at seq=${ev.seq}`,
        };
      }
      if (cpSeq > 0 && ev.seq === cpSeq && checkpoint?.hash && ev.hash !== checkpoint.hash) {
        return {
          valid: false,
          checkedCount: checked,
          checkpointSeq: cpSeq,
          brokenAtSeq: ev.seq,
          reason: `Checkpoint hash mismatch at seq=${ev.seq}`,
        };
      }
      expectedPrevHash = ev.hash;
      expectedSeq += 1;
      checked += 1;
    }

    return {
      valid: true,
      checkedCount: checked,
      checkpointSeq: cpSeq,
      brokenAtSeq: null,
      headHash: expectedPrevHash,
      reason: null,
    };
  }
}

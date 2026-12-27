/**
 * Risk Tier Policy Gate (`L0–L4`) + Prompt-Injection Taint Escalation + Fail-Closed HITL Approvals.
 *
 * Hard Invariants:
 *  - `L4` ALWAYS evaluates to `ask_first` (NEVER `autonomous`, even if manifest object was mutated in memory!).
 *  - Prompt-injection taint (`tainted === true`) escalates:
 *      • `L1` Life Graph writes -> `propose_only` (`T2_PROPOSED`)
 *      • `L2` -> `ask_first` unless `verifiedByCrossFamily === true`
 *      • `L3` -> ALWAYS `ask_first` + `taintBanner: true`
 *      • `L4` -> ALWAYS `ask_first` + `taintBanner: true` + `stepUpRequired: true`
 *  - Pending approvals NEVER auto-approve on timeout (fail-closed -> `'expired'`).
 */

import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { validateApprovalRequestRecord } from '../domain/schemas.js';
import { ConflictError, NotFoundError, SecurityInvariantError, ValidationError } from '../shared/errors.js';

export class RiskPolicyGate {
  /**
   * @param {{ repository: any, auditLedger?: any, clock?: () => Date }} options
   */
  constructor({ repository, auditLedger = null, redactor = null, clock = () => new Date() } = {}) {
    this.repository = repository;
    this.auditLedger = auditLedger;
    this.redactor = redactor;
    this.clock = clock;
    this._pendingTimers = new Map(); // approvalId -> timeout handle
    this._stepUpChallenges = new Map(); // approvalId -> { tokenHash, expiresAtMs, payloadHash }
    this._mutex = Promise.resolve();
  }

  _withMutex(fn) {
    const next = this._mutex.then(fn, fn);
    this._mutex = next.then(() => {}, () => {});
    return next;
  }

  /**
   * Deterministically evaluate whether an action can execute autonomously, requires approval,
   * or is simulated in dry-run mode.
   */
  evaluate(bot, action = {}) {
    const riskTier = action.riskTier ?? 'L0';
    const tainted = action.tainted === true;
    const verifiedByCrossFamily = action.verifiedByCrossFamily === true;
    const dryRun = action.dryRun === true || bot?.governance?.defaultMode === 'dry_run';
    // Security invariant: untrusted-input taint escalation is never configurable off.
    const escalateOnTaint = true;

    const configuredMode = bot?.governance?.riskOverrides?.[riskTier]
      ?? bot?.governance?.defaultMode
      ?? 'ask_first';

    // 1. Dry-Run intercepts all mutating tiers (L1–L4)
    if (dryRun && riskTier !== 'L0') {
      return {
        allowed: false,
        decision: 'dry_run_simulated',
        effectiveMode: 'dry_run',
        requiresApproval: false,
        simulated: true,
        taintEscalated: false,
        taintBanner: false,
        stepUpRequired: false,
        lifeGraphWriteForcedProposed: tainted,
        reason: `Dry-run simulated ${riskTier} action "${action.actionType ?? 'action'}"`,
      };
    }

    // 2. HARD INVARIANT: L4 is NEVER autonomous
    if (riskTier === 'L4') {
      return {
        allowed: false,
        decision: 'ask_first',
        effectiveMode: 'ask_first',
        requiresApproval: true,
        simulated: false,
        taintEscalated: tainted,
        taintBanner: tainted,
        stepUpRequired: true,
        lifeGraphWriteForcedProposed: tainted,
        reason: 'L4 irreversible/security actions always require explicit user approval',
      };
    }

    // 3. Prompt-Injection Taint Escalation
    if (tainted && escalateOnTaint) {
      if (riskTier === 'L3') {
        return {
          allowed: false,
          decision: 'ask_first',
          effectiveMode: 'ask_first',
          requiresApproval: true,
          simulated: false,
          taintEscalated: true,
          taintBanner: true,
          stepUpRequired: false,
          lifeGraphWriteForcedProposed: true,
          reason: 'Taint escalation: L3 action after reading external untrusted content requires approval',
        };
      }
      if (riskTier === 'L2' && !verifiedByCrossFamily) {
        return {
          allowed: false,
          decision: 'ask_first',
          effectiveMode: 'ask_first',
          requiresApproval: true,
          simulated: false,
          taintEscalated: true,
          taintBanner: true,
          stepUpRequired: false,
          lifeGraphWriteForcedProposed: true,
          reason: 'Taint escalation: L2 action after untrusted input requires cross-family verification or user approval',
        };
      }
    }

    // 4. Configured policy mode
    if (configuredMode === 'autonomous') {
      return {
        allowed: true,
        decision: 'allowed',
        effectiveMode: 'autonomous',
        requiresApproval: false,
        simulated: false,
        taintEscalated: false,
        taintBanner: false,
        stepUpRequired: false,
        lifeGraphWriteForcedProposed: tainted && riskTier === 'L1',
        reason: `Allowed autonomously under ${riskTier} policy`,
      };
    }

    return {
      allowed: false,
      decision: 'ask_first',
      effectiveMode: 'ask_first',
      requiresApproval: true,
      simulated: false,
      taintEscalated: false,
      taintBanner: tainted && ['L2', 'L3', 'L4'].includes(riskTier),
      stepUpRequired: false,
      lifeGraphWriteForcedProposed: tainted,
      reason: `Policy requires user approval for ${riskTier}`,
    };
  }

  /**
   * Create a durable fail-closed `ApprovalRequestRecord`.
   */
  async createApprovalRequest({
    botId,
    runId = null,
    actionType,
    riskTier = 'L3',
    tainted = false,
    title,
    preview = '',
    reason = '',
    spec = {},
    pendingOperation = null,
    ttlMs = 3_600_000,
  }) {
    const now = this.clock();
    const scrub = (value) => (this.redactor && typeof this.redactor.scrub === 'function' ? this.redactor.scrub(value) : value);
    const record = validateApprovalRequestRecord({
      botId,
      runId,
      actionType,
      riskTier,
      tainted,
      taintBanner: tainted && ['L2', 'L3', 'L4'].includes(riskTier),
      stepUpRequired: riskTier === 'L4',
      title: scrub(title || `${riskTier}: ${actionType}`),
      preview: scrub(String(preview ?? '').slice(0, 2000)),
      reason: scrub(String(reason ?? '').slice(0, 2000)),
      spec: scrub(spec),
      pendingOperation: scrub(pendingOperation && typeof pendingOperation === 'object' ? pendingOperation : null),
      applicationStatus: pendingOperation ? 'pending' : 'not_applicable',
      status: 'pending',
      expiresAt: new Date(now.getTime() + Math.max(1000, ttlMs)).toISOString(),
    }, { now });

    const saved = await this.repository.saveApproval(record);

    if (this.auditLedger) {
      await this.auditLedger.append({
        actor: 'governor',
        botId,
        runId,
        actionType: 'approval.request',
        riskTier,
        tainted,
        policyDecision: 'denied',
        approvalId: saved.id,
        redactedSummary: `Approval requested (${riskTier}) for ${actionType}: ${title || preview.slice(0, 120)}`,
      });
    }

    return saved;
  }

  _stepUpPayloadHash(approval) {
    return createHash('sha256')
      .update(JSON.stringify(approval?.pendingOperation ?? approval?.spec?.pendingOperation ?? approval?.spec ?? {}))
      .digest('hex');
  }

  /**
   * Issue a short-lived, single-use, payload-bound step-up token for an L4/stepUp approval.
   * Required in addition to an explicit decision for approvals with `stepUpRequired`.
   */
  async issueStepUpChallenge(approvalId, { ttlMs = 120_000 } = {}) {
    return this._withMutex(async () => {
      const existing = await this.repository.getApproval(approvalId);
      if (!existing) throw new NotFoundError(`Approval request not found: ${approvalId}`, { approvalId });
      if (existing.status !== 'pending' && existing.status !== 'paused_by_kill_switch') {
        throw new SecurityInvariantError(`Approval "${approvalId}" is already resolved with status "${existing.status}"`);
      }
      if (existing.expiresAt && Date.parse(existing.expiresAt) <= this.clock().getTime()) {
        throw new SecurityInvariantError(`Approval "${approvalId}" has expired`, { approvalId });
      }
      const token = randomBytes(24).toString('hex');
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const expiresAtMs = this.clock().getTime() + Math.max(5_000, Math.min(600_000, Number(ttlMs) || 120_000));
      this._stepUpChallenges.set(approvalId, {
        tokenHash,
        expiresAtMs,
        payloadHash: this._stepUpPayloadHash(existing),
      });
      return {
        approvalId,
        stepUpToken: token,
        expiresAt: new Date(expiresAtMs).toISOString(),
        singleUse: true,
      };
    });
  }

  _consumeStepUpToken(approvalId, existing, stepUpToken) {
    const challenge = this._stepUpChallenges.get(approvalId);
    if (!challenge) {
      throw new ValidationError('L4 approval requires a server-issued step-up challenge (request one first)', {
        approvalId,
        code: 'step_up_required',
      });
    }
    if (this.clock().getTime() > challenge.expiresAtMs) {
      this._stepUpChallenges.delete(approvalId);
      throw new ValidationError('Step-up challenge expired; request a new one', { approvalId, code: 'step_up_expired' });
    }
    if (challenge.payloadHash !== this._stepUpPayloadHash(existing)) {
      this._stepUpChallenges.delete(approvalId);
      throw new SecurityInvariantError('Step-up challenge no longer matches the pending operation', { approvalId });
    }
    const supplied = String(stepUpToken ?? '');
    const suppliedHash = createHash('sha256').update(supplied).digest('hex');
    const ok = suppliedHash.length === challenge.tokenHash.length
      && timingSafeEqual(Buffer.from(suppliedHash, 'hex'), Buffer.from(challenge.tokenHash, 'hex'));
    this._stepUpChallenges.delete(approvalId);
    if (!ok) {
      throw new ValidationError('Invalid or already-used step-up token', { approvalId, code: 'step_up_invalid' });
    }
  }

  /**
   * Decide a pending approval (`approved` | `rejected`). Fails closed if expired!
   * Serialized with an internal mutex to eliminate concurrent TOCTOU double-decisions.
   * L4/stepUp approvals additionally require a valid server-issued `stepUpToken`.
   */
  async decideApproval(approvalId, { decision, decidedBy = 'user', note = '', stepUpToken = null } = {}) {
    return this._withMutex(async () => {
      const existing = await this.repository.getApproval(approvalId);
      if (!existing) {
        throw new NotFoundError(`Approval request not found: ${approvalId}`, { approvalId });
      }
      if (existing.status === 'expired' && existing.actionType === 'integration.defaults_reconcile' &&
          existing.decisionNote === 'ACCESS_CHANGED') throw new ConflictError('ACCESS_CHANGED');
      if (existing.status !== 'pending' && existing.status !== 'paused_by_kill_switch') {
        throw new SecurityInvariantError(`Approval "${approvalId}" already resolved with status "${existing.status}"`);
      }

      const now = this.clock();
      if (existing.expiresAt && Date.parse(existing.expiresAt) <= now.getTime()) {
        const expired = await this.repository.saveApproval({
          ...existing,
          status: 'expired',
          decidedAt: now.toISOString(),
          decisionNote: 'Fail-closed expiration',
        });
        return expired;
      }

      const nextStatus = decision === 'approve' || decision === 'approved' ? 'approved' : 'rejected';
      if ((existing.riskTier === 'L4' || existing.stepUpRequired) && nextStatus === 'approved') {
        this._consumeStepUpToken(approvalId, existing, stepUpToken);
      }
      const updated = await this.repository.saveApproval({
        ...existing,
        status: nextStatus,
        decidedBy,
        decisionNote: note,
        decidedAt: now.toISOString(),
      });

      const timer = this._pendingTimers.get(approvalId);
      if (timer) {
        clearTimeout(timer);
        this._pendingTimers.delete(approvalId);
      }

      if (this.auditLedger) {
        await this.auditLedger.append({
          actor: 'user',
          botId: existing.botId,
          runId: existing.runId,
          actionType: 'approval.decide',
          riskTier: existing.riskTier,
          tainted: existing.tainted,
          policyDecision: nextStatus === 'approved' ? 'approved_by_user' : 'denied',
          approvalId,
          redactedSummary: `Approval ${approvalId} ${nextStatus} by ${decidedBy}`,
        });
      }

      return updated;
    });
  }

  /**
   * Record execution outcome of an approval's `pendingOperation`.
   */
  async recordApplicationOutcome(approvalId, { status = null, error = null, applied = null, outcome = null } = {}) {
    return this._withMutex(async () => {
      const existing = await this.repository.getApproval(approvalId);
      if (!existing) {
        throw new NotFoundError(`Approval request not found: ${approvalId}`, { approvalId });
      }
      const resolvedStatus = status
        ?? (applied === false ? 'apply_failed' : 'applied');
      return this.repository.saveApproval({
        ...existing,
        applicationStatus: resolvedStatus,
        applicationError: error ? String(error).slice(0, 1000) : (applied === false ? String(outcome ?? 'apply_failed').slice(0, 240) : null),
      });
    });
  }

  // A proposal removed from the settings must not become actionable again
  // if the same integration is configured later. Serialize with decisions.
  async expireIntegrationProposals(botId, ids) {
    if (!ids.length) return;
    return this._withMutex(async () => {
      for (const id of ids) {
        const a = await this.repository.getApproval(id);
        if (a?.actionType !== 'integration.defaults_reconcile' || a.botId !== botId ||
            !['pending', 'paused_by_kill_switch'].includes(a.status)) continue;
        await this.repository.saveApproval({
          ...a, status: 'expired', decidedAt: this.clock().toISOString(), decisionNote: 'ACCESS_CHANGED',
        });
        clearTimeout(this._pendingTimers.get(id));
        this._pendingTimers.delete(id);
      }
    });
  }

  /**
   * Sweep expired pending approvals fail-closed (for startup & periodic maintenance).
   */
  async sweepExpiredApprovals(now = this.clock()) {
    return this._withMutex(async () => {
      const nowDate = now instanceof Date ? now : new Date(now);
      const nowMs = nowDate.getTime();
      const pending = await this.repository.listApprovals({ status: 'pending' });
      let expiredCount = 0;
      for (const item of pending) {
        if (item.expiresAt && Date.parse(item.expiresAt) <= nowMs) {
          await this.repository.saveApproval({
            ...item,
            status: 'expired',
            decidedAt: nowDate.toISOString(),
            decisionNote: 'Fail-closed expiration',
          });
          const timer = this._pendingTimers.get(item.id);
          if (timer) {
            clearTimeout(timer);
            this._pendingTimers.delete(item.id);
          }
          expiredCount += 1;
        }
      }
      return expiredCount;
    });
  }

  /**
   * Pause all pending approvals fail-closed (invoked by Global Kill Switch).
   */
  async pausePendingApprovals({ reason = 'Global kill switch activated' } = {}) {
    return this._withMutex(async () => {
      for (const timer of this._pendingTimers.values()) {
        clearTimeout(timer);
      }
      this._pendingTimers.clear();

      const pending = await this.repository.listApprovals({ status: 'pending' });
      let count = 0;
      for (const item of pending) {
        await this.repository.saveApproval({
          ...item,
          status: 'paused_by_kill_switch',
          decisionNote: reason,
        });
        count += 1;
      }
      return count;
    });
  }
}

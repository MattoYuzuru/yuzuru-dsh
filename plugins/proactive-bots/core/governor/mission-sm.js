/**
 * Long-Running Mission State Machine (`H3`/`H4`) with:
 *  - Deterministic lifecycle transitions (`draft -> active -> waiting_external | waiting_approval | waiting_local_bridge | stalled | paused | completed | failed | cancelled`)
 *  - `progress_hash` Stall Detector (3 identical consecutive progress hashes OR 3 identical repeated tool calls -> `stalled`!)
 *  - `HandoffEnvelope` (`TaskLocality`: `CloudAutonomous | HybridPreferLocal | LocalBound`) for seamless Mac sleep <-> Cloud handoff (`waiting_local_bridge`) + Cancellation-First wake resume!
 */

import { validateHandoffEnvelope, validateMissionRecord } from '../domain/schemas.js';
import { ConflictError, NotFoundError, ValidationError } from '../shared/errors.js';
import { computeStateHash } from '../shared/hash.js';

const ALLOWED_TRANSITIONS = Object.freeze({
  draft: new Set(['active', 'cancelled']),
  active: new Set(['waiting_external', 'waiting_approval', 'waiting_local_bridge', 'stalled', 'paused', 'completed', 'failed', 'cancelled']),
  waiting_external: new Set(['active', 'waiting_local_bridge', 'paused', 'completed', 'failed', 'cancelled']),
  waiting_approval: new Set(['active', 'paused', 'failed', 'cancelled']),
  waiting_local_bridge: new Set(['active', 'paused', 'cancelled', 'failed']),
  stalled: new Set(['active', 'paused', 'failed', 'cancelled']),
  paused: new Set(['active', 'cancelled']),
  completed: new Set([]),
  failed: new Set(['active', 'cancelled']),
  cancelled: new Set([]),
});

export class MissionStateMachine {
  /**
   * @param {{ repository: any, prospectiveMatcher?: any, auditLedger?: any, clock?: () => Date }} options
   */
  constructor({ repository, prospectiveMatcher = null, auditLedger = null, clock = () => new Date() } = {}) {
    this.repository = repository;
    this.prospectiveMatcher = prospectiveMatcher;
    this.auditLedger = auditLedger;
    this.clock = clock;
  }

  async create(rawMission) {
    const mission = validateMissionRecord(rawMission, { now: this.clock() });
    return this.repository.saveMission(mission);
  }

  async transition(missionId, nextStatus, { reason = '', expectedRevision } = {}) {
    const mission = await this.repository.getMission(missionId);
    if (!mission) throw new NotFoundError(`Mission not found: ${missionId}`);
    if (mission.status === nextStatus) return mission;

    const allowed = ALLOWED_TRANSITIONS[mission.status];
    if (!allowed || !allowed.has(nextStatus)) {
      throw new ConflictError(`Invalid mission transition: ${mission.status} -> ${nextStatus}`, {
        missionId,
        from: mission.status,
        to: nextStatus,
      });
    }

    const updated = await this.repository.saveMission({
      ...mission,
      status: nextStatus,
      stallState: nextStatus === 'active'
        ? { recentProgressHashes: [], recentToolFingerprints: [], stallReason: null }
        : mission.stallState,
    }, { expectedRevision: expectedRevision ?? mission.revision });

    if (this.auditLedger) {
      await this.auditLedger.append({
        actor: 'governor',
        botId: mission.botId,
        actionType: 'mission.transition',
        riskTier: 'L1',
        tainted: false,
        policyDecision: 'allowed',
        redactedSummary: `Mission ${missionId} ${mission.status} -> ${nextStatus}${reason ? ` (${reason})` : ''}`,
      });
    }

    return updated;
  }

  /**
   * Record a durable step checkpoint and run the `progress_hash` & repeated-tool-call stall detector.
   * Automatically transitions the mission to `'stalled'` on:
   *  - 3 identical consecutive `progress_hash` values, OR
   *  - 3 identical consecutive `(toolName, normalizedArgs)` fingerprints!
   */
  async recordCheckpoint(missionId, {
    stepIndex = null,
    checkpointNote = '',
    artifactRefs = [],
    stepStatus = null,
    toolCall = null, // { name, args }
    progressSnapshot = null,
    usdDelta = 0,
  } = {}) {
    const mission = await this.repository.getMission(missionId);
    if (!mission) throw new NotFoundError(`Mission not found: ${missionId}`);
    const nowIso = this.clock().toISOString();

    const idx = stepIndex ?? mission.currentStepIndex ?? 0;
    const steps = structuredClone(mission.steps);
    if (steps[idx]) {
      if (checkpointNote) steps[idx].checkpointNote = checkpointNote;
      if (Array.isArray(artifactRefs) && artifactRefs.length > 0) {
        steps[idx].artifactRefs = [...new Set([...(steps[idx].artifactRefs ?? []), ...artifactRefs])];
      }
      if (stepStatus) steps[idx].status = stepStatus;
      steps[idx].updatedAt = nowIso;
    }

    const progressHash = computeStateHash(progressSnapshot ?? {
      currentStepIndex: idx,
      stepStatus: steps[idx]?.status ?? null,
      checkpointNote: steps[idx]?.checkpointNote ?? '',
      artifactRefs: steps[idx]?.artifactRefs ?? [],
    });

    const recentHashes = [...(mission.stallState?.recentProgressHashes ?? []), progressHash].slice(-6);
    const recentTools = [...(mission.stallState?.recentToolFingerprints ?? [])];
    if (toolCall && toolCall.name) {
      recentTools.push(computeStateHash({ name: toolCall.name, args: toolCall.args ?? {} }));
    }
    const trimmedTools = recentTools.slice(-6);

    let stallReason = null;
    if (recentHashes.length >= 3) {
      const last3 = recentHashes.slice(-3);
      if (last3[0] === last3[1] && last3[1] === last3[2]) {
        stallReason = 'repeated_progress_hash_3x';
      }
    }
    if (!stallReason && trimmedTools.length >= 3) {
      const last3Tools = trimmedTools.slice(-3);
      if (last3Tools[0] === last3Tools[1] && last3Tools[1] === last3Tools[2]) {
        stallReason = 'repeated_tool_call_3x';
      }
    }

    let nextStatus = mission.status;
    let nextStepIndex = mission.currentStepIndex;
    if (stallReason && mission.status === 'active') {
      nextStatus = 'stalled';
    } else if (stepStatus === 'done' && idx === mission.currentStepIndex && idx + 1 < steps.length) {
      nextStepIndex = idx + 1;
    }

    const updated = await this.repository.saveMission({
      ...mission,
      steps,
      currentStepIndex: nextStepIndex,
      status: nextStatus,
      totalUsdSpent: Number(((mission.totalUsdSpent ?? 0) + Math.max(0, Number(usdDelta) || 0)).toFixed(6)),
      stallState: {
        recentProgressHashes: recentHashes,
        recentToolFingerprints: trimmedTools,
        stallReason,
      },
    }, { expectedRevision: mission.revision });

    return {
      mission: updated,
      progressHash,
      stalled: Boolean(stallReason),
      stallReason,
    };
  }

  /**
   * Park a `LocalBound` (or offline-degraded) mission step into `waiting_local_bridge`
   * with a verifiable `HandoffEnvelope` (`fencingEpoch`, `idempotencyKey`, `cancellationCheckQuery`).
   */
  async parkForLocalBridge(missionId, {
    requiredCapability = 'local.fs',
    confirmedProgress = '',
    openRequirements = [],
    artifactRefs = [],
    cancellationCheckQuery = null,
    notifyIfP0 = false,
    expiresAt = null,
    locality = 'LocalBound',
  } = {}) {
    const mission = await this.repository.getMission(missionId);
    if (!mission) throw new NotFoundError(`Mission not found: ${missionId}`);
    if (locality === 'CloudAutonomous') {
      throw new ValidationError('CloudAutonomous steps do not park for waiting_local_bridge');
    }

    const nextEpoch = (mission.fencingEpoch ?? 1) + 1;
    const envelope = validateHandoffEnvelope({
      missionId: mission.id,
      botId: mission.botId,
      stepIndex: mission.currentStepIndex,
      locality,
      requiredCapability,
      fencingEpoch: nextEpoch,
      confirmedProgress,
      openRequirements,
      artifactRefs,
      cancellationCheckQuery,
      notifyIfP0,
      expiresAt,
    }, { now: this.clock() });

    const steps = structuredClone(mission.steps);
    if (steps[mission.currentStepIndex]) {
      steps[mission.currentStepIndex].status = 'waiting_local_bridge';
      steps[mission.currentStepIndex].locality = locality;
      steps[mission.currentStepIndex].requiredCapability = requiredCapability;
    }

    const updated = await this.repository.saveMission({
      ...mission,
      steps,
      status: 'waiting_local_bridge',
      fencingEpoch: nextEpoch,
      pendingHandoff: envelope,
    }, { expectedRevision: mission.revision });

    return { mission: updated, handoff: envelope };
  }

  /**
   * Resume a `waiting_local_bridge` mission upon Mac wake after running the
   * Cancellation-First Protocol and checking capability availability + fencingEpoch!
   */
  async resumeFromLocalBridge(missionId, {
    availableCapabilities = [],
    fencingEpoch = null,
    now = this.clock(),
  } = {}) {
    const mission = await this.repository.getMission(missionId);
    if (!mission) throw new NotFoundError(`Mission not found: ${missionId}`);
    if (mission.status !== 'waiting_local_bridge' || !mission.pendingHandoff) {
      throw new ConflictError(`Mission ${missionId} is not parked in waiting_local_bridge`);
    }

    const handoff = mission.pendingHandoff;
    if (fencingEpoch !== null && fencingEpoch < mission.fencingEpoch) {
      throw new ConflictError(`Stale fencingEpoch (${fencingEpoch} < ${mission.fencingEpoch}) rejected to prevent split-brain`);
    }

    // Cancellation-First check: expiration or DendrEM cancellation query
    if (handoff.expiresAt && Date.parse(handoff.expiresAt) <= now.getTime()) {
      const cancelled = await this.repository.saveMission({
        ...mission,
        status: 'cancelled',
        pendingHandoff: null,
      }, { expectedRevision: mission.revision });
      return { resumed: false, cancelled: true, reason: 'handoff_expired', mission: cancelled };
    }

    if (handoff.cancellationCheckQuery && this.prospectiveMatcher) {
      const check = this.prospectiveMatcher.checkCancellation({
        id: handoff.id,
        botId: mission.botId,
        createdAt: handoff.createdAt,
        expiresAt: handoff.expiresAt,
        linkedEdgeIds: [],
        cancellationCheckQuery: handoff.cancellationCheckQuery,
      }, {}, now);
      if (check.cancelled) {
        const cancelled = await this.repository.saveMission({
          ...mission,
          status: 'cancelled',
          pendingHandoff: null,
        }, { expectedRevision: mission.revision });
        return { resumed: false, cancelled: true, reason: check.reason, mission: cancelled };
      }
    }

    if (availableCapabilities.length > 0 && !availableCapabilities.includes(handoff.requiredCapability)) {
      return {
        resumed: false,
        cancelled: false,
        reason: `missing_capability:${handoff.requiredCapability}`,
        mission,
      };
    }

    const steps = structuredClone(mission.steps);
    if (steps[handoff.stepIndex]) {
      steps[handoff.stepIndex].status = 'in_progress';
    }

    const resumed = await this.repository.saveMission({
      ...mission,
      steps,
      status: 'active',
      pendingHandoff: null,
      fencingEpoch: mission.fencingEpoch + 1,
    }, { expectedRevision: mission.revision });

    return { resumed: true, cancelled: false, reason: null, mission: resumed, handoff };
  }
}

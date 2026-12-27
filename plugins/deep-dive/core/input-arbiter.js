export class InputArbiter {
  constructor({ bridge, worldState, policyDaemon }) {
    this.bridge = bridge;
    this.worldState = worldState;
    this.policyDaemon = policyDaemon;
    this.fencingToken = 0;
    this.activeLease = null;
    this.queue = Promise.resolve();
  }

  acquireLease(actor, intentVersion) {
    this.fencingToken += 1;
    this.activeLease = {
      token: this.fencingToken,
      actor,
      intentVersion,
      revoked: false,
      revokeReason: '',
    };
    return this.activeLease.token;
  }

  revokeLease(reason = 'human_takeover') {
    if (this.activeLease) {
      this.activeLease.revoked = true;
      this.activeLease.revokeReason = reason;
    }
    this.fencingToken += 1;
    this.bridge?.call?.('agent.active', { active: false }).catch(() => {});
  }

  isLeaseValid(token, intentVersion) {
    if (!this.activeLease || this.activeLease.revoked) return false;
    if (this.activeLease.token !== token) return false;
    if (intentVersion != null && intentVersion < this.worldState.state.userIntentVersion) return false;
    return true;
  }

  async execute(action, { leaseToken, intentVersion, expectedFocusSig = null, approved = false } = {}) {
    const run = async () => {
      if (!this.isLeaseValid(leaseToken, intentVersion)) {
        return { ok: false, rejected: true, reason: this.activeLease?.revokeReason || 'stale_lease' };
      }
      if (expectedFocusSig && this.worldState.state.focusSignature && expectedFocusSig !== this.worldState.state.focusSignature) {
        return { ok: false, rejected: true, reason: 'focus_changed' };
      }

      const verdict = this.policyDaemon.classify(action, {
        mode: this.worldState.state.mode,
        frontApp: this.worldState.latestAx,
      });

      if (!verdict.allowed) {
        if (verdict.requiresApproval && !approved) {
          return {
            ok: false,
            needsApproval: true,
            riskTier: verdict.riskTier,
            reason: verdict.reason,
            action,
          };
        }
        if (!verdict.requiresApproval) {
          return { ok: false, denied: true, riskTier: verdict.riskTier, reason: verdict.reason };
        }
      }

      if (action.op === 'wait') {
        const ms = Math.max(50, Math.min(3000, Number(action.ms) || 250));
        await new Promise(r => setTimeout(r, ms));
        return { ok: true, op: 'wait', ms };
      }

      await this.bridge.call('agent.active', { active: true }).catch(() => {});
      const started = Date.now();
      const res = await this.bridge.call('input.exec', action, 10_000);
      const latencyMs = Date.now() - started;

      if (!this.isLeaseValid(leaseToken, intentVersion)) {
        return { ok: false, rejected: true, reason: this.activeLease?.revokeReason || 'preempted', latencyMs };
      }
      return { ...res, latencyMs, riskTier: verdict.riskTier };
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }
}

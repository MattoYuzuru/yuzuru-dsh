/**
 * Default-Deny Cross-Bot Memory Query Protocol (`CrossBotMemoryProtocol`).
 *
 * - Cross-bot memory reads are strictly denied by default.
 * - Unlocked ONLY by an explicit, unexpired, unrevoked `CrossBotMemoryGrant`.
 * - Every cross-bot read is recorded in the tamper-evident `AuditLedger` (and Layer A forensic log).
 * - `SECRET_NO_MEMORY` and ungranted compartments are ALWAYS filtered out.
 */

import { validateCrossBotMemoryGrant } from '../domain/schemas.js';
import { PolicyDeniedError } from '../shared/errors.js';
import { visibleInPrompt } from './dendrem-service.js';

export class CrossBotMemoryProtocol {
  /**
   * @param {import('../storage/sqlite-dendrem-store.js').SqliteDendremStore} store
   * @param {{ auditLedger?: object, repository?: object, roleResolver?: (botId: string) => Promise<string | null> | string | null, clock?: () => Date }} [options]
   */
  constructor(store, { auditLedger = null, repository = null, roleResolver = null, clock = () => new Date() } = {}) {
    this.store = store;
    this.auditLedger = auditLedger;
    this.repository = repository;
    this.roleResolver = roleResolver;
    this.clock = clock;
  }

  async _resolveAuditActor(requesterBotId) {
    if (typeof this.roleResolver === 'function') {
      try {
        const role = await this.roleResolver(requesterBotId);
        if (role === 'chief_meta') return requesterBotId;
        if (role) return 'bot_worker';
      } catch {}
    }
    if (this.repository && typeof this.repository.getBot === 'function') {
      try {
        const bot = await this.repository.getBot(requesterBotId);
        if (bot?.role === 'chief_meta') return requesterBotId;
        if (bot) return 'bot_worker';
      } catch {}
    }
    return requesterBotId === 'bot_prime' ? 'bot_prime' : 'bot_worker';
  }

  grantAccess(rawGrant) {
    const grant = validateCrossBotMemoryGrant(rawGrant, { now: this.clock() });
    this.store.upsertGrant(grant);
    this.store.appendForensicEvent({
      actor: 'user',
      botId: grant.requesterBotId,
      eventType: 'memory.cross_grant.created',
      compartment: 'INTERNAL',
      trustTier: 'T0_USER_EXPLICIT',
      tainted: false,
      payload: grant,
    });
    return grant;
  }

  revokeGrant(grantId) {
    const all = this.store.listGrantsRaw({});
    const target = all.find(g => g.id === grantId);
    if (!target) return false;
    this.store.upsertGrant({ ...target, revoked: true });
    return true;
  }

  findActiveGrant(requesterBotId, targetBotId) {
    if (!requesterBotId || !targetBotId) return null;
    if (requesterBotId === targetBotId) {
      return { selfAccess: true, layers: ['working_core', 'episodic_run', 'procedural_skill', 'semantic_note'], allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE', 'CONFIDENTIAL_NDA'] };
    }
    const nowMs = this.clock().getTime();
    const candidates = this.store.listGrantsRaw({ requesterBotId, targetBotId });
    for (const g of candidates) {
      if (g.revoked) continue;
      if (g.expiresAt && Date.parse(g.expiresAt) <= nowMs) continue;
      if (g.scope === 'one_shot' && g.usedCount >= 1) continue;
      return g;
    }
    return null;
  }

  hasReadAccess(requesterBotId, targetBotId, layer = null) {
    const grant = this.findActiveGrant(requesterBotId, targetBotId);
    if (!grant) return false;
    if (layer && !grant.layers.includes(layer)) return false;
    return true;
  }

  /**
   * Query another bot's isolated memory under strict default-deny + audit logging.
   */
  async queryCrossBotMemory({
    requesterBotId,
    targetBotId,
    query = '',
    layers = null,
    limit = 20,
    promptOnly = true,
    isLocalRoute = false,
    runId = null,
  }) {
    const grant = this.findActiveGrant(requesterBotId, targetBotId);
    if (!grant) {
      if (this.auditLedger) {
        const actor = await this._resolveAuditActor(requesterBotId);
        await this.auditLedger.append({
          actor,
          botId: requesterBotId,
          runId,
          actionType: 'memory.cross_read',
          riskTier: 'L2',
          tainted: false,
          policyDecision: 'denied',
          redactedSummary: `Denied cross-bot memory read from ${requesterBotId} -> ${targetBotId} (no active grant)`,
        });
      }
      throw new PolicyDeniedError(
        `Cross-bot memory read denied: "${requesterBotId}" has no active grant to read "${targetBotId}"`,
        { requesterBotId, targetBotId },
      );
    }

    const allowedLayers = new Set(grant.layers);
    const requestedLayers = Array.isArray(layers) && layers.length > 0 ? layers : grant.layers;
    const effectiveLayers = requestedLayers.filter(l => allowedLayers.has(l));
    const allowedCompartments = new Set(grant.allowedCompartments ?? ['PUBLIC', 'INTERNAL']);
    allowedCompartments.delete('SECRET_NO_MEMORY');

    const rawRecords = this.store.listBotMemoriesRaw(targetBotId, {
      allowedCompartments: [...allowedCompartments], isLocalRoute, promptOnly,
    });
    const q = String(query ?? '').trim().toLowerCase();

    const filtered = rawRecords.filter((rec) => {
      if (!effectiveLayers.includes(rec.layer)) return false;
      if (rec.expiresAt && Date.parse(rec.expiresAt) <= this.clock().getTime()) return false;
      if (!isLocalRoute && (rec.syncPolicy === 'mac_only' || rec.compartment === 'CONFIDENTIAL_NDA')) return false;
      if (!allowedCompartments.has(rec.compartment)) return false;
      if (promptOnly && !visibleInPrompt(rec)) return false;
      if (q) {
        const hay = `${rec.title} ${rec.content} ${(rec.tags ?? []).join(' ')}`.toLowerCase();
        return hay.includes(q);
      }
      return true;
    }).slice(0, Math.min(100, Math.max(0, Math.trunc(Number(limit) || 0))));

    // Consume one_shot grant counter
    if (!grant.selfAccess) {
      this.store.upsertGrant({ ...grant, usedCount: (grant.usedCount ?? 0) + 1 });
      if (this.auditLedger) {
        const actor = await this._resolveAuditActor(requesterBotId);
        await this.auditLedger.append({
          actor,
          botId: requesterBotId,
          runId,
          actionType: 'memory.cross_read',
          riskTier: 'L2',
          tainted: filtered.some(r => r.tainted),
          policyDecision: 'allowed',
          redactedSummary: `Cross-bot memory read ${requesterBotId} -> ${targetBotId} (${filtered.length} records, grant=${grant.id})`,
        });
      }
    }

    return {
      grantId: grant.id ?? 'self',
      requesterBotId,
      targetBotId,
      records: filtered,
    };
  }
}

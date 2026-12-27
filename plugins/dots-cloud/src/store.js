/**
 * Durable SQLite WAL store for dsh-dots-cloud (built on Node 24+/26 native `node:sqlite`).
 *
 * Implements:
 *  - Core 24/7 Cloud Dot tables: bots, triggers, prospective_triggers, missions, runs,
 *    handoff_envelopes, life_entities (+ FTS5), life_edges, forensic_events,
 *    forget_tombstones, deliveries, approvals, sync_log (monotonic server_seq),
 *    sync_batches (batchId dedup), soul_documents, daily_tasks, kv_state.
 *  - Cryptographically SHA-256 hash-chained `audit_events` with `verifyAuditChain()`.
 *  - Frozen Sigmoid ACT-R decay helpers & 4-tier epistemic prompt quarantine (`T0/T1/T2_PROPOSED/T2_CONFIRMED` + `T3`).
 */

import { DatabaseSync } from 'node:sqlite'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const DECAY_PARAMS = Object.freeze({
  Episodic: Object.freeze({ d: 0.65, mu: -1.5, s: 1.0 }),
  Semantic: Object.freeze({ d: 0.35, mu: -1.0, s: 1.0 }),
  Procedural: Object.freeze({ d: 0.20, mu: -0.8, s: 0.8 }),
  PinnedHard: Object.freeze({ d: 0.0, mu: 0.0, s: 1.0 }),
})

const TAU_0_SEC = 3600

export function computeActrRetention({
  decayClass = 'Semantic',
  ageSec = 0,
  accessCount = 1,
} = {}) {
  const params = DECAY_PARAMS[decayClass] || DECAY_PARAMS.Semantic
  if (params.d === 0) return 1.0
  const safeAge = Math.max(1, Number(ageSec) || 1)
  const safeAccess = Math.max(1, Number(accessCount) || 1)
  const activation = Math.log(safeAccess) - params.d * Math.log(safeAge / TAU_0_SEC + 1)
  return 1 / (1 + Math.exp(-(activation - params.mu) / params.s))
}

export const TRUST_TIERS = Object.freeze({
  T0_USER_EXPLICIT: 'T0_USER_EXPLICIT',
  T1_VERIFIED_LOCAL: 'T1_VERIFIED_LOCAL',
  T2_PROPOSED: 'T2_PROPOSED',
  T2_CONFIRMED: 'T2_CONFIRMED',
  T3_EXTERNAL_UNTRUSTED: 'T3_EXTERNAL_UNTRUSTED',
})

/** Normalize trust tiers; unknown/case-variant values fail closed to T3_UNTRUSTED. */
export function normalizeTrustTier(rawTier, fallback = TRUST_TIERS.T1_VERIFIED_LOCAL) {
  if (rawTier === undefined || rawTier === null || rawTier === '') return fallback
  const candidate = String(rawTier).trim().toUpperCase()
  if (Object.prototype.hasOwnProperty.call(TAINT_RANK, candidate)) return candidate
  return TRUST_TIERS.T3_EXTERNAL_UNTRUSTED
}

export const TAINT_RANK = Object.freeze({
  T0_USER_EXPLICIT: 0,
  T1_VERIFIED_LOCAL: 1,
  T2_CONFIRMED: 2,
  T2_PROPOSED: 3,
  T3_EXTERNAL_UNTRUSTED: 4,
})

export function isVisibleInPrompt(trustTier, status = 'active') {
  if (status !== 'active') return false
  return trustTier !== TRUST_TIERS.T2_PROPOSED && trustTier !== TRUST_TIERS.T3_EXTERNAL_UNTRUSTED
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex')
}

function parseJsonSafe(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function clampLimit(limit, fallback = 100, max = 1000) {
  const n = Number(limit)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(1, Math.min(max, Math.floor(n)))
}

function buildFtsQuery(search) {
  const tokens = String(search || '').trim().split(/\s+/).filter(Boolean).slice(0, 16)
  if (tokens.length === 0) return null
  return tokens.map(t => `"${t.replace(/"/g, '""').replace(/[\u0000-\u001f]/g, ' ')}"`).join(' ')
}

export class CloudStore {
  /**
   * @param {string} dbPath SQLite file path or ':memory:'
   */
  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
      try { fs.chmodSync(path.dirname(dbPath), 0o700) } catch {}
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      try { fs.chmodSync(dbPath, 0o600) } catch {}
    }
    this._txDepth = 0
    this._savepointSeq = 0
    this.closed = false
    this._configurePragmas()
    this._migrate()
  }

  _configurePragmas() {
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec('PRAGMA temp_store = MEMORY;')
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;')
      this.db.exec('PRAGMA synchronous = NORMAL;')
    }
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'cloud',
        locality TEXT NOT NULL DEFAULT 'CloudAutonomous',
        schedule_cron TEXT,
        interval_ms INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL DEFAULT '{}',
        hlc_ts TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS triggers (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        spec_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_fired_at_ms INTEGER,
        next_fire_at_ms INTEGER,
        hlc_ts TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prospective_triggers (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        cue_signature TEXT NOT NULL,
        trigger_predicate_json TEXT NOT NULL DEFAULT '{}',
        compartment TEXT NOT NULL DEFAULT 'GENERAL',
        ceiling_level TEXT NOT NULL DEFAULT 'L2',
        cancellation_check_query TEXT,
        status TEXT NOT NULL DEFAULT 'armed',
        expires_at_ms INTEGER,
        fired_count INTEGER NOT NULL DEFAULT 0,
        hlc_ts TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_prospective_status ON prospective_triggers(status, expires_at_ms);

      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        title TEXT NOT NULL,
        locality TEXT NOT NULL DEFAULT 'CloudAutonomous',
        required_capability TEXT,
        priority TEXT NOT NULL DEFAULT 'P2',
        status TEXT NOT NULL DEFAULT 'queued',
        payload_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT,
        error_text TEXT,
        cancellation_check_query TEXT,
        expires_at_ms INTEGER,
        fencing_epoch INTEGER NOT NULL DEFAULT 1,
        step_index INTEGER NOT NULL DEFAULT 0,
        hlc_ts TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status, locality, priority);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        model_route TEXT,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        summary TEXT,
        output_json TEXT,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_runs_mission ON runs(mission_id, started_at_ms);

      CREATE TABLE IF NOT EXISTS handoff_envelopes (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        from_node TEXT NOT NULL,
        to_node TEXT NOT NULL,
        fencing_epoch INTEGER NOT NULL,
        step_index INTEGER NOT NULL DEFAULT 0,
        required_capability TEXT,
        confirmed_progress_json TEXT NOT NULL DEFAULT '[]',
        open_requirements_json TEXT NOT NULL DEFAULT '[]',
        artifact_refs_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'parked',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_handoff_mission ON handoff_envelopes(mission_id, status);

      CREATE TABLE IF NOT EXISTS life_entities (
        id TEXT PRIMARY KEY,
        compartment TEXT NOT NULL DEFAULT 'GENERAL',
        kind TEXT NOT NULL DEFAULT 'Observation',
        trust_tier TEXT NOT NULL DEFAULT 'T1_VERIFIED_LOCAL',
        taint_level INTEGER NOT NULL DEFAULT 1,
        decay_class TEXT NOT NULL DEFAULT 'Semantic',
        status TEXT NOT NULL DEFAULT 'active',
        revoked_by TEXT,
        l0_abstract TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        base_sha256 TEXT,
        content_sha256 TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        source_events_json TEXT NOT NULL DEFAULT '[]',
        access_count INTEGER NOT NULL DEFAULT 1,
        valid_from_ms INTEGER,
        valid_to_ms INTEGER,
        hlc_ts TEXT NOT NULL DEFAULT '',
        origin_node TEXT NOT NULL DEFAULT 'cloud',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_life_entities_lookup ON life_entities(compartment, status, trust_tier);

      CREATE VIRTUAL TABLE IF NOT EXISTS life_entities_fts USING fts5(
        entity_id UNINDEXED,
        compartment UNINDEXED,
        l0_abstract,
        content
      );

      CREATE TABLE IF NOT EXISTS life_edges (
        id TEXT PRIMARY KEY,
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        compartment TEXT NOT NULL DEFAULT 'GENERAL',
        weight REAL NOT NULL DEFAULT 1.0,
        status TEXT NOT NULL DEFAULT 'active',
        taint_level INTEGER NOT NULL DEFAULT 1,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        hlc_ts TEXT NOT NULL DEFAULT '',
        origin_node TEXT NOT NULL DEFAULT 'cloud',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_life_edges_src ON life_edges(src_id, relation);
      CREATE INDEX IF NOT EXISTS idx_life_edges_dst ON life_edges(dst_id, relation);

      CREATE TABLE IF NOT EXISTS forensic_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        compartment TEXT NOT NULL DEFAULT 'GENERAL',
        origin_node TEXT NOT NULL,
        trust_tier TEXT NOT NULL DEFAULT 'T1_VERIFIED_LOCAL',
        taint_level INTEGER NOT NULL DEFAULT 1,
        payload_json TEXT NOT NULL,
        hlc_ts TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_forensic_created ON forensic_events(created_at_ms);

      CREATE TABLE IF NOT EXISTS forget_tombstones (
        entity_id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL DEFAULT 'life_entity',
        compartment TEXT NOT NULL DEFAULT 'GENERAL',
        reason TEXT NOT NULL DEFAULT 'user_forget',
        origin_node TEXT NOT NULL,
        hlc_ts TEXT NOT NULL,
        deleted_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        target TEXT NOT NULL,
        mission_id TEXT,
        approval_id TEXT,
        level TEXT NOT NULL DEFAULT 'L2',
        body TEXT NOT NULL,
        external_message_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        error_text TEXT,
        created_at_ms INTEGER NOT NULL,
        sent_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries(status, created_at_ms);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        mission_id TEXT,
        bot_id TEXT,
        kind TEXT NOT NULL DEFAULT 'action',
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        decision_by TEXT,
        decision_note TEXT,
        snooze_until_ms INTEGER,
        message_id TEXT,
        hlc_ts TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at_ms);

      CREATE TABLE IF NOT EXISTS sync_log (
        server_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        compartment TEXT NOT NULL DEFAULT 'GENERAL',
        op TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        hlc_ts TEXT NOT NULL,
        origin_node TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_log_comp ON sync_log(compartment, server_seq);

      CREATE TABLE IF NOT EXISTS sync_batches (
        batch_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS soul_documents (
        doc_id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        base_sha256 TEXT,
        hlc_ts TEXT NOT NULL DEFAULT '',
        origin_node TEXT NOT NULL DEFAULT 'peer',
        trust_tier TEXT NOT NULL DEFAULT 'T0_USER_EXPLICIT',
        conflicts_json TEXT NOT NULL DEFAULT '[]',
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS daily_tasks (
        task_id TEXT PRIMARY KEY,
        date_key TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'normal',
        schedule_json TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        hlc_ts TEXT NOT NULL DEFAULT '',
        field_hlcs_json TEXT NOT NULL DEFAULT '{}',
        origin_node TEXT NOT NULL DEFAULT 'cloud',
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_daily_tasks_date ON daily_tasks(date_key, status);

      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        actor TEXT NOT NULL,
        subject_id TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        prev_hash TEXT NOT NULL,
        event_hash TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `)
  }

  transaction(fn) {
    if (this._txDepth > 0) {
      const sp = `sp_${++this._savepointSeq}`
      this.db.exec(`SAVEPOINT ${sp};`)
      this._txDepth += 1
      try {
        const result = fn()
        this.db.exec(`RELEASE ${sp};`)
        return result
      } catch (err) {
        try { this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp};`) } catch {}
        throw err
      } finally {
        this._txDepth -= 1
      }
    }
    this.db.exec('BEGIN IMMEDIATE;')
    this._txDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT;')
      return result
    } catch (err) {
      try { this.db.exec('ROLLBACK;') } catch {}
      throw err
    } finally {
      this._txDepth = 0
    }
  }

  _assertNotForgotten(id) {
    const key = id === undefined || id === null ? '' : String(id)
    if (!key) return
    if (this.isTombstoned(key)) {
      const err = new Error(`Entity '${key}' was permanently forgotten`)
      err.code = 'ENTITY_FORGOTTEN'
      err.statusCode = 410
      throw err
    }
  }

  // ---------- KV State ----------

  getKv(key, fallback = null) {
    const row = this.db.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(key)
    return row ? parseJsonSafe(row.value_json, fallback) : fallback
  }

  setKv(key, value, nowMs = Date.now()) {
    this.db.prepare(`
      INSERT INTO kv_state (key, value_json, updated_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms
    `).run(key, JSON.stringify(value), nowMs)
  }

  // ---------- SHA-256 Hash-Chained Audit Log ----------

  appendAuditEvent({ eventId, eventType, actor = 'cloud', subjectId = null, payload = {}, createdAtMs = Date.now() }) {
    const id = eventId || `aud_${crypto.randomUUID()}`
    this._assertNotForgotten(id)
    const existing = this.db.prepare('SELECT * FROM audit_events WHERE event_id = ?').get(id)
    if (existing) {
      return {
        seq: existing.seq,
        eventId: existing.event_id,
        eventType: existing.event_type,
        actor: existing.actor,
        subjectId: existing.subject_id,
        payload: parseJsonSafe(existing.payload_json, {}),
        prevHash: existing.prev_hash,
        eventHash: existing.event_hash,
        createdAtMs: existing.created_at_ms,
        duplicate: true,
      }
    }

    const last = this.db.prepare('SELECT event_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get()
    const prevHash = last ? last.event_hash : 'GENESIS'
    const payloadJson = JSON.stringify(payload ?? {})
    const canonical = `${prevHash}|${id}|${eventType}|${actor}|${subjectId ?? ''}|${createdAtMs}|${payloadJson}`
    const eventHash = sha256(canonical)

    const info = this.db.prepare(`
      INSERT INTO audit_events (event_id, event_type, actor, subject_id, payload_json, prev_hash, event_hash, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, eventType, actor, subjectId, payloadJson, prevHash, eventHash, createdAtMs)

    return {
      seq: Number(info.lastInsertRowid),
      eventId: id,
      eventType,
      actor,
      subjectId,
      payload,
      prevHash,
      eventHash,
      createdAtMs,
      duplicate: false,
    }
  }

  verifyAuditChain() {
    const rows = this.db.prepare('SELECT * FROM audit_events ORDER BY seq ASC').all()
    let expectedPrev = 'GENESIS'
    for (const row of rows) {
      if (row.prev_hash !== expectedPrev) {
        return { ok: false, brokenAtSeq: row.seq, reason: 'prev_hash_mismatch', checked: rows.length }
      }
      const canonical = `${row.prev_hash}|${row.event_id}|${row.event_type}|${row.actor}|${row.subject_id ?? ''}|${row.created_at_ms}|${row.payload_json}`
      const computed = sha256(canonical)
      if (computed !== row.event_hash) {
        return { ok: false, brokenAtSeq: row.seq, reason: 'event_hash_mismatch', checked: rows.length }
      }
      expectedPrev = row.event_hash
    }
    return { ok: true, count: rows.length, headHash: expectedPrev }
  }

  listAuditEvents(limit = 100) {
    return this.db.prepare('SELECT * FROM audit_events ORDER BY seq DESC LIMIT ?').all(clampLimit(limit, 100)).map(r => ({
      seq: r.seq,
      eventId: r.event_id,
      eventType: r.event_type,
      actor: r.actor,
      subjectId: r.subject_id,
      payload: parseJsonSafe(r.payload_json, {}),
      prevHash: r.prev_hash,
      eventHash: r.event_hash,
      createdAtMs: r.created_at_ms,
    }))
  }

  // ---------- Bots & Triggers ----------

  upsertBot(bot) {
    this._assertNotForgotten(bot.id)
    const now = bot.updatedAtMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO bots (id, name, kind, locality, schedule_cron, interval_ms, enabled, config_json, hlc_ts, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        kind = excluded.kind,
        locality = excluded.locality,
        schedule_cron = excluded.schedule_cron,
        interval_ms = excluded.interval_ms,
        enabled = excluded.enabled,
        config_json = excluded.config_json,
        hlc_ts = excluded.hlc_ts,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      bot.id,
      bot.name || bot.id,
      bot.kind || 'cloud',
      bot.locality || 'CloudAutonomous',
      bot.scheduleCron ?? null,
      bot.intervalMs ?? null,
      bot.enabled === false ? 0 : 1,
      JSON.stringify(bot.config || {}),
      bot.hlcTs || '',
      now,
    )
    return this.getBot(bot.id)
  }

  getBot(id) {
    const r = this.db.prepare('SELECT * FROM bots WHERE id = ?').get(id)
    if (!r) return null
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      locality: r.locality,
      scheduleCron: r.schedule_cron,
      intervalMs: r.interval_ms,
      enabled: Boolean(r.enabled),
      config: parseJsonSafe(r.config_json, {}),
      hlcTs: r.hlc_ts,
      updatedAtMs: r.updated_at_ms,
    }
  }

  listBots() {
    return this.db.prepare('SELECT * FROM bots ORDER BY id ASC').all().map(r => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      locality: r.locality,
      scheduleCron: r.schedule_cron,
      intervalMs: r.interval_ms,
      enabled: Boolean(r.enabled),
      config: parseJsonSafe(r.config_json, {}),
      hlcTs: r.hlc_ts,
      updatedAtMs: r.updated_at_ms,
    }))
  }

  upsertTrigger(t) {
    this._assertNotForgotten(t.id)
    const now = t.updatedAtMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO triggers (id, bot_id, kind, spec_json, enabled, last_fired_at_ms, next_fire_at_ms, hlc_ts, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        bot_id = excluded.bot_id,
        kind = excluded.kind,
        spec_json = excluded.spec_json,
        enabled = excluded.enabled,
        last_fired_at_ms = excluded.last_fired_at_ms,
        next_fire_at_ms = excluded.next_fire_at_ms,
        hlc_ts = excluded.hlc_ts,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      t.id,
      t.botId,
      t.kind || 'interval',
      JSON.stringify(t.spec || {}),
      t.enabled === false ? 0 : 1,
      t.lastFiredAtMs ?? null,
      t.nextFireAtMs ?? null,
      t.hlcTs || '',
      now,
    )
    return this.getTrigger(t.id)
  }

  getTrigger(id) {
    const r = this.db.prepare('SELECT * FROM triggers WHERE id = ?').get(id)
    if (!r) return null
    return {
      id: r.id,
      botId: r.bot_id,
      kind: r.kind,
      spec: parseJsonSafe(r.spec_json, {}),
      enabled: Boolean(r.enabled),
      lastFiredAtMs: r.last_fired_at_ms,
      nextFireAtMs: r.next_fire_at_ms,
      hlcTs: r.hlc_ts,
      updatedAtMs: r.updated_at_ms,
    }
  }

  listTriggers(enabledOnly = false) {
    const sql = enabledOnly ? 'SELECT * FROM triggers WHERE enabled = 1 ORDER BY id ASC' : 'SELECT * FROM triggers ORDER BY id ASC'
    return this.db.prepare(sql).all().map(r => ({
      id: r.id,
      botId: r.bot_id,
      kind: r.kind,
      spec: parseJsonSafe(r.spec_json, {}),
      enabled: Boolean(r.enabled),
      lastFiredAtMs: r.last_fired_at_ms,
      nextFireAtMs: r.next_fire_at_ms,
      hlcTs: r.hlc_ts,
      updatedAtMs: r.updated_at_ms,
    }))
  }

  upsertProspectiveTrigger(pt) {
    this._assertNotForgotten(pt.id)
    const now = pt.updatedAtMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO prospective_triggers (
        id, bot_id, cue_signature, trigger_predicate_json, compartment,
        ceiling_level, cancellation_check_query, status, expires_at_ms,
        fired_count, hlc_ts, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        bot_id = excluded.bot_id,
        cue_signature = excluded.cue_signature,
        trigger_predicate_json = excluded.trigger_predicate_json,
        compartment = excluded.compartment,
        ceiling_level = excluded.ceiling_level,
        cancellation_check_query = excluded.cancellation_check_query,
        status = excluded.status,
        expires_at_ms = excluded.expires_at_ms,
        fired_count = excluded.fired_count,
        hlc_ts = excluded.hlc_ts,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      pt.id,
      pt.botId,
      pt.cueSignature,
      JSON.stringify(pt.predicate || {}),
      pt.compartment || 'GENERAL',
      pt.ceilingLevel || 'L2',
      pt.cancellationCheckQuery ?? null,
      pt.status || 'armed',
      pt.expiresAtMs ?? null,
      pt.firedCount ?? 0,
      pt.hlcTs || '',
      pt.createdAtMs ?? now,
      now,
    )
    return this.getProspectiveTrigger(pt.id)
  }

  getProspectiveTrigger(id) {
    const r = this.db.prepare('SELECT * FROM prospective_triggers WHERE id = ?').get(id)
    if (!r) return null
    return {
      id: r.id,
      botId: r.bot_id,
      cueSignature: r.cue_signature,
      predicate: parseJsonSafe(r.trigger_predicate_json, {}),
      compartment: r.compartment,
      ceilingLevel: r.ceiling_level,
      cancellationCheckQuery: r.cancellation_check_query,
      status: r.status,
      expiresAtMs: r.expires_at_ms,
      firedCount: r.fired_count,
      hlcTs: r.hlc_ts,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    }
  }

  listArmedProspectiveTriggers(nowMs = Date.now()) {
    return this.db.prepare(`
      SELECT * FROM prospective_triggers
      WHERE status = 'armed' AND (expires_at_ms IS NULL OR expires_at_ms > ?)
      ORDER BY created_at_ms ASC
    `).all(nowMs).map(r => ({
      id: r.id,
      botId: r.bot_id,
      cueSignature: r.cue_signature,
      predicate: parseJsonSafe(r.trigger_predicate_json, {}),
      compartment: r.compartment,
      ceilingLevel: r.ceiling_level,
      cancellationCheckQuery: r.cancellation_check_query,
      status: r.status,
      expiresAtMs: r.expires_at_ms,
      firedCount: r.fired_count,
      hlcTs: r.hlc_ts,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    }))
  }

  // ---------- Missions, Runs & Handoff Envelopes ----------

  upsertMission(m) {
    const now = m.updatedAtMs ?? Date.now()
    const id = m.id || `mis_${crypto.randomUUID()}`
    this._assertNotForgotten(id)
    this.db.prepare(`
      INSERT INTO missions (
        id, bot_id, title, locality, required_capability, priority, status,
        payload_json, result_json, error_text, cancellation_check_query,
        expires_at_ms, fencing_epoch, step_index, hlc_ts, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        bot_id = excluded.bot_id,
        title = excluded.title,
        locality = excluded.locality,
        required_capability = excluded.required_capability,
        priority = excluded.priority,
        status = excluded.status,
        payload_json = excluded.payload_json,
        result_json = excluded.result_json,
        error_text = excluded.error_text,
        cancellation_check_query = excluded.cancellation_check_query,
        expires_at_ms = excluded.expires_at_ms,
        fencing_epoch = excluded.fencing_epoch,
        step_index = excluded.step_index,
        hlc_ts = excluded.hlc_ts,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      id,
      m.botId || 'default-dot',
      m.title || 'Untitled mission',
      m.locality || 'CloudAutonomous',
      m.requiredCapability ?? null,
      m.priority || 'P2',
      m.status || 'queued',
      JSON.stringify(m.payload || {}),
      m.result !== undefined && m.result !== null ? JSON.stringify(m.result) : null,
      m.errorText ?? null,
      m.cancellationCheckQuery ?? null,
      m.expiresAtMs ?? null,
      m.fencingEpoch ?? 1,
      m.stepIndex ?? 0,
      m.hlcTs || '',
      m.createdAtMs ?? now,
      now,
    )
    return this.getMission(id)
  }

  getMission(id) {
    const r = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(id)
    if (!r) return null
    return {
      id: r.id,
      botId: r.bot_id,
      title: r.title,
      locality: r.locality,
      requiredCapability: r.required_capability,
      priority: r.priority,
      status: r.status,
      payload: parseJsonSafe(r.payload_json, {}),
      result: parseJsonSafe(r.result_json, null),
      errorText: r.error_text,
      cancellationCheckQuery: r.cancellation_check_query,
      expiresAtMs: r.expires_at_ms,
      fencingEpoch: r.fencing_epoch,
      stepIndex: r.step_index,
      hlcTs: r.hlc_ts,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    }
  }

  listMissions({ status = null, limit = 100 } = {}) {
    const safeLimit = clampLimit(limit, 100)
    const rows = status
      ? this.db.prepare('SELECT * FROM missions WHERE status = ? ORDER BY created_at_ms ASC LIMIT ?').all(status, safeLimit)
      : this.db.prepare('SELECT * FROM missions ORDER BY created_at_ms DESC LIMIT ?').all(safeLimit)
    return rows.map(r => ({
      id: r.id,
      botId: r.bot_id,
      title: r.title,
      locality: r.locality,
      requiredCapability: r.required_capability,
      priority: r.priority,
      status: r.status,
      payload: parseJsonSafe(r.payload_json, {}),
      result: parseJsonSafe(r.result_json, null),
      errorText: r.error_text,
      cancellationCheckQuery: r.cancellation_check_query,
      expiresAtMs: r.expires_at_ms,
      fencingEpoch: r.fencing_epoch,
      stepIndex: r.step_index,
      hlcTs: r.hlc_ts,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    }))
  }

  createRun(run) {
    const id = run.id || `run_${crypto.randomUUID()}`
    this._assertNotForgotten(id)
    this._assertNotForgotten(run.missionId)
    this.db.prepare(`
      INSERT INTO runs (id, mission_id, bot_id, status, model_route, tokens_in, tokens_out, cost_usd, summary, output_json, started_at_ms, finished_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      run.missionId,
      run.botId,
      run.status || 'running',
      run.modelRoute ?? null,
      run.tokensIn ?? 0,
      run.tokensOut ?? 0,
      run.costUsd ?? 0,
      run.summary ?? null,
      run.output !== undefined && run.output !== null ? JSON.stringify(run.output) : null,
      run.startedAtMs ?? Date.now(),
      run.finishedAtMs ?? null,
    )
    return id
  }

  finishRun(id, patch) {
    const runRow = this.db.prepare('SELECT mission_id FROM runs WHERE id = ?').get(id)
    if (runRow?.mission_id) this._assertNotForgotten(runRow.mission_id)
    this.db.prepare(`
      UPDATE runs SET
        status = ?,
        model_route = COALESCE(?, model_route),
        tokens_in = COALESCE(?, tokens_in),
        tokens_out = COALESCE(?, tokens_out),
        cost_usd = COALESCE(?, cost_usd),
        summary = COALESCE(?, summary),
        output_json = COALESCE(?, output_json),
        finished_at_ms = ?
      WHERE id = ?
    `).run(
      patch.status || 'completed',
      patch.modelRoute ?? null,
      patch.tokensIn ?? null,
      patch.tokensOut ?? null,
      patch.costUsd ?? null,
      patch.summary ?? null,
      patch.output !== undefined ? JSON.stringify(patch.output) : null,
      patch.finishedAtMs ?? Date.now(),
      id,
    )
  }

  listRuns(limit = 50) {
    return this.db.prepare('SELECT * FROM runs ORDER BY started_at_ms DESC LIMIT ?').all(limit).map(r => ({
      id: r.id,
      missionId: r.mission_id,
      botId: r.bot_id,
      status: r.status,
      modelRoute: r.model_route,
      tokensIn: r.tokens_in,
      tokensOut: r.tokens_out,
      costUsd: r.cost_usd,
      summary: r.summary,
      output: parseJsonSafe(r.output_json, null),
      startedAtMs: r.started_at_ms,
      finishedAtMs: r.finished_at_ms,
    }))
  }

  upsertHandoffEnvelope(env) {
    const id = env.id || `hof_${crypto.randomUUID()}`
    this._assertNotForgotten(id)
    this._assertNotForgotten(env.missionId)
    const now = env.updatedAtMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO handoff_envelopes (
        id, mission_id, from_node, to_node, fencing_epoch, step_index,
        required_capability, confirmed_progress_json, open_requirements_json,
        artifact_refs_json, status, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        to_node = excluded.to_node,
        fencing_epoch = excluded.fencing_epoch,
        step_index = excluded.step_index,
        required_capability = excluded.required_capability,
        confirmed_progress_json = excluded.confirmed_progress_json,
        open_requirements_json = excluded.open_requirements_json,
        artifact_refs_json = excluded.artifact_refs_json,
        status = excluded.status,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      id,
      env.missionId,
      env.fromNode || 'cloud',
      env.toNode || 'peer',
      env.fencingEpoch ?? 1,
      env.stepIndex ?? 0,
      env.requiredCapability ?? null,
      JSON.stringify(env.confirmedProgress || []),
      JSON.stringify(env.openRequirements || []),
      JSON.stringify(env.artifactRefs || []),
      env.status || 'parked',
      env.createdAtMs ?? now,
      now,
    )
    return id
  }

  listHandoffEnvelopes(missionId = null) {
    const rows = missionId
      ? this.db.prepare('SELECT * FROM handoff_envelopes WHERE mission_id = ? ORDER BY created_at_ms DESC').all(missionId)
      : this.db.prepare('SELECT * FROM handoff_envelopes ORDER BY created_at_ms DESC LIMIT 100').all()
    return rows.map(r => ({
      id: r.id,
      missionId: r.mission_id,
      fromNode: r.from_node,
      toNode: r.to_node,
      fencingEpoch: r.fencing_epoch,
      stepIndex: r.step_index,
      requiredCapability: r.required_capability,
      confirmedProgress: parseJsonSafe(r.confirmed_progress_json, []),
      openRequirements: parseJsonSafe(r.open_requirements_json, []),
      artifactRefs: parseJsonSafe(r.artifact_refs_json, []),
      status: r.status,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    }))
  }

  // ---------- Bi-temporal Life Graph, Forensic Ledger & Tombstones ----------

  isTombstoned(entityId) {
    const row = this.db.prepare('SELECT entity_id FROM forget_tombstones WHERE entity_id = ?').get(entityId)
    return Boolean(row)
  }

  recordTombstone({ entityId, entityType = 'life_entity', compartment = 'GENERAL', reason = 'user_forget', originNode = 'cloud', hlcTs = '', deletedAtMs = Date.now() }) {
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO forget_tombstones (entity_id, entity_type, compartment, reason, origin_node, hlc_ts, deleted_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(entity_id) DO NOTHING
      `).run(entityId, entityType, compartment, reason, originNode, hlcTs, deletedAtMs)

      // Cascade purge across every stored entity table for this ID and its owned/linked
      // records (fail-closed privacy). Life Graph keeps a cleared 'forgotten' row for
      // tombstone visibility; derived quarantined proposals are removed as well.
      const idsToScrub = new Set([String(entityId)])
      const missionIds = new Set([String(entityId)])
      for (const row of this.db.prepare('SELECT id FROM missions WHERE bot_id = ?').all(entityId)) {
        missionIds.add(String(row.id))
        idsToScrub.add(String(row.id))
      }
      const triggerIds = new Set([String(entityId)])
      for (const row of this.db.prepare('SELECT id FROM triggers WHERE id = ? OR bot_id = ?').all(entityId, entityId)) {
        triggerIds.add(String(row.id))
        idsToScrub.add(String(row.id))
      }
      const prospectiveIds = new Set([String(entityId)])
      for (const row of this.db.prepare('SELECT id FROM prospective_triggers WHERE id = ? OR bot_id = ?').all(entityId, entityId)) {
        prospectiveIds.add(String(row.id))
        idsToScrub.add(String(row.id))
      }
      const runIds = new Set([String(entityId)])
      for (const row of this.db.prepare('SELECT id, mission_id, bot_id FROM runs').all()) {
        if (row.id === entityId || missionIds.has(String(row.mission_id)) || row.bot_id === entityId) {
          runIds.add(String(row.id))
          idsToScrub.add(String(row.id))
        }
      }
      const approvalIds = new Set([String(entityId)])
      for (const row of this.db.prepare('SELECT id, mission_id, bot_id, kind, payload_json FROM approvals').all()) {
        let payload = {}
        try { payload = JSON.parse(row.payload_json || '{}') } catch {}
        const soulProposalMatch = row.kind === 'soul_proposal'
          && (String(payload?.docId ?? '') === String(entityId) || String(payload?.entityId ?? '') === String(entityId))
        if (row.id === entityId || missionIds.has(String(row.mission_id)) || row.bot_id === entityId || soulProposalMatch
          || String(payload?.missionId ?? '') === String(entityId)) {
          approvalIds.add(String(row.id))
          idsToScrub.add(String(row.id))
        }
      }
      const deliveryIds = new Set([String(entityId)])
      for (const row of this.db.prepare('SELECT id, approval_id, mission_id FROM deliveries').all()) {
        if (row.id === entityId || approvalIds.has(String(row.approval_id)) || missionIds.has(String(row.mission_id))) {
          deliveryIds.add(String(row.id))
          idsToScrub.add(String(row.id))
        }
      }
      const handoffIds = new Set([String(entityId)])
      for (const row of this.db.prepare('SELECT id, mission_id FROM handoff_envelopes').all()) {
        if (row.id === entityId || missionIds.has(String(row.mission_id))) {
          handoffIds.add(String(row.id))
          idsToScrub.add(String(row.id))
        }
      }
      const proposalPrefix = `${entityId}__proposal_`
      const proposalRows = this.db.prepare('SELECT id FROM life_entities').all()
        .filter(row => String(row.id).startsWith(proposalPrefix))
      const proposalIds = new Set(proposalRows.map(row => String(row.id)))
      for (const id of proposalIds) idsToScrub.add(id)
      const edgeIds = new Set()
      for (const row of this.db.prepare('SELECT id, src_id, dst_id FROM life_edges').all()) {
        if (row.id === entityId || row.src_id === entityId || row.dst_id === entityId
          || proposalIds.has(String(row.src_id)) || proposalIds.has(String(row.dst_id))) {
          edgeIds.add(String(row.id))
          idsToScrub.add(String(row.id))
        }
      }
      this.db.prepare(`
        UPDATE life_entities
        SET status = 'forgotten', content = '', l0_abstract = '', metadata_json = '{}',
            source_events_json = '[]', base_sha256 = NULL, content_sha256 = ?, updated_at_ms = ?
        WHERE id = ?
      `).run(sha256(''), deletedAtMs, entityId)
      for (const pid of proposalIds) {
        this.db.prepare('DELETE FROM life_entities_fts WHERE entity_id = ?').run(pid)
        this.db.prepare('DELETE FROM life_entities WHERE id = ?').run(pid)
      }
      this.db.prepare('DELETE FROM life_entities_fts WHERE entity_id = ?').run(entityId)
      for (const id of edgeIds) this.db.prepare('DELETE FROM life_edges WHERE id = ?').run(id)
      this.db.prepare('DELETE FROM soul_documents WHERE doc_id = ?').run(entityId)
      this.db.prepare('DELETE FROM daily_tasks WHERE task_id = ?').run(entityId)
      this.db.prepare('DELETE FROM bots WHERE id = ?').run(entityId)
      // History is private per numeric owner, Telegram bot number and cloud Dot.
      this.db.prepare(`DELETE FROM kv_state WHERE key GLOB 'telegram_history:*:*:*'
        AND substr(key, -length(?)) = ?`).run(`:${entityId}`, `:${entityId}`)
      for (const id of triggerIds) this.db.prepare('DELETE FROM triggers WHERE id = ?').run(id)
      for (const id of prospectiveIds) this.db.prepare('DELETE FROM prospective_triggers WHERE id = ?').run(id)
      for (const id of missionIds) this.db.prepare('DELETE FROM missions WHERE id = ?').run(id)
      for (const id of runIds) this.db.prepare('DELETE FROM runs WHERE id = ?').run(id)
      for (const id of handoffIds) this.db.prepare('DELETE FROM handoff_envelopes WHERE id = ?').run(id)
      for (const id of approvalIds) this.db.prepare('DELETE FROM approvals WHERE id = ?').run(id)
      for (const id of deliveryIds) this.db.prepare('DELETE FROM deliveries WHERE id = ?').run(id)
      for (const id of idsToScrub) this.db.prepare('DELETE FROM forensic_events WHERE event_id = ?').run(id)
      this._scrubAuditEventsForEntity(idsToScrub)
      const scrubLog = this.db.prepare("UPDATE sync_log SET payload_json = '{\"forgotten\":true}' WHERE entity_id = ?")
      for (const id of idsToScrub) {
        scrubLog.run(id)
        this.scrubSyncBatchesForEntity(id)
      }
    })
  }

  _scrubAuditEventsForEntity(entityIds) {
    const ids = entityIds instanceof Set ? [...entityIds] : (Array.isArray(entityIds) ? entityIds : [entityIds])
    const idSet = new Set(ids.map(String))
    const rows = this.db.prepare('SELECT * FROM audit_events ORDER BY seq ASC').all()
    if (rows.length === 0) return
    const upd = this.db.prepare('UPDATE audit_events SET payload_json = ?, prev_hash = ?, event_hash = ? WHERE seq = ?')
    let prev = 'GENESIS'
    for (const row of rows) {
      let payloadJson = row.payload_json
      const refsEntity = idSet.has(String(row.event_id))
        || (row.subject_id !== null && row.subject_id !== undefined && idSet.has(String(row.subject_id)))
        || ids.some(id => String(payloadJson || '').includes(String(id)))
      if (refsEntity) payloadJson = '{"forgotten":true}'
      const canonical = `${prev}|${row.event_id}|${row.event_type}|${row.actor}|${row.subject_id ?? ''}|${row.created_at_ms}|${payloadJson}`
      const hash = sha256(canonical)
      if (payloadJson !== row.payload_json || row.prev_hash !== prev || row.event_hash !== hash) {
        upd.run(payloadJson, prev, hash, row.seq)
      }
      prev = hash
    }
  }

  /** Delete cached batch results that reference an entity (structurally parsed, handles escaped IDs). */
  scrubSyncBatchesForEntity(entityId) {
    const rows = this.db.prepare('SELECT batch_id, result_json FROM sync_batches').all()
    const del = this.db.prepare('DELETE FROM sync_batches WHERE batch_id = ?')
    for (const row of rows) {
      let parsed
      try {
        parsed = JSON.parse(row.result_json)
      } catch {
        if (String(row.result_json || '').includes(String(entityId))) del.run(row.batch_id)
        continue
      }
      const conflicts = Array.isArray(parsed?.conflicts) ? parsed.conflicts : []
      const rejected = Array.isArray(parsed?.rejected) ? parsed.rejected : []
      const acked = Array.isArray(parsed?.ackedKeys) ? parsed.ackedKeys : []
      const mentioned = conflicts.some((c) => {
        if (String(c?.entityId ?? '') === entityId) return true
        const proposalId = String(c?.proposalId ?? '')
        if (proposalId === entityId || proposalId.startsWith(`${entityId}__`)) return true
        const sidecarName = String(c?.sidecarName ?? c?.sidecar?.sidecarName ?? '')
        return sidecarName !== '' && sidecarName.startsWith(`${String(entityId).replace(/\.md$/i, '')}.conflict-`)
      }) || rejected.some(r => String(r?.entityId ?? '') === entityId)
        || acked.some(k => String(k).includes(String(entityId)))
      if (mentioned) del.run(row.batch_id)
    }
  }

  upsertLifeEntity(entity) {
    this._assertNotForgotten(entity.id)
    if (entity.metadata && entity.metadata.targetEntityId) {
      this._assertNotForgotten(entity.metadata.targetEntityId)
    }
    const now = entity.updatedAtMs ?? Date.now()
    const content = String(entity.content ?? '')
    const l0 = String(entity.l0Abstract ?? content.slice(0, 256))
    const contentHash = entity.contentSha256 || sha256(content)
    const trustTier = normalizeTrustTier(entity.trustTier, TRUST_TIERS.T1_VERIFIED_LOCAL)
    const tierRank = TAINT_RANK[trustTier] ?? 1
    const numericTaint = Number(entity.taintLevel)
    const taintLevel = Number.isFinite(numericTaint) ? Math.max(tierRank, numericTaint) : tierRank
    const status = entity.status || 'active'

    this.transaction(() => {
      // Monotonic trust/taint floor on overwrite: never lower an existing tier or taint level
      // (only the explicit T2_PROPOSED -> T2_CONFIRMED confirmation transition may promote).
      const existingRow = this.db.prepare('SELECT trust_tier, taint_level FROM life_entities WHERE id = ?').get(entity.id)
      let effectiveTier = trustTier
      let effectiveTaint = taintLevel
      if (existingRow) {
        const existingTier = normalizeTrustTier(existingRow.trust_tier, TRUST_TIERS.T1_VERIFIED_LOCAL)
        const existingTierRank = TAINT_RANK[existingTier] ?? 1
        const existingRawTaint = Number(existingRow.taint_level)
        const existingTaint = Number.isFinite(existingRawTaint) ? Math.max(existingTierRank, existingRawTaint) : existingTierRank
        const confirmedProposal = existingTier === TRUST_TIERS.T2_PROPOSED && effectiveTier === TRUST_TIERS.T2_CONFIRMED
        if (!confirmedProposal && existingTierRank > (TAINT_RANK[effectiveTier] ?? 1)) {
          effectiveTier = existingTier
        }
        effectiveTaint = Math.max(existingTaint, effectiveTaint, TAINT_RANK[effectiveTier] ?? 1)
      }
      this.db.prepare(`
        INSERT INTO life_entities (
          id, compartment, kind, trust_tier, taint_level, decay_class, status, revoked_by,
          l0_abstract, content, base_sha256, content_sha256, metadata_json, source_events_json,
          access_count, valid_from_ms, valid_to_ms, hlc_ts, origin_node, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          compartment = excluded.compartment,
          kind = excluded.kind,
          trust_tier = excluded.trust_tier,
          taint_level = excluded.taint_level,
          decay_class = excluded.decay_class,
          status = excluded.status,
          revoked_by = excluded.revoked_by,
          l0_abstract = excluded.l0_abstract,
          content = excluded.content,
          base_sha256 = excluded.base_sha256,
          content_sha256 = excluded.content_sha256,
          metadata_json = excluded.metadata_json,
          source_events_json = excluded.source_events_json,
          access_count = excluded.access_count,
          valid_from_ms = excluded.valid_from_ms,
          valid_to_ms = excluded.valid_to_ms,
          hlc_ts = excluded.hlc_ts,
          origin_node = excluded.origin_node,
          updated_at_ms = excluded.updated_at_ms
      `).run(
        entity.id,
        entity.compartment || 'GENERAL',
        entity.kind || 'Observation',
        effectiveTier,
        effectiveTaint,
        entity.decayClass || 'Semantic',
        status,
        entity.revokedBy ?? null,
        l0,
        content,
        entity.baseSha256 ?? null,
        contentHash,
        JSON.stringify(entity.metadata || {}),
        JSON.stringify(entity.sourceEvents || []),
        entity.accessCount ?? 1,
        entity.validFromMs ?? now,
        entity.validToMs ?? null,
        entity.hlcTs || '',
        entity.originNode || 'cloud',
        entity.createdAtMs ?? now,
        now,
      )

      // Keep FTS5 mirror synchronized (strip forgotten/revoked content)
      this.db.prepare('DELETE FROM life_entities_fts WHERE entity_id = ?').run(entity.id)
      if (status === 'active') {
        this.db.prepare('INSERT INTO life_entities_fts (entity_id, compartment, l0_abstract, content) VALUES (?, ?, ?, ?)').run(
          entity.id,
          entity.compartment || 'GENERAL',
          l0,
          content,
        )
      }
    })

    return this.getLifeEntity(entity.id)
  }

  getLifeEntity(id) {
    const r = this.db.prepare('SELECT * FROM life_entities WHERE id = ?').get(id)
    if (!r) return null
    return this._mapLifeEntity(r)
  }

  _mapLifeEntity(r) {
    return {
      id: r.id,
      compartment: r.compartment,
      kind: r.kind,
      trustTier: r.trust_tier,
      taintLevel: r.taint_level,
      decayClass: r.decay_class,
      status: r.status,
      revokedBy: r.revoked_by,
      l0Abstract: r.l0_abstract,
      content: r.content,
      baseSha256: r.base_sha256,
      contentSha256: r.content_sha256,
      metadata: parseJsonSafe(r.metadata_json, {}),
      sourceEvents: parseJsonSafe(r.source_events_json, []),
      accessCount: r.access_count,
      validFromMs: r.valid_from_ms,
      validToMs: r.valid_to_ms,
      hlcTs: r.hlc_ts,
      originNode: r.origin_node,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    }
  }

  /**
   * Prompt-safe recall: physically excludes T2_PROPOSED, T3_EXTERNAL_UNTRUSTED,
   * taint level >= 4, revoked, and forgotten entities!
   */
  queryPromptEntities({ compartment = null, search = null, limit = 20, nowMs = Date.now() } = {}) {
    let rows
    const safeLimit = clampLimit(limit, 20)
    const ftsQuery = search && search.trim() ? buildFtsQuery(search) : null
    if (ftsQuery) {
      rows = this.db.prepare(`
        SELECT e.* FROM life_entities e
        JOIN life_entities_fts f ON f.entity_id = e.id
        WHERE life_entities_fts MATCH ?
          AND e.status = 'active'
          AND e.trust_tier != 'T2_PROPOSED'
          AND e.trust_tier != 'T3_EXTERNAL_UNTRUSTED'
          AND e.taint_level < 4
          ${compartment ? 'AND e.compartment = ?' : ''}
        LIMIT ?
      `).all(...(compartment ? [ftsQuery, compartment, safeLimit * 2] : [ftsQuery, safeLimit * 2]))
    } else if (compartment) {
      rows = this.db.prepare(`
        SELECT * FROM life_entities
        WHERE status = 'active' AND trust_tier != 'T2_PROPOSED'
          AND trust_tier != 'T3_EXTERNAL_UNTRUSTED' AND taint_level < 4 AND compartment = ?
        ORDER BY updated_at_ms DESC LIMIT ?
      `).all(compartment, safeLimit * 2)
    } else {
      rows = this.db.prepare(`
        SELECT * FROM life_entities
        WHERE status = 'active' AND trust_tier != 'T2_PROPOSED'
          AND trust_tier != 'T3_EXTERNAL_UNTRUSTED' AND taint_level < 4
        ORDER BY updated_at_ms DESC LIMIT ?
      `).all(safeLimit * 2)
    }

    return rows
      .map(r => this._mapLifeEntity(r))
      .filter(e => e.trustTier !== TRUST_TIERS.T2_PROPOSED
        && e.trustTier !== TRUST_TIERS.T3_EXTERNAL_UNTRUSTED
        && Number(e.taintLevel ?? 0) < TAINT_RANK.T3_EXTERNAL_UNTRUSTED)
      .map(e => ({
        ...e,
        retentionScore: computeActrRetention({
          decayClass: e.decayClass,
          ageSec: Math.max(0, (nowMs - e.updatedAtMs) / 1000),
          accessCount: e.accessCount,
        }),
      }))
      .sort((a, b) => b.retentionScore - a.retentionScore)
      .slice(0, safeLimit)
  }

  listLifeEntities({ includeRevoked = false, includeProposed = true, limit = 200 } = {}) {
    const clauses = []
    if (!includeRevoked) clauses.push("status = 'active'")
    if (!includeProposed) clauses.push("trust_tier != 'T2_PROPOSED'")
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    return this.db.prepare(`SELECT * FROM life_entities ${where} ORDER BY updated_at_ms DESC LIMIT ?`).all(clampLimit(limit, 200)).map(r => this._mapLifeEntity(r))
  }

  upsertLifeEdge(edge) {
    const id = edge.id || `${edge.srcId}:${edge.relation}:${edge.dstId}`
    this._assertNotForgotten(id)
    this._assertNotForgotten(edge.srcId)
    this._assertNotForgotten(edge.dstId)
    const now = edge.updatedAtMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO life_edges (id, src_id, dst_id, relation, compartment, weight, status, taint_level, metadata_json, hlc_ts, origin_node, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        weight = excluded.weight,
        status = excluded.status,
        taint_level = MAX(life_edges.taint_level, excluded.taint_level),
        metadata_json = excluded.metadata_json,
        hlc_ts = excluded.hlc_ts,
        origin_node = excluded.origin_node,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      id,
      edge.srcId,
      edge.dstId,
      edge.relation,
      edge.compartment || 'GENERAL',
      edge.weight ?? 1.0,
      edge.status || 'active',
      edge.taintLevel ?? 1,
      JSON.stringify(edge.metadata || {}),
      edge.hlcTs || '',
      edge.originNode || 'cloud',
      edge.createdAtMs ?? now,
      now,
    )
    return id
  }

  appendForensicEvent(ev) {
    const id = ev.eventId || `for_${crypto.randomUUID()}`
    this._assertNotForgotten(id)
    const trustTier = normalizeTrustTier(ev.trustTier, TRUST_TIERS.T1_VERIFIED_LOCAL)
    const tierRank = TAINT_RANK[trustTier] ?? 1
    const numericTaint = Number(ev.taintLevel)
    const taintLevel = Number.isFinite(numericTaint) ? Math.max(tierRank, numericTaint) : tierRank
    const res = this.db.prepare(`
      INSERT OR IGNORE INTO forensic_events (event_id, event_type, compartment, origin_node, trust_tier, taint_level, payload_json, hlc_ts, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      ev.eventType || 'observation',
      ev.compartment || 'GENERAL',
      ev.originNode || 'cloud',
      trustTier,
      taintLevel,
      JSON.stringify(ev.payload || {}),
      ev.hlcTs || '',
      ev.createdAtMs ?? Date.now(),
    )
    return { eventId: id, inserted: res.changes > 0 }
  }

  listForensicEvents(limit = 100) {
    return this.db.prepare('SELECT * FROM forensic_events ORDER BY created_at_ms DESC LIMIT ?').all(clampLimit(limit, 100)).map(r => ({
      eventId: r.event_id,
      eventType: r.event_type,
      compartment: r.compartment,
      originNode: r.origin_node,
      trustTier: r.trust_tier,
      taintLevel: r.taint_level,
      payload: parseJsonSafe(r.payload_json, {}),
      hlcTs: r.hlc_ts,
      createdAtMs: r.created_at_ms,
    }))
  }

  // ---------- Deliveries & Approvals ----------

  recordDelivery(d) {
    const id = d.id || `del_${crypto.randomUUID()}`
    this._assertNotForgotten(id)
    this._assertNotForgotten(d.approvalId)
    this._assertNotForgotten(d.missionId)
    const now = d.createdAtMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO deliveries (id, channel, target, mission_id, approval_id, level, body, external_message_id, status, error_text, created_at_ms, sent_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        external_message_id = COALESCE(excluded.external_message_id, deliveries.external_message_id),
        status = excluded.status,
        error_text = excluded.error_text,
        sent_at_ms = COALESCE(excluded.sent_at_ms, deliveries.sent_at_ms)
    `).run(
      id,
      d.channel || 'telegram-mcp',
      String(d.target || 'me'),
      d.missionId ?? null,
      d.approvalId ?? null,
      d.level || 'L2',
      d.body || '',
      d.externalMessageId != null ? String(d.externalMessageId) : null,
      d.status || 'pending',
      d.errorText ?? null,
      now,
      d.sentAtMs ?? null,
    )
    return id
  }

  listDeliveries(limit = 50) {
    return this.db.prepare('SELECT * FROM deliveries ORDER BY created_at_ms DESC LIMIT ?').all(clampLimit(limit, 50)).map(r => ({
      id: r.id,
      channel: r.channel,
      target: r.target,
      missionId: r.mission_id,
      approvalId: r.approval_id,
      level: r.level,
      body: r.body,
      externalMessageId: r.external_message_id,
      status: r.status,
      errorText: r.error_text,
      createdAtMs: r.created_at_ms,
      sentAtMs: r.sent_at_ms,
    }))
  }

  upsertApproval(ap) {
    const id = ap.id || `apr_${crypto.randomUUID().slice(0, 8)}`
    this._assertNotForgotten(id)
    this._assertNotForgotten(ap.missionId)
    const now = ap.updatedAtMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO approvals (
        id, mission_id, bot_id, kind, title, summary, payload_json,
        status, decision_by, decision_note, snooze_until_ms, message_id,
        hlc_ts, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        decision_by = COALESCE(excluded.decision_by, approvals.decision_by),
        decision_note = COALESCE(excluded.decision_note, approvals.decision_note),
        snooze_until_ms = excluded.snooze_until_ms,
        message_id = COALESCE(excluded.message_id, approvals.message_id),
        hlc_ts = excluded.hlc_ts,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      id,
      ap.missionId ?? null,
      ap.botId ?? null,
      ap.kind || 'action',
      ap.title || 'Approval required',
      ap.summary || '',
      JSON.stringify(ap.payload || {}),
      ap.status || 'pending',
      ap.decisionBy ?? null,
      ap.decisionNote ?? null,
      ap.snoozeUntilMs ?? null,
      ap.messageId != null ? String(ap.messageId) : null,
      ap.hlcTs || '',
      ap.createdAtMs ?? now,
      now,
    )
    return this.getApproval(id)
  }

  getApproval(id) {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id)
    if (!r) return null
    return {
      id: r.id,
      missionId: r.mission_id,
      botId: r.bot_id,
      kind: r.kind,
      title: r.title,
      summary: r.summary,
      payload: parseJsonSafe(r.payload_json, {}),
      status: r.status,
      decisionBy: r.decision_by,
      decisionNote: r.decision_note,
      snoozeUntilMs: r.snooze_until_ms,
      messageId: r.message_id,
      hlcTs: r.hlc_ts,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    }
  }

  listApprovals({ status = null, limit = 50 } = {}) {
    const safeLimit = clampLimit(limit, 50)
    const rows = status
      ? this.db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at_ms DESC LIMIT ?').all(status, safeLimit)
      : this.db.prepare('SELECT * FROM approvals ORDER BY created_at_ms DESC LIMIT ?').all(safeLimit)
    return rows.map(r => ({
      id: r.id,
      missionId: r.mission_id,
      botId: r.bot_id,
      kind: r.kind,
      title: r.title,
      summary: r.summary,
      payload: parseJsonSafe(r.payload_json, {}),
      status: r.status,
      decisionBy: r.decision_by,
      decisionNote: r.decision_note,
      snoozeUntilMs: r.snooze_until_ms,
      messageId: r.message_id,
      hlcTs: r.hlc_ts,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    }))
  }

  /** Move due snoozed approvals back to pending so they do not disappear forever. */
  resumeDueSnoozedApprovals(nowMs = Date.now()) {
    const rows = this.db.prepare(
      "SELECT id FROM approvals WHERE status = 'snoozed' AND snooze_until_ms IS NOT NULL AND snooze_until_ms <= ?",
    ).all(nowMs)
    if (rows.length === 0) return []
    const upd = this.db.prepare("UPDATE approvals SET status = 'pending', snooze_until_ms = NULL, updated_at_ms = ? WHERE id = ?")
    this.transaction(() => {
      for (const row of rows) upd.run(nowMs, row.id)
    })
    return rows.map(r => r.id)
  }

  // ---------- SOUL Documents & Daily Tasks ----------

  getSoulDocument(docId = 'SOUL.md') {
    const r = this.db.prepare('SELECT * FROM soul_documents WHERE doc_id = ?').get(docId)
    if (!r) return null
    return {
      docId: r.doc_id,
      content: r.content,
      sha256: r.sha256,
      baseSha256: r.base_sha256,
      hlcTs: r.hlc_ts,
      originNode: r.origin_node,
      trustTier: r.trust_tier,
      conflicts: parseJsonSafe(r.conflicts_json, []),
      updatedAtMs: r.updated_at_ms,
    }
  }

  saveSoulDocument(doc) {
    this._assertNotForgotten(doc.docId || 'SOUL.md')
    const now = doc.updatedAtMs ?? Date.now()
    const content = String(doc.content ?? '')
    const hash = doc.sha256 || sha256(content)
    this.db.prepare(`
      INSERT INTO soul_documents (doc_id, content, sha256, base_sha256, hlc_ts, origin_node, trust_tier, conflicts_json, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(doc_id) DO UPDATE SET
        content = excluded.content,
        sha256 = excluded.sha256,
        base_sha256 = excluded.base_sha256,
        hlc_ts = excluded.hlc_ts,
        origin_node = excluded.origin_node,
        trust_tier = excluded.trust_tier,
        conflicts_json = excluded.conflicts_json,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      doc.docId || 'SOUL.md',
      content,
      hash,
      doc.baseSha256 ?? null,
      doc.hlcTs || '',
      doc.originNode || 'peer',
      normalizeTrustTier(doc.trustTier, TRUST_TIERS.T0_USER_EXPLICIT),
      JSON.stringify(doc.conflicts || []),
      now,
    )
    return this.getSoulDocument(doc.docId || 'SOUL.md')
  }

  getDailyTask(taskId) {
    const r = this.db.prepare('SELECT * FROM daily_tasks WHERE task_id = ?').get(taskId)
    if (!r) return null
    return {
      taskId: r.task_id,
      dateKey: r.date_key,
      title: r.title,
      notes: r.notes,
      status: r.status,
      priority: r.priority,
      schedule: parseJsonSafe(r.schedule_json, null),
      tags: parseJsonSafe(r.tags_json, []),
      hlcTs: r.hlc_ts,
      fieldHlcs: parseJsonSafe(r.field_hlcs_json, {}),
      originNode: r.origin_node,
      updatedAtMs: r.updated_at_ms,
    }
  }

  upsertDailyTask(task) {
    this._assertNotForgotten(task.taskId)
    const now = task.updatedAtMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO daily_tasks (task_id, date_key, title, notes, status, priority, schedule_json, tags_json, hlc_ts, field_hlcs_json, origin_node, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        date_key = excluded.date_key,
        title = excluded.title,
        notes = excluded.notes,
        status = excluded.status,
        priority = excluded.priority,
        schedule_json = excluded.schedule_json,
        tags_json = excluded.tags_json,
        hlc_ts = excluded.hlc_ts,
        field_hlcs_json = excluded.field_hlcs_json,
        origin_node = excluded.origin_node,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      task.taskId,
      task.dateKey || new Date(now).toISOString().slice(0, 10),
      task.title || 'Untitled task',
      task.notes || '',
      task.status || 'open',
      task.priority || 'normal',
      task.schedule ? JSON.stringify(task.schedule) : null,
      JSON.stringify(task.tags || []),
      task.hlcTs || '',
      JSON.stringify(task.fieldHlcs || {}),
      task.originNode || 'cloud',
      now,
    )
    return this.getDailyTask(task.taskId)
  }

  // ---------- Sync Log & Batches ----------

  getHeadServerSeq() {
    const r = this.db.prepare('SELECT MAX(server_seq) AS seq FROM sync_log').get()
    return Number(r?.seq ?? 0)
  }

  hasSyncIdempotencyKey(key) {
    const r = this.db.prepare('SELECT server_seq FROM sync_log WHERE idempotency_key = ?').get(key)
    return r ? Number(r.server_seq) : null
  }

  appendSyncLog({ idempotencyKey, entityType, entityId, compartment = 'GENERAL', op, payload, hlcTs, originNode, createdAtMs = Date.now() }) {
    const existing = this.hasSyncIdempotencyKey(idempotencyKey)
    if (existing !== null) return existing
    const info = this.db.prepare(`
      INSERT INTO sync_log (idempotency_key, entity_type, entity_id, compartment, op, payload_json, hlc_ts, origin_node, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      idempotencyKey,
      entityType,
      entityId,
      compartment,
      op,
      JSON.stringify(payload ?? {}),
      hlcTs || '',
      originNode || 'cloud',
      createdAtMs,
    )
    return Number(info.lastInsertRowid)
  }

  pullSyncLog({ sinceSeq = 0, limit = 500, excludeNodeId = null } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 500))
    const rows = excludeNodeId
      ? this.db.prepare(`
          SELECT * FROM sync_log
          WHERE server_seq > ? AND origin_node != ?
          ORDER BY server_seq ASC LIMIT ?
        `).all(sinceSeq, excludeNodeId, safeLimit + 1)
      : this.db.prepare(`
          SELECT * FROM sync_log
          WHERE server_seq > ?
          ORDER BY server_seq ASC LIMIT ?
        `).all(sinceSeq, safeLimit + 1)

    const hasMore = rows.length > safeLimit
    const slice = hasMore ? rows.slice(0, safeLimit) : rows
    return {
      changes: slice.map(r => ({
        serverSeq: r.server_seq,
        idempotencyKey: r.idempotency_key,
        entityType: r.entity_type,
        entityId: r.entity_id,
        compartment: r.compartment,
        op: r.op,
        payload: parseJsonSafe(r.payload_json, {}),
        hlcTs: r.hlc_ts,
        originNode: r.origin_node,
        createdAtMs: r.created_at_ms,
      })),
      headSeq: this.getHeadServerSeq(),
      hasMore,
    }
  }

  getSyncBatch(batchId) {
    const r = this.db.prepare('SELECT result_json FROM sync_batches WHERE batch_id = ?').get(batchId)
    return r ? parseJsonSafe(r.result_json, null) : null
  }

  saveSyncBatch(batchId, nodeId, result, createdAtMs = Date.now()) {
    this.db.prepare(`
      INSERT OR IGNORE INTO sync_batches (batch_id, node_id, result_json, created_at_ms)
      VALUES (?, ?, ?, ?)
    `).run(batchId, nodeId, JSON.stringify(result), createdAtMs)
  }

  /** Clean WAL checkpoint & close for graceful SIGTERM shutdown. */
  close() {
    if (this.closed) return
    this.closed = true
    try {
      if (this.dbPath !== ':memory:') {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      }
    } catch {
      // Best-effort WAL flush
    }
    this.db.close()
  }
}

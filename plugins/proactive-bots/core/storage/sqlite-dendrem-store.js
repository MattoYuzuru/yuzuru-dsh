/**
 * Native `node:sqlite` (`DatabaseSync`) DendrEM Dual-Layer Store (WAL + FTS5 + Warm Vectors <= 50K).
 *
 * Implements the empirically constrained DendrEM storage architecture:
 *  - Layer A: append-only `forensic_events` (immutable ground truth + JSONL export mirror)
 *  - Layer B: rebuildable `life_entities`, `life_edges` (bi-temporal valid/tx coordinates,
 *    revoked_by, supersedes_id, trust_tier, tainted, compartment, sync_policy, decay_class,
 *    proof_count, provenance_json), `life_edges_fts` (FTS5), `warm_vectors` capped at
 *    `MAX_ACTIVE_VECTORS = 50_000` with explicit 2-table SQL rescoring + `cold_archive_index`,
 *    `forget_tombstones` (anti-zombie!), `prospective_triggers` (<2ms zero-token matching),
 *    `bot_memory_records`, `cross_bot_grants`, and `memory_snapshots` (1-click Dreamer rollback).
 */

import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MAX_ACTIVE_VECTORS, COLD_ARCHIVE_INDEX_MAX_BYTES } from '../domain/defaults.js';
import { PolicyDeniedError } from '../shared/errors.js';
import {
  canonicalJson,
  computeDeterministicEmbedding,
  cosineSimilarity,
  sha256Hex,
} from '../shared/hash.js';
import { createEventId, createSnapshotId } from '../shared/ids.js';

function packFloat32(vec) {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function unpackFloat32(buf) {
  if (!buf) return null;
  const u8 = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return new Float32Array(copy.buffer);
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function escapeFtsQuery(query) {
  const tokens = String(query ?? '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
  if (tokens.length === 0) return '';
  return tokens.map(t => `"${t.replace(/"/g, '')}"*`).join(' OR ');
}

export class SqliteDendremStore {
  /**
   * @param {object} [options]
   * @param {string} [options.dbPath] - File path or ':memory:'
   * @param {string | null} [options.forensicJsonlPath] - Optional append-only JSONL mirror path
   * @param {boolean} [options.exclusiveLocking] - Set PRAGMA locking_mode=EXCLUSIVE strictly BEFORE WAL (DendrEM SQLCipher rule)
   * @param {number} [options.maxActiveVectors] - Defaults to MAX_ACTIVE_VECTORS (50_000)
   * @param {number} [options.coldIndexMaxBytes] - Defaults to 50 KiB
   * @param {() => Date} [options.clock]
   */
  constructor({
    dbPath = ':memory:',
    forensicJsonlPath = null,
    exclusiveLocking = false,
    maxActiveVectors = MAX_ACTIVE_VECTORS,
    coldIndexMaxBytes = COLD_ARCHIVE_INDEX_MAX_BYTES,
    clock = () => new Date(),
  } = {}) {
    this.dbPath = dbPath;
    this.forensicJsonlPath = forensicJsonlPath;
    this.maxActiveVectors = Math.max(1, Math.min(MAX_ACTIVE_VECTORS, maxActiveVectors));
    this.coldIndexMaxBytes = coldIndexMaxBytes;
    this.clock = clock;
    this._txDepth = 0;

    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    if (forensicJsonlPath) {
      mkdirSync(dirname(forensicJsonlPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this._configurePragmas(exclusiveLocking);
    this._initSchema();
    this._initRecallIndex();
  }

  _configurePragmas(exclusiveLocking) {
    // DendrEM hardening rule: if exclusive locking is requested, enable it BEFORE WAL.
    if (exclusiveLocking && this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA locking_mode = EXCLUSIVE;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA wal_autocheckpoint = 1000;');
    }
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
  }

  _runInTransaction(fn) {
    if (this._txDepth > 0) {
      // Parent operations may handle individual rejected facts. Keep those
      // writes and their mirrored events out of the committed outer turn.
      const savepoint = `dendrem_${this._txDepth}`;
      const pending = this._pendingMirror.length;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      this._txDepth += 1;
      try {
        const value = fn();
        this.db.exec(`RELEASE ${savepoint}`);
        return value;
      } catch (error) {
        this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
        this._pendingMirror.length = pending;
        throw error;
      } finally {
        this._txDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE;');
    this._txDepth = 1;
    this._pendingMirror = [];
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      // Never publish records from a rolled-back transaction. SQLite is authoritative.
      if (this._pendingMirror.length) {
        try {
          appendFileSync(this.forensicJsonlPath, this._pendingMirror.join(''), 'utf8');
        } catch {
          this.mirrorWriteFailed = true;
        }
      }
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    } finally {
      this._txDepth = 0;
      this._pendingMirror = null;
    }
  }

  _initSchema() {
    this.db.exec(`
      -- Layer A: Immutable Append-Only Forensic Ledger (Ground Truth)
      CREATE TABLE IF NOT EXISTS forensic_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        timestamp TEXT NOT NULL,
        actor TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        compartment TEXT NOT NULL DEFAULT 'INTERNAL',
        trust_tier TEXT NOT NULL DEFAULT 'T1_VERIFIED_LOCAL',
        tainted INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        prev_hash TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_forensic_bot_ts ON forensic_events(bot_id, timestamp);

      -- Layer B: Rebuildable Life Graph Entities
      CREATE TABLE IF NOT EXISTS life_entities (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        domain_slice TEXT NOT NULL DEFAULT 'personal',
        compartment TEXT NOT NULL DEFAULT 'INTERNAL',
        sync_policy TEXT NOT NULL DEFAULT 'cloud_mirror',
        trust_tier TEXT NOT NULL DEFAULT 'T2_PROPOSED',
        tainted INTEGER NOT NULL DEFAULT 0,
        decay_class TEXT NOT NULL DEFAULT 'Semantic',
        proof_count INTEGER NOT NULL DEFAULT 1,
        access_count INTEGER NOT NULL DEFAULT 1,
        summary TEXT NOT NULL,
        attributes_json TEXT NOT NULL DEFAULT '{}',
        sensitivity TEXT NOT NULL DEFAULT 'scoped_domain',
        status TEXT NOT NULL DEFAULT 'proposed',
        confidence REAL NOT NULL DEFAULT 0.7,
        half_life_days REAL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        created_at TEXT NOT NULL,
        expired_at TEXT,
        revoked_by TEXT,
        supersedes_id TEXT,
        last_reinforced_at TEXT NOT NULL,
        last_accessed_at TEXT NOT NULL,
        provenance_json TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_entities_slice_comp ON life_entities(domain_slice, compartment, status);
      CREATE INDEX IF NOT EXISTS idx_entities_name ON life_entities(canonical_name);

      -- Layer B: Bi-Temporal Life Graph Edges
      CREATE TABLE IF NOT EXISTS life_edges (
        id TEXT PRIMARY KEY,
        from_entity_id TEXT NOT NULL,
        to_entity_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        domain_slice TEXT NOT NULL DEFAULT 'personal',
        compartment TEXT NOT NULL DEFAULT 'INTERNAL',
        sync_policy TEXT NOT NULL DEFAULT 'cloud_mirror',
        trust_tier TEXT NOT NULL DEFAULT 'T2_PROPOSED',
        tainted INTEGER NOT NULL DEFAULT 0,
        decay_class TEXT NOT NULL DEFAULT 'Semantic',
        proof_count INTEGER NOT NULL DEFAULT 1,
        access_count INTEGER NOT NULL DEFAULT 1,
        weight REAL NOT NULL DEFAULT 0.7,
        confidence REAL NOT NULL DEFAULT 0.7,
        status TEXT NOT NULL DEFAULT 'proposed',
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        created_at TEXT NOT NULL,
        expired_at TEXT,
        revoked_by TEXT,
        supersedes_id TEXT,
        exclusivity_key TEXT,
        polarity TEXT NOT NULL DEFAULT 'positive',
        provenance_json TEXT NOT NULL DEFAULT '{}',
        last_accessed_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_edges_from_rel ON life_edges(from_entity_id, relation, revoked_by);
      CREATE INDEX IF NOT EXISTS idx_edges_to ON life_edges(to_entity_id, revoked_by);
      CREATE INDEX IF NOT EXISTS idx_edges_comp ON life_edges(compartment, sync_policy, status);

      -- FTS5 Full-Text Index over Life Graph Edges
      CREATE VIRTUAL TABLE IF NOT EXISTS life_edges_fts USING fts5(
        edge_id UNINDEXED,
        from_entity_id UNINDEXED,
        to_entity_id UNINDEXED,
        relation,
        summary_text,
        compartment UNINDEXED
      );

      -- Warm Vector Table (Hard-capped at MAX_ACTIVE_VECTORS = 50,000)
      CREATE TABLE IF NOT EXISTS warm_vectors (
        record_id TEXT PRIMARY KEY,
        record_kind TEXT NOT NULL,
        compartment TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        salience REAL NOT NULL DEFAULT 0.5,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_warm_vec_evict ON warm_vectors(salience ASC, updated_at ASC);

      -- Cold Archive Index (overflow from warm_vectors; bounded < 50 KiB)
      CREATE TABLE IF NOT EXISTS cold_archive_index (
        record_id TEXT PRIMARY KEY,
        record_kind TEXT NOT NULL,
        compartment TEXT NOT NULL,
        l0_abstract TEXT NOT NULL,
        archived_at TEXT NOT NULL,
        byte_size INTEGER NOT NULL DEFAULT 0
      );

      -- Anti-Zombie Forget Tombstones
      CREATE TABLE IF NOT EXISTS forget_tombstones (
        target_id TEXT PRIMARY KEY,
        content_hash TEXT,
        reason TEXT NOT NULL DEFAULT 'user_forget',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tombstones_hash ON forget_tombstones(content_hash);

      -- Zero-Token Prospective Triggers (<2ms indexed matching)
      CREATE TABLE IF NOT EXISTS prospective_triggers (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        cue_signature TEXT NOT NULL,
        cue_keywords_json TEXT NOT NULL DEFAULT '[]',
        trigger_predicate_json TEXT NOT NULL DEFAULT '{}',
        compartment TEXT NOT NULL DEFAULT 'INTERNAL',
        expires_at TEXT,
        cancellation_check_query TEXT,
        linked_edge_ids_json TEXT NOT NULL DEFAULT '[]',
        ceiling_level TEXT NOT NULL DEFAULT 'I3',
        status TEXT NOT NULL DEFAULT 'armed',
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        fired_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_ptrig_status_bot ON prospective_triggers(status, bot_id);
      CREATE INDEX IF NOT EXISTS idx_ptrig_cue ON prospective_triggers(cue_signature, status);

      -- Per-Bot Isolated Memory Records
      CREATE TABLE IF NOT EXISTS bot_memory_records (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        layer TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        compartment TEXT NOT NULL DEFAULT 'INTERNAL',
        sync_policy TEXT NOT NULL DEFAULT 'cloud_mirror',
        trust_tier TEXT NOT NULL DEFAULT 'T1_VERIFIED_LOCAL',
        tainted INTEGER NOT NULL DEFAULT 0,
        decay_class TEXT NOT NULL DEFAULT 'Semantic',
        token_estimate INTEGER NOT NULL DEFAULT 1,
        importance REAL NOT NULL DEFAULT 0.5,
        access_count INTEGER NOT NULL DEFAULT 1,
        source_run_id TEXT,
        lineage_json TEXT NOT NULL DEFAULT '[]',
        last_accessed_at TEXT NOT NULL,
        expires_at TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_botmem_bot_layer ON bot_memory_records(bot_id, layer, pinned);

      -- Cross-Bot Memory Grants (Default-Deny)
      CREATE TABLE IF NOT EXISTS cross_bot_grants (
        id TEXT PRIMARY KEY,
        requester_bot_id TEXT NOT NULL,
        target_bot_id TEXT NOT NULL,
        layers_json TEXT NOT NULL,
        life_graph_slices_json TEXT NOT NULL DEFAULT '[]',
        allowed_compartments_json TEXT NOT NULL DEFAULT '["PUBLIC","INTERNAL"]',
        scope TEXT NOT NULL DEFAULT 'one_shot',
        expires_at TEXT,
        granted_by TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        revoked INTEGER NOT NULL DEFAULT 0,
        used_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_grants_req ON cross_bot_grants(requester_bot_id, target_bot_id, revoked);

      -- Immutable Memory Snapshots (1-Click Nightly Dreamer Rollback)
      CREATE TABLE IF NOT EXISTS memory_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        state_hash TEXT NOT NULL,
        snapshot_json TEXT NOT NULL
      );
    `);
  }

  // The external-content index stores tokens, not a second copy of the conversation.
  // Existing installs are backfilled once; triggers cover every writer, including rollback.
  _initRecallIndex() {
    this._runInTransaction(() => {
      const firstUse = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='bot_memory_fts'").get();
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_memory_fts USING fts5(
          title, content, tags_json, content='bot_memory_records', content_rowid='rowid'
        );
        CREATE TRIGGER IF NOT EXISTS bot_memory_ai AFTER INSERT ON bot_memory_records BEGIN
          INSERT INTO bot_memory_fts(rowid,title,content,tags_json) VALUES(new.rowid,new.title,new.content,new.tags_json);
        END;
        CREATE TRIGGER IF NOT EXISTS bot_memory_ad AFTER DELETE ON bot_memory_records BEGIN
          INSERT INTO bot_memory_fts(bot_memory_fts,rowid,title,content,tags_json) VALUES('delete',old.rowid,old.title,old.content,old.tags_json);
        END;
        CREATE TRIGGER IF NOT EXISTS bot_memory_au AFTER UPDATE OF title, content, tags_json ON bot_memory_records BEGIN
          INSERT INTO bot_memory_fts(bot_memory_fts,rowid,title,content,tags_json) VALUES('delete',old.rowid,old.title,old.content,old.tags_json);
          INSERT INTO bot_memory_fts(rowid,title,content,tags_json) VALUES(new.rowid,new.title,new.content,new.tags_json);
        END;
        CREATE TABLE IF NOT EXISTS memory_suppressions (
          kind TEXT NOT NULL, target_id TEXT NOT NULL, PRIMARY KEY(kind, target_id)
        );
        CREATE TABLE IF NOT EXISTS memory_evidence (
          edge_id TEXT NOT NULL, bot_id TEXT NOT NULL, episode_id TEXT NOT NULL, run_id TEXT,
          PRIMARY KEY(edge_id, episode_id)
        );
        -- Dreams are overlays on live, trusted episodes. They never alter source text.
        CREATE TABLE IF NOT EXISTS dream_schedules (
          bot_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, daily_time TEXT NOT NULL,
          local_only INTEGER NOT NULL, last_day TEXT, digest TEXT
        );
        CREATE TABLE IF NOT EXISTS dream_modes (
          bot_id TEXT PRIMARY KEY REFERENCES dream_schedules(bot_id) ON DELETE CASCADE,
          mode TEXT NOT NULL CHECK(mode IN ('full','format')), salt TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS dream_inputs (
          ordinal INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL,
          record_id TEXT NOT NULL UNIQUE REFERENCES bot_memory_records(id) ON DELETE CASCADE,
          fingerprint TEXT NOT NULL, signals TEXT NOT NULL, counters TEXT NOT NULL, local_only INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_dream_inputs ON dream_inputs(bot_id, ordinal);
        -- Minimal lifetime and scope bound at trusted ingress. The worker
        -- never queries the underlying private episode, even for metadata.
        CREATE TABLE IF NOT EXISTS dream_observations (
          record_id TEXT PRIMARY KEY REFERENCES dream_inputs(record_id) ON DELETE CASCADE,
          mode TEXT NOT NULL CHECK(mode IN ('full','format')), created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
          bot_id TEXT
        );
        CREATE TABLE IF NOT EXISTS dream_reviews (
          id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, rule TEXT, status TEXT NOT NULL,
          reviewed_at TEXT NOT NULL, expires_at TEXT, proof TEXT, votes TEXT,
          last_input INTEGER NOT NULL, local_only INTEGER NOT NULL, undone_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dream_reviews ON dream_reviews(bot_id, status, rule);
        CREATE INDEX IF NOT EXISTS idx_dream_history ON dream_reviews(bot_id);
        CREATE INDEX IF NOT EXISTS idx_dream_applied ON dream_reviews(bot_id, expires_at) WHERE status='applied';
        CREATE INDEX IF NOT EXISTS idx_dream_rejected ON dream_reviews(bot_id, rule, last_input) WHERE status='rejected';
        CREATE TABLE IF NOT EXISTS dream_links (
          review_id TEXT NOT NULL REFERENCES dream_reviews(id) ON DELETE CASCADE,
          record_id TEXT NOT NULL REFERENCES dream_inputs(record_id) ON DELETE CASCADE,
          PRIMARY KEY (record_id, review_id)
        );
        CREATE INDEX IF NOT EXISTS idx_dream_links_review ON dream_links(review_id);
        -- A rewritten, corrected or forgotten episode is no longer evidence. Keep
        -- only the occurrence of a review and an explicit owner's opt-out.
        CREATE TRIGGER IF NOT EXISTS dream_input_retire BEFORE DELETE ON dream_inputs BEGIN
          UPDATE dream_reviews SET status=CASE WHEN status='undone' THEN status ELSE 'retired' END,
            rule=CASE WHEN status='undone' THEN rule END, proof=NULL, votes=NULL
            WHERE id IN (SELECT review_id FROM dream_links WHERE record_id=old.record_id);
        END;
        CREATE TRIGGER IF NOT EXISTS dream_record_change AFTER UPDATE OF
          content, bot_id, layer, tags_json, source_run_id, compartment, trust_tier, tainted, sync_policy, expires_at
          ON bot_memory_records BEGIN
          DELETE FROM dream_inputs WHERE record_id=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS dream_record_suppress AFTER INSERT ON memory_suppressions
          WHEN new.kind='record' BEGIN
          DELETE FROM dream_inputs WHERE record_id=new.target_id;
        END;
        CREATE INDEX IF NOT EXISTS idx_mem_evidence_episode ON memory_evidence(episode_id);
        CREATE INDEX IF NOT EXISTS idx_mem_evidence_bot ON memory_evidence(bot_id,run_id);
        CREATE INDEX IF NOT EXISTS idx_botmem_run ON bot_memory_records(bot_id,source_run_id);
        CREATE INDEX IF NOT EXISTS idx_botmem_date ON bot_memory_records(bot_id,created_at);
      `);
      // Index the consented time window per bot, without reading any private
      // episodes. Older writers omit bot_id; keep their inserts discoverable.
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('dream_observations') WHERE name='bot_id'").get()) {
        this.db.exec(`
          ALTER TABLE dream_observations ADD COLUMN bot_id TEXT;
          UPDATE dream_observations SET bot_id=(SELECT bot_id FROM dream_inputs i WHERE i.record_id=dream_observations.record_id);
        `);
      }
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS dream_observation_owner AFTER INSERT ON dream_observations
          WHEN new.bot_id IS NULL BEGIN
          UPDATE dream_observations SET bot_id=(SELECT bot_id FROM dream_inputs WHERE record_id=new.record_id)
            WHERE rowid=new.rowid;
        END;
        CREATE INDEX IF NOT EXISTS idx_dream_window ON dream_observations(bot_id, mode, created_at);
      `);
      if (firstUse) this.db.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild')");
    });
  }

  findTurn(botId, runId) {
    if (!botId || !runId) return null;
    return this._hydrateBotMemory(this.db.prepare(`
      SELECT * FROM bot_memory_records WHERE bot_id=? AND source_run_id=?
      AND layer='episodic_run' AND instr(tags_json,'"conversation_turn"')>0 LIMIT 1
    `).get(botId, runId));
  }

  suppressHistory(botId, runId) {
    if (!botId || !runId) return;
    this.db.prepare("INSERT OR IGNORE INTO memory_suppressions VALUES ('run',?)").run(sha256Hex([botId, runId]));
    this.db.prepare(`DELETE FROM dream_inputs WHERE record_id IN
      (SELECT id FROM bot_memory_records WHERE bot_id=? AND source_run_id=?)`).run(botId, runId);
  }

  isHistorySuppressed(botId, runId) {
    return Boolean(botId && runId && this.db.prepare(
      "SELECT 1 FROM memory_suppressions WHERE kind='run' AND target_id=?",
    ).get(sha256Hex([botId, runId])));
  }

  getJournalMode() {
    const row = this.db.prepare('PRAGMA journal_mode;').get();
    return row?.journal_mode ?? Object.values(row ?? {})[0] ?? 'memory';
  }

  // ---------------------------------------------------------------------------
  // Layer A: Append-Only Forensic Ledger + JSONL Export Mirror
  // ---------------------------------------------------------------------------

  appendForensicEvent({
    actor = 'governor',
    botId = 'system',
    eventType,
    compartment = 'INTERNAL',
    trustTier = 'T1_VERIFIED_LOCAL',
    tainted = false,
    payload = {},
    timestamp = this.clock().toISOString(),
  }) {
    const prev = this.db.prepare('SELECT content_hash FROM forensic_events ORDER BY seq DESC LIMIT 1').get();
    const prevHash = prev?.content_hash ?? '0'.repeat(64);
    const eventId = createEventId();
    const payloadJson = canonicalJson(payload);
    const contentHash = sha256Hex(canonicalJson({
      eventId,
      timestamp,
      actor,
      botId,
      eventType,
      compartment,
      trustTier,
      tainted: Boolean(tainted),
      payloadJson,
      prevHash,
    }));

    this.db.prepare(`
      INSERT INTO forensic_events (
        event_id, timestamp, actor, bot_id, event_type,
        compartment, trust_tier, tainted, payload_json, content_hash, prev_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventId,
      timestamp,
      actor,
      botId,
      eventType,
      compartment,
      trustTier,
      tainted ? 1 : 0,
      payloadJson,
      contentHash,
      prevHash,
    );

    const record = {
      eventId,
      timestamp,
      actor,
      botId,
      eventType,
      compartment,
      trustTier,
      tainted: Boolean(tainted),
      payload,
      contentHash,
      prevHash,
    };

    if (this.forensicJsonlPath) {
      const line = `${JSON.stringify(record)}\n`;
      if (this._txDepth) this._pendingMirror.push(line);
      else appendFileSync(this.forensicJsonlPath, line, 'utf8');
    }
    return record;
  }

  listForensicEvents({ botId = null, eventType = null, limit = 1000 } = {}) {
    let sql = 'SELECT * FROM forensic_events WHERE 1=1';
    const params = [];
    if (botId) {
      sql += ' AND bot_id = ?';
      params.push(botId);
    }
    if (eventType) {
      sql += ' AND event_type = ?';
      params.push(eventType);
    }
    sql += ' ORDER BY seq ASC LIMIT ?';
    params.push(limit);

    return this.db.prepare(sql).all(...params).map(row => ({
      seq: row.seq,
      eventId: row.event_id,
      timestamp: row.timestamp,
      actor: row.actor,
      botId: row.bot_id,
      eventType: row.event_type,
      compartment: row.compartment,
      trustTier: row.trust_tier,
      tainted: Boolean(row.tainted),
      payload: safeJsonParse(row.payload_json, {}),
      contentHash: row.content_hash,
      prevHash: row.prev_hash,
    }));
  }

  exportForensicJsonl() {
    const events = this.listForensicEvents({ limit: 1_000_000 });
    return events.map(e => JSON.stringify(e)).join('\n');
  }

  // ---------------------------------------------------------------------------
  // Forget Tombstones (Anti-Zombie Protection)
  // ---------------------------------------------------------------------------

  addTombstone(targetId, { contentHash = null, reason = 'user_forget' } = {}) {
    const nowIso = this.clock().toISOString();
    this.db.prepare(`
      INSERT OR REPLACE INTO forget_tombstones (target_id, content_hash, reason, created_at)
      VALUES (?, ?, ?, ?)
    `).run(targetId, contentHash, reason, nowIso);
  }

  isTombstoned(targetId, contentHash = null) {
    if (targetId) {
      const byId = this.db.prepare('SELECT target_id FROM forget_tombstones WHERE target_id = ?').get(targetId);
      if (byId) return true;
    }
    if (contentHash) {
      const byHash = this.db.prepare('SELECT target_id FROM forget_tombstones WHERE content_hash = ?').get(contentHash);
      if (byHash) return true;
    }
    return false;
  }

  listTombstones() {
    return this.db.prepare('SELECT * FROM forget_tombstones ORDER BY created_at DESC').all().map(r => ({
      targetId: r.target_id,
      contentHash: r.content_hash,
      reason: r.reason,
      createdAt: r.created_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // Entities CRUD
  // ---------------------------------------------------------------------------

  upsertEntity(entity) {
    this.db.prepare(`
      INSERT INTO life_entities (
        id, kind, canonical_name, aliases_json, domain_slice,
        compartment, sync_policy, trust_tier, tainted, decay_class,
        proof_count, access_count, summary, attributes_json, sensitivity,
        status, confidence, half_life_days, valid_from, valid_to,
        created_at, expired_at, revoked_by, supersedes_id,
        last_reinforced_at, last_accessed_at, provenance_json, revision, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        canonical_name = excluded.canonical_name,
        aliases_json = excluded.aliases_json,
        domain_slice = excluded.domain_slice,
        compartment = excluded.compartment,
        sync_policy = excluded.sync_policy,
        trust_tier = excluded.trust_tier,
        tainted = excluded.tainted,
        decay_class = excluded.decay_class,
        proof_count = excluded.proof_count,
        access_count = excluded.access_count,
        summary = excluded.summary,
        attributes_json = excluded.attributes_json,
        sensitivity = excluded.sensitivity,
        status = excluded.status,
        confidence = excluded.confidence,
        half_life_days = excluded.half_life_days,
        valid_from = excluded.valid_from,
        valid_to = excluded.valid_to,
        expired_at = excluded.expired_at,
        revoked_by = excluded.revoked_by,
        supersedes_id = excluded.supersedes_id,
        last_reinforced_at = excluded.last_reinforced_at,
        last_accessed_at = excluded.last_accessed_at,
        provenance_json = excluded.provenance_json,
        revision = excluded.revision,
        updated_at = excluded.updated_at
    `).run(
      entity.id,
      entity.kind,
      entity.canonicalName,
      JSON.stringify(entity.aliases ?? []),
      entity.domainSlice ?? 'personal',
      entity.compartment ?? 'INTERNAL',
      entity.syncPolicy ?? 'cloud_mirror',
      entity.trustTier ?? 'T2_PROPOSED',
      entity.tainted ? 1 : 0,
      entity.decayClass ?? 'Semantic',
      entity.proofCount ?? 1,
      entity.accessCount ?? 1,
      entity.summary ?? entity.canonicalName,
      JSON.stringify(entity.attributes ?? {}),
      entity.sensitivity ?? 'scoped_domain',
      entity.status ?? 'proposed',
      entity.confidence ?? 0.7,
      entity.halfLifeDays ?? null,
      entity.validFrom ?? entity.createdAt,
      entity.validTo ?? null,
      entity.createdAt,
      entity.expiredAt ?? null,
      entity.revokedBy ?? null,
      entity.supersedesId ?? null,
      entity.lastReinforcedAt ?? entity.updatedAt,
      entity.lastAccessedAt ?? entity.updatedAt,
      JSON.stringify(entity.provenance ?? []),
      entity.revision ?? 1,
      entity.updatedAt,
    );
    return entity;
  }

  _hydrateEntity(row) {
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind,
      canonicalName: row.canonical_name,
      aliases: safeJsonParse(row.aliases_json, []),
      domainSlice: row.domain_slice,
      compartment: row.compartment,
      syncPolicy: row.sync_policy,
      trustTier: row.trust_tier,
      tainted: Boolean(row.tainted),
      decayClass: row.decay_class,
      proofCount: row.proof_count,
      accessCount: row.access_count,
      summary: row.summary,
      attributes: safeJsonParse(row.attributes_json, {}),
      sensitivity: row.sensitivity,
      status: row.status,
      confidence: row.confidence,
      halfLifeDays: row.half_life_days,
      validFrom: row.valid_from,
      validTo: row.valid_to,
      createdAt: row.created_at,
      expiredAt: row.expired_at,
      revokedBy: row.revoked_by,
      supersedesId: row.supersedes_id,
      lastReinforcedAt: row.last_reinforced_at,
      lastAccessedAt: row.last_accessed_at,
      provenance: safeJsonParse(row.provenance_json, []),
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  }

  getEntityRaw(id) {
    const row = this.db.prepare('SELECT * FROM life_entities WHERE id = ?').get(id);
    return this._hydrateEntity(row);
  }

  listEntitiesRaw({ includeRevoked = false } = {}) {
    const sql = includeRevoked
      ? 'SELECT * FROM life_entities ORDER BY updated_at DESC'
      : 'SELECT * FROM life_entities WHERE revoked_by IS NULL AND valid_to IS NULL ORDER BY updated_at DESC';
    return this.db.prepare(sql).all().map(r => this._hydrateEntity(r));
  }

  deleteEntityRaw(id) {
    this._runInTransaction(() => {
      this.db.prepare('DELETE FROM life_entities WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM warm_vectors WHERE record_id = ?').run(id);
      this.db.prepare('DELETE FROM cold_archive_index WHERE record_id = ?').run(id);
    });
  }

  // ---------------------------------------------------------------------------
  // Bi-Temporal Edges CRUD + FTS5 Sync
  // ---------------------------------------------------------------------------

  upsertEdge(edge) {
    return this._runInTransaction(() => {
      this.db.prepare(`
        INSERT INTO life_edges (
          id, from_entity_id, to_entity_id, relation, summary_text,
          domain_slice, compartment, sync_policy, trust_tier, tainted,
          decay_class, proof_count, access_count, weight, confidence,
          status, valid_from, valid_to, created_at, expired_at,
          revoked_by, supersedes_id, exclusivity_key, polarity,
          provenance_json, last_accessed_at, revision, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          from_entity_id = excluded.from_entity_id,
          to_entity_id = excluded.to_entity_id,
          relation = excluded.relation,
          summary_text = excluded.summary_text,
          domain_slice = excluded.domain_slice,
          compartment = excluded.compartment,
          sync_policy = excluded.sync_policy,
          trust_tier = excluded.trust_tier,
          tainted = excluded.tainted,
          decay_class = excluded.decay_class,
          proof_count = excluded.proof_count,
          access_count = excluded.access_count,
          weight = excluded.weight,
          confidence = excluded.confidence,
          status = excluded.status,
          valid_from = excluded.valid_from,
          valid_to = excluded.valid_to,
          expired_at = excluded.expired_at,
          revoked_by = excluded.revoked_by,
          supersedes_id = excluded.supersedes_id,
          exclusivity_key = excluded.exclusivity_key,
          polarity = excluded.polarity,
          provenance_json = excluded.provenance_json,
          last_accessed_at = excluded.last_accessed_at,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `).run(
        edge.id,
        edge.fromEntityId,
        edge.toEntityId,
        edge.relation,
        edge.summaryText,
        edge.domainSlice ?? 'personal',
        edge.compartment ?? 'INTERNAL',
        edge.syncPolicy ?? 'cloud_mirror',
        edge.trustTier ?? 'T2_PROPOSED',
        edge.tainted ? 1 : 0,
        edge.decayClass ?? 'Semantic',
        edge.proofCount ?? 1,
        edge.accessCount ?? 1,
        edge.weight ?? 0.7,
        edge.confidence ?? 0.7,
        edge.status ?? 'proposed',
        edge.validFrom ?? edge.createdAt,
        edge.validTo ?? null,
        edge.createdAt,
        edge.expiredAt ?? null,
        edge.revokedBy ?? null,
        edge.supersedesId ?? null,
        edge.exclusivityKey ?? null,
        edge.polarity ?? 'positive',
        JSON.stringify(edge.provenance ?? {}),
        edge.lastAccessedAt ?? edge.updatedAt,
        edge.revision ?? 1,
        edge.updatedAt,
      );

      // Sync FTS5 row atomically with life_edges
      this.db.prepare('DELETE FROM life_edges_fts WHERE edge_id = ?').run(edge.id);
      if (!edge.revokedBy && !edge.validTo && edge.status !== 'retracted') {
        this.db.prepare(`
          INSERT INTO life_edges_fts (edge_id, from_entity_id, to_entity_id, relation, summary_text, compartment)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          edge.id,
          edge.fromEntityId,
          edge.toEntityId,
          edge.relation,
          edge.summaryText,
          edge.compartment ?? 'INTERNAL',
        );
      } else {
        this.db.prepare('DELETE FROM warm_vectors WHERE record_id = ?').run(edge.id);
        this.db.prepare('DELETE FROM cold_archive_index WHERE record_id = ?').run(edge.id);
      }

      return edge;
    });
  }

  _hydrateEdge(row) {
    if (!row) return null;
    return {
      id: row.id,
      fromEntityId: row.from_entity_id,
      toEntityId: row.to_entity_id,
      relation: row.relation,
      summaryText: row.summary_text,
      domainSlice: row.domain_slice,
      compartment: row.compartment,
      syncPolicy: row.sync_policy,
      trustTier: row.trust_tier,
      tainted: Boolean(row.tainted),
      decayClass: row.decay_class,
      proofCount: row.proof_count,
      accessCount: row.access_count,
      weight: row.weight,
      confidence: row.confidence,
      status: row.status,
      validFrom: row.valid_from,
      validTo: row.valid_to,
      createdAt: row.created_at,
      expiredAt: row.expired_at,
      revokedBy: row.revoked_by,
      supersedesId: row.supersedes_id,
      exclusivityKey: row.exclusivity_key,
      polarity: row.polarity,
      provenance: safeJsonParse(row.provenance_json, {}),
      lastAccessedAt: row.last_accessed_at,
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  }

  getEdgeRaw(id) {
    const row = this.db.prepare('SELECT * FROM life_edges WHERE id = ?').get(id);
    return this._hydrateEdge(row);
  }

  listEdgesRaw({ fromEntityId = null, toEntityId = null, relation = null, includeRevoked = false } = {}) {
    let sql = 'SELECT * FROM life_edges WHERE 1=1';
    const params = [];
    if (!includeRevoked) {
      sql += ' AND revoked_by IS NULL AND valid_to IS NULL AND status != ?';
      params.push('retracted');
    }
    if (fromEntityId) {
      sql += ' AND from_entity_id = ?';
      params.push(fromEntityId);
    }
    if (toEntityId) {
      sql += ' AND to_entity_id = ?';
      params.push(toEntityId);
    }
    if (relation) {
      sql += ' AND relation = ?';
      params.push(relation);
    }
    sql += ' ORDER BY updated_at DESC';
    return this.db.prepare(sql).all(...params).map(r => this._hydrateEdge(r));
  }

  deleteEdgeRaw(id) {
    this._runInTransaction(() => {
      this.db.prepare('DELETE FROM life_edges WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM life_edges_fts WHERE edge_id = ?').run(id);
      this.db.prepare('DELETE FROM warm_vectors WHERE record_id = ?').run(id);
      this.db.prepare('DELETE FROM cold_archive_index WHERE record_id = ?').run(id);
    });
  }

  searchEdgesFts(query, {
    limit = 30, includeRevoked = false, allowedCompartments = null, readSlices = null,
    automaticBotId = null,
    isLocalRoute = true, promptOnly = false, recentIfEmpty = false, asOf = null, exclusivityKey = null,
  } = {}) {
    const ftsQuery = escapeFtsQuery(query);
    if (!ftsQuery && !recentIfEmpty) return [];
    let sql = ftsQuery
      ? 'SELECT e.*, bm25(life_edges_fts) AS fts_rank FROM life_edges_fts f JOIN life_edges e ON e.id=f.edge_id WHERE life_edges_fts MATCH ?'
      : 'SELECT e.* FROM life_edges e WHERE 1=1';
    const params = ftsQuery ? [ftsQuery] : [];
    if (exclusivityKey) {
      sql += ' AND e.exclusivity_key = ?';
      params.push(exclusivityKey);
    }
    // Narrow only automatic injection. Existing graph operations and explicit
    // grants continue to use their own authorization. Unknown private sources
    // on legacy profiles must not crowd out authorized memories before LIMIT.
    if (automaticBotId) {
      sql += ` AND (e.compartment IN ('PUBLIC','INTERNAL') OR CASE WHEN json_valid(e.provenance_json) THEN
        (coalesce(json_extract(e.provenance_json,'$.sourceKind'),'') NOT IN ('','user_chat','voice_call_user','model_proposal')
          OR json_extract(e.provenance_json,'$.botId')=?) ELSE 0 END)`;
      params.push(automaticBotId);
    }
    if (!includeRevoked) sql += " AND e.revoked_by IS NULL AND e.valid_to IS NULL AND e.status != 'retracted'";
    if (promptOnly) {
      sql += " AND e.status NOT IN ('disputed','proposed') AND e.trust_tier != 'T2_PROPOSED' AND e.compartment != 'SECRET_NO_MEMORY' AND e.expired_at IS NULL";
      sql += ' AND e.valid_from <= ?';
      params.push(asOf ?? this.clock().toISOString());
    }
    if (!isLocalRoute) sql += " AND e.sync_policy != 'mac_only' AND e.compartment NOT IN ('CONFIDENTIAL_NDA','SECRET_NO_MEMORY')";
    if (Array.isArray(allowedCompartments)) {
      if (!allowedCompartments.length) return [];
      sql += ` AND e.compartment IN (${allowedCompartments.map(() => '?').join(',')})`;
      params.push(...allowedCompartments);
    }
    if (Array.isArray(readSlices) && !readSlices.includes('*')) {
      sql += ` AND (e.compartment='PUBLIC' OR e.domain_slice IN (${readSlices.map(() => '?').join(',')}))`;
      params.push(...readSlices);
    }
    sql += ' ORDER BY ' + (ftsQuery ? 'fts_rank ASC, ' : '') + 'e.updated_at DESC, e.id LIMIT ?';
    const rows = this.db.prepare(sql).all(...params, limit);
    // FTS5 bm25 is negative: more negative is better. Normalize relative to the best hit.
    const best = Math.abs(Number(rows[0]?.fts_rank || 0));
    return rows.map(r => ({
      edge: this._hydrateEdge(r),
      ftsScore: best ? Math.abs(Number(r.fts_rank)) / best : 0,
    }));
  }

  // ---------------------------------------------------------------------------
  // Warm Vector Table (Hard-Capped <= 50,000) + Cold Archive Overflow + 2-Table SQL Rescoring
  // ---------------------------------------------------------------------------

  upsertWarmVector({ recordId, recordKind = 'edge', compartment = 'INTERNAL', text = '', vector = null, salience = 0.5, l0Abstract = '' }) {
    const vec = vector ?? computeDeterministicEmbedding(text);
    const nowIso = this.clock().toISOString();
    this._runInTransaction(() => {
      this.db.prepare(`
        INSERT INTO warm_vectors (record_id, record_kind, compartment, dims, vector_blob, salience, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(record_id) DO UPDATE SET
          record_kind = excluded.record_kind,
          compartment = excluded.compartment,
          dims = excluded.dims,
          vector_blob = excluded.vector_blob,
          salience = excluded.salience,
          updated_at = excluded.updated_at
      `).run(recordId, recordKind, compartment, vec.length, packFloat32(vec), salience, nowIso);

      this._enforceWarmVectorCap(l0Abstract || String(text).slice(0, 200));
    });
  }

  getWarmVectorCount() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM warm_vectors').get();
    return Number(row?.cnt ?? 0);
  }

  listColdArchiveIndex() {
    return this.db.prepare('SELECT * FROM cold_archive_index ORDER BY archived_at DESC').all().map(r => ({
      recordId: r.record_id,
      recordKind: r.record_kind,
      compartment: r.compartment,
      l0Abstract: r.l0_abstract,
      archivedAt: r.archived_at,
      byteSize: r.byte_size,
    }));
  }

  getColdArchiveIndexBytes() {
    const row = this.db.prepare('SELECT COALESCE(SUM(byte_size), 0) AS total FROM cold_archive_index').get();
    return Number(row?.total ?? 0);
  }

  _enforceWarmVectorCap(fallbackAbstract = '') {
    const count = this.getWarmVectorCount();
    if (count <= this.maxActiveVectors) return 0;

    const overflow = count - this.maxActiveVectors;
    const victims = this.db.prepare(`
      SELECT record_id, record_kind, compartment
      FROM warm_vectors
      ORDER BY salience ASC, updated_at ASC
      LIMIT ?
    `).all(overflow);

    const nowIso = this.clock().toISOString();
    const deleteStmt = this.db.prepare('DELETE FROM warm_vectors WHERE record_id = ?');
    const archiveStmt = this.db.prepare(`
      INSERT OR REPLACE INTO cold_archive_index (record_id, record_kind, compartment, l0_abstract, archived_at, byte_size)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const v of victims) {
      deleteStmt.run(v.record_id);
      let l0 = fallbackAbstract;
      if (v.record_kind === 'edge') {
        const edgeRow = this.db.prepare('SELECT summary_text FROM life_edges WHERE id = ?').get(v.record_id);
        if (edgeRow?.summary_text) l0 = edgeRow.summary_text.slice(0, 200);
      } else if (v.record_kind === 'entity') {
        const entRow = this.db.prepare('SELECT summary FROM life_entities WHERE id = ?').get(v.record_id);
        if (entRow?.summary) l0 = entRow.summary.slice(0, 200);
      }
      const abstract = String(l0 || v.record_id).slice(0, 200);
      const byteSize = Buffer.byteLength(`${v.record_id}|${v.record_kind}|${v.compartment}|${abstract}`, 'utf8');
      archiveStmt.run(v.record_id, v.record_kind, v.compartment, abstract, nowIso, byteSize);
    }

    // Keep ColdArchiveIndex strictly under COLD_ARCHIVE_INDEX_MAX_BYTES (50 KiB)
    while (this.getColdArchiveIndexBytes() > this.coldIndexMaxBytes) {
      const oldest = this.db.prepare('SELECT record_id FROM cold_archive_index ORDER BY archived_at ASC LIMIT 1').get();
      if (!oldest) break;
      this.db.prepare('DELETE FROM cold_archive_index WHERE record_id = ?').run(oldest.record_id);
    }

    return victims.length;
  }

  /**
   * Explicit 2-Table SQL Rescoring (DendrEM v3.1 invariant):
   * Step 1: Fetch vector candidates from `warm_vectors` JOINed to `life_edges` (2-table SQL join).
   * Step 2: Compute cosine similarity and return hydrated records for ACT-R/trust/ACL rescoring.
   */
  searchEdgeVectorsTwoTable(queryText, { limit = 25, includeRevoked = false, allowedCompartments = null, candidateIds = null } = {}) {
    const qVec = computeDeterministicEmbedding(queryText);
    let sql = `
      SELECT w.vector_blob, w.salience, e.*
      FROM warm_vectors w
      INNER JOIN life_edges e ON e.id = w.record_id
      WHERE w.record_kind = 'edge'
    `;
    const params = [];
    if (!includeRevoked) {
      sql += ' AND e.revoked_by IS NULL AND e.valid_to IS NULL AND e.status != ?';
      params.push('retracted');
    }
    if (Array.isArray(candidateIds)) {
      if (!candidateIds.length) return [];
      sql += ` AND w.record_id IN (${candidateIds.map(() => '?').join(',')})`;
      params.push(...candidateIds);
    }
    if (Array.isArray(allowedCompartments)) {
      if (!allowedCompartments.length) return [];
      sql += ` AND w.compartment IN (${allowedCompartments.map(() => '?').join(',')})`;
      params.push(...allowedCompartments);
    }
    const rows = this.db.prepare(sql).all(...params);
    const scored = [];
    for (const row of rows) {
      const vec = unpackFloat32(row.vector_blob);
      const sim = vec ? cosineSimilarity(qVec, vec) : 0;
      scored.push({
        edge: this._hydrateEdge(row),
        vectorScore: Math.max(0, sim),
      });
    }
    scored.sort((a, b) => b.vectorScore - a.vectorScore);
    return scored.slice(0, limit);
  }

  // ---------------------------------------------------------------------------
  // Zero-Token Prospective Triggers (<2ms)
  // ---------------------------------------------------------------------------

  getProspectiveTrigger(id) {
    return this._hydrateProspectiveTrigger(this.db.prepare('SELECT * FROM prospective_triggers WHERE id = ?').get(id));
  }

  upsertProspectiveTrigger(trigger) {
    const info = this.db.prepare(`
      INSERT INTO prospective_triggers (
        id, bot_id, cue_signature, cue_keywords_json, trigger_predicate_json,
        compartment, expires_at, cancellation_check_query, linked_edge_ids_json,
        ceiling_level, status, payload_json, created_at, fired_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        cue_signature = excluded.cue_signature,
        cue_keywords_json = excluded.cue_keywords_json,
        trigger_predicate_json = excluded.trigger_predicate_json,
        compartment = excluded.compartment,
        expires_at = excluded.expires_at,
        cancellation_check_query = excluded.cancellation_check_query,
        linked_edge_ids_json = excluded.linked_edge_ids_json,
        ceiling_level = excluded.ceiling_level,
        status = excluded.status,
        payload_json = excluded.payload_json,
        fired_at = excluded.fired_at
      WHERE prospective_triggers.bot_id = excluded.bot_id
    `).run(
      trigger.id,
      trigger.botId,
      trigger.cueSignature,
      JSON.stringify(trigger.cueKeywords ?? []),
      JSON.stringify(trigger.triggerPredicate ?? {}),
      trigger.compartment ?? 'INTERNAL',
      trigger.expiresAt ?? null,
      trigger.cancellationCheckQuery ?? null,
      JSON.stringify(trigger.linkedEdgeIds ?? []),
      trigger.ceilingLevel ?? 'I3',
      trigger.status ?? 'armed',
      JSON.stringify(trigger.payload ?? {}),
      trigger.createdAt,
      trigger.firedAt ?? null,
    );
    if (!info.changes) throw new PolicyDeniedError('Trigger belongs to another bot');
    return trigger;
  }

  _hydrateProspectiveTrigger(row) {
    if (!row) return null;
    return {
      id: row.id,
      botId: row.bot_id,
      cueSignature: row.cue_signature,
      cueKeywords: safeJsonParse(row.cue_keywords_json, []),
      triggerPredicate: safeJsonParse(row.trigger_predicate_json, {}),
      compartment: row.compartment,
      expiresAt: row.expires_at,
      cancellationCheckQuery: row.cancellation_check_query,
      linkedEdgeIds: safeJsonParse(row.linked_edge_ids_json, []),
      ceilingLevel: row.ceiling_level,
      status: row.status,
      payload: safeJsonParse(row.payload_json, {}),
      createdAt: row.created_at,
      firedAt: row.fired_at,
    };
  }

  listArmedProspectiveTriggers({ botId = null } = {}) {
    let sql = "SELECT * FROM prospective_triggers WHERE status = 'armed'";
    const params = [];
    if (botId) {
      sql += ' AND bot_id = ?';
      params.push(botId);
    }
    return this.db.prepare(sql).all(...params).map(r => this._hydrateProspectiveTrigger(r));
  }

  updateProspectiveTriggerStatus(id, status, firedAt = null) {
    this.db.prepare('UPDATE prospective_triggers SET status = ?, fired_at = COALESCE(?, fired_at) WHERE id = ?')
      .run(status, firedAt, id);
  }

  // ---------------------------------------------------------------------------
  // Bot Memory Records
  // ---------------------------------------------------------------------------

  upsertBotMemory(record) {
    // C3: Strict SQL ownership check — never allow one bot to overwrite another bot's memory row!
    if (this.isTombstoned(record.id, sha256Hex(`${record.botId}|${record.title}|${record.content}`))) {
      throw new PolicyDeniedError('Cannot resurrect forgotten bot memory');
    }
    const existing = this.db.prepare('SELECT bot_id FROM bot_memory_records WHERE id = ?').get(record.id);
    if (existing && existing.bot_id !== record.botId) {
      throw new PolicyDeniedError(`Memory record ${record.id} belongs to another bot`, {
        memoryId: record.id,
        ownerBotId: existing.bot_id,
        requesterBotId: record.botId,
      });
    }
    this.db.prepare(`
      INSERT INTO bot_memory_records (
        id, bot_id, layer, title, content, tags_json, pinned,
        compartment, sync_policy, trust_tier, tainted, decay_class,
        token_estimate, importance, access_count, source_run_id,
        lineage_json, last_accessed_at, expires_at, revision, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        layer = excluded.layer,
        title = excluded.title,
        content = excluded.content,
        tags_json = excluded.tags_json,
        pinned = excluded.pinned,
        compartment = excluded.compartment,
        sync_policy = excluded.sync_policy,
        trust_tier = excluded.trust_tier,
        tainted = excluded.tainted,
        decay_class = excluded.decay_class,
        token_estimate = excluded.token_estimate,
        importance = excluded.importance,
        access_count = excluded.access_count,
        source_run_id = excluded.source_run_id,
        lineage_json = excluded.lineage_json,
        last_accessed_at = excluded.last_accessed_at,
        expires_at = excluded.expires_at,
        revision = excluded.revision,
        updated_at = excluded.updated_at
    `).run(
      record.id,
      record.botId,
      record.layer,
      record.title,
      record.content,
      JSON.stringify(record.tags ?? []),
      record.pinned ? 1 : 0,
      record.compartment ?? 'INTERNAL',
      record.syncPolicy ?? 'cloud_mirror',
      record.trustTier ?? 'T1_VERIFIED_LOCAL',
      record.tainted ? 1 : 0,
      record.decayClass ?? 'Semantic',
      record.tokenEstimate ?? 1,
      record.importance ?? 0.5,
      record.accessCount ?? 1,
      record.sourceRunId ?? null,
      JSON.stringify(record.lineageEventIds ?? []),
      record.lastAccessedAt ?? record.updatedAt,
      record.expiresAt ?? null,
      record.revision ?? 1,
      record.createdAt,
      record.updatedAt,
    );
    return record;
  }

  _hydrateBotMemory(row) {
    if (!row) return null;
    return {
      id: row.id,
      botId: row.bot_id,
      layer: row.layer,
      title: row.title,
      content: row.content,
      tags: safeJsonParse(row.tags_json, []),
      pinned: Boolean(row.pinned),
      compartment: row.compartment,
      syncPolicy: row.sync_policy,
      trustTier: row.trust_tier,
      tainted: Boolean(row.tainted),
      decayClass: row.decay_class,
      tokenEstimate: row.token_estimate,
      importance: row.importance,
      accessCount: row.access_count,
      sourceRunId: row.source_run_id,
      lineageEventIds: safeJsonParse(row.lineage_json, []),
      lastAccessedAt: row.last_accessed_at,
      expiresAt: row.expires_at,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getBotMemoryRaw(id, { botId = null } = {}) {
    if (botId) {
      return this._hydrateBotMemory(this.db.prepare('SELECT * FROM bot_memory_records WHERE id = ? AND bot_id = ?').get(id, botId));
    }
    return this._hydrateBotMemory(this.db.prepare('SELECT * FROM bot_memory_records WHERE id = ?').get(id));
  }

  listBotMemoriesRaw(botId = null, {
    layer = null, recallTerms = null, limit = null, allowedCompartments = null, isLocalRoute = true,
    promptOnly = false, pinnedOnly = false, createdFrom = null, createdBefore = null, includeSuppressed = false,
    personalNotesOnly = false,
  } = {}) {
    const match = Array.isArray(recallTerms) ? escapeFtsQuery(recallTerms.join(' ')) : '';
    // The creation-time guard can lead SQLite to scan the entire bot/date
    // index and restart MATCH for each record. Use the FTS hit list as the
    // outer loop. All access and date filters still run before ranking/LIMIT.
    let sql = match
      ? 'SELECT m.* FROM bot_memory_fts CROSS JOIN bot_memory_records m ON m.rowid = bot_memory_fts.rowid'
      : 'SELECT m.* FROM bot_memory_records m';
    sql += ' WHERE 1=1';
    const params = [];
    if (match) {
      sql += ' AND bot_memory_fts MATCH ?';
      params.push(match);
    }
    for (const [condition, value] of [
      ['m.bot_id = ?', botId], ['m.layer = ?', layer],
      ['m.created_at >= ?', createdFrom], ['m.created_at < ?', createdBefore],
    ]) {
      if (value) {
        sql += ' AND ' + condition;
        params.push(value);
      }
    }
    if (Array.isArray(allowedCompartments)) {
      if (!allowedCompartments.length) return [];
      sql += ` AND m.compartment IN (${allowedCompartments.map(() => '?').join(',')})`;
      params.push(...allowedCompartments);
    }
    if (!includeSuppressed) sql += " AND NOT EXISTS (SELECT 1 FROM memory_suppressions s WHERE s.kind='record' AND s.target_id=m.id)";
    if (pinnedOnly) sql += ' AND m.pinned = 1';
    // Exclude automatic episodes before ranking and LIMIT, even on a broad text match.
    if (personalNotesOnly) sql += " AND (m.compartment != 'PERSONAL_PRIVATE' OR (m.trust_tier = 'T0_USER_EXPLICIT' AND m.source_run_id IS NULL AND m.tainted = 0))";
    if (!isLocalRoute) sql += " AND m.sync_policy != 'mac_only' AND m.compartment NOT IN ('CONFIDENTIAL_NDA','SECRET_NO_MEMORY')";
    if (promptOnly) {
      sql += " AND m.trust_tier != 'T2_PROPOSED' AND m.compartment != 'SECRET_NO_MEMORY' AND (m.expires_at IS NULL OR m.expires_at > ?)";
      const current = this.clock().toISOString();
      sql += ' AND m.created_at <= ?';
      params.push(current, current);
    }
    sql += ' ORDER BY ' + (match ? 'bm25(bot_memory_fts, 2.0, 1.0, 0.3), ' : '')
      + (Array.isArray(recallTerms) ? '' : 'm.pinned DESC, ') + 'm.updated_at DESC, m.id';
    if (limit != null) {
      sql += ' LIMIT ?';
      params.push(Math.max(0, Math.min(500, Math.trunc(Number(limit) || 0))));
    }
    return this.db.prepare(sql).all(...params).map(r => this._hydrateBotMemory(r));
  }

  deleteBotMemoryRaw(id, { botId = null } = {}) {
    if (botId) {
      return this.db.prepare('DELETE FROM bot_memory_records WHERE id = ? AND bot_id = ?').run(id, botId);
    }
    return this.db.prepare('DELETE FROM bot_memory_records WHERE id = ?').run(id);
  }

  deleteBotMemory(id, opts = {}) {
    return this.deleteBotMemoryRaw(id, opts);
  }

  // ---------------------------------------------------------------------------
  // Cross-Bot Memory Grants
  // ---------------------------------------------------------------------------

  upsertGrant(grant) {
    this.db.prepare(`
      INSERT INTO cross_bot_grants (
        id, requester_bot_id, target_bot_id, layers_json, life_graph_slices_json,
        allowed_compartments_json, scope, expires_at, granted_by, reason,
        revoked, used_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        layers_json = excluded.layers_json,
        life_graph_slices_json = excluded.life_graph_slices_json,
        allowed_compartments_json = excluded.allowed_compartments_json,
        expires_at = excluded.expires_at,
        revoked = excluded.revoked,
        used_count = excluded.used_count
    `).run(
      grant.id,
      grant.requesterBotId,
      grant.targetBotId,
      JSON.stringify(grant.layers ?? []),
      JSON.stringify(grant.lifeGraphSlices ?? []),
      JSON.stringify(grant.allowedCompartments ?? ['PUBLIC', 'INTERNAL']),
      grant.scope ?? 'one_shot',
      grant.expiresAt ?? null,
      grant.grantedBy ?? 'user_ui_approval',
      grant.reason ?? '',
      grant.revoked ? 1 : 0,
      grant.usedCount ?? 0,
      grant.createdAt,
    );
    return grant;
  }

  listGrantsRaw({ requesterBotId = null, targetBotId = null } = {}) {
    let sql = 'SELECT * FROM cross_bot_grants WHERE 1=1';
    const params = [];
    if (requesterBotId) {
      sql += ' AND requester_bot_id = ?';
      params.push(requesterBotId);
    }
    if (targetBotId) {
      sql += " AND (target_bot_id = ? OR target_bot_id = '*')";
      params.push(targetBotId);
    }
    return this.db.prepare(sql).all(...params).map(r => ({
      id: r.id,
      requesterBotId: r.requester_bot_id,
      targetBotId: r.target_bot_id,
      layers: safeJsonParse(r.layers_json, []),
      lifeGraphSlices: safeJsonParse(r.life_graph_slices_json, []),
      allowedCompartments: safeJsonParse(r.allowed_compartments_json, ['PUBLIC', 'INTERNAL']),
      scope: r.scope,
      expiresAt: r.expires_at,
      grantedBy: r.granted_by,
      reason: r.reason,
      revoked: Boolean(r.revoked),
      usedCount: r.used_count,
      createdAt: r.created_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // Immutable Memory Snapshots (1-Click Dreamer Rollback)
  // ---------------------------------------------------------------------------

  createSnapshot(label = 'pre-dreamer', { botId = null, preserveTurns = false } = {}) {
    const snapshotId = createSnapshotId();
    const createdAt = this.clock().toISOString();
    const scopedBotId = botId && botId !== 'global' && botId !== '*' ? String(botId) : null;
    const payload = {
      ...(scopedBotId ? { botId: scopedBotId } : {}),
      // A scoped Dreamer rollback never touches the shared graph.
      entities: scopedBotId ? [] : this.listEntitiesRaw({ includeRevoked: true }),
      edges: scopedBotId ? [] : this.listEdgesRaw({ includeRevoked: true }),
      ...(preserveTurns && scopedBotId ? { preserveTurns: true } : {}),
      botMemories: this.listBotMemoriesRaw(scopedBotId).filter(m =>
        !(preserveTurns && scopedBotId && m.tags.includes('conversation_turn'))),
    };
    const snapshotJson = canonicalJson(payload);
    const stateHash = sha256Hex(snapshotJson);

    this.db.prepare(`
      INSERT INTO memory_snapshots (snapshot_id, label, created_at, state_hash, snapshot_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(snapshotId, label, createdAt, stateHash, snapshotJson);

    return { snapshotId, label, createdAt, stateHash, ...(scopedBotId ? { botId: scopedBotId } : {}) };
  }

  getSnapshot(snapshotId) {
    const row = this.db.prepare('SELECT * FROM memory_snapshots WHERE snapshot_id = ?').get(snapshotId);
    if (!row) return null;
    const state = safeJsonParse(row.snapshot_json, null);
    return {
      snapshotId: row.snapshot_id,
      label: row.label,
      createdAt: row.created_at,
      stateHash: row.state_hash,
      ...(state?.botId ? { botId: state.botId } : {}),
      state,
    };
  }

  listSnapshots({ includePayload = false, limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 50));
    return this.db
      .prepare('SELECT snapshot_id, label, created_at, state_hash, snapshot_json FROM memory_snapshots ORDER BY created_at DESC LIMIT ?')
      .all(cap)
      .map((r) => {
        const parsed = safeJsonParse(r.snapshot_json, null);
        const entry = {
          snapshotId: r.snapshot_id,
          label: r.label,
          createdAt: r.created_at,
          stateHash: r.state_hash,
          ...(parsed?.botId ? { botId: parsed.botId } : {}),
          counts: {
            entities: Array.isArray(parsed?.entities) ? parsed.entities.length : 0,
            edges: Array.isArray(parsed?.edges) ? parsed.edges.length : 0,
            botMemories: Array.isArray(parsed?.botMemories) ? parsed.botMemories.length : 0,
          },
        };
        if (includePayload) entry.state = parsed;
        return entry;
      });
  }

  restoreSnapshot(snapshotId, { botId = null } = {}) {
    const snap = this.getSnapshot(snapshotId);
    if (!snap || !snap.state) return null;

    const rawScoped = botId || snap.state.botId || null;
    const scopedBotId = rawScoped && rawScoped !== 'global' && rawScoped !== '*'
      ? String(rawScoped)
      : null;

    if (snap.state.botId && scopedBotId !== snap.state.botId) {
      throw new PolicyDeniedError('Snapshot does not belong to this bot');
    }
    this._runInTransaction(() => {
      const tombstones = new Set(
        this.db.prepare("SELECT target_id FROM forget_tombstones UNION SELECT target_id FROM memory_suppressions WHERE kind='record'")
          .all().map(r => r.target_id),
      );

      // The snapshot may predate an owner correction. Keep only the live
      // correction turns and their historical sources, with their original
      // scope and expiry. In particular, do not overwrite a history-only
      // marker with the earlier, still-current copy of the same episode.
      const restored = new Map((snap.state.botMemories ?? [])
        .filter(m => m?.id && (!scopedBotId || m.botId === scopedBotId)).map(m => [m.id, m]));
      if (!scopedBotId || !snap.state.preserveTurns) {
        const past = new Set(this.db.prepare("SELECT target_id FROM memory_suppressions WHERE kind='past_run'")
          .all().map(r => r.target_id));
        for (const turn of this.listBotMemoriesRaw(scopedBotId, { layer: 'episodic_run' })) {
          if (!turn.sourceRunId || turn.tainted || turn.trustTier !== 'T1_VERIFIED_LOCAL'
              || !turn.tags.includes('user_chat') || !turn.tags.includes('conversation_turn')) continue;
          if (turn.tags.includes('verified_correction') || turn.tags.includes('verified_withdrawal')
              || past.has(sha256Hex([turn.botId, turn.sourceRunId]))) restored.set(turn.id, turn);
        }
      }

      if (scopedBotId) {
        // H12: Bot-scoped rollback touches ONLY this bot's memories — never wipes global/other-bot Life Graph!
        const guard = snap.state.preserveTurns ? ` AND instr(tags_json,'"conversation_turn"')=0` : '';
        this.db.prepare('DELETE FROM bot_memory_records WHERE bot_id = ?' + guard).run(scopedBotId);
        for (const mem of restored.values()) {
          if (!mem?.id || tombstones.has(mem.id)
          || this.isTombstoned(null, sha256Hex(`${mem.botId}|${mem.title}|${mem.content}`))) continue;
          if (mem.botId !== scopedBotId) continue;
          this.upsertBotMemory(mem);
        }
        // Only remove stale vectors for tombstoned IDs
        for (const tid of tombstones) {
          this.db.prepare('DELETE FROM warm_vectors WHERE record_id = ?').run(tid);
        }
        return;
      }

      // A rollback may revert derived state. It cannot undo later user corrections.
      const superseded = new Set(this.db.prepare("SELECT target_id FROM memory_suppressions WHERE kind='edge'").all().map(row => row.target_id));
      const afterCorrections = this.listEdgesRaw({ includeRevoked: true }).filter(edge => {
        if (superseded.has(edge.id) || superseded.has(edge.supersedesId)) return true;
        const source = edge.provenance;
        if (edge.fromEntityId !== 'ent_user_self' || edge.relation !== 'stated_fact'
            || edge.trustTier !== 'T0_USER_EXPLICIT' || edge.tainted || source?.sourceKind !== 'user_chat') return false;
        // Before supersedesEpisodeId was recorded, the verified turn
        // itself identified a replacement for a plain statement.
        const turn = restored.get(source.episodicId);
        return source.supersedesEpisodeId || (turn?.tags?.includes('verified_correction')
          && turn.botId === source.botId && turn.sourceRunId === source.runId);
      });
      const afterEntities = new Map(afterCorrections.flatMap(e => [e.fromEntityId, e.toEntityId])
        .map(id => [id, this.getEntityRaw(id)]).filter(([, value]) => value));
      const afterEdges = new Map(afterCorrections.map(edge => [edge.id, edge]));
      for (const e of snap.state.entities ?? []) if (!afterEntities.has(e.id)) afterEntities.set(e.id, e);
      for (const e of snap.state.edges ?? []) if (!afterEdges.has(e.id) && !superseded.has(e.id)) afterEdges.set(e.id, e);

      // Global rollback: rebuild entities, edges, FTS, warm_vectors, and bot memories while honoring tombstones!
      this.db.exec('DELETE FROM life_entities;');
      this.db.exec('DELETE FROM life_edges;');
      this.db.exec('DELETE FROM life_edges_fts;');
      this.db.exec('DELETE FROM warm_vectors;');
      this.db.exec('DELETE FROM cold_archive_index;');
      this.db.exec('DELETE FROM bot_memory_records;');

      for (const entity of afterEntities.values()) {
        if (!entity?.id || tombstones.has(entity.id)) continue;
        this.upsertEntity(entity);
      }
      for (const edge of afterEdges.values()) {
        if (!edge?.id || tombstones.has(edge.id)) continue;
        if (tombstones.has(edge.fromEntityId) || tombstones.has(edge.toEntityId)) continue;
        this.upsertEdge(edge);
        if (!edge.revokedBy && !edge.validTo && edge.status !== 'retracted') {
          this.upsertWarmVector({
            recordId: edge.id,
            recordKind: 'edge',
            compartment: edge.compartment,
            text: `${edge.relation} ${edge.summaryText}`,
            salience: edge.weight,
          });
        }
      }
      for (const mem of restored.values()) {
        if (!mem?.id || tombstones.has(mem.id)
          || this.isTombstoned(null, sha256Hex(`${mem.botId}|${mem.title}|${mem.content}`))) continue;
        this.upsertBotMemory(mem);
      }

      for (const tid of tombstones) {
        this.db.prepare('DELETE FROM warm_vectors WHERE record_id = ?').run(tid);
      }
    });
    return {
      snapshotId: snap.snapshotId,
      label: snap.label,
      createdAt: snap.createdAt,
      stateHash: snap.stateHash,
      ...(scopedBotId ? { botId: scopedBotId } : (snap.botId ? { botId: snap.botId } : {})),
      restored: true,
    };
  }

  /**
   * Truncate all cognitive memory & graph tables cleanly (preserving schema & FTS5 table).
   */
  wipeAll({ includeForensic = false } = {}) {
    this._runInTransaction(() => {
      this.db.exec('DELETE FROM bot_memory_records;');
      this.db.exec('DELETE FROM life_entities;');
      this.db.exec('DELETE FROM life_edges;');
      this.db.exec('DELETE FROM life_edges_fts;');
      this.db.exec('DELETE FROM warm_vectors;');
      this.db.exec('DELETE FROM cold_archive_index;');
      this.db.exec('DELETE FROM dream_schedules; DELETE FROM dream_reviews;');
      this.db.exec('DELETE FROM forget_tombstones;');
      this.db.exec('DELETE FROM memory_suppressions;');
      this.db.exec('DELETE FROM memory_evidence;');
      this.db.exec('DELETE FROM prospective_triggers;');
      this.db.exec('DELETE FROM memory_snapshots;');
      this.db.exec('DELETE FROM cross_bot_grants;');
      if (includeForensic) {
        this.db.exec('DELETE FROM forensic_events;');
      }
    });
  }

  close() {
    if (this.dbPath !== ':memory:') {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // ignore if already closed or read-only
      }
    }
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }
}

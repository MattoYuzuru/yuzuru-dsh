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
import { buildFtsMatchQuery, foldCyrillic } from '../memory/cyrillic-fold.js';
import { retireMemory } from '../memory/memory-lineage.js';

function packFloat32(vec) {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function viewFloat32(buf) {
  if (!buf) return null;
  const u8 = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  if (u8.byteLength === 0 || (u8.byteLength & 3) !== 0) return null;
  if ((u8.byteOffset & 3) === 0) {
    return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength >> 2);
  }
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
  return buildFtsMatchQuery(query);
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
    maxSnapshots = 14,
    clock = () => new Date(),
  } = {}) {
    this.dbPath = dbPath;
    this.forensicJsonlPath = forensicJsonlPath;
    this.maxActiveVectors = Math.max(1, Math.min(MAX_ACTIVE_VECTORS, maxActiveVectors));
    this.coldIndexMaxBytes = coldIndexMaxBytes;
    this.maxSnapshots = Math.max(1, Number(maxSnapshots) || 14);
    this.clock = clock;
    this._txDepth = 0;
    this._stmtCache = new Map();
    this._vectorSlab = null;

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

  _stmt(sql) {
    let stmt = this._stmtCache.get(sql);
    if (!stmt) {
      if (this._stmtCache.size >= 512) {
        this._stmtCache.delete(this._stmtCache.keys().next().value);
      }
      stmt = this.db.prepare(sql);
      this._stmtCache.set(sql, stmt);
    }
    return stmt;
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
        summary_text_norm,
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
        metadata_json TEXT,
        search_text_norm TEXT NOT NULL DEFAULT '',
        run_hash TEXT,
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
      // Idempotent column migrations on bot_memory_records (U1/U3/U5)
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('bot_memory_records') WHERE name='metadata_json'").get()) {
        this.db.exec('ALTER TABLE bot_memory_records ADD COLUMN metadata_json TEXT;');
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('bot_memory_records') WHERE name='search_text_norm'").get()) {
        this.db.exec("ALTER TABLE bot_memory_records ADD COLUMN search_text_norm TEXT NOT NULL DEFAULT '';");
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('bot_memory_records') WHERE name='run_hash'").get()) {
        this.db.exec('ALTER TABLE bot_memory_records ADD COLUMN run_hash TEXT;');
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_botmem_run_hash ON bot_memory_records(run_hash);');

      // Migrate life_edges_fts if summary_text_norm column is missing
      const hasEdgeFtsNorm = this.db.prepare("SELECT 1 FROM pragma_table_info('life_edges_fts') WHERE name='summary_text_norm'").get();
      if (!hasEdgeFtsNorm) {
        this.db.exec(`
          DROP TABLE IF EXISTS life_edges_fts;
          CREATE VIRTUAL TABLE life_edges_fts USING fts5(
            edge_id UNINDEXED,
            from_entity_id UNINDEXED,
            to_entity_id UNINDEXED,
            relation,
            summary_text,
            summary_text_norm,
            compartment UNINDEXED
          );
        `);
        const activeEdges = this.db.prepare(
          "SELECT id, from_entity_id, to_entity_id, relation, summary_text, exclusivity_key, domain_slice, compartment FROM life_edges WHERE revoked_by IS NULL AND valid_to IS NULL AND status != 'retracted'",
        ).all();
        const insEdgeFts = this.db.prepare(`
          INSERT INTO life_edges_fts (edge_id, from_entity_id, to_entity_id, relation, summary_text, summary_text_norm, compartment)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        for (const e of activeEdges) {
          const norm = foldCyrillic(e.summary_text, {
            relation: e.relation,
            extraKeys: [e.exclusivity_key, e.domain_slice],
          });
          insEdgeFts.run(e.id, e.from_entity_id, e.to_entity_id, e.relation, e.summary_text, norm, e.compartment ?? 'INTERNAL');
        }
      }

      let firstUse = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='bot_memory_fts'").get();
      if (!firstUse && !this.db.prepare("SELECT 1 FROM pragma_table_info('bot_memory_fts') WHERE name='search_text_norm'").get()) {
        this.db.exec(`
          DROP TRIGGER IF EXISTS bot_memory_ai;
          DROP TRIGGER IF EXISTS bot_memory_ad;
          DROP TRIGGER IF EXISTS bot_memory_au;
          DROP TABLE IF EXISTS bot_memory_fts;
        `);
        firstUse = true;
      }

      // Backfill search_text_norm / run_hash for legacy rows before recreating FTS triggers
      const needBackfill = this.db.prepare(
        "SELECT id, bot_id, title, content, tags_json, source_run_id, search_text_norm, run_hash FROM bot_memory_records WHERE search_text_norm = '' OR (source_run_id IS NOT NULL AND run_hash IS NULL)",
      ).all();
      let backfilled = false;
      if (needBackfill.length > 0) {
        const upd = this.db.prepare('UPDATE bot_memory_records SET search_text_norm = ?, run_hash = ? WHERE id = ?');
        for (const r of needBackfill) {
          const tags = safeJsonParse(r.tags_json, []);
          const norm = foldCyrillic(`${r.title} ${r.content}`, { extraKeys: tags });
          const runHash = r.source_run_id ? sha256Hex([r.bot_id, r.source_run_id]) : null;
          if (norm !== r.search_text_norm || runHash !== r.run_hash) {
            upd.run(norm, runHash, r.id);
            backfilled = true;
          }
        }
      }

      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_memory_fts USING fts5(
          title, content, tags_json, search_text_norm, content='bot_memory_records', content_rowid='rowid'
        );
        CREATE TRIGGER IF NOT EXISTS bot_memory_ai AFTER INSERT ON bot_memory_records BEGIN
          INSERT INTO bot_memory_fts(rowid,title,content,tags_json,search_text_norm) VALUES(new.rowid,new.title,new.content,new.tags_json,new.search_text_norm);
        END;
        CREATE TRIGGER IF NOT EXISTS bot_memory_ad AFTER DELETE ON bot_memory_records BEGIN
          INSERT INTO bot_memory_fts(bot_memory_fts,rowid,title,content,tags_json,search_text_norm) VALUES('delete',old.rowid,old.title,old.content,old.tags_json,old.search_text_norm);
        END;
        CREATE TRIGGER IF NOT EXISTS bot_memory_au AFTER UPDATE OF title, content, tags_json, search_text_norm ON bot_memory_records BEGIN
          INSERT INTO bot_memory_fts(bot_memory_fts,rowid,title,content,tags_json,search_text_norm) VALUES('delete',old.rowid,old.title,old.content,old.tags_json,old.search_text_norm);
          INSERT INTO bot_memory_fts(rowid,title,content,tags_json,search_text_norm) VALUES(new.rowid,new.title,new.content,new.tags_json,new.search_text_norm);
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

      if (firstUse || backfilled) this.db.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild')");
      this._stmtCache.clear();
    });
  }

  findTurn(botId, runId) {
    if (!botId || !runId) return null;
    return this._hydrateBotMemory(this._stmt(`
      SELECT * FROM bot_memory_records WHERE bot_id=? AND source_run_id=?
      AND layer='episodic_run' AND instr(tags_json,'"conversation_turn"')>0 LIMIT 1
    `).get(botId, runId));
  }

  suppressHistory(botId, runId) {
    if (!botId || !runId) return;
    this._stmt("INSERT OR IGNORE INTO memory_suppressions VALUES ('run',?)").run(sha256Hex([botId, runId]));
    this._stmt(`DELETE FROM dream_inputs WHERE record_id IN
      (SELECT id FROM bot_memory_records WHERE bot_id=? AND source_run_id=?)`).run(botId, runId);
  }

  isHistorySuppressed(botId, runId) {
    return Boolean(botId && runId && this._stmt(
      "SELECT 1 FROM memory_suppressions WHERE kind='run' AND target_id=?",
    ).get(sha256Hex([botId, runId])));
  }

  getJournalMode() {
    const row = this._stmt('PRAGMA journal_mode;').get();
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
    const prev = this._stmt('SELECT content_hash FROM forensic_events ORDER BY seq DESC LIMIT 1').get();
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

    this._stmt(`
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

    return this._stmt(sql).all(...params).map(row => ({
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
    this._stmt(`
      INSERT OR REPLACE INTO forget_tombstones (target_id, content_hash, reason, created_at)
      VALUES (?, ?, ?, ?)
    `).run(targetId, contentHash, reason, nowIso);
  }

  isTombstoned(targetId, contentHash = null) {
    if (targetId) {
      const byId = this._stmt('SELECT target_id FROM forget_tombstones WHERE target_id = ?').get(targetId);
      if (byId) return true;
    }
    if (contentHash) {
      const byHash = this._stmt('SELECT target_id FROM forget_tombstones WHERE content_hash = ?').get(contentHash);
      if (byHash) return true;
    }
    return false;
  }

  listTombstones() {
    return this._stmt('SELECT * FROM forget_tombstones ORDER BY created_at DESC').all().map(r => ({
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
    this._stmt(`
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
    const row = this._stmt('SELECT * FROM life_entities WHERE id = ?').get(id);
    return this._hydrateEntity(row);
  }

  listEntitiesRaw({ includeRevoked = false } = {}) {
    const sql = includeRevoked
      ? 'SELECT * FROM life_entities ORDER BY updated_at DESC'
      : 'SELECT * FROM life_entities WHERE revoked_by IS NULL AND valid_to IS NULL ORDER BY updated_at DESC';
    return this._stmt(sql).all().map(r => this._hydrateEntity(r));
  }

  deleteEntityRaw(id) {
    this._runInTransaction(() => {
      this._stmt('DELETE FROM life_entities WHERE id = ?').run(id);
      this._stmt('DELETE FROM warm_vectors WHERE record_id = ?').run(id);
      this._stmt('DELETE FROM cold_archive_index WHERE record_id = ?').run(id);
      this._vectorSlab = null;
    });
  }

  // ---------------------------------------------------------------------------
  // Bi-Temporal Edges CRUD + FTS5 Sync
  // ---------------------------------------------------------------------------

  upsertEdge(edge) {
    return this._runInTransaction(() => {
      this._stmt(`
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

      // Sync FTS5 row atomically with life_edges (raw summary_text + folded summary_text_norm)
      this._stmt('DELETE FROM life_edges_fts WHERE edge_id = ?').run(edge.id);
      if (!edge.revokedBy && !edge.validTo && edge.status !== 'retracted') {
        const summaryTextNorm = foldCyrillic(edge.summaryText, {
          relation: edge.relation,
          extraKeys: [edge.exclusivityKey, edge.domainSlice],
        });
        this._stmt(`
          INSERT INTO life_edges_fts (edge_id, from_entity_id, to_entity_id, relation, summary_text, summary_text_norm, compartment)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          edge.id,
          edge.fromEntityId,
          edge.toEntityId,
          edge.relation,
          edge.summaryText,
          summaryTextNorm,
          edge.compartment ?? 'INTERNAL',
        );
      } else {
        this._stmt('DELETE FROM warm_vectors WHERE record_id = ?').run(edge.id);
        this._stmt('DELETE FROM cold_archive_index WHERE record_id = ?').run(edge.id);
      }
      this._vectorSlab = null;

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
    const row = this._stmt('SELECT * FROM life_edges WHERE id = ?').get(id);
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
    return this._stmt(sql).all(...params).map(r => this._hydrateEdge(r));
  }

  deleteEdgeRaw(id) {
    this._runInTransaction(() => {
      this._stmt('DELETE FROM life_edges WHERE id = ?').run(id);
      this._stmt('DELETE FROM life_edges_fts WHERE edge_id = ?').run(id);
      this._stmt('DELETE FROM warm_vectors WHERE record_id = ?').run(id);
      this._stmt('DELETE FROM cold_archive_index WHERE record_id = ?').run(id);
      this._vectorSlab = null;
    });
  }

  _appendEdgeFilterSql(sql, params, {
    includeRevoked = false,
    allowedCompartments = null,
    readSlices = null,
    automaticBotId = null,
    isLocalRoute = true,
    promptOnly = false,
    asOf = null,
    exclusivityKey = null,
    alias = 'e',
  } = {}) {
    const p = alias ? `${alias}.` : '';
    if (exclusivityKey) {
      sql += ` AND ${p}exclusivity_key = ?`;
      params.push(exclusivityKey);
    }
    if (automaticBotId) {
      sql += ` AND (${p}compartment IN ('PUBLIC','INTERNAL') OR CASE WHEN json_valid(${p}provenance_json) THEN
        (coalesce(json_extract(${p}provenance_json,'$.sourceKind'),'') NOT IN ('','user_chat','voice_call_user','model_proposal')
          OR json_extract(${p}provenance_json,'$.botId')=?) ELSE 0 END)`;
      params.push(automaticBotId);
    }
    if (!includeRevoked) sql += ` AND ${p}revoked_by IS NULL AND ${p}valid_to IS NULL AND ${p}status != 'retracted'`;
    if (promptOnly) {
      sql += ` AND ${p}status NOT IN ('disputed','proposed') AND ${p}trust_tier != 'T2_PROPOSED' AND ${p}compartment != 'SECRET_NO_MEMORY' AND ${p}expired_at IS NULL`;
      sql += ` AND ${p}valid_from <= ?`;
      params.push(asOf ?? this.clock().toISOString());
    }
    if (!isLocalRoute) sql += ` AND ${p}sync_policy != 'mac_only' AND ${p}compartment NOT IN ('CONFIDENTIAL_NDA','SECRET_NO_MEMORY')`;
    if (Array.isArray(allowedCompartments)) {
      if (!allowedCompartments.length) return null;
      sql += ` AND ${p}compartment IN (${allowedCompartments.map(() => '?').join(',')})`;
      params.push(...allowedCompartments);
    }
    if (Array.isArray(readSlices) && !readSlices.includes('*')) {
      sql += ` AND (${p}compartment='PUBLIC' OR ${p}domain_slice IN (${readSlices.map(() => '?').join(',')}))`;
      params.push(...readSlices);
    }
    return sql;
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
    sql = this._appendEdgeFilterSql(sql, params, {
      includeRevoked, allowedCompartments, readSlices, automaticBotId, isLocalRoute, promptOnly, asOf, exclusivityKey,
    });
    if (!sql) return [];
    sql += ' ORDER BY ' + (ftsQuery ? 'fts_rank ASC, ' : '') + 'e.updated_at DESC, e.id LIMIT ?';
    const rows = this._stmt(sql).all(...params, limit);
    // FTS5 bm25 is negative: more negative is better. Normalize relative to the best hit.
    const best = Math.abs(Number(rows[0]?.fts_rank || 0));
    return rows.map(r => ({
      edge: this._hydrateEdge(r),
      ftsScore: best ? Math.abs(Number(r.fts_rank)) / best : 0,
    }));
  }

  /**
   * Bounded 1-hop incident edge query for 2-hop PPR (degree-capped, zero full-graph enumeration).
   */
  listIncidentEdgesBounded(entityId, {
    limit = 32,
    includeRevoked = false,
    allowedCompartments = null,
    readSlices = null,
    automaticBotId = null,
    isLocalRoute = true,
    promptOnly = false,
    asOf = null,
  } = {}) {
    if (!entityId) return [];
    const cap = Math.max(1, Math.min(32, Math.trunc(Number(limit) || 32)));
    const params = [entityId, entityId];
    let sql = 'SELECT e.* FROM life_edges e WHERE (e.from_entity_id = ? OR e.to_entity_id = ?)';
    sql = this._appendEdgeFilterSql(sql, params, {
      includeRevoked, allowedCompartments, readSlices, automaticBotId, isLocalRoute, promptOnly, asOf,
    });
    if (!sql) return [];
    sql += ' ORDER BY e.weight DESC, e.updated_at DESC LIMIT ?';
    params.push(cap);
    return this._stmt(sql).all(...params).map(r => this._hydrateEdge(r));
  }

  /**
   * Fetch co-occurring active edge IDs linked via shared `memory_evidence` episodes (HippoRAG 2 passage bridge).
   */
  listEvidenceCooccurringEdges(edgeId, {
    limit = 32,
    includeRevoked = false,
    allowedCompartments = null,
    readSlices = null,
    automaticBotId = null,
    isLocalRoute = true,
    promptOnly = false,
    asOf = null,
  } = {}) {
    if (!edgeId) return [];
    const cap = Math.max(1, Math.min(32, Math.trunc(Number(limit) || 32)));
    const params = [edgeId, edgeId];
    let sql = `
      SELECT DISTINCT e.*
      FROM memory_evidence me1
      INNER JOIN memory_evidence me2 ON me2.episode_id = me1.episode_id AND me2.edge_id != ?
      INNER JOIN life_edges e ON e.id = me2.edge_id
      WHERE me1.edge_id = ?
    `;
    sql = this._appendEdgeFilterSql(sql, params, {
      includeRevoked, allowedCompartments, readSlices, automaticBotId, isLocalRoute, promptOnly, asOf,
    });
    if (!sql) return [];
    sql += ' ORDER BY e.weight DESC, e.updated_at DESC LIMIT ?';
    params.push(cap);
    return this._stmt(sql).all(...params).map(r => this._hydrateEdge(r));
  }

  listEvidenceEpisodesForEdges(edgeIds = []) {
    if (!Array.isArray(edgeIds) || edgeIds.length === 0) return new Map();
    const placeholders = edgeIds.map(() => '?').join(',');
    const rows = this._stmt(`SELECT edge_id, episode_id FROM memory_evidence WHERE edge_id IN (${placeholders})`).all(...edgeIds);
    const out = new Map();
    for (const r of rows) {
      const arr = out.get(r.edge_id) ?? [];
      arr.push(r.episode_id);
      out.set(r.edge_id, arr);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Warm Vector Table (Hard-Capped <= 50,000) + Cold Archive Overflow + 2-Table SQL Rescoring
  // ---------------------------------------------------------------------------

  upsertWarmVector({ recordId, recordKind = 'edge', compartment = 'INTERNAL', text = '', vector = null, salience = 0.5, l0Abstract = '' }) {
    const vec = vector ?? computeDeterministicEmbedding(text);
    const nowIso = this.clock().toISOString();
    this._runInTransaction(() => {
      this._stmt(`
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
      this._vectorSlab = null;
    });
  }

  deleteWarmVector(recordId) {
    if (!recordId) return;
    this._stmt('DELETE FROM warm_vectors WHERE record_id = ?').run(recordId);
    this._vectorSlab = null;
  }

  updateWarmVectorSalience(recordId, salience) {
    if (!recordId) return;
    this._stmt('UPDATE warm_vectors SET salience = ?, updated_at = ? WHERE record_id = ?')
      .run(salience, this.clock().toISOString(), recordId);
    this._vectorSlab = null;
  }

  getWarmVectorCount() {
    const row = this._stmt('SELECT COUNT(*) AS cnt FROM warm_vectors').get();
    return Number(row?.cnt ?? 0);
  }

  listColdArchiveIndex() {
    return this._stmt('SELECT * FROM cold_archive_index ORDER BY archived_at DESC').all().map(r => ({
      recordId: r.record_id,
      recordKind: r.record_kind,
      compartment: r.compartment,
      l0Abstract: r.l0_abstract,
      archivedAt: r.archived_at,
      byteSize: r.byte_size,
    }));
  }

  getColdArchiveIndexBytes() {
    const row = this._stmt('SELECT COALESCE(SUM(byte_size), 0) AS total FROM cold_archive_index').get();
    return Number(row?.total ?? 0);
  }

  _enforceWarmVectorCap(fallbackAbstract = '') {
    const count = this.getWarmVectorCount();
    if (count <= this.maxActiveVectors) return 0;

    const overflow = count - this.maxActiveVectors;
    const victims = this._stmt(`
      SELECT record_id, record_kind, compartment
      FROM warm_vectors
      ORDER BY salience ASC, updated_at ASC
      LIMIT ?
    `).all(overflow);

    const nowIso = this.clock().toISOString();
    const deleteStmt = this._stmt('DELETE FROM warm_vectors WHERE record_id = ?');
    const archiveStmt = this._stmt(`
      INSERT OR REPLACE INTO cold_archive_index (record_id, record_kind, compartment, l0_abstract, archived_at, byte_size)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const edgeSummaryStmt = this._stmt('SELECT summary_text FROM life_edges WHERE id = ?');
    const entSummaryStmt = this._stmt('SELECT summary FROM life_entities WHERE id = ?');

    for (const v of victims) {
      deleteStmt.run(v.record_id);
      let l0 = fallbackAbstract;
      if (v.record_kind === 'edge') {
        const edgeRow = edgeSummaryStmt.get(v.record_id);
        if (edgeRow?.summary_text) l0 = edgeRow.summary_text.slice(0, 200);
      } else if (v.record_kind === 'entity') {
        const entRow = entSummaryStmt.get(v.record_id);
        if (entRow?.summary) l0 = entRow.summary.slice(0, 200);
      }
      const abstract = String(l0 || v.record_id).slice(0, 200);
      const byteSize = Buffer.byteLength(`${v.record_id}|${v.record_kind}|${v.compartment}|${abstract}`, 'utf8');
      archiveStmt.run(v.record_id, v.record_kind, v.compartment, abstract, nowIso, byteSize);
    }

    // Keep ColdArchiveIndex strictly under COLD_ARCHIVE_INDEX_MAX_BYTES (50 KiB)
    const oldestColdStmt = this._stmt('SELECT record_id FROM cold_archive_index ORDER BY archived_at ASC LIMIT 1');
    const deleteColdStmt = this._stmt('DELETE FROM cold_archive_index WHERE record_id = ?');
    while (this.getColdArchiveIndexBytes() > this.coldIndexMaxBytes) {
      const oldest = oldestColdStmt.get();
      if (!oldest) break;
      deleteColdStmt.run(oldest.record_id);
    }

    this._vectorSlab = null;
    return victims.length;
  }

  _ensureEdgeVectorSlab() {
    const stats = this._stmt("SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS maxId FROM warm_vectors WHERE record_kind = 'edge'").get();
    const warmCount = Number(stats?.cnt ?? 0);
    const maxRowid = Number(stats?.maxId ?? 0);
    if (this._vectorSlab && this._vectorSlab.warmCount === warmCount && this._vectorSlab.maxRowid === maxRowid) {
      return this._vectorSlab;
    }

    const rows = this._stmt(`
      SELECT w.record_id, w.dims, w.vector_blob,
             e.compartment, e.sync_policy, e.domain_slice, e.status, e.trust_tier,
             e.revoked_by, e.valid_to, e.expired_at, e.valid_from, e.exclusivity_key, e.provenance_json
      FROM warm_vectors w
      INNER JOIN life_edges e ON e.id = w.record_id
      WHERE w.record_kind = 'edge'
    `).all();

    const n = rows.length;
    const dims = n > 0 ? Number(rows[0].dims) || 64 : 64;
    let mixedDims = false;
    for (let i = 1; i < n; i++) {
      if ((Number(rows[i].dims) || 64) !== dims) {
        mixedDims = true;
        break;
      }
    }
    if (mixedDims) {
      this._vectorSlab = { warmCount, maxRowid, mixedDims: true };
      return this._vectorSlab;
    }

    const compDict = new Map([
      ['PUBLIC', 0],
      ['INTERNAL', 1],
      ['PERSONAL_PRIVATE', 2],
      ['CONFIDENTIAL_NDA', 3],
      ['SECRET_NO_MEMORY', 4],
    ]);
    const statusDict = new Map([['confirmed', 0], ['proposed', 1], ['disputed', 2], ['retracted', 3]]);
    const tierDict = new Map([
      ['T0_USER_EXPLICIT', 0],
      ['T1_VERIFIED_LOCAL', 1],
      ['T2_PROPOSED', 2],
      ['T2_CONFIRMED', 3],
      ['T3_EXTERNAL_UNTRUSTED', 4],
    ]);
    const sliceDict = new Map();
    const botDict = new Map();
    const ekDict = new Map();
    const intern = (dict, val) => {
      if (!val) return -1;
      let id = dict.get(val);
      if (id === undefined) {
        id = dict.size;
        dict.set(val, id);
      }
      return id;
    };

    const vectors = new Float32Array(n * dims);
    const recordIds = new Array(n);
    const idToIndex = new Map();
    const compartments = new Uint8Array(n);
    const syncPolicies = new Uint8Array(n);
    const domainSlices = new Int32Array(n);
    const statuses = new Uint8Array(n);
    const trustTiers = new Uint8Array(n);
    const revoked = new Uint8Array(n);
    const expired = new Uint8Array(n);
    const validFromMs = new Float64Array(n);
    const autoPublicOrTrusted = new Uint8Array(n);
    const provBotIds = new Int32Array(n);
    const exclusivityKeys = new Int32Array(n);
    const autoUntrustedSources = new Set(['', 'user_chat', 'voice_call_user', 'model_proposal']);

    for (let i = 0; i < n; i++) {
      const r = rows[i];
      recordIds[i] = r.record_id;
      idToIndex.set(r.record_id, i);

      const vec = viewFloat32(r.vector_blob);
      if (vec && vec.length === dims) {
        let normSq = 0;
        for (let d = 0; d < dims; d++) {
          const x = vec[d];
          normSq += x * x;
        }
        if (normSq > 0) {
          const inv = 1 / Math.sqrt(normSq);
          const base = i * dims;
          for (let d = 0; d < dims; d++) {
            vectors[base + d] = vec[d] * inv;
          }
        }
      }

      const compId = compDict.get(r.compartment) ?? 1;
      compartments[i] = compId;
      syncPolicies[i] = r.sync_policy === 'mac_only' ? 1 : 0;
      domainSlices[i] = intern(sliceDict, r.domain_slice);
      statuses[i] = statusDict.get(r.status) ?? 0;
      trustTiers[i] = tierDict.get(r.trust_tier) ?? 1;
      revoked[i] = (r.revoked_by || r.valid_to || r.status === 'retracted') ? 1 : 0;
      expired[i] = r.expired_at ? 1 : 0;
      validFromMs[i] = Date.parse(r.valid_from) || 0;
      exclusivityKeys[i] = intern(ekDict, r.exclusivity_key);

      if (compId === 0 || compId === 1) {
        autoPublicOrTrusted[i] = 1;
        provBotIds[i] = -1;
      } else {
        const prov = safeJsonParse(r.provenance_json, null);
        if (prov && typeof prov === 'object') {
          const sk = String(prov.sourceKind ?? '');
          if (!autoUntrustedSources.has(sk)) {
            autoPublicOrTrusted[i] = 1;
          }
          provBotIds[i] = intern(botDict, prov.botId ? String(prov.botId) : '');
        } else {
          provBotIds[i] = -1;
        }
      }
    }

    this._vectorSlab = {
      warmCount,
      maxRowid,
      mixedDims: false,
      n,
      dims,
      vectors,
      recordIds,
      idToIndex,
      compartments,
      syncPolicies,
      domainSlices,
      statuses,
      trustTiers,
      revoked,
      expired,
      validFromMs,
      autoPublicOrTrusted,
      provBotIds,
      exclusivityKeys,
      compDict,
      sliceDict,
      botDict,
      ekDict,
    };
    return this._vectorSlab;
  }

  /**
   * Two-Phase 2-Table SQL Rescoring (DendrEM v3.1 + U1 OPT-1):
   * Phase 1: Score normalized contiguous `Float32Array` warm-vector slab with zero
   *          per-row allocations (`< 3 ms` @ 50K edges) to pick top-K IDs.
   * Phase 2: Hydrate full `life_edges` JSON ONLY for the top-K winners.
   */
  searchEdgeVectorsTwoTable(queryText, {
    limit = 25,
    includeRevoked = false,
    allowedCompartments = null,
    readSlices = null,
    automaticBotId = null,
    isLocalRoute = true,
    promptOnly = false,
    asOf = null,
    exclusivityKey = null,
    candidateIds = null,
  } = {}) {
    const cap = Math.max(0, Math.min(500, Math.trunc(Number(limit) || 25)));
    if (!cap) return [];
    if (Array.isArray(allowedCompartments) && allowedCompartments.length === 0) return [];
    if (Array.isArray(candidateIds) && candidateIds.length === 0) return [];

    const qVec = computeDeterministicEmbedding(queryText);
    let qNormSq = 0;
    for (let i = 0; i < qVec.length; i++) qNormSq += qVec[i] * qVec[i];
    if (qNormSq <= 0) return [];
    const qNorm = Math.sqrt(qNormSq);
    const qLen = qVec.length;
    const qNormVec = new Float32Array(qLen);
    for (let i = 0; i < qLen; i++) qNormVec[i] = qVec[i] / qNorm;

    const slab = this._ensureEdgeVectorSlab();
    const topK = [];
    let minTopScore = -1;

    if (!slab.mixedDims && slab.dims === qLen) {
      if (slab.n === 0) return [];

      let allowedCompMask = null;
      if (Array.isArray(allowedCompartments)) {
        allowedCompMask = new Uint8Array(slab.compDict.size + 4);
        let anyKnown = false;
        for (const c of allowedCompartments) {
          const cid = slab.compDict.get(c);
          if (cid !== undefined) {
            allowedCompMask[cid] = 1;
            anyKnown = true;
          }
        }
        if (!anyKnown) return [];
      }

      let allowedSliceSet = null;
      if (Array.isArray(readSlices) && !readSlices.includes('*')) {
        allowedSliceSet = new Set();
        for (const s of readSlices) {
          const sid = slab.sliceDict.get(s);
          if (sid !== undefined) allowedSliceSet.add(sid);
        }
      }

      const hasAutoFilter = Boolean(automaticBotId);
      const targetAutoBotIdx = hasAutoFilter ? (slab.botDict.get(automaticBotId) ?? -2) : -1;
      const hasEkFilter = Boolean(exclusivityKey);
      const targetEkIdx = hasEkFilter ? (slab.ekDict.get(exclusivityKey) ?? -2) : -1;
      if (hasEkFilter && targetEkIdx === -2) return [];

      const asOfMs = promptOnly ? Date.parse(asOf ?? this.clock().toISOString()) : 0;
      const vectors = slab.vectors;
      const compartments = slab.compartments;
      const syncPolicies = slab.syncPolicies;
      const domainSlices = slab.domainSlices;
      const statuses = slab.statuses;
      const trustTiers = slab.trustTiers;
      const revoked = slab.revoked;
      const expired = slab.expired;
      const validFromMs = slab.validFromMs;
      const autoPublicOrTrusted = slab.autoPublicOrTrusted;
      const provBotIds = slab.provBotIds;
      const exclusivityKeys = slab.exclusivityKeys;
      const recordIds = slab.recordIds;

      const scoreIdx = (i) => {
        if (!includeRevoked && revoked[i]) return;
        if (promptOnly) {
          const st = statuses[i];
          if (st === 1 || st === 2 || trustTiers[i] === 2 || compartments[i] === 4 || expired[i] || validFromMs[i] > asOfMs) {
            return;
          }
        }
        if (!isLocalRoute && (syncPolicies[i] === 1 || compartments[i] === 3 || compartments[i] === 4)) return;
        if (allowedCompMask && !allowedCompMask[compartments[i]]) return;
        if (allowedSliceSet && compartments[i] !== 0 && !allowedSliceSet.has(domainSlices[i])) return;
        if (hasAutoFilter && !autoPublicOrTrusted[i] && provBotIds[i] !== targetAutoBotIdx) return;
        if (hasEkFilter && exclusivityKeys[i] !== targetEkIdx) return;

        const base = i * qLen;
        let dot = 0;
        for (let d = 0; d < qLen; d++) {
          dot += qNormVec[d] * vectors[base + d];
        }
        if (dot <= 0) return;

        if (topK.length < cap) {
          topK.push({ id: recordIds[i], vectorScore: dot });
          if (topK.length === cap) {
            topK.sort((a, b) => a.vectorScore - b.vectorScore);
            minTopScore = topK[0].vectorScore;
          }
        } else if (dot > minTopScore) {
          topK[0] = { id: recordIds[i], vectorScore: dot };
          for (let k = 0; k < cap - 1 && topK[k].vectorScore > topK[k + 1].vectorScore; k++) {
            const tmp = topK[k];
            topK[k] = topK[k + 1];
            topK[k + 1] = tmp;
          }
          minTopScore = topK[0].vectorScore;
        }
      };

      if (Array.isArray(candidateIds)) {
        for (let c = 0; c < candidateIds.length; c++) {
          const idx = slab.idToIndex.get(candidateIds[c]);
          if (idx !== undefined) scoreIdx(idx);
        }
      } else {
        for (let i = 0; i < slab.n; i++) {
          scoreIdx(i);
        }
      }
    } else {
      // Fallback path only when custom variable-dimension vectors exist
      let sql = `
        SELECT w.record_id, w.vector_blob
        FROM warm_vectors w
        INNER JOIN life_edges e ON e.id = w.record_id
        WHERE w.record_kind = 'edge'
      `;
      const params = [];
      if (Array.isArray(candidateIds)) {
        sql += ` AND w.record_id IN (${candidateIds.map(() => '?').join(',')})`;
        params.push(...candidateIds);
      }
      sql = this._appendEdgeFilterSql(sql, params, {
        includeRevoked, allowedCompartments, readSlices, automaticBotId, isLocalRoute, promptOnly, asOf, exclusivityKey,
      });
      if (!sql) return [];
      const rows = this._stmt(sql).all(...params);
      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const row = rows[rIdx];
        const vec = viewFloat32(row.vector_blob);
        if (!vec || vec.length !== qLen) continue;
        let dot = 0;
        let vNormSq = 0;
        for (let i = 0; i < qLen; i++) {
          const v = vec[i];
          dot += qNormVec[i] * v;
          vNormSq += v * v;
        }
        if (vNormSq <= 0 || dot <= 0) continue;
        const sim = dot / Math.sqrt(vNormSq);
        if (topK.length < cap) {
          topK.push({ id: row.record_id, vectorScore: sim });
          if (topK.length === cap) {
            topK.sort((a, b) => a.vectorScore - b.vectorScore);
            minTopScore = topK[0].vectorScore;
          }
        } else if (sim > minTopScore) {
          topK[0] = { id: row.record_id, vectorScore: sim };
          for (let k = 0; k < cap - 1 && topK[k].vectorScore > topK[k + 1].vectorScore; k++) {
            const tmp = topK[k];
            topK[k] = topK[k + 1];
            topK[k + 1] = tmp;
          }
          minTopScore = topK[0].vectorScore;
        }
      }
    }

    if (topK.length === 0) return [];
    topK.sort((a, b) => b.vectorScore - a.vectorScore);

    // Phase 2: Hydrate full life_edges JSON only for top-K winners
    const winnerIds = topK.map(w => w.id);
    const hydratedRows = this._stmt(`SELECT * FROM life_edges WHERE id IN (${winnerIds.map(() => '?').join(',')})`).all(...winnerIds);
    const byId = new Map();
    for (const hr of hydratedRows) {
      byId.set(hr.id, this._hydrateEdge(hr));
    }

    const out = [];
    for (const w of topK) {
      const edge = byId.get(w.id);
      if (edge) out.push({ edge, vectorScore: w.vectorScore });
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Zero-Token Prospective Triggers (<2ms)
  // ---------------------------------------------------------------------------

  getProspectiveTrigger(id) {
    return this._hydrateProspectiveTrigger(this._stmt('SELECT * FROM prospective_triggers WHERE id = ?').get(id));
  }

  upsertProspectiveTrigger(trigger) {
    const info = this._stmt(`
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
    return this._stmt(sql).all(...params).map(r => this._hydrateProspectiveTrigger(r));
  }

  updateProspectiveTriggerStatus(id, status, firedAt = null) {
    this._stmt('UPDATE prospective_triggers SET status = ?, fired_at = COALESCE(?, fired_at) WHERE id = ?')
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
    const existing = this._stmt('SELECT bot_id FROM bot_memory_records WHERE id = ?').get(record.id);
    if (existing && existing.bot_id !== record.botId) {
      throw new PolicyDeniedError(`Memory record ${record.id} belongs to another bot`, {
        memoryId: record.id,
        ownerBotId: existing.bot_id,
        requesterBotId: record.botId,
      });
    }
    const tags = Array.isArray(record.tags) ? record.tags : [];
    const metadataJson = record.metadata != null && typeof record.metadata === 'object'
      ? JSON.stringify(record.metadata)
      : null;
    const searchTextNorm = foldCyrillic(`${record.title} ${record.content}`, { extraKeys: tags });
    const runHash = record.sourceRunId ? sha256Hex([record.botId, record.sourceRunId]) : null;
    this._stmt(`
      INSERT INTO bot_memory_records (
        id, bot_id, layer, title, content, tags_json, pinned,
        compartment, sync_policy, trust_tier, tainted, decay_class,
        token_estimate, importance, access_count, source_run_id,
        lineage_json, metadata_json, search_text_norm, run_hash,
        last_accessed_at, expires_at, revision, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?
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
        metadata_json = excluded.metadata_json,
        search_text_norm = excluded.search_text_norm,
        run_hash = excluded.run_hash,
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
      JSON.stringify(tags),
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
      metadataJson,
      searchTextNorm,
      runHash,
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
    const metadata = row.metadata_json ? safeJsonParse(row.metadata_json, null) : null;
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
      ...(metadata != null ? { metadata } : {}),
      lastAccessedAt: row.last_accessed_at,
      expiresAt: row.expires_at,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getBotMemoryRaw(id, { botId = null } = {}) {
    if (botId) {
      return this._hydrateBotMemory(this._stmt('SELECT * FROM bot_memory_records WHERE id = ? AND bot_id = ?').get(id, botId));
    }
    return this._hydrateBotMemory(this._stmt('SELECT * FROM bot_memory_records WHERE id = ?').get(id));
  }

  listBotMemoriesRaw(botId = null, {
    layer = null, layers = null, recallTerms = null, limit = null, allowedCompartments = null, isLocalRoute = true,
    promptOnly = false, pinnedOnly = false, createdFrom = null, createdBefore = null, includeSuppressed = false,
    personalNotesOnly = false, excludeExpired = false, excludePastRuns = false, excludeTainted = false,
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
    if (Array.isArray(layers)) {
      if (!layers.length) return [];
      sql += ` AND m.layer IN (${layers.map(() => '?').join(',')})`;
      params.push(...layers);
    }
    if (Array.isArray(allowedCompartments)) {
      if (!allowedCompartments.length) return [];
      sql += ` AND m.compartment IN (${allowedCompartments.map(() => '?').join(',')})`;
      params.push(...allowedCompartments);
    }
    if (!includeSuppressed) sql += " AND NOT EXISTS (SELECT 1 FROM memory_suppressions s WHERE s.kind='record' AND s.target_id=m.id)";
    if (excludePastRuns) {
      sql += " AND (m.run_hash IS NULL OR NOT EXISTS (SELECT 1 FROM memory_suppressions p WHERE p.kind IN ('past_run','run') AND p.target_id=m.run_hash))";
    }
    if (excludeTainted) sql += " AND m.tainted = 0 AND m.trust_tier != 'T3_EXTERNAL_UNTRUSTED'";
    if (pinnedOnly) sql += ' AND m.pinned = 1';
    // Exclude automatic episodes before ranking and LIMIT, even on a broad text match.
    if (personalNotesOnly) sql += " AND (m.compartment != 'PERSONAL_PRIVATE' OR (m.trust_tier = 'T0_USER_EXPLICIT' AND m.source_run_id IS NULL AND m.tainted = 0))";
    if (!isLocalRoute) sql += " AND m.sync_policy != 'mac_only' AND m.compartment NOT IN ('CONFIDENTIAL_NDA','SECRET_NO_MEMORY')";
    if (promptOnly || excludeExpired) {
      const current = this.clock().toISOString();
      sql += ' AND (m.expires_at IS NULL OR m.expires_at > ?)';
      params.push(current);
      if (promptOnly) {
        sql += " AND m.trust_tier != 'T2_PROPOSED' AND m.compartment != 'SECRET_NO_MEMORY' AND m.created_at <= ?";
        params.push(current);
      }
    }
    sql += ' ORDER BY ' + (match ? 'bm25(bot_memory_fts, 2.0, 1.0, 0.3, 0.8), ' : '')
      + (Array.isArray(recallTerms) ? '' : 'm.pinned DESC, ') + 'm.updated_at DESC, m.id';
    if (limit != null) {
      sql += ' LIMIT ?';
      params.push(Math.max(0, Math.min(500, Math.trunc(Number(limit) || 0))));
    }
    return this._stmt(sql).all(...params).map(r => this._hydrateBotMemory(r));
  }

  deleteBotMemoryRaw(id, { botId = null } = {}) {
    if (botId) {
      return this._stmt('DELETE FROM bot_memory_records WHERE id = ? AND bot_id = ?').run(id, botId);
    }
    return this._stmt('DELETE FROM bot_memory_records WHERE id = ?').run(id);
  }

  deleteBotMemory(id, opts = {}) {
    return this.deleteBotMemoryRaw(id, opts);
  }

  // ---------------------------------------------------------------------------
  // Cross-Bot Memory Grants
  // ---------------------------------------------------------------------------

  upsertGrant(grant) {
    this._stmt(`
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
    return this._stmt(sql).all(...params).map(r => ({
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

  /**
   * Transactional bot-scoped memory wipe (`MEM-3`):
   * Deletes `bot_memory_records` (incl. `procedural_skill`), `life_edges` / exclusive `life_entities`,
   * `prospective_triggers`, `cross_bot_grants`, `dream_*`, `memory_evidence`, `warm_vectors`,
   * `cold_archive_index`, and scrubs the bot's records from `memory_snapshots`.
   */
  clearBotMemory(botId, { reason = 'clear_bot_memory' } = {}) {
    const targetBotId = String(botId ?? '').trim();
    if (!targetBotId) {
      throw new PolicyDeniedError('Bot identifier required for clearBotMemory');
    }
    return this._runInTransaction(() => {
      const memories = this.listBotMemoriesRaw(targetBotId, { includeSuppressed: true });
      const edges = this.listEdgesRaw({ includeRevoked: true }).filter(e => e.provenance?.botId === targetBotId);
      const entities = this.listEntitiesRaw({ includeRevoked: true }).filter(entity =>
        entity.id !== 'ent_user_self' && entity.provenance?.at(-1)?.botId === targetBotId
        && ['fromEntityId', 'toEntityId'].every(key =>
          this.listEdgesRaw({ [key]: entity.id, includeRevoked: true }).every(e => e.provenance?.botId === targetBotId)));

      retireMemory(this, { memories, edges, entities, forget: true, reason });

      this._stmt('DELETE FROM memory_evidence WHERE bot_id = ?').run(targetBotId);
      this._stmt('DELETE FROM prospective_triggers WHERE bot_id = ?').run(targetBotId);
      this._stmt('DELETE FROM cross_bot_grants WHERE requester_bot_id = ? OR target_bot_id = ?').run(targetBotId, targetBotId);
      this._stmt('DELETE FROM dream_links WHERE record_id IN (SELECT record_id FROM dream_inputs WHERE bot_id = ?) OR review_id IN (SELECT id FROM dream_reviews WHERE bot_id = ?)').run(targetBotId, targetBotId);
      this._stmt('DELETE FROM dream_observations WHERE bot_id = ?').run(targetBotId);
      this._stmt('DELETE FROM dream_inputs WHERE bot_id = ?').run(targetBotId);
      this._stmt('DELETE FROM dream_reviews WHERE bot_id = ?').run(targetBotId);
      this._stmt('DELETE FROM dream_modes WHERE bot_id = ?').run(targetBotId);
      this._stmt('DELETE FROM dream_schedules WHERE bot_id = ?').run(targetBotId);
      this._vectorSlab = null;

      // Remove any bot-scoped snapshots belonging solely to this bot
      const snapRows = this._stmt('SELECT snapshot_id, snapshot_json FROM memory_snapshots').all();
      const delSnap = this._stmt('DELETE FROM memory_snapshots WHERE snapshot_id = ?');
      for (const s of snapRows) {
        const parsed = safeJsonParse(s.snapshot_json, null);
        if (parsed?.botId === targetBotId) {
          delSnap.run(s.snapshot_id);
        }
      }

      this.appendForensicEvent({
        actor: 'user',
        botId: targetBotId,
        eventType: 'memory.clear_bot_memory',
        compartment: 'INTERNAL',
        trustTier: 'T0_USER_EXPLICIT',
        tainted: false,
        payload: {
          botId: targetBotId,
          deletedBotMemories: memories.length,
          deletedEdges: edges.length,
          deletedEntities: entities.length,
          reason,
        },
      });

      return {
        cleared: true,
        botId: targetBotId,
        deletedBotMemories: memories.length,
        deletedEdges: edges.length,
        deletedEntities: entities.length,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Immutable Memory Snapshots (1-Click Dreamer Rollback)
  // ---------------------------------------------------------------------------

  _captureDreamState(scopedBotId = null) {
    if (scopedBotId) {
      return {
        inputs: this._stmt('SELECT * FROM dream_inputs WHERE bot_id = ?').all(scopedBotId),
        observations: this._stmt('SELECT * FROM dream_observations WHERE bot_id = ?').all(scopedBotId),
        reviews: this._stmt('SELECT * FROM dream_reviews WHERE bot_id = ?').all(scopedBotId),
        links: this._stmt('SELECT l.* FROM dream_links l JOIN dream_reviews r ON r.id = l.review_id WHERE r.bot_id = ?').all(scopedBotId),
      };
    }
    return {
      inputs: this._stmt('SELECT * FROM dream_inputs').all(),
      observations: this._stmt('SELECT * FROM dream_observations').all(),
      reviews: this._stmt('SELECT * FROM dream_reviews').all(),
      links: this._stmt('SELECT * FROM dream_links').all(),
    };
  }

  _restoreDreamState(dreamState, tombstones) {
    if (!dreamState) return;
    const hasMem = this._stmt('SELECT 1 FROM bot_memory_records WHERE id = ?');
    const isSuppressed = (id) => tombstones.has(id);
    const survivingIds = new Set();

    const insInput = this._stmt('INSERT OR IGNORE INTO dream_inputs (ordinal, bot_id, record_id, fingerprint, signals, counters, local_only) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const inp of dreamState.inputs ?? []) {
      if (!inp?.record_id || isSuppressed(inp.record_id) || !hasMem.get(inp.record_id)) continue;
      insInput.run(inp.ordinal, inp.bot_id, inp.record_id, inp.fingerprint, inp.signals, inp.counters, inp.local_only);
      survivingIds.add(inp.record_id);
    }

    const insObs = this._stmt('INSERT OR IGNORE INTO dream_observations (record_id, mode, created_at, expires_at, bot_id) VALUES (?, ?, ?, ?, ?)');
    for (const obs of dreamState.observations ?? []) {
      if (!obs?.record_id || !survivingIds.has(obs.record_id)) continue;
      insObs.run(obs.record_id, obs.mode, obs.created_at, obs.expires_at, obs.bot_id ?? null);
    }

    const validLinks = (dreamState.links ?? []).filter(l => l?.record_id && l?.review_id && survivingIds.has(l.record_id));
    const linkedReviewIds = new Set(validLinks.map(l => l.review_id));

    const insReview = this._stmt('INSERT OR REPLACE INTO dream_reviews (id, bot_id, rule, status, reviewed_at, expires_at, proof, votes, last_input, local_only, undone_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const rev of dreamState.reviews ?? []) {
      if (!rev?.id) continue;
      if (!linkedReviewIds.has(rev.id) && rev.status !== 'undone') continue;
      insReview.run(
        rev.id, rev.bot_id, rev.rule, rev.status, rev.reviewed_at,
        rev.expires_at, rev.proof, rev.votes, rev.last_input, rev.local_only, rev.undone_at,
      );
    }

    const insLink = this._stmt('INSERT OR IGNORE INTO dream_links (review_id, record_id) VALUES (?, ?)');
    for (const link of validLinks) {
      insLink.run(link.review_id, link.record_id);
    }
  }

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
      memoryEvidence: scopedBotId
        ? this._stmt('SELECT * FROM memory_evidence WHERE bot_id = ?').all(scopedBotId)
        : this._stmt('SELECT * FROM memory_evidence').all(),
      prospectiveTriggers: scopedBotId
        ? this._stmt('SELECT * FROM prospective_triggers WHERE bot_id = ?').all(scopedBotId)
        : this._stmt('SELECT * FROM prospective_triggers').all(),
      dreamState: this._captureDreamState(scopedBotId),
    };
    const snapshotJson = canonicalJson(payload);
    const stateHash = sha256Hex(snapshotJson);

    this._stmt(`
      INSERT INTO memory_snapshots (snapshot_id, label, created_at, state_hash, snapshot_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(snapshotId, label, createdAt, stateHash, snapshotJson);

    this._stmt(`
      DELETE FROM memory_snapshots
      WHERE snapshot_id NOT IN (
        SELECT snapshot_id FROM memory_snapshots ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
    `).run(this.maxSnapshots);

    return { snapshotId, label, createdAt, stateHash, ...(scopedBotId ? { botId: scopedBotId } : {}) };
  }

  getSnapshot(snapshotId) {
    const row = this._stmt('SELECT * FROM memory_snapshots WHERE snapshot_id = ?').get(snapshotId);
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
    return this._stmt('SELECT snapshot_id, label, created_at, state_hash, snapshot_json FROM memory_snapshots ORDER BY created_at DESC LIMIT ?')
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
        this._stmt("SELECT target_id FROM forget_tombstones UNION SELECT target_id FROM memory_suppressions WHERE kind='record'")
          .all().map(r => r.target_id),
      );

      // Capture live dream/evidence/trigger state BEFORE deleting bot_memory_records so
      // ON DELETE CASCADE -> dream_input_retire cannot permanently corrupt surviving reviews.
      const liveDream = this._captureDreamState(scopedBotId);
      const liveEvidence = scopedBotId
        ? this._stmt('SELECT * FROM memory_evidence WHERE bot_id = ?').all(scopedBotId)
        : this._stmt('SELECT * FROM memory_evidence').all();
      const liveTriggers = scopedBotId
        ? this._stmt('SELECT * FROM prospective_triggers WHERE bot_id = ?').all(scopedBotId)
        : this._stmt('SELECT * FROM prospective_triggers').all();

      // The snapshot may predate an owner correction. Keep only the live
      // correction turns and their historical sources, with their original
      // scope and expiry. In particular, do not overwrite a history-only
      // marker with the earlier, still-current copy of the same episode.
      const restored = new Map((snap.state.botMemories ?? [])
        .filter(m => m?.id && (!scopedBotId || m.botId === scopedBotId)).map(m => [m.id, m]));
      if (!scopedBotId || !snap.state.preserveTurns) {
        const past = new Set(this._stmt("SELECT target_id FROM memory_suppressions WHERE kind='past_run'")
          .all().map(r => r.target_id));
        for (const turn of this.listBotMemoriesRaw(scopedBotId, { layer: 'episodic_run' })) {
          if (!turn.sourceRunId || turn.tainted || turn.trustTier !== 'T1_VERIFIED_LOCAL'
              || !turn.tags.includes('user_chat') || !turn.tags.includes('conversation_turn')) continue;
          if (turn.tags.includes('verified_correction') || turn.tags.includes('verified_withdrawal')
              || past.has(sha256Hex([turn.botId, turn.sourceRunId]))) restored.set(turn.id, turn);
        }
      }

      const mergeDream = () => {
        const dedup = (arr, keyFn) => [...new Map(arr.map(x => [keyFn(x), x])).values()];
        const mergedInputs = dedup([...(snap.state.dreamState?.inputs ?? []), ...(liveDream.inputs ?? [])], x => x.record_id);
        const mergedObservations = dedup([...(snap.state.dreamState?.observations ?? []), ...(liveDream.observations ?? [])], x => x.record_id);
        const mergedLinks = dedup([...(snap.state.dreamState?.links ?? []), ...(liveDream.links ?? [])], x => `${x.record_id}::${x.review_id}`);

        // Never let a post-snapshot cascade `retired` review overwrite a snapshot review
        // whose `dream_inputs`/`dream_links` are being restored from `snap.state.dreamState`.
        const reviewMap = new Map();
        for (const rev of snap.state.dreamState?.reviews ?? []) {
          if (rev?.id) reviewMap.set(rev.id, rev);
        }
        for (const liveRev of liveDream.reviews ?? []) {
          if (!liveRev?.id) continue;
          const snapRev = reviewMap.get(liveRev.id);
          if (!snapRev) {
            reviewMap.set(liveRev.id, liveRev);
          } else if (liveRev.status === 'retired') {
            // Preserve snapRev; if underlying episodes were tombstoned, _restoreDreamState
            // skips reviews with zero surviving dream_links.
            continue;
          } else {
            // Explicit owner transition ('undone', 'corrected', etc.) or non-retired live state
            reviewMap.set(liveRev.id, liveRev);
          }
        }

        this._restoreDreamState({
          inputs: mergedInputs,
          observations: mergedObservations,
          reviews: [...reviewMap.values()],
          links: mergedLinks,
        }, tombstones);
      };

      if (scopedBotId) {
        // H12: Bot-scoped rollback touches ONLY this bot's memories — never wipes global/other-bot Life Graph!
        const guard = snap.state.preserveTurns ? ` AND instr(tags_json,'"conversation_turn"')=0` : '';
        this._stmt('DELETE FROM bot_memory_records WHERE bot_id = ?' + guard).run(scopedBotId);
        for (const mem of restored.values()) {
          if (!mem?.id || tombstones.has(mem.id)
          || this.isTombstoned(null, sha256Hex(`${mem.botId}|${mem.title}|${mem.content}`))) continue;
          if (mem.botId !== scopedBotId) continue;
          this.upsertBotMemory(mem);
        }
        mergeDream();
        for (const tid of tombstones) {
          this._stmt('DELETE FROM warm_vectors WHERE record_id = ?').run(tid);
        }
        return;
      }

      // Preserve ALL post-snapshot non-tainted T0_USER_EXPLICIT edges and retracted/superseded edges!
      const superseded = new Set(this._stmt("SELECT target_id FROM memory_suppressions WHERE kind='edge'").all().map(row => row.target_id));
      const snapEdgeMap = new Map((snap.state.edges ?? []).map(e => [e.id, e]));
      const afterCorrections = this.listEdgesRaw({ includeRevoked: true }).filter(edge => {
        if (superseded.has(edge.id) || superseded.has(edge.supersedesId)) return true;
        if (!edge.tainted && edge.trustTier === 'T0_USER_EXPLICIT') {
          if (!snapEdgeMap.has(edge.id) || edge.status === 'retracted' || Boolean(edge.revokedBy)) return true;
        }
        const source = edge.provenance;
        if (edge.fromEntityId !== 'ent_user_self' || edge.relation !== 'stated_fact'
            || edge.trustTier !== 'T0_USER_EXPLICIT' || edge.tainted || source?.sourceKind !== 'user_chat') return false;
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
      this.db.exec('DELETE FROM memory_evidence;');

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

      // Restore memory_evidence without stale/orphaned links
      const insEvidence = this._stmt('INSERT OR IGNORE INTO memory_evidence (edge_id, bot_id, episode_id, run_id) VALUES (?, ?, ?, ?)');
      const hasEdge = this._stmt('SELECT 1 FROM life_edges WHERE id = ?');
      const hasMem = this._stmt('SELECT 1 FROM bot_memory_records WHERE id = ?');
      for (const ev of [...(snap.state.memoryEvidence ?? []), ...liveEvidence]) {
        if (!ev?.edge_id || !ev?.episode_id) continue;
        if (tombstones.has(ev.edge_id) || tombstones.has(ev.episode_id)) continue;
        if (!hasEdge.get(ev.edge_id) || !hasMem.get(ev.episode_id)) continue;
        insEvidence.run(ev.edge_id, ev.bot_id, ev.episode_id, ev.run_id ?? null);
      }

      // Restore prospective_triggers (snapshot + post-snapshot non-tombstoned triggers)
      if (Array.isArray(snap.state.prospectiveTriggers)) {
        const triggerMap = new Map();
        for (const t of snap.state.prospectiveTriggers) triggerMap.set(t.id, t);
        for (const t of liveTriggers) {
          const linked = safeJsonParse(t.linked_edge_ids_json, []);
          const belongsToPostEdge = linked.some(eid => !snapEdgeMap.has(eid) && afterEdges.has(eid));
          if (belongsToPostEdge || triggerMap.has(t.id)) {
            triggerMap.set(t.id, t);
          }
        }
        this.db.exec('DELETE FROM prospective_triggers;');
        const insTrig = this._stmt(`
          INSERT OR REPLACE INTO prospective_triggers (
            id, bot_id, cue_signature, cue_keywords_json, trigger_predicate_json,
            compartment, expires_at, cancellation_check_query, linked_edge_ids_json,
            ceiling_level, status, payload_json, created_at, fired_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const t of triggerMap.values()) {
          const linked = safeJsonParse(t.linked_edge_ids_json, []);
          if (linked.some(eid => tombstones.has(eid))) continue;
          insTrig.run(
            t.id, t.bot_id, t.cue_signature, t.cue_keywords_json, t.trigger_predicate_json,
            t.compartment, t.expires_at, t.cancellation_check_query, t.linked_edge_ids_json,
            t.ceiling_level, t.status, t.payload_json, t.created_at, t.fired_at,
          );
        }
      }

      mergeDream();

      for (const tid of tombstones) {
        this._stmt('DELETE FROM warm_vectors WHERE record_id = ?').run(tid);
      }
      this._vectorSlab = null;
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
      this.db.exec('DELETE FROM dream_links; DELETE FROM dream_observations; DELETE FROM dream_inputs; DELETE FROM dream_reviews; DELETE FROM dream_modes; DELETE FROM dream_schedules;');
      this.db.exec('DELETE FROM forget_tombstones;');
      this.db.exec('DELETE FROM memory_suppressions;');
      this.db.exec('DELETE FROM memory_evidence;');
      this.db.exec('DELETE FROM prospective_triggers;');
      this.db.exec('DELETE FROM memory_snapshots;');
      this.db.exec('DELETE FROM cross_bot_grants;');
      if (includeForensic) {
        this.db.exec('DELETE FROM forensic_events;');
      }
      this._vectorSlab = null;
    });
  }

  close() {
    this._stmtCache.clear();
    this._vectorSlab = null;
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

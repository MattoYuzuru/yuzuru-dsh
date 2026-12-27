import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { failure } from './shared/bot-api.js';

function privatePath(file, directory = false) {
  const stat = lstatSync(file);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw failure('storage');
}

// No API, model, sync engine, settings export or site-vault entry can enumerate
// this credential. Separate exclusive DB lock fences two local runtimes sharing
// the same profile. Only the authenticated ciphertext is committed to SQLite.
export class RemoteStore {
  #dir;
  #db;
  #key;
  #volatile;

  constructor(dataDir, { sender = false } = {}) {
    this.#dir = dataDir && dataDir !== ':memory:' ? join(dataDir, sender ? 'telegram-outbox' : 'telegram-remote') : null;
  }

  #open() {
    if (this.#db) return;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    privatePath(this.#dir, true);
    const file = join(this.#dir, 'remote.sqlite');
    if (!existsSync(file)) writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    privatePath(file);
    const db = new DatabaseSync(file);
    try {
      db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA secure_delete=ON;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS binding(id INTEGER PRIMARY KEY CHECK(id=1), body BLOB NOT NULL);
        COMMIT;`);
      this.#db = db;
    } catch { db.close(); throw failure('storage'); }
  }

  #secret(create) {
    if (this.#key) return this.#key;
    const file = join(this.#dir, 'remote.key');
    if (create && !existsSync(file)) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
    privatePath(file);
    const key = readFileSync(file);
    if (key.length !== 32) throw failure('storage');
    return (this.#key = key);
  }

  read() {
    if (!this.#dir) return this.#volatile;
    if (!existsSync(join(this.#dir, 'remote.sqlite'))) return null;
    this.#open();
    const row = this.#db.prepare('SELECT body FROM binding WHERE id=1').get();
    if (!row) return null;
    const data = Buffer.from(row.body);
    const cipher = createDecipheriv('aes-256-gcm', this.#secret(false), data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8'));
  }

  write(record) {
    if (!this.#dir) { this.#volatile = record; return; }
    this.#open();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#secret(true), iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
    this.#db.prepare('INSERT OR REPLACE INTO binding(id,body) VALUES(1,?)').run(Buffer.concat([iv, cipher.getAuthTag(), body]));
  }

  clear() {
    this.#volatile = null;
    if (!this.#dir || !existsSync(this.#dir)) return;
    this.#open();
    this.#db.exec('DELETE FROM binding');
    const file = join(this.#dir, 'remote.key');
    if (existsSync(file)) unlinkSync(file);
    this.close();
  }

  close() {
    this.#key?.fill(0);
    this.#key = null;
    this.#volatile = null;
    this.#db?.close();
    this.#db = null;
  }
}

// Separate owner-created Dots registration storage. No environment token,
// OS credential, browser, Codex or third-party CLI credential discovery.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'

export function failure(code = 'plan_login') {
  return Object.assign(new Error(code), { code })
}

export function checkedProfile(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,30}$/.test(value)) throw failure()
  return value
}

function check(file, directory = false) {
  const stat = fs.lstatSync(file)
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw failure()
}

// Owner-only SQLite also serializes rotating refresh credentials across
// processes. The private key and database belong in the same protected mount.
export function openRecords(directory, create = false) {
  if (typeof process.getuid !== 'function' || typeof directory !== 'string' ||
    !path.isAbsolute(directory) || path.normalize(directory) !== directory ||
    !/^[a-zA-Z0-9_-]*siwc[a-zA-Z0-9_-]*$/i.test(path.basename(directory))) throw failure()
  if (create && !fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 })
  if (fs.realpathSync(directory) !== directory) throw failure()
  check(directory, true)
  const keyfile = path.join(directory, 'dots-siwc.key')
  const dbfile = path.join(directory, 'dots-siwc.sqlite')
  if (create && !fs.existsSync(dbfile)) {
    if (!fs.existsSync(keyfile)) fs.writeFileSync(keyfile, randomBytes(32), { flag: 'wx', mode: 0o600 })
    fs.writeFileSync(dbfile, '', { flag: 'wx', mode: 0o600 })
  }
  check(keyfile)
  check(dbfile)
  if (fs.statSync(keyfile).size !== 32) throw failure()
  const key = fs.readFileSync(keyfile)
  const db = new DatabaseSync(dbfile)
  if (create) {
    db.exec('CREATE TABLE IF NOT EXISTS dots_registration (label TEXT PRIMARY KEY, data BLOB NOT NULL)')
    db.prepare('INSERT OR IGNORE INTO dots_registration VALUES (?,?)').run(':host', Buffer.from('urn:uuid:' + randomUUID()))
  }
  const hostId = Buffer.from(db.prepare("SELECT data FROM dots_registration WHERE label=':host'").get().data).toString()
  if (!/^urn:uuid:[\da-f-]{36}$/.test(hostId)) throw failure()
  const data = alias => Buffer.from(hostId + ':' + checkedProfile(alias))
  function read(alias) {
    const row = db.prepare('SELECT data FROM dots_registration WHERE label=?').get(checkedProfile(alias))
    if (!row) return null
    const bytes = Buffer.from(row.data)
    const decrypt = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
    decrypt.setAAD(data(alias))
    decrypt.setAuthTag(bytes.subarray(12, 28))
    return JSON.parse(Buffer.concat([decrypt.update(bytes.subarray(28)), decrypt.final()]).toString('utf8'))
  }
  async function update(alias, fn, signal) {
    // A logout and a refresh can race on two connections. Wait asynchronously
    // for the active rotation to finish, then re-read the current registration.
    const until = performance.now() + 16_000
    while (true) {
      signal?.throwIfAborted()
      try {
        db.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if (error.errcode !== 5 || performance.now() >= until) throw error
        await sleep(40, undefined, { signal })
      }
    }
    try {
      const row = await fn(read(alias))
      const iv = randomBytes(12)
      const encrypt = createCipheriv('aes-256-gcm', key, iv)
      encrypt.setAAD(data(alias))
      const bytes = Buffer.concat([encrypt.update(JSON.stringify(row)), encrypt.final()])
      db.prepare('INSERT OR REPLACE INTO dots_registration VALUES (?,?)')
        .run(alias, Buffer.concat([iv, encrypt.getAuthTag(), bytes]))
      db.exec('COMMIT')
      return row
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return {
    read, update, hostId,
    list: () => db.prepare("SELECT label FROM dots_registration WHERE label<>':host' ORDER BY label").all().map(row => row.label),
    close() { key.fill(0); db.close() },
  }
}

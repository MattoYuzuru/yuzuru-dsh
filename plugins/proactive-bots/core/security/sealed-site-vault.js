/**
 * Sealed Site Credential Vault (`SealedSiteVault`).
 *
 * Encrypts per-domain website credentials at rest using AES-256-GCM (`node:crypto`)
 * with a local 32-byte key (`0600`) and atomic temp+rename writes.
 *
 * Security Invariants:
 *  - ZERO plaintext passwords are ever returned by `listSites()` or `getSitePublic()`.
 *  - Every stored password / extra secret is immediately registered with `RedactionEngine`
 *    so it can never appear in chat outputs, errors, or audit logs.
 *  - `resolveDecryptedForHostOnly()` is strictly for host-side browser injection.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createPrefixedId } from '../shared/ids.js';
import { ProactiveBotsError, ValidationError } from '../shared/errors.js';

const VAULT_FILE_NAME = 'sealed-site-vault.json';
const KEY_FILE_NAME = 'vault.key';
const VAULT_SCHEMA_VERSION = 1;
// Bind the complete inventory, constraints and credentials in a distinct GCM context.
const API_CONTEXT = Buffer.from('dots-typed-api-vault-v1');

export function normalizeDomain(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  try {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`;
    const parsed = new URL(withScheme);
    return parsed.hostname.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
  } catch {
    return raw
      .toLowerCase()
      .replace(/^[a-zA-Z]+:\/\//, '')
      .split('/')[0]
      .split('?')[0]
      .split('#')[0]
      .split(':')[0]
      .replace(/^\.+/, '')
      .replace(/\.+$/, '')
      .trim();
  }
}

export function maskUsername(username) {
  const s = String(username ?? '').trim();
  if (!s) return '';
  const atIdx = s.indexOf('@');
  if (atIdx > 0) {
    const local = s.slice(0, atIdx);
    const domain = s.slice(atIdx);
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}***${domain}`;
  }
  if (s.length <= 2) return `${s[0]}*`;
  return `${s.slice(0, 2)}***${s.slice(-1)}`;
}

function writeFileAtomic0600(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, content, { mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch {}
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
}

export class SealedSiteVault {
  #apiEnvelope = null;
  #wipeListeners = new Set();

  /**
   * @param {{ dataDir?: string | null, redactor?: import('./redactor.js').RedactionEngine | null, clock?: () => Date }} [options]
   */
  constructor({ dataDir = null, redactor = null, clock = () => new Date() } = {}) {
    this.dataDir = dataDir && dataDir !== ':memory:' ? String(dataDir) : null;
    this.redactor = redactor;
    this.clock = clock;

    this.vaultPath = this.dataDir ? path.join(this.dataDir, VAULT_FILE_NAME) : null;
    this.keyPath = this.dataDir ? path.join(this.dataDir, KEY_FILE_NAME) : null;
    this._corrupted = false;
    this._corruptError = null;
    this._key = this._loadOrCreateKey();
    this._entries = new Map(); // domain -> vault entry (encrypted secret blob + public metadata)
    this._accessListeners = new Set();

    if (this.vaultPath) {
      this._loadFromDisk();
    }
  }

  _assertHealthy() {
    if (this._corrupted) {
      throw new ProactiveBotsError(
        'vault_corrupted: Sealed site vault is corrupted; refusing mutation to prevent data loss',
        { code: 'proactive_bots/vault_corrupted', status: 500 },
      );
    }
  }

  normalizeDomain(input) {
    return normalizeDomain(input);
  }

  _vaultHasExistingData() {
    if (!this.vaultPath || !existsSync(this.vaultPath)) return false;
    const rawText = readFileSync(this.vaultPath, 'utf8').trim();
    if (!rawText) return false;
    try {
      const parsed = JSON.parse(rawText);
      const hasEntries = Array.isArray(parsed?.entries) && parsed.entries.length > 0;
      const hasSites = parsed?.sites && typeof parsed.sites === 'object' && Object.keys(parsed.sites).length > 0;
      return hasEntries || hasSites || Object.hasOwn(parsed, 'apiEnvelope');
    } catch {
      // Unparseable non-empty vault file MUST be treated as existing data (fail closed!)
      return true;
    }
  }

  _loadOrCreateKey() {
    if (!this.keyPath) {
      return randomBytes(32);
    }
    if (existsSync(this.keyPath)) {
      const raw = readFileSync(this.keyPath);
      if (raw.length === 32) {
        try { chmodSync(this.keyPath, 0o600); } catch {}
        return raw;
      }
      const text = raw.toString('utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(text)) {
        try { chmodSync(this.keyPath, 0o600); } catch {}
        return Buffer.from(text, 'hex');
      }
      if (/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
        const decoded = Buffer.from(text, 'base64');
        if (decoded.length === 32) {
          try { chmodSync(this.keyPath, 0o600); } catch {}
          return decoded;
        }
      }
      throw new ProactiveBotsError(
        `vault_corrupted: missing or invalid key for existing vault at "${this.keyPath}"`,
        { code: 'proactive_bots/vault_corrupted', status: 500 },
      );
    }
    // H4: NEVER silently generate a brand-new key if an existing vault JSON already has entries!
    if (this._vaultHasExistingData()) {
      throw new ProactiveBotsError(
        `vault_corrupted: missing or invalid key for existing vault at "${this.vaultPath}"`,
        { code: 'proactive_bots/vault_corrupted', status: 500 },
      );
    }
    const key = randomBytes(32);
    writeFileAtomic0600(this.keyPath, key);
    return key;
  }

  _assertExistingEntriesDecryptable(entriesIterable = this._entries.values()) {
    for (const entry of entriesIterable) {
      try {
        if (entry?.accessEnvelope) this._readAccess(entry);
        if (!entry?.secretEnvelope) continue;
        const decrypted = this._readSecret(entry);
        if (!decrypted || typeof decrypted !== 'object') {
          throw new Error('empty_decrypted_payload');
        }
      } catch (err) {
        this._corrupted = true;
        this._corruptError = err;
        throw new ProactiveBotsError(
          `vault_corrupted: existing secret failed decryption with active key (${entry.domain || entry.siteId})`,
          { code: 'proactive_bots/vault_corrupted', status: 500 },
        );
      }
    }
  }

  _encryptPayload(payload, context = null) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this._key, iv);
    if (context) cipher.setAAD(context);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }

  _decryptPayload(envelope, context = null) {
    if (!envelope || !envelope.iv || !envelope.tag || !envelope.ciphertext) return null;
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
    if (tag.length !== 16 || iv.length !== 12 || envelope.alg !== 'aes-256-gcm') throw new Error('Invalid vault envelope');
    const decipher = createDecipheriv('aes-256-gcm', this._key, iv);
    if (context) decipher.setAAD(context);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  }

  _registerSecrets(siteId, domain, secretObj) {
    if (!this.redactor || typeof this.redactor.registerSecret !== 'function' || !secretObj) return;
    const baseHandle = `vault:${domain}:${siteId}`;
    if (secretObj.username) this.redactor.registerSecret(`${baseHandle}:username`, secretObj.username);
    if (secretObj.password) {
      this.redactor.registerSecret(`${baseHandle}:password`, secretObj.password);
    }
    if (secretObj.extra && typeof secretObj.extra === 'object') {
      for (const [k, v] of Object.entries(secretObj.extra)) {
        if (typeof v === 'string' && v.length >= 4) {
          this.redactor.registerSecret(`${baseHandle}:extra:${k}`, v);
        }
      }
    }
  }

  _unregisterSecrets(siteId, domain) {
    if (!this.redactor || typeof this.redactor.unregisterSecret !== 'function') return;
    const prefix = `vault:${domain}:${siteId}`;
    this.redactor.unregisterSecret(`${prefix}:password`);
    if (this.redactor._registered instanceof Map) {
      for (const handle of [...this.redactor._registered.keys()]) {
        if (handle.startsWith(`${prefix}:`)) {
          this.redactor.unregisterSecret(handle);
        }
      }
    }
  }

  _loadFromDisk() {
    if (!this.vaultPath || !existsSync(this.vaultPath)) return;
    const rawText = readFileSync(this.vaultPath, 'utf8');
    if (!rawText.trim()) return;
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
        throw new Error('Invalid vault schema (expected entries array)');
      }
      if (Object.hasOwn(parsed, 'apiEnvelope')) {
        if (!parsed.apiEnvelope) throw new Error('Invalid API envelope');
        this.#apiEnvelope = parsed.apiEnvelope;
        for (const row of this.#apiRows()) this.#trackCredential(row.entry.id, row.credential);
      }
      for (const entry of parsed.entries) {
        const domain = normalizeDomain(entry?.domain);
        if (!domain || this._entries.has(domain)) throw new Error('Invalid or duplicate site record');
        this._entries.set(domain, entry);
        if (entry.secretEnvelope) {
          try {
            const decrypted = this._readSecret(entry);
            this._registerSecrets(entry.siteId, domain, decrypted);
          } catch {
            // Leave entry metadata intact; decryption failure surfaces only on resolve
          }
        }
      }
    } catch (err) {
      this._corrupted = true;
      this._corruptError = err;
    }
  }

  _persistEntriesSnapshot(entriesIterable, apiEnvelope = this.#apiEnvelope) {
    if (!this.vaultPath) return;
    this._assertHealthy();
    const doc = {
      schemaVersion: VAULT_SCHEMA_VERSION,
      updatedAt: this.clock().toISOString(),
      entries: [...entriesIterable],
      ...(apiEnvelope ? { apiEnvelope } : {}),
    };
    writeFileAtomic0600(this.vaultPath, JSON.stringify(doc, null, 2));
  }

  _persistToDisk() {
    this._persistEntriesSnapshot(this._entries.values());
  }

  _findEntry(domainOrSiteId) {
    const raw = String(domainOrSiteId ?? '').trim();
    if (!raw) return null;
    const byDomain = this._entries.get(normalizeDomain(raw));
    if (byDomain) return byDomain;
    for (const entry of this._entries.values()) {
      if (entry.siteId === raw) return entry;
    }
    return null;
  }

  _readSecret(entry) {
    const secret = this._decryptPayload(entry.secretEnvelope);
    // Old v1 entries have no binding. New writes bind secrets to the site inside GCM.
    if (secret?.siteId !== undefined && (secret.siteId !== entry.siteId || secret.domain !== entry.domain ||
        secret.loginUrl !== entry.loginUrl)) throw new Error('Invalid site binding');
    return secret;
  }

  _readAccess(entry) {
    if (!entry?.accessEnvelope) return [];
    const access = this._decryptPayload(entry.accessEnvelope);
    if (access?.siteId !== entry.siteId || access.domain !== entry.domain || !Array.isArray(access.grants)) {
      throw new Error('Invalid site grant binding');
    }
    return access.grants;
  }

  // Cookie material never leaves the host or gets persisted. Only a verified renewal of the same saved login can rotate a binding.
  browserIdentity(domain, endpoint, cookieMaterial) {
    return createHmac('sha256', this._key)
      .update(JSON.stringify(['dots-site-access-v1', domain, endpoint, cookieMaterial])).digest('hex');
  }

  onAccessChange(fn) {
    this._accessListeners.add(fn);
    return () => this._accessListeners.delete(fn);
  }

  _accessChanged(domain, botId = null) {
    for (const fn of this._accessListeners) fn(domain, botId);
  }

  siteAccess(domain) {
    this._assertHealthy();
    return this._readAccess(this._entries.get(domain));
  }

  setSiteAccess(domain, botId, grant) {
    this._assertHealthy();
    this._assertExistingEntriesDecryptable();
    const entry = this._entries.get(domain);
    if (!entry || !botId) throw new ValidationError('Unknown site or Dot');
    const grants = this._readAccess(entry).filter(g => g.botId !== botId);
    if (grant) {
      if (!entry.sessionStatus?.authenticated || !['read', 'actions'].includes(grant.scope)
        || !grant.identity || !grant.botCreatedAt) throw new ValidationError('Invalid site access');
      grants.push({
        botId, botCreatedAt: grant.botCreatedAt, scope: grant.scope, identity: grant.identity,
        ...(grant.profile ? { profile: grant.profile, renewal: grant.renewal || null } : {}),
        id: createPrefixedId('access'), issuedAt: this.clock().toISOString(),
      });
    }
    const accessEnvelope = grants.length
      ? this._encryptPayload({ domain, siteId: entry.siteId, grants }) : null;
    const next = { ...entry, accessEnvelope, updatedAt: this.clock().toISOString() };
    const staged = new Map(this._entries).set(domain, next);
    this._persistEntriesSnapshot(staged.values());
    this._entries.set(domain, next);
    this._accessChanged(domain, botId);
  }

  // A grant can be renewable only when issued for the session produced
  // by a successful password submission under this same SSO policy.
  formPolicy(domain, hosts) {
    const entry = this._entries.get(domain);
    if (!entry?.secretEnvelope) return null;
    return this.browserIdentity(domain, 'form-policy-v1', [entry.secretEnvelope, hosts]);
  }

  matchesFormLogin(domain, identity, policy) {
    const entry = this._entries.get(domain);
    return Boolean(policy && identity && entry?.sessionStatus?.method === 'persistent_form'
      && entry.formBinding === this.browserIdentity(domain, policy, identity));
  }

  // Atomically advance only grants issued for this account, profile and
  // credential policy. Never restore revoked grants or change approval IDs.
  renewSiteAccess(domain, previous, identity) {
    this._assertHealthy();
    this._assertExistingEntriesDecryptable();
    const entry = this._entries.get(domain);
    const grants = this._readAccess(entry);
    const matches = g => g.identity === previous.identity && g.profile === previous.profile && g.renewal === previous.renewal;
    if (!this.matchesFormLogin(domain, identity, previous.renewal) || !previous.profile || !entry?.secretEnvelope
        || !entry.sessionStatus?.authenticated || !grants.some(g => g.id === previous.id && matches(g))) return false;
    const accessEnvelope = this._encryptPayload({ domain, siteId: entry.siteId,
      grants: grants.map(g => matches(g) ? { ...g, identity, renewedAt: this.clock().toISOString() } : g) });
    const next = { ...entry, accessEnvelope, updatedAt: this.clock().toISOString() };
    this._persistEntriesSnapshot(new Map(this._entries).set(domain, next).values());
    this._entries.set(domain, next);
    return true;
  }

  _toPublicDescriptor(entry) {
    if (!entry) return null;
    return {
      siteId: entry.siteId,
      domain: entry.domain,
      label: entry.label || entry.domain,
      maskedUsername: entry.maskedUsername || '',
      loginUrl: entry.loginUrl || `https://${entry.domain}`,
      authMode: entry.authMode || 'form_fill',
      hasSecret: Boolean(entry.hasSecret),
      sessionActive: Boolean(entry.sessionStatus?.authenticated),
      expired: Boolean(!entry.sessionStatus?.authenticated && entry.sessionStatus?.error),
      sessionStatus: entry.sessionStatus ? structuredClone(entry.sessionStatus) : {
        authenticated: false,
        method: null,
        accountLabel: null,
        cookieCount: 0,
        error: null,
        checkedAt: null,
      },
      updatedAt: entry.updatedAt,
    };
  }

  saveSiteSecret({
    domain,
    label = '',
    username = '',
    password = '',
    extra = {},
    loginUrl = '',
    authMode = 'form_fill',
  } = {}) {
    this._assertHealthy();
    this._assertExistingEntriesDecryptable();
    const normalized = normalizeDomain(domain);
    if (!normalized) {
      throw new ValidationError('SealedSiteVault requires a valid "domain"');
    }
    const existing = this._entries.get(normalized) ?? null;
    const siteId = existing?.siteId ?? createPrefixedId('site');
    const nowIso = this.clock().toISOString();

    let prevDecrypted = null;
    if (existing?.secretEnvelope) {
      prevDecrypted = this._readSecret(existing);
    }

    const nextUsername = username !== undefined && username !== ''
      ? String(username)
      : (prevDecrypted?.username ?? '');
    const nextPassword = password !== undefined && password !== ''
      ? String(password)
      : (prevDecrypted?.password ?? '');
    const nextExtra = extra && typeof extra === 'object' && Object.keys(extra).length > 0
      ? structuredClone(extra)
      : (prevDecrypted?.extra ?? {});

    const pinnedUrl = String(loginUrl || existing?.loginUrl || `https://${normalized}`).trim();
    let parsed;
    try { parsed = new URL(pinnedUrl); } catch {}
    const loopback = ['localhost', '127.0.0.1'].includes(normalized);
    if (!parsed || parsed.hostname !== normalized || parsed.username || parsed.password || parsed.search || parsed.hash
      || pinnedUrl.length > 500 || (loopback ? !['http:', 'https:'].includes(parsed.protocol) :
        (parsed.protocol !== 'https:' || parsed.port))) {
      throw new ValidationError('Use the exact HTTPS site login address without query or fragment');
    }
    const secretPayload = {
      siteId, domain: normalized, loginUrl: pinnedUrl,
      username: nextUsername,
      password: nextPassword,
      extra: nextExtra,
    };

    const hasSecret = Boolean(nextPassword);
    const secretEnvelope = (nextUsername || nextPassword || Object.keys(nextExtra).length > 0)
      ? this._encryptPayload(secretPayload)
      : null;

    const entry = {
      siteId,
      domain: normalized,
      label: String(label || existing?.label || normalized).trim().slice(0, 120),
      maskedUsername: maskUsername(nextUsername),
      loginUrl: pinnedUrl,
      authMode: String(authMode || existing?.authMode || 'form_fill').trim().slice(0, 48),
      hasSecret,
      secretEnvelope,
      sessionStatus: {
        authenticated: false,
        method: null,
        accountLabel: null,
        cookieCount: 0,
        error: null,
        checkedAt: null,
      },
      updatedAt: nowIso,
    };

    // Persist atomically FIRST before mutating in-memory map / redactor
    const staged = new Map(this._entries);
    staged.set(normalized, entry);
    this._persistEntriesSnapshot(staged.values());

    if (existing) {
      this._unregisterSecrets(existing.siteId, normalized);
    }
    if (secretEnvelope) {
      this._registerSecrets(siteId, normalized, secretPayload);
    }
    this._entries.set(normalized, entry);
    this._accessChanged(normalized);
    return this._toPublicDescriptor(entry);
  }

  listSites() {
    return [...this._entries.values()]
      .sort((a, b) => a.domain.localeCompare(b.domain))
      .map(e => this._toPublicDescriptor(e));
  }

  getSitePublic(domainOrSiteId) {
    return this._toPublicDescriptor(this._findEntry(domainOrSiteId));
  }

  /**
   * Decrypt credentials strictly for internal host-side browser injection.
   * NEVER expose this return value to LLM tools or HTTP responses!
   */
  resolveDecryptedForHostOnly(domainOrSiteId) {
    const entry = this._findEntry(domainOrSiteId);
    if (!entry || !entry.secretEnvelope) return null;
    try {
      const decrypted = this._readSecret(entry);
      if (!decrypted) return null;
      this._registerSecrets(entry.siteId, entry.domain, decrypted);
      return {
        siteId: entry.siteId,
        domain: entry.domain,
        username: String(decrypted.username ?? ''),
        password: String(decrypted.password ?? ''),
        extra: decrypted.extra && typeof decrypted.extra === 'object' ? structuredClone(decrypted.extra) : {},
        loginUrl: entry.loginUrl || `https://${entry.domain}`,
        authMode: entry.authMode || 'form_fill',
      };
    } catch {
      return null;
    }
  }

  recordSessionStatus(domainOrSiteId, {
    authenticated = false,
    method = null,
    accountLabel = null,
    formBinding = null,
    cookieCount = 0,
    error = null,
  } = {}) {
    this._assertHealthy();
    this._assertExistingEntriesDecryptable();
    const existing = this._findEntry(domainOrSiteId);
    const nowIso = this.clock().toISOString();
    const safeError = error
      ? (this.redactor ? this.redactor.scrubString(String(error)) : String(error)).slice(0, 300)
      : null;

    if (existing) {
      const updated = {
        ...existing,
        ...(!authenticated ? { accessEnvelope: null } : {}),
        formBinding: authenticated && method === 'persistent_form' ? formBinding : null,
        sessionStatus: {
          authenticated: Boolean(authenticated),
          method: method ? String(method).slice(0, 64) : null,
          accountLabel: accountLabel ? String(accountLabel).slice(0, 120) : null,
          cookieCount: Math.max(0, Number(cookieCount) || 0),
          error: safeError,
          checkedAt: nowIso,
        },
        updatedAt: nowIso,
      };
      const staged = new Map(this._entries);
      staged.set(existing.domain, updated);
      this._persistEntriesSnapshot(staged.values());
      this._entries.set(existing.domain, updated);
      if (!authenticated) this._accessChanged(existing.domain);
      return this._toPublicDescriptor(updated);
    }

    const normalized = normalizeDomain(domainOrSiteId);
    if (!normalized) return null;
    const entry = {
      siteId: createPrefixedId('site'),
      domain: normalized,
      label: normalized,
      maskedUsername: '',
      loginUrl: `https://${normalized}`,
      authMode: 'hitl_browser',
      hasSecret: false,
      secretEnvelope: null,
      sessionStatus: {
        authenticated: Boolean(authenticated),
        method: method ? String(method).slice(0, 64) : null,
        accountLabel: accountLabel ? String(accountLabel).slice(0, 120) : null,
        cookieCount: Math.max(0, Number(cookieCount) || 0),
        error: safeError,
        checkedAt: nowIso,
      },
      updatedAt: nowIso,
    };
    const staged = new Map(this._entries);
    staged.set(normalized, entry);
    this._persistEntriesSnapshot(staged.values());
    this._entries.set(normalized, entry);
    return this._toPublicDescriptor(entry);
  }

  deleteSite(domainOrSiteId) {
    this._assertHealthy();
    this._assertExistingEntriesDecryptable();
    const entry = this._findEntry(domainOrSiteId);
    if (!entry) return false;
    const staged = new Map(this._entries);
    staged.delete(entry.domain);
    this._persistEntriesSnapshot(staged.values());
    this._unregisterSecrets(entry.siteId, entry.domain);
    this._entries.delete(entry.domain);
    this._accessChanged(entry.domain);
    return true;
  }

  #apiRows() {
    this._assertHealthy();
    if (!this.#apiEnvelope) return [];
    const payload = this._decryptPayload(this.#apiEnvelope, API_CONTEXT);
    if (!Array.isArray(payload?.rows) || payload.version !== 1) throw new Error('Invalid API vault');
    return payload.rows;
  }

  #trackCredential(id, credential) {
    if (!credential || !this.redactor) return;
    this.redactor.registerSecret('api:' + id, credential.value);
    if (credential.username) {
      this.redactor.registerSecret('api-login:' + id, credential.username);
      this.redactor.registerSecret('api-pair:' + id, credential.username + ':' + credential.value);
    }
  }

  #forgetCredential(id) {
    for (const prefix of ['api:', 'api-login:', 'api-pair:']) this.redactor?.unregisterSecret(prefix + id);
  }

  listApiEntries() {
    return this.#apiRows().map(({ entry, credential }) => ({ ...entry, hasCredential: Boolean(credential) }));
  }

  // Metadata cannot be used to move a credential to another Dot, endpoint or header.
  saveApiEntry({ hasCredential, ...entry }, credential = undefined) {
    const rows = this.#apiRows();
    let row = rows.find(r => r.entry.id === entry.id);
    if (!row) {
      row = { entry, credential: null };
      rows.push(row);
    }
    const before = row.entry;
    if (['botId', 'botCreatedAt', 'kind', 'endpoint'].some(k => before[k] !== entry[k])) {
      throw new ValidationError('VAULT_SCOPE_CHANGED');
    }
    row.entry = entry;
    if (credential !== undefined) row.credential = credential;
    this.#saveApiRows(rows);
    if (credential !== undefined) {
      this.#forgetCredential(entry.id);
      this.#trackCredential(entry.id, credential);
    }
  }

  #saveApiRows(rows) {
    this._assertExistingEntriesDecryptable();
    const envelope = rows.length ? this._encryptPayload({ version: 1, rows }, API_CONTEXT) : null;
    this._persistEntriesSnapshot(this._entries.values(), envelope);
    this.#apiEnvelope = envelope;
  }

  deleteApiEntries(ids) {
    const rows = this.#apiRows();
    const keep = rows.filter(r => !ids.has(r.entry.id));
    if (keep.length === rows.length) return;
    this.#saveApiRows(keep);
    for (const id of ids) this.#forgetCredential(id);
  }

  // Host code only. The owner and tool APIs can select a grant, never a callback.
  withApiCredentialForHostOnly(id, revision, consume) {
    const row = this.#apiRows().find(r => r.entry.id === id && r.entry.revision === revision);
    if (!row?.credential) throw new ValidationError('VAULT_ACCESS_CHANGED');
    return consume(row.credential);
  }

  onVaultWipe(fn) {
    this.#wipeListeners.add(fn);
    return () => this.#wipeListeners.delete(fn);
  }

  wipeAll() {
    this._assertHealthy();
    this._assertExistingEntriesDecryptable();
    const rows = this.#apiRows();
    const count = this._entries.size + rows.length;
    this._persistEntriesSnapshot([], null);
    this.#apiEnvelope = null;
    for (const { entry } of rows) this.#forgetCredential(entry.id);
    for (const fn of this.#wipeListeners) fn();
    for (const entry of this._entries.values()) {
      this._unregisterSecrets(entry.siteId, entry.domain);
      this._accessChanged(entry.domain);
    }
    this._entries.clear();
    return { wiped: count };
  }
}

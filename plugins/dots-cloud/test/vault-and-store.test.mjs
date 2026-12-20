import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractAllowlistedSecrets, parseCredentialsYaml } from '../scripts/sync-vault-to-cloud.mjs'
import { CloudStore, computeActrRetention, TRUST_TIERS } from '../src/store.js'
import {
  classifySecret,
  decryptVaultEnvelope,
  encryptVaultEnvelope,
  RedactionEngine,
  VaultBroker,
} from '../src/vault.js'

test('VaultBroker: loads systemd CREDENTIALS_DIRECTORY, encrypted vault.enc, and blocks Tier C3', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-vault-test-'))
  try {
    // 1. systemd CREDENTIALS_DIRECTORY with mixed Tier C1 and Tier C3 keys
    const credPath = path.join(tmpDir, 'dsh_dots_vault')
    fs.writeFileSync(credPath, JSON.stringify({
      vault_gen: 7,
      secrets: {
        qwen_api_key: 'sk-qwen-supersecret-123456',
        zai_api_key: 'zai-secret-token-abcdef',
        dsh_dots_auth_token: 'bearer-master-token-999999',
        // Tier C3 keys that MUST be quarantined & rejected!
        codex_oauth: 'codex-cli-sub-token-should-block',
        apple_keychain_master: 'keychain-secret-should-block',
        ssh_private_key: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
        // Luhn-valid test card PAN inside an otherwise C1 key name -> DLP MUST reject!
        openai_api_key: 'card 4111 1111 1111 1111',
      },
    }), 'utf8')

    const vault = new VaultBroker()
    const summary = vault.load({ credentialsDir: tmpDir, allowEnvFallback: false })

    assert.equal(summary.loadedFrom, 'systemd:dsh_dots_vault')
    assert.equal(summary.vaultGen, 7)
    assert.equal(vault.get('qwen_api_key'), 'sk-qwen-supersecret-123456')
    assert.equal(vault.resolveHandle('vault://zai_api_key'), 'zai-secret-token-abcdef')
    assert.equal(vault.get('codex_oauth'), null)
    assert.equal(vault.get('apple_keychain_master'), null)
    assert.equal(vault.get('ssh_private_key'), null)
    assert.equal(vault.get('openai_api_key'), null)
    assert.equal(vault.rejectedKeys.length, 4)

    // 2. RedactionEngine scrubs loaded secrets & generic patterns from strings, Errors, objects
    const rawMsg = 'Failed calling endpoint with sk-qwen-supersecret-123456 and Bearer bearer-master-token-999999'
    const cleanMsg = vault.redactor.redactString(rawMsg)
    assert.ok(!cleanMsg.includes('sk-qwen-supersecret-123456'))
    assert.ok(!cleanMsg.includes('bearer-master-token-999999'))
    assert.ok(cleanMsg.includes('[REDACTED]'))

    const cleanObj = vault.redactor.redactObject({
      authorization: 'Bearer anything',
      nested: { msg: 'oops zai-secret-token-abcdef leaked' },
    })
    assert.equal(cleanObj.authorization, '[REDACTED]')
    assert.ok(!cleanObj.nested.msg.includes('zai-secret-token-abcdef'))

    // 3. Encrypted vault.enc round-trip (AES-256-GCM + scrypt)
    const encPath = path.join(tmpDir, 'vault.enc')
    const keyHex = crypto.randomBytes(32).toString('hex')
    const envObj = encryptVaultEnvelope({
      vault_gen: 12,
      secrets: { deepseek_api_key: 'sk-deepseek-sealed-value-777' },
    }, keyHex)
    fs.writeFileSync(encPath, JSON.stringify(envObj), 'utf8')
    assert.equal(decryptVaultEnvelope(envObj, keyHex).secrets.deepseek_api_key, 'sk-deepseek-sealed-value-777')

    const vault2 = new VaultBroker()
    const sum2 = vault2.load({ vaultFile: encPath, vaultKey: keyHex, allowEnvFallback: false })
    assert.ok(sum2.loadedFrom.includes('(decrypted)'))
    assert.equal(vault2.get('deepseek_api_key'), 'sk-deepseek-sealed-value-777')

    // 4. Zeroize clears RAM map
    vault2.zeroize()
    assert.equal(vault2.get('deepseek_api_key'), null)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('sync-vault-to-cloud CLI parser strictly separates Tier C1/C2 from Tier C3', () => {
  const sampleYaml = `
records:
  llm-pi-ai/deepseek:
    kind: api-key
    apiKey: "sk-deepseek-live-000111"
  llm-pi-ai/zai-54:
    kind: api-key
    apiKey: "zai-plan-key-222333"
  llm-pi-ai/qwen-token-plan-individual:
    kind: api-key
    apiKey: "qwen-plan-key-444555"
  llm-pi-ai/codex:
    kind: grant
    refresh_token: "rt-codex-mac-only"
  llm-pi-ai/antigravity:
    kind: grant
    access_token: "at-antigravity-mac-only"
agent_chrome_cookies: "sessionid=mac-only-cookie"
`
  const parsed = parseCredentialsYaml(sampleYaml)
  const { allowed, blocked } = extractAllowlistedSecrets(parsed)

  assert.equal(allowed.deepseek_api_key, 'sk-deepseek-live-000111')
  assert.equal(allowed.zai_api_key, 'zai-plan-key-222333')
  assert.equal(allowed.qwen_api_key, 'qwen-plan-key-444555')
  assert.equal(allowed.codex_oauth, undefined)
  assert.equal(allowed.antigravity_oauth, undefined)
  assert.equal(allowed.agent_chrome_cookies, undefined)

  const blockedKeys = blocked.map(b => b.key)
  assert.ok(blockedKeys.includes('codex_oauth'))
  assert.ok(blockedKeys.includes('antigravity_oauth'))
  assert.ok(blockedKeys.includes('agent_chrome_cookies'))
  assert.equal(classifySecret('claude_code_token', 'abc').allowed, false)
})

test('CloudStore: SQLite WAL, SHA-256 hash-chained audit tamper detection, ACT-R decay & T2_PROPOSED quarantine', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-store-test-'))
  const dbPath = path.join(tmpDir, 'brain.sqlite')
  try {
    const store = new CloudStore(dbPath)
    store.appendAuditEvent({ eventType: 'boot', actor: 'cloud', payload: { v: 1 } })
    store.appendAuditEvent({ eventType: 'sync', actor: 'mac-peer', payload: { seq: 1 } })
    store.appendAuditEvent({ eventType: 'approval', actor: 'telegram', payload: { ok: true } })

    const okCheck = store.verifyAuditChain()
    assert.equal(okCheck.ok, true)
    assert.equal(okCheck.count, 3)

    // Verify prompt quarantine strips T2_PROPOSED & revoked entries
    store.upsertLifeEntity({
      id: 'ent_t0',
      compartment: 'WORK',
      trustTier: TRUST_TIERS.T0_USER_EXPLICIT,
      decayClass: 'PinnedHard',
      content: 'User prefers concise bullet summaries',
    })
    store.upsertLifeEntity({
      id: 'ent_t2_prop',
      compartment: 'WORK',
      trustTier: TRUST_TIERS.T2_PROPOSED,
      content: 'Unverified hypothesis about user schedule',
    })
    store.upsertLifeEntity({
      id: 'ent_revoked',
      compartment: 'WORK',
      trustTier: TRUST_TIERS.T1_VERIFIED_LOCAL,
      status: 'revoked',
      revokedBy: 'user',
      content: 'Old superseded fact',
    })

    const promptVisible = store.queryPromptEntities({ compartment: 'WORK' })
    assert.deepEqual(promptVisible.map(e => e.id), ['ent_t0'])

    // Verify Frozen Sigmoid ACT-R retention ordering (PinnedHard > Procedural > Episodic after 7 days)
    const age7d = 7 * 24 * 3600
    const rPinned = computeActrRetention({ decayClass: 'PinnedHard', ageSec: age7d, accessCount: 1 })
    const rProc = computeActrRetention({ decayClass: 'Procedural', ageSec: age7d, accessCount: 1 })
    const rEp = computeActrRetention({ decayClass: 'Episodic', ageSec: age7d, accessCount: 1 })
    assert.equal(rPinned, 1.0)
    assert.ok(rProc > rEp)

    // Tamper directly with audit row 2 -> verifyAuditChain MUST detect it!
    store.db.prepare("UPDATE audit_events SET payload_json = '{\"tampered\":true}' WHERE seq = 2").run()
    const tampered = store.verifyAuditChain()
    assert.equal(tampered.ok, false)
    assert.equal(tampered.brokenAtSeq, 2)

    store.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

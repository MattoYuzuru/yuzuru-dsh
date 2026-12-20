import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MacLaptopBridge } from '../bridge/mac-bridge.js'
import {
  assertPlistContainsNoSecrets,
  BRIDGE_LABEL,
  installMacBridge,
  MIDNIGHT_LABEL,
  renderBridgePlist,
  renderMidnightSyncPlist,
} from '../scripts/install-mac-bridge.mjs'
import { extractAllowlistedSecrets, parseCredentialsYaml } from '../scripts/sync-vault-to-cloud.mjs'
import { loadBridgeAuthFile } from '../src/auth.js'
import { CloudLlmClient } from '../src/llm-client.js'
import { createDotsCloudServer } from '../src/server.js'
import { VaultBroker } from '../src/vault.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_DIR = path.resolve(__dirname, '..')

test('Shared bridge auth persistence: --generate-auth creates 0o600 auth file, zero stdout/stderr leak, idempotent reuse & MacLaptopBridge auto-load', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-auth-roundtrip-'))
  const credFile = path.join(tmpDir, '.credentials.yaml')
  const authFile = path.join(tmpDir, '.dsh', 'dots-bridge-auth.json')
  let cloud = null
  let bridge = null

  try {
    fs.writeFileSync(credFile, `
version: 1
refs:
  DEEPSEEK_API_KEY: "sk-ds-test-secret-aaaa1111"
  QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY: "sk-qwen-test-secret-bbbb2222"
  GOOGLE_API_KEY: "AIzaSyTestGoogleKeyValue3333"
`, 'utf8')

    // 1. First run with --dry-run --generate-auth --auth-file creates 0o600 file and prints ZERO secret values
    const out1 = execFileSync(
      process.execPath,
      [
        path.join(REPO_DIR, 'scripts', 'sync-vault-to-cloud.mjs'),
        '--dry-run',
        '--generate-auth',
        '--auth-file', authFile,
        '--input', credFile,
      ],
      { cwd: REPO_DIR, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmpDir } },
    )

    assert.equal(fs.existsSync(authFile), true)
    const stat = fs.statSync(authFile)
    assert.equal(stat.mode & 0o777, 0o600, 'dots-bridge-auth.json MUST have strict 0600 permissions')

    const saved = loadBridgeAuthFile(authFile)
    assert.ok(saved?.dsh_dots_auth_token && /^[0-9a-f]{64}$/.test(saved.dsh_dots_auth_token))
    assert.ok(saved?.dsh_dots_hmac_secret && /^[0-9a-f]{64}$/.test(saved.dsh_dots_hmac_secret))

    // Zero secret leakage in stdout!
    assert.ok(!out1.includes(saved.dsh_dots_auth_token), 'auth token leaked to stdout!')
    assert.ok(!out1.includes(saved.dsh_dots_hmac_secret), 'hmac secret leaked to stdout!')
    assert.ok(!out1.includes('sk-ds-test-secret-aaaa1111'))
    assert.ok(!out1.includes('sk-qwen-test-secret-bbbb2222'))
    assert.ok(!out1.includes('AIzaSyTestGoogleKeyValue3333'))

    const audit1 = JSON.parse(out1)
    assert.equal(audit1.authGenerated, true)
    assert.equal(audit1.authPersisted, true)
    assert.ok(audit1.allowedKeys.includes('dsh_dots_auth_token'))
    assert.ok(audit1.allowedKeys.includes('dsh_dots_hmac_secret'))
    assert.ok(audit1.allowedKeys.includes('qwen_api_key'))
    assert.ok(audit1.allowedKeys.includes('deepseek_api_key'))
    assert.ok(audit1.allowedKeys.includes('google_api_key'))

    // 2. Second run MUST reuse existing tokens without rotating them
    const out2 = execFileSync(
      process.execPath,
      [
        path.join(REPO_DIR, 'scripts', 'sync-vault-to-cloud.mjs'),
        '--dry-run',
        '--generate-auth',
        '--auth-file', authFile,
        '--input', credFile,
      ],
      { cwd: REPO_DIR, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmpDir } },
    )
    const audit2 = JSON.parse(out2)
    assert.equal(audit2.authLoadedFromFile, true)
    assert.equal(audit2.authGenerated, false)
    assert.equal(audit2.authPersisted, false)
    assert.deepEqual(loadBridgeAuthFile(authFile), saved)

    // 3. MacLaptopBridge auto-loads tokens from `authFile` (with ZERO inline secrets) & authenticates via HMAC + Bearer!
    const vault = new VaultBroker()
    vault.load({
      allowEnvFallback: false,
      secrets: {
        dsh_dots_auth_token: saved.dsh_dots_auth_token,
        dsh_dots_hmac_secret: saved.dsh_dots_hmac_secret,
      },
    })
    cloud = createDotsCloudServer({ vault, config: { steel: { enabled: false }, telegram: { mode: 'mac_bridge' } } })
    const { port: cloudPort } = await cloud.listen({ host: '127.0.0.1', port: 0 })

    bridge = new MacLaptopBridge({
      nodeId: 'mac-authfile-test',
      primaryUrl: `http://127.0.0.1:${cloudPort}`,
      enableSshFallback: false,
      authFile,
      controlPort: null,
      heartbeatIntervalMs: 0,
      primaryReprobeIntervalMs: 0,
      syncIntervalMs: 0,
    })
    assert.equal(bridge.authToken, saved.dsh_dots_auth_token)
    assert.equal(bridge.hmacSecret, saved.dsh_dots_hmac_secret)
    assert.equal(bridge._controlServer, null)

    await bridge.start()
    assert.equal(bridge.ws?.isOpen, true)
    assert.equal(bridge._controlServer, null, 'controlPort: null must keep control HTTP server disabled')

    // Verify sync authenticated cleanly with loaded auth file
    bridge.enqueueMutation({ entityType: 'daily_task', entityId: 'authfile_task_1', payload: { title: 'Synced via auth file' } })
    const receipt = await bridge.syncNow({ reason: 'authfile_test' })
    assert.equal(receipt.ok, true)
    assert.equal(receipt.pushed, 1)
    assert.equal(cloud.store.getDailyTask('authfile_task_1')?.title, 'Synced via auth file')
  } finally {
    if (bridge) await bridge.stop().catch(() => {})
    if (cloud) await cloud.close({ timeoutMs: 500 }).catch(() => {})
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('parseCredentialsYaml & Tier C3 DLP: handles refs, multiline cookies, nested records, arrays & hard-blocks all Tier C3 keys', () => {
  const realShapeYaml = `
version: 1
records:
  llm-pi-ai/deepseek-official:
    kind: api-key
    key: "sk-ds-record-001"
  llm-deepseek/default:
    kind: api-key
    payload:
      apiKey: "sk-ds-llm-deepseek-002"
  llm-pi-ai/zai-54:
    kind: api-key
    apiKey: "zai-sub-54-key"
  llm-pi-ai/anthropic:
    kind: api-key
    key: "sk-ant-payg-key"
  llm-pi-ai/openai-codex:
    kind: grant
    payload:
      type: oauth
      access: "ey-codex-access-secret"
      refresh: "rt-codex-refresh-secret"
  llm-pi-ai/claude-code:
    kind: grant
    payload:
      accessToken: "oat-claude-code-secret"
  llm-pi-ai/antigravity:
    kind: grant
    refresh_token: "rt-agy-secret"
  llm-pi-ai/chatgpt:
    kind: grant
    access_token: "at-chatgpt-secret"
  client-connection/browser-session:
    kind: grant
    payload:
      version: 1
      secret: "browser-sess-secret"
refs:
  QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY: "sk-sp-qwen-plan-key"
  GOOGLE_API_KEY: "AIzaSyGoogleRealTestKey00001"
  OPENAI_API_KEY: "sk-openai-test-0001"
  QWEN_CLOUD_COOKIE: cookie_part_1=abc; path=/;
    cookie_part_2=def; colon:inside=1;
    cookie_part_3=ghi
  APPLE_KEYCHAIN_SECRET: "kc-secret-should-block"
  SSH_PRIVATE_KEY: |
    -----BEGIN OPENSSH PRIVATE KEY-----
    b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=
    -----END OPENSSH PRIVATE KEY-----
  AGENT_CHROME_COOKIE: "sid=agent-chrome-secret"
  OPENROUTER_API_KEY: "card 4111 1111 1111 1111"
`
  const parsed = parseCredentialsYaml(realShapeYaml)
  assert.ok(parsed.refs.QWEN_CLOUD_COOKIE.includes('cookie_part_1=abc'))
  assert.ok(parsed.refs.QWEN_CLOUD_COOKIE.includes('cookie_part_3=ghi'))
  assert.equal(parsed.refs['colon'], undefined, 'multiline continuation with colon must not create bogus key')

  const { allowed, blocked } = extractAllowlistedSecrets(parsed)
  assert.equal(allowed.deepseek_api_key, 'sk-ds-llm-deepseek-002')
  assert.equal(allowed.zai_api_key, 'zai-sub-54-key')
  assert.equal(allowed.qwen_api_key, 'sk-sp-qwen-plan-key')
  assert.equal(allowed.google_api_key, 'AIzaSyGoogleRealTestKey00001')
  assert.equal(allowed.openai_api_key, 'sk-openai-test-0001')
  assert.equal(allowed.anthropic_api_key, 'sk-ant-payg-key')

  // All Tier C3 keys & Luhn PAN MUST be blocked!
  assert.equal(allowed.openrouter_api_key, undefined)
  assert.equal(allowed.qwen_cloud_cookie, undefined)
  assert.equal(allowed.apple_keychain_secret, undefined)
  assert.equal(allowed.ssh_private_key, undefined)
  assert.equal(allowed.agent_chrome_cookie, undefined)

  const blockedKeys = new Set(blocked.map(b => b.key))
  for (const mustBlock of [
    'openai-codex_oauth',
    'claude-code_oauth',
    'antigravity_oauth',
    'chatgpt_oauth',
    'browser-session_oauth',
    'qwen_cloud_cookie',
    'apple_keychain_secret',
    'ssh_private_key',
    'agent_chrome_cookie',
    'openrouter_api_key',
  ]) {
    assert.ok(blockedKeys.has(mustBlock), `Expected '${mustBlock}' to be Tier C3 blocked, got: ${[...blockedKeys].join(', ')}`)
  }

  // Also test array-shaped `records:` YAML
  const arrayYaml = `
records:
  - id: llm-pi-ai/gemini
    kind: api-key
    apiKey: "AIzaSyGeminiArrayKey99999"
  - id: llm-pi-ai/chatgpt-plus
    kind: grant
    refresh_token: "rt-chatgpt-array"
`
  const parsedArr = parseCredentialsYaml(arrayYaml)
  assert.ok(Array.isArray(parsedArr.records))
  assert.equal(parsedArr.records.length, 2)
  const arrRes = extractAllowlistedSecrets(parsedArr)
  assert.equal(arrRes.allowed.gemini_api_key, 'AIzaSyGeminiArrayKey99999')
  assert.ok(arrRes.blocked.some(b => b.key === 'chatgpt-plus_oauth'))

  // CloudLlmClient resolves gemini-official via google_api_key fallback when gemini_api_key is unset
  const vault = new VaultBroker()
  vault.load({ allowEnvFallback: false, secrets: { google_api_key: 'AIzaSyGoogleRealTestKey00001' } })
  const llm = new CloudLlmClient({ vault, allowCashFallback: true })
  assert.deepEqual(llm.selectRoutes().map(r => r.id), ['gemini-official'])
})

test('MacLaptopBridge loopback HTTP control API: GET /healthz, GET /status (full DSH Desktop contract), POST /sync & clean shutdown', async () => {
  const BEARER = 'ctrl-api-test-bearer-999999'
  const HMAC = 'ctrl-api-test-hmac-888888'
  const vault = new VaultBroker()
  vault.load({
    allowEnvFallback: false,
    secrets: { dsh_dots_auth_token: BEARER, dsh_dots_hmac_secret: HMAC },
  })

  let fakeNow = 1_760_000_000_000
  const cloud = createDotsCloudServer({
    vault,
    config: { steel: { enabled: false }, telegram: { mode: 'mac_bridge' } },
    nowFn: () => fakeNow,
  })
  const { port: cloudPort } = await cloud.listen({ host: '127.0.0.1', port: 0 })

  // Park one LocalBound mission before bridge connects so waitingLocalBridgeCount is verified!
  await cloud.runner.dispatchMission({
    id: 'mis_parked_status_check',
    botId: 'notes-dot',
    title: 'Parked mission for status test',
    locality: 'LocalBound',
    requiredCapability: 'local.cua',
    payload: { capability: 'local.cua', action: 'screenshot' },
  })

  let bridge = null
  try {
    bridge = new MacLaptopBridge({
      nodeId: 'mac-ctrl-ui',
      primaryUrl: `http://127.0.0.1:${cloudPort}`,
      enableSshFallback: false,
      authToken: BEARER,
      hmacSecret: HMAC,
      controlPort: 0,
      heartbeatIntervalMs: 0,
      primaryReprobeIntervalMs: 0,
      syncIntervalMs: 0,
      nowFn: () => fakeNow,
    })
    // Keep screen locked so local.cua mission stays parked (waitingLocalBridgeCount === 1)
    bridge.screenUnlocked = false

    await bridge.start()
    fakeNow += 42_000 // Advance 42 seconds for uptimeSec check

    const addr = bridge._controlServer.address()
    assert.equal(addr.address, '127.0.0.1', 'Control HTTP server MUST bind strictly to 127.0.0.1')
    const ctrlBase = `http://127.0.0.1:${addr.port}`

    // 1. GET /healthz
    const hzRes = await fetch(`${ctrlBase}/healthz`)
    assert.equal(hzRes.status, 200)
    assert.equal(hzRes.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await hzRes.json(), { ok: true })

    // 2. GET /status full DSH Desktop UI contract
    const stRes = await fetch(`${ctrlBase}/status`)
    assert.equal(stRes.status, 200)
    const st = await stRes.json()
    assert.equal(st.ok, true)
    assert.equal(st.connected, true)
    assert.equal(st.activeTransport, 'direct')
    assert.equal(st.cloudUrl, `http://127.0.0.1:${cloudPort}`)
    assert.equal(st.nodeId, 'mac-ctrl-ui')
    assert.equal(typeof st.lastSyncAt, 'string')
    assert.equal(st.lastSyncResult?.ok, true)
    assert.equal(st.outboxPending, 0)
    assert.equal(typeof st.serverSeq, 'number')
    assert.ok(Array.isArray(st.capabilities) && st.capabilities.length >= 5)
    assert.equal(st.waitingLocalBridgeCount, 1)
    assert.equal(st.telegramMode, 'mac_bridge')
    assert.equal(st.uptimeSec, 42)
    // Ensure zero secrets in /status JSON
    const stRaw = JSON.stringify(st)
    assert.ok(!stRaw.includes(BEARER))
    assert.ok(!stRaw.includes(HMAC))

    // 3. POST /sync triggers immediate bidirectional delta sync & returns receipt
    bridge.enqueueMutation({
      entityType: 'daily_task',
      entityId: 'ui_sync_task_1',
      payload: { title: 'Triggered from DSH Desktop UI' },
    })
    const stBeforeSync = await (await fetch(`${ctrlBase}/status`)).json()
    assert.equal(stBeforeSync.outboxPending, 1)

    const syncRes = await fetch(`${ctrlBase}/sync`, { method: 'POST' })
    assert.equal(syncRes.status, 200)
    const receipt = await syncRes.json()
    assert.equal(receipt.ok, true)
    assert.equal(receipt.pushed, 1)
    assert.equal(receipt.pendingOutbox, 0)
    assert.equal(typeof receipt.syncedAt, 'string')
    assert.equal(cloud.store.getDailyTask('ui_sync_task_1')?.title, 'Triggered from DSH Desktop UI')

    const stAfterSync = await (await fetch(`${ctrlBase}/status`)).json()
    assert.equal(stAfterSync.outboxPending, 0)
    assert.equal(stAfterSync.serverSeq, receipt.headSeq)
    assert.equal(stAfterSync.lastSyncResult?.pushed, 1)

    // 4. Clean fast shutdown closes control server immediately even with keep-alive connections
    const stopStart = Date.now()
    await bridge.stop()
    bridge = null
    assert.ok(Date.now() - stopStart < 1500, 'MacLaptopBridge.stop() should close control HTTP cleanly < 1.5s')
    await assert.rejects(() => fetch(`${ctrlBase}/healthz`))
  } finally {
    if (bridge) await bridge.stop().catch(() => {})
    await cloud.close({ timeoutMs: 500 }).catch(() => {})
  }
})

test('scripts/install-mac-bridge.mjs --dry-run renders valid plists with resolved absolute paths, zero secrets & plutil -lint pass', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-plist-test-'))
  try {
    // 1. CLI --dry-run --json
    const cliOut = execFileSync(
      process.execPath,
      [
        path.join(REPO_DIR, 'scripts', 'install-mac-bridge.mjs'),
        '--dry-run',
        '--json',
        '--home-dir', tmpDir,
      ],
      { cwd: REPO_DIR, encoding: 'utf8' },
    )
    const parsed = JSON.parse(cliOut)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.mode, 'dry-run')
    assert.ok(path.isAbsolute(parsed.config.nodePath))
    assert.equal(parsed.config.repoDir, REPO_DIR)
    assert.equal(parsed.config.bridgeLogPath, path.join(tmpDir, 'Library', 'Logs', 'dsh-dots-bridge.log'))
    assert.equal(parsed.config.httpPort, 3849)

    const bridgeXml = parsed.plists[BRIDGE_LABEL]
    const midnightXml = parsed.plists[MIDNIGHT_LABEL]
    assert.ok(bridgeXml.includes(parsed.config.nodePath))
    assert.ok(bridgeXml.includes(path.join(REPO_DIR, 'bridge', 'mac-bridge.js')))
    assert.ok(bridgeXml.includes(path.join(tmpDir, 'Library', 'Logs', 'dsh-dots-bridge.log')))
    assert.ok(bridgeXml.includes('<key>DSH_DOTS_BRIDGE_HTTP_PORT</key>'))
    assert.ok(bridgeXml.includes('<string>3849</string>'))
    assert.ok(bridgeXml.includes('<key>DSH_DOTS_AUTH_FILE</key>'))
    assert.ok(midnightXml.includes('http://127.0.0.1:3849/sync'))
    assert.equal(assertPlistContainsNoSecrets(bridgeXml), true)
    assert.equal(assertPlistContainsNoSecrets(midnightXml), true)

    // 2. Verify secret-guard rejects any plist attempting to embed secrets
    assert.throws(() => assertPlistContainsNoSecrets('<key>DSH_DOTS_AUTH_TOKEN</key><string>abc</string>'))
    assert.throws(() => assertPlistContainsNoSecrets('<string>sk-secret-key-1234567890</string>'))

    // 3. Test --install --no-load into temp LaunchAgents dir + plutil -lint validation
    const launchAgentsDir = path.join(tmpDir, 'Library', 'LaunchAgents')
    const installRes = installMacBridge({
      install: true,
      dryRun: false,
      load: false,
      homeDir: tmpDir,
      launchAgentsDir,
    })
    assert.equal(installRes.ok, true)
    assert.equal(installRes.written.length, 2)
    for (const plistFile of installRes.written) {
      assert.equal(fs.existsSync(plistFile), true)
      if (process.platform === 'darwin') {
        const lint = execFileSync('/usr/bin/plutil', ['-lint', plistFile], { encoding: 'utf8' })
        assert.match(lint, /OK/)
      }
    }

    // 4. No static personal plist files are shipped in bridge/
    const shippedPlists = fs.readdirSync(path.join(REPO_DIR, 'bridge')).filter(f => f.endsWith('.plist'))
    assert.deepEqual(shippedPlists, [], 'plists must be generated dynamically, never committed')

    // Sanity check helper render functions directly
    assert.ok(renderBridgePlist({ homeDir: tmpDir }).includes(BRIDGE_LABEL))
    assert.ok(renderMidnightSyncPlist({ homeDir: tmpDir }).includes(MIDNIGHT_LABEL))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Deployment scripts & systemd/Docker hardening: bash -n passes on all .sh files and compose.env profile wiring is consistent', () => {
  const shFiles = [
    path.join(REPO_DIR, 'scripts', 'deploy-cloud.sh'),
    ...fs.readdirSync(path.join(REPO_DIR, 'deploy'))
      .filter(f => f.endsWith('.sh'))
      .map(f => path.join(REPO_DIR, 'deploy', f)),
  ]
  assert.ok(shFiles.length >= 5)
  for (const sh of shFiles) {
    execFileSync('bash', ['-n', sh], { encoding: 'utf8' })
  }

  const serviceUnit = fs.readFileSync(path.join(REPO_DIR, 'deploy', 'dsh-dots.service'), 'utf8')
  assert.ok(serviceUnit.includes('EnvironmentFile=-/etc/dsh-dots/compose.env'))
  assert.ok(serviceUnit.includes('COMPOSE_PROFILES'))
  assert.ok(!serviceUnit.includes('ExecStart=/usr/bin/docker compose --profile browser'), 'ExecStart must not hardcode --profile browser')

  const deploySh = fs.readFileSync(path.join(REPO_DIR, 'scripts', 'deploy-cloud.sh'), 'utf8')
  assert.ok(deploySh.includes('/etc/dsh-dots/compose.env'))
  assert.ok(deploySh.includes('COMPOSE_PROFILES='))
  assert.ok(deploySh.includes('DSH_DOTS_STEEL_ENABLED='))
  assert.ok(deploySh.includes('DSH_DOTS_TELEGRAM_MODE='))

  const dockerfile = fs.readFileSync(path.join(REPO_DIR, 'Dockerfile'), 'utf8')
  assert.ok(dockerfile.includes('ARG NODE_IMAGE=node:24-slim'))
  assert.ok(dockerfile.includes('FROM ${NODE_IMAGE}'))
  assert.ok(dockerfile.includes('USER 10001:10001'))
  assert.ok(dockerfile.includes('node:sqlite'))

  const compose = fs.readFileSync(path.join(REPO_DIR, 'docker-compose.yml'), 'utf8')
  assert.ok(compose.includes('read_only: true'))
  assert.ok(compose.includes('user: "10001:10001"'))
  assert.ok(compose.includes('TMPDIR: "/tmp"'))
  assert.ok(compose.includes('DSH_DOTS_STEEL_ENABLED:'))
})

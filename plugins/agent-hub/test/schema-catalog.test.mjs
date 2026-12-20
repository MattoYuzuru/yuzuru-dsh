import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import {
  compareCandidateVersions,
  compareSemver,
  defaultConfig,
  detectBinaryVersion,
  findPreset,
  isPrerelease,
  listPresets,
  normalizeConfig,
  normalizeMcpServers,
  resolveCodexBinary,
  resolveEffectiveCommand,
} from '../core/schema.js'
import {
  ANTIGRAVITY_FALLBACK_LISTING,
  buildAcpCatalog,
  buildClaudeCodeCatalog,
  buildCodexCatalog,
  buildOpenAiLiveCatalog,
  buildStaticCatalog,
  resolveAcpVariant,
} from '../core/catalog.js'
import { serializeConfigForPatch, stripUndefinedDeep } from '../index.js'

test('presets include all built-in subscriptions, APIs, and custom drivers', () => {
  const ids = listPresets().map(p => p.presetId)
  for (const expected of [
    'antigravity', 'claude-code', 'codex', 'gemini-cli', 'opencode',
    'zai-glm', 'deepseek', 'openrouter', 'openai-api', 'gemini-api', 'custom-api', 'custom-cli',
  ]) {
    assert.ok(ids.includes(expected), `missing preset ${expected}`)
    assert.ok(findPreset(expected), `findPreset(${expected}) returned undefined`)
  }
})

test('defaultConfig normalizes cleanly with antigravity enabled and claude/codex ready to enable', () => {
  const cfg = normalizeConfig(defaultConfig())
  assert.equal(cfg.providers.length, 3)
  assert.equal(cfg.providers[0].id, 'antigravity')
  assert.equal(cfg.providers[0].enabled, true)
  assert.equal(cfg.providers[0].roles.orchestrator, true)
  assert.equal(cfg.providers[0].roles.subagent, true)
  assert.equal(cfg.providers[1].id, 'claude-code')
  assert.equal(cfg.providers[1].enabled, false)
  assert.equal(cfg.providers[2].id, 'codex')
  assert.equal(cfg.providers[2].enabled, false)
  assert.deepEqual(cfg.delegation.additionalAgents, ['subagent_antigravity'])
})

test('normalizeConfig rejects duplicate provider ids and duplicate enabled subagent tool names', () => {
  assert.throws(() => normalizeConfig({
    providers: [
      { id: 'dup', driver: 'cli-exec', command: 'echo', enabled: true },
      { id: 'dup', driver: 'cli-exec', command: 'echo', enabled: true },
    ],
  }), /duplicate provider id/i)

  assert.throws(() => normalizeConfig({
    providers: [
      { id: 'a', driver: 'cli-exec', command: 'echo', enabled: true, toolName: 'subagent_same' },
      { id: 'b', driver: 'cli-exec', command: 'echo', enabled: true, toolName: 'subagent_same' },
    ],
  }), /duplicate subagent toolName/i)
})

test('buildAcpCatalog groups reasoning efforts and resolves exact variant ids', () => {
  const cat = buildAcpCatalog('antigravity', ANTIGRAVITY_FALLBACK_LISTING, { presetId: 'antigravity', displayName: 'Google Antigravity' })
  const neon = cat.byId.get('gemini-4-neon')
  assert.ok(neon)
  assert.equal(neon.provider, 'antigravity')
  assert.equal(resolveAcpVariant(cat, 'gemini-4-neon', 'high'), 'gemini-4-neon-high')
  assert.equal(resolveAcpVariant(cat, 'gemini-4-neon', 'xhigh'), 'gemini-4-neon-xhigh')
  assert.equal(resolveAcpVariant(cat, 'gemini-pro-orchestrator', undefined), 'gemini-pro-orchestrator')
  assert.throws(() => resolveAcpVariant(cat, 'gemini-4-neon', 'bogus'), /no reasoning level/i)
})

test('buildStaticCatalog preserves reasoning efforts and thinkingFormat for OpenAI-compat routes', () => {
  const cfg = normalizeConfig({
    providers: [{
      id: 'hub-glm',
      presetId: 'zai-glm',
      enabled: true,
    }],
  })
  const cat = buildStaticCatalog(cfg.providers[0])
  const glm = cat.byId.get('glm-5.4')
  assert.ok(glm)
  assert.equal(glm.thinkingFormat, 'zai')
  assert.ok(glm.reasoning.efforts.some(e => e.id === 'max'))
})

test('serializeConfigForPatch produces zero undefined keys so ConfigEditor YAML round-trip matches strictly', () => {
  function assertNoUndefined(value, path = 'root') {
    if (Array.isArray(value)) {
      value.forEach((v, i) => {
        assert.notEqual(v, undefined, `unexpected undefined at ${path}[${i}]`)
        assertNoUndefined(v, `${path}[${i}]`)
      })
      return
    }
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        assert.notEqual(v, undefined, `unexpected undefined at ${path}.${k}`)
        assertNoUndefined(v, `${path}.${k}`)
      }
    }
  }

  // Test default config (antigravity + claude-code + codex) and every built-in preset.
  const allPresetProviders = listPresets().map((preset, i) => ({
    ...preset,
    id: `${preset.id}-${i}`,
    toolName: `subagent_p_${i}`,
    enabled: false,
  }))
  for (const raw of [defaultConfig(), { providers: allPresetProviders, delegation: { enabled: true } }]) {
    const normalized = normalizeConfig(raw)
    assertNoUndefined(normalized)
    const serialized = serializeConfigForPatch(normalized)
    assertNoUndefined(serialized)
    // Simulates `@deepseek-ai/dsh-config-editor`: `yaml.createNode` (drops undefined) -> `js-yaml` load -> `isDeepStrictEqual`
    const roundTripped = JSON.parse(JSON.stringify(serialized))
    assert.equal(isDeepStrictEqual(roundTripped, serialized), true)
  }

  // Explicit nested undefined values passed straight to stripUndefinedDeep are removed too.
  const messy = { a: 1, b: undefined, nested: [{ x: 'ok', y: undefined }, undefined] }
  assert.deepEqual(stripUndefinedDeep(messy), { a: 1, nested: [{ x: 'ok' }] })
})

test('compareSemver, compareCandidateVersions, resolveCodexBinary, and resolveEffectiveCommand prefer stable over prerelease, skip sync execFileSync, and preserve explicit user paths', () => {
  assert.ok(compareSemver('0.174.0', '0.171.0-alpha.13.2') > 0)
  assert.ok(compareSemver('0.171.0-alpha.13.2', '0.162.1') > 0)
  assert.ok(compareSemver('0.171.0', '0.171.0-alpha.13.2') > 0)
  assert.equal(isPrerelease('0.177.0-alpha.2.1'), true)
  assert.equal(isPrerelease('0.174.0'), false)

  // Stable ALWAYS outranks prerelease, even if prerelease has a higher core version!
  assert.ok(compareCandidateVersions('0.174.0', '0.177.0-alpha.2.1') > 0)
  assert.ok(compareCandidateVersions('0.162.1', '0.171.0-alpha.13.2') > 0)
  assert.ok(compareCandidateVersions('0.177.0-alpha.2.1', null) > 0)
  assert.ok(compareCandidateVersions('0.174.0', '0.162.1') > 0)

  const files = {
    '/home/u/.local/bin/codex': '/home/u/.codex/packages/standalone/releases/0.174.0-aarch64-apple-darwin/bin/codex',
    '/opt/homebrew/bin/codex': '/opt/homebrew/Cellar/codex/0.172.0/bin/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex': '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  }
  const pkgJson = {
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex-package.json': JSON.stringify({ version: '0.177.0-alpha.2.1' }),
  }
  let syncExecCalls = 0
  const fsOpts = {
    platform: 'darwin',
    home: '/home/u',
    env: {},
    existsSync: p => Boolean(files[p] || pkgJson[p]),
    realpathSync: p => files[p] ?? p,
    readFileSync: p => pkgJson[p],
    execFileSync: () => { syncExecCalls += 1; return '0.999.0' },
  }

  assert.equal(detectBinaryVersion('/home/u/.local/bin/codex', fsOpts), '0.174.0')
  assert.equal(detectBinaryVersion('/opt/homebrew/bin/codex', fsOpts), '0.172.0')
  assert.equal(detectBinaryVersion('/home/u/.codex/releases/0.171.0-alpha.13.2-aarch64-apple-darwin/bin/codex', fsOpts), '0.171.0-alpha.13.2')
  assert.equal(detectBinaryVersion('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', fsOpts), '0.177.0-alpha.2.1')

  // Default resolveCodexBinary NEVER invokes sync execFileSync and picks stable 0.174.0 over alpha 0.177.0-alpha.2.1.
  const best = resolveCodexBinary(fsOpts)
  assert.equal(best, '/home/u/.local/bin/codex')
  assert.equal(syncExecCalls, 0)

  // If ONLY a prerelease exists, resolveCodexBinary still finds it cleanly.
  const alphaOnly = resolveCodexBinary({
    ...fsOpts,
    existsSync: p => Boolean(p.includes('ChatGPT.app')),
  })
  assert.equal(alphaOnly, '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex')

  // Explicit existing user path is ALWAYS preserved (never hijacked to another candidate!).
  assert.equal(
    resolveEffectiveCommand('codex', 'codex', '/opt/homebrew/bin/codex', best, fsOpts),
    '/opt/homebrew/bin/codex',
  )
  // Bare 'codex' or missing standard path auto-resolves/repairs to preset command.
  assert.equal(resolveEffectiveCommand('codex', 'codex', 'codex', best, fsOpts), best)
  assert.equal(resolveEffectiveCommand('codex', 'codex', '/usr/local/bin/codex', best, fsOpts), best)
  // Custom non-existent path or custom PATH wrapper name is NEVER overridden!
  assert.equal(
    resolveEffectiveCommand('codex', 'codex', '/custom/my-codex-wrapper', best, fsOpts),
    '/custom/my-codex-wrapper',
  )
  assert.equal(
    resolveEffectiveCommand('codex', 'codex', 'my-custom-codex', best, fsOpts),
    'my-custom-codex',
  )
})

test('normalizeConfig preserves maxTokensField and subagentMcpServers and sets Claude headless default to dontAsk', () => {
  const claudePreset = findPreset('claude-code')
  assert.equal(claudePreset.orchestratorPermissionMode, 'dontAsk')

  const cfg = normalizeConfig({
    providers: [
      {
        id: 'acp-no-sub-mcp',
        driver: 'acp',
        command: 'agy',
        args: ['acp'],
        subagentMcpServers: false,
      },
      {
        id: 'custom-oai',
        driver: 'openai-compat',
        baseURL: 'https://api.example.com/v1',
        models: [{ id: 'm1', name: 'M1', maxTokensField: 'max_completion_tokens' }],
      },
    ],
  })
  assert.equal(cfg.providers[0].subagentMcpServers, false)
  assert.equal(cfg.providers[1].models[0].maxTokensField, 'max_completion_tokens')
  const cat = buildStaticCatalog(cfg.providers[1])
  assert.equal(cat.byId.get('m1').maxTokensField, 'max_completion_tokens')

  const serialized = serializeConfigForPatch(cfg)
  assert.equal(isDeepStrictEqual(JSON.parse(JSON.stringify(serialized)), serialized), true)
})

test('live catalog builders convert Codex, Claude Code, ACP configOptions, and OpenAI/Gemini responses cleanly', () => {
  // 1. Codex: filters hidden, preserves ultra effort and defaultReasoningEffort, applies models_cache context window.
  const codexCat = buildCodexCatalog({ id: 'codex', displayName: 'OpenAI Codex', models: [] }, [
    {
      id: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      hidden: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }],
      inputModalities: ['text', 'image'],
    },
    { id: 'gpt-5.6-sol', displayName: 'Hidden', hidden: true },
  ], { 'gpt-6.2-sol': 512_000 })
  assert.deepEqual(codexCat.models.map(m => m.id), ['gpt-6.2-sol'])
  assert.equal(codexCat.byId.get('gpt-6.2-sol').contextWindow, 512_000)
  assert.equal(codexCat.byId.get('gpt-6.2-sol').reasoning.defaultEffort, 'low')
  assert.ok(codexCat.byId.get('gpt-6.2-sol').reasoning.efforts.some(e => e.id === 'ultra'))

  // 2. Claude Code: deduplicates default when covered, preserves 1M context and distinct default if uncovered.
  const claudeCat = buildClaudeCodeCatalog({ id: 'claude-code', displayName: 'Claude Code', models: [] }, [
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Opus 5.5 · Best', supportsEffort: true, supportedEffortLevels: ['low', 'max'] },
    { value: 'claude-fable-5-2[1m]', resolvedModel: 'claude-fable-5-2[1m]', displayName: 'Fable', description: 'Fable 5.2 · 1M', supportsEffort: true, supportedEffortLevels: ['high', 'max'] },
    { value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku', description: 'Haiku 4.5 · Fast' },
  ])
  assert.deepEqual(claudeCat.models.map(m => m.id), ['opus', 'claude-fable-5-2[1m]', 'haiku'])
  assert.equal(claudeCat.byId.get('opus').name, 'Claude Opus 5.5')
  assert.equal(claudeCat.byId.get('claude-fable-5-2[1m]').contextWindow, 1_000_000)
  assert.equal(claudeCat.byId.get('haiku').reasoning, undefined)

  const uniqueDefaultCat = buildClaudeCodeCatalog({ id: 'claude-code', displayName: 'Claude Code', models: [] }, [
    { value: 'default', resolvedModel: 'claude-opus-6-0', displayName: 'Default (Opus 6)' },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet' },
  ])
  assert.deepEqual(uniqueDefaultCat.models.map(m => m.id), ['default', 'sonnet'])

  // 3. ACP configOptions entry shape (`{ value, name, description }`)
  const acpCat = buildAcpCatalog('opencode', [
    { value: 'opencode/big-pickle', name: 'opencode/Big Pickle', description: 'Primary model' },
  ], { presetId: 'opencode', displayName: 'OpenCode' })
  assert.equal(acpCat.byId.get('opencode/big-pickle').description, 'Primary model')

  // 4. OpenAI API `/v1/models`: drops non-chat and dated snapshots, sorts newest first, infers reasoning for gpt-6*.
  const oaiCat = buildOpenAiLiveCatalog({ id: 'hub-openai', presetId: 'openai-api', displayName: 'OpenAI API', models: [] }, [
    { id: 'text-embedding-3-large', created: 900 },
    { id: 'gpt-4.1', created: 200 },
    { id: 'gpt-6.2', created: 500 },
    { id: 'gpt-6.2-2026-11-01', created: 501 },
  ], 'openai-completions')
  assert.deepEqual(oaiCat.models.map(m => m.id), ['gpt-6.2', 'gpt-4.1'])
  assert.ok(oaiCat.byId.get('gpt-6.2').reasoning.efforts.some(e => e.id === 'high'))
  assert.deepEqual(oaiCat.byId.get('gpt-6.2').inputModalities, ['text', 'image'])
})

test('normalizeMcpServers enforces ACP stdio/http/sse shapes and keeps serializeConfigForPatch free of undefined keys', () => {
  const normalized = normalizeMcpServers([
    // Valid stdio with explicit type:'stdio' and omitted args/env -> untagged with default []
    { type: 'stdio', name: '  minimal-stdio  ', command: ' /usr/bin/node ' },
    // Valid stdio with env object map (ignoring undefined values) and args
    { name: 'env-map-stdio', command: 'node', args: ['/tmp/server.js', 42], env: { FOO: 'bar', SKIP: undefined, NUM: 7 } },
    // Valid HTTP with object-map headers
    { type: 'http', name: 'remote-http', url: 'https://mcp.example.com/rpc', headers: { Authorization: 'Bearer tok', DropMe: undefined } },
    // Valid SSE with omitted headers -> defaults to []
    { type: 'sse', name: 'remote-sse', url: 'https://mcp.example.com/sse' },
    // Valid URL without explicit type -> defaults to http with array headers
    { name: 'url-default-http', url: 'https://mcp.example.com/v2', headers: [{ name: ' X-Key ', value: 'abc' }, { name: '  ', value: 'bad' }] },
    // Invalid / nameless entries -> all dropped
    { command: 'node', args: ['nameless.js'] },
    { name: '   ', command: 'node' },
    { name: 'missing-cmd-and-url' },
    { type: 'stdio', name: 'stdio-no-cmd', url: 'https://example.com' },
    { type: 'http', name: 'http-no-url', command: 'node' },
    { type: 'ws', name: 'unsupported-type', url: 'wss://example.com' },
    null,
    'bad',
  ])

  assert.deepEqual(normalized, [
    { name: 'minimal-stdio', command: '/usr/bin/node', args: [], env: [] },
    { name: 'env-map-stdio', command: 'node', args: ['/tmp/server.js', '42'], env: [{ name: 'FOO', value: 'bar' }, { name: 'NUM', value: '7' }] },
    { type: 'http', name: 'remote-http', url: 'https://mcp.example.com/rpc', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
    { type: 'sse', name: 'remote-sse', url: 'https://mcp.example.com/sse', headers: [] },
    { type: 'http', name: 'url-default-http', url: 'https://mcp.example.com/v2', headers: [{ name: 'X-Key', value: 'abc' }] },
  ])
  assert.equal('type' in normalized[0], false)
  assert.equal('type' in normalized[1], false)

  const cfg = normalizeConfig({
    providers: [{
      id: 'acp-mcp-roundtrip',
      driver: 'acp',
      command: 'agy',
      args: ['acp'],
      mcpServers: [
        { type: 'stdio', name: 'web-smart', command: 'node' },
        { type: 'http', name: 'docs', url: 'https://docs.example.com', headers: { 'X-Token': '1' } },
        { command: 'drop-nameless' },
      ],
    }],
  })
  const serialized = serializeConfigForPatch(cfg)
  const roundTripped = JSON.parse(JSON.stringify(serialized))
  assert.equal(isDeepStrictEqual(roundTripped, serialized), true)
  assert.equal(serialized.providers[0].mcpServers.length, 2)
  assert.equal('type' in serialized.providers[0].mcpServers[0], false)
})

test('normalizeProvider derives distinct toolName for providers derived from a presetId with custom id', () => {
  const cfg = normalizeConfig({
    providers: [
      { id: 'codex', presetId: 'codex', enabled: true },
      { id: 'codex-work', presetId: 'codex', enabled: true },
      { id: 'codex-custom', presetId: 'codex', enabled: true, toolName: 'subagent_my_codex' },
    ],
  })
  assert.equal(cfg.providers[0].toolName, 'subagent_codex')
  assert.equal(cfg.providers[1].toolName, 'subagent_codex_work')
  assert.equal(cfg.providers[2].toolName, 'subagent_my_codex')
})

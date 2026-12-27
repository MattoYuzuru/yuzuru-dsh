/**
 * Configuration schema, validation, and built-in subscription presets for
 * `@local/dsh-agent-hub`.
 *
 * Pure JS with zero host imports so unit tests run directly with `node --test`.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'

export const DRIVERS = ['acp', 'claude-code', 'codex', 'openai-compat', 'cli-exec']
export const PERMISSIONS = ['auto', 'ask', 'allow', 'reject']
export const SUBAGENT_PERMISSIONS = ['allow', 'reject']
export const API_STYLES = ['openai-completions', 'google-generative-ai']

const ROUTE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/
const CRED_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export const DEFAULTS = {
  idleTimeoutMs: 30 * 60_000,
  graceMs: 5_000,
  permissions: 'auto',
  subagentPermission: 'reject',
}

const VERSION_CACHE = new Map()
const SEMVER_RE = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/

/** Compare two semver strings (`0.174.0` > `0.171.0-alpha.13.2` > `0.162.1`). */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i]
  }
  if (!pa.pre && !pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const sa = pa.pre[i]
    const sb = pb.pre[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    const na = /^\d+$/.test(sa) ? Number(sa) : null
    const nb = /^\d+$/.test(sb) ? Number(sb) : null
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb
    } else if (na !== null) {
      return -1
    } else if (nb !== null) {
      return 1
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1
    }
  }
  return 0
}

function parseSemver(input) {
  const m = SEMVER_RE.exec(String(input ?? ''))
  if (!m) return null
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split('.') : null,
  }
}

/** Return true if a semver string carries a prerelease tag (e.g. `-alpha.2.1`, `-beta.1`, `-rc.1`). */
export function isPrerelease(input) {
  const parsed = parseSemver(input)
  return Boolean(parsed?.pre && parsed.pre.length > 0)
}

/**
 * Compare candidate CLI binary versions for auto-discovery:
 *  - Stable releases ALWAYS outrank prereleases (e.g. `0.174.0` > `0.177.0-alpha.2.1`).
 *  - Prereleases outrank unknown/unversioned binaries (`null`).
 *  - Within the same stability tier, strictly newer semver wins.
 */
export function compareCandidateVersions(a, b) {
  const tier = (v) => {
    const p = parseSemver(v)
    if (!p) return 0
    return p.pre ? 1 : 2
  }
  const ta = tier(a)
  const tb = tier(b)
  if (ta !== tb) return ta - tb
  return compareSemver(a, b)
}

/**
 * Detect CLI binary version without spawning when package/release metadata exists
 * (e.g., Codex standalone `releases/0.174.0-...` or ChatGPT.app `codex-package.json`),
 * optionally falling back to `<bin> --version` when disambiguating multiple installs.
 */
export function detectBinaryVersion(binPath, options = {}) {
  if (!binPath) return null
  const fsRealpath = options.realpathSync ?? realpathSync
  const fsReadFile = options.readFileSync ?? readFileSync
  const fsExists = options.existsSync ?? existsSync

  let resolved = binPath
  try { resolved = fsRealpath(binPath) } catch {}

  for (const candidateDir of [dirname(binPath), dirname(resolved)]) {
    for (const rel of ['../codex-package.json', 'codex-package.json', '../../../codex-package.json']) {
      const pkgFile = join(candidateDir, rel)
      try {
        if (fsExists(pkgFile)) {
          const parsed = JSON.parse(fsReadFile(pkgFile, 'utf8'))
          if (typeof parsed?.version === 'string' && SEMVER_RE.test(parsed.version)) {
            return SEMVER_RE.exec(parsed.version)[0]
          }
        }
      } catch {}
    }
  }

  const segMatch = /(?:^|\/)(?:releases|versions)\/([^/]+)/.exec(resolved)
  if (segMatch) {
    const cleaned = segMatch[1].replace(/-(?:aarch64|arm64|x86_64|amd64|universal|darwin|apple|linux|windows)(?:-.*)?$/i, '')
    const verMatch = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(cleaned)
    if (verMatch) return verMatch[1]
  }

  const cellarMatch = /(?:^|\/)Cellar\/[^/]+\/([^/]+)/.exec(resolved)
  if (cellarMatch) {
    const verMatch = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(cellarMatch[1])
    if (verMatch) return verMatch[1]
  }

  if (options.allowExec === true) {
    if (VERSION_CACHE.has(resolved)) return VERSION_CACHE.get(resolved)
    try {
      const out = (options.execFileSync ?? execFileSync)(binPath, ['--version'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const m = SEMVER_RE.exec(out)
      const ver = m ? m[0] : null
      VERSION_CACHE.set(resolved, ver)
      return ver
    } catch {
      VERSION_CACHE.set(resolved, null)
    }
  }
  return null
}

/** Standard candidate locations for a CLI binary (newest metadata version wins when multiple exist). */
export function standardBinaryCandidates(binaryName, options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? env.HOME ?? ''
  if (platform === 'win32') return []
  return [
    ...(home ? [`${home}/.local/bin/${binaryName}`] : []),
    `/opt/homebrew/bin/${binaryName}`,
    `/usr/local/bin/${binaryName}`,
  ]
}

/** Standard candidate locations for OpenAI Codex CLI including macOS app bundles. */
export function codexBinaryCandidates(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? env.HOME ?? ''
  if (platform === 'win32') return []
  return [
    ...standardBinaryCandidates('codex', { env, platform, home }),
    ...(platform === 'darwin'
      ? [
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
          '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          ...(home
            ? [
                `${home}/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`,
                `${home}/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`,
                `${home}/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex`,
                `${home}/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`,
              ]
            : []),
        ]
      : []),
  ]
}

/** Resolve a standard binary path in `~/.local/bin` or Homebrew before falling back to `PATH`. */
export function resolveDefaultBinary(envVar, binaryName, options = {}) {
  const env = options.env ?? process.env
  const fsExists = options.existsSync ?? existsSync
  const fsRealpath = options.realpathSync ?? realpathSync
  if (envVar && typeof env[envVar] === 'string' && env[envVar].trim() !== '') {
    return env[envVar].trim()
  }
  const candidates = options.candidates ?? standardBinaryCandidates(binaryName, options)
  const seenReal = new Set()
  const found = []
  for (let i = 0; i < candidates.length; i++) {
    const p = candidates[i]
    if (!p || !fsExists(p)) continue
    let real = p
    try { real = fsRealpath(p) } catch {}
    if (seenReal.has(real)) continue
    seenReal.add(real)
    found.push({ path: p, priority: i })
  }
  if (found.length === 0) return binaryName
  if (found.length === 1) return found[0].path
  const scored = found.map(item => ({
    ...item,
    version: detectBinaryVersion(item.path, { ...options, allowExec: false }),
  }))
  scored.sort((a, b) => {
    const cmp = compareCandidateVersions(b.version, a.version)
    return cmp !== 0 ? cmp : a.priority - b.priority
  })
  return scored[0].path
}

/**
 * Resolve the best installed OpenAI Codex CLI across standalone (`~/.local/bin/codex`),
 * Homebrew, and macOS desktop app bundles (`ChatGPT.app` / `Codex.app`).
 *
 * Always prefers stable releases over prerelease/alpha builds and avoids synchronous
 * `execFileSync` on the main thread by default (`allowExec: false`).
 */
export function resolveCodexBinary(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const fsExists = options.existsSync ?? existsSync
  const fsRealpath = options.realpathSync ?? realpathSync

  if (typeof env.CODEX_BIN === 'string' && env.CODEX_BIN.trim() !== '') {
    return env.CODEX_BIN.trim()
  }
  if (platform === 'win32') return 'codex'

  const rawCandidates = options.candidates ?? codexBinaryCandidates(options)

  const seenReal = new Set()
  const found = []
  for (let i = 0; i < rawCandidates.length; i++) {
    const p = rawCandidates[i]
    if (!p || !fsExists(p)) continue
    let real = p
    try { real = fsRealpath(p) } catch {}
    if (seenReal.has(real)) continue
    seenReal.add(real)
    found.push({ path: p, priority: i })
  }

  if (found.length === 0) return 'codex'
  if (found.length === 1) return found[0].path

  const allowExec = options.allowExec === true
  const scored = found.map(item => ({
    ...item,
    version: detectBinaryVersion(item.path, { ...options, allowExec }),
  }))
  scored.sort((a, b) => {
    const cmp = compareCandidateVersions(b.version, a.version)
    return cmp !== 0 ? cmp : a.priority - b.priority
  })
  return scored[0].path
}

/**
 * Resolve the effective command for a provider:
 *  - Empty command -> use auto-discovered preset command.
 *  - Bare `'codex'` for Codex -> use auto-discovered preset command.
 *  - Standard auto-discovered Codex path that no longer exists on disk -> auto-repair to preset command.
 *  - Existing explicit user path OR any custom path/command -> ALWAYS preserved untouched!
 */
export function resolveEffectiveCommand(driver, presetId, rawCommand, presetCommand, options = {}) {
  const raw = typeof rawCommand === 'string' ? rawCommand.trim() : ''
  const preset = typeof presetCommand === 'string' ? presetCommand.trim() : ''
  if (raw === '') return preset
  if (!preset || raw === preset) return raw

  const fsExists = options.existsSync ?? existsSync
  if (driver === 'codex' || presetId === 'codex') {
    const standardPaths = new Set(['codex', ...(options.codexCandidates ?? codexBinaryCandidates(options))])
    if (raw === 'codex') return preset
    if (standardPaths.has(raw) && !fsExists(raw)) return preset
  }
  return raw
}

/**
 * Built-in presets covering major subscriptions, CLI agents, and API gateways.
 * Users can adopt any preset from Settings -> Agent Hub or declare a fully custom
 * provider in `cordis.patch.yml`.
 */
export const PRESETS = [
  {
    presetId: 'antigravity',
    id: 'antigravity',
    displayName: 'Google Antigravity',
    description: 'Gemini 4 (Hydrogen / Neon / Carbon), Orchestrator, and Claude via Google Antigravity CLI over ACP.',
    driver: 'acp',
    authKind: 'cli-login',
    command: () => resolveDefaultBinary('AGY_BIN', 'agy'),
    args: ['acp', '--sandbox'],
    loginArgs: ['acp', '--login'],
    statusArgs: ['--version'],
    permissions: 'auto',
    subagentPermission: 'reject',
    includeClaude: true,
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_antigravity',
    roleHint: 'Google Antigravity agent (Gemini 4 / Orchestrator) for independent planning, analysis, and code review.',
    advertiseToOrchestrator: true,
    models: [],
  },
  {
    presetId: 'claude-code',
    id: 'claude-code',
    displayName: 'Claude Code',
    description: 'Anthropic Claude Pro/Max subscription or API key via the official Claude Code CLI.',
    driver: 'claude-code',
    authKind: 'cli-login',
    command: () => resolveDefaultBinary('CLAUDE_BIN', 'claude'),
    args: [],
    loginArgs: ['auth', 'login'],
    statusArgs: ['auth', 'status'],
    permissionMode: 'dontAsk',
    orchestratorPermissionMode: 'dontAsk',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_claude_code',
    roleHint: 'Claude Code agent for deep code authoring, refactoring, and architectural reviews.',
    advertiseToOrchestrator: true,
    models: [],
  },
  {
    presetId: 'codex',
    id: 'codex',
    displayName: 'OpenAI Codex',
    description: 'ChatGPT Plus/Pro subscription or API key via OpenAI Codex CLI (app-server JSON-RPC).',
    driver: 'codex',
    authKind: 'cli-login',
    command: () => resolveCodexBinary(),
    args: ['app-server', '--stdio'],
    loginArgs: ['login'],
    statusArgs: ['login', 'status'],
    permissionMode: 'never',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_codex',
    roleHint: 'OpenAI Codex agent for scoped engineering tasks, test writing, and bug fixes.',
    advertiseToOrchestrator: true,
    models: [],
  },
  {
    presetId: 'gemini-cli',
    id: 'gemini-cli',
    displayName: 'Google Gemini CLI',
    description: 'Google AI / Code Assist subscription via Gemini CLI over ACP.',
    driver: 'acp',
    authKind: 'cli-login',
    command: () => resolveDefaultBinary('GEMINI_BIN', 'gemini'),
    args: ['--experimental-acp'],
    loginArgs: [],
    statusArgs: ['--version'],
    permissions: 'auto',
    subagentPermission: 'reject',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_gemini_cli',
    roleHint: 'Google Gemini CLI agent for codebase analysis, long-context synthesis, and parallel tasks.',
    advertiseToOrchestrator: true,
    models: [],
  },
  {
    presetId: 'opencode',
    id: 'opencode',
    displayName: 'OpenCode',
    description: 'OpenCode CLI agent over ACP with any model configured in OpenCode.',
    driver: 'acp',
    authKind: 'cli-login',
    command: () => resolveDefaultBinary('OPENCODE_BIN', 'opencode'),
    args: ['acp'],
    loginArgs: ['auth', 'login'],
    statusArgs: ['--version'],
    permissions: 'auto',
    subagentPermission: 'reject',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_opencode',
    roleHint: 'OpenCode ACP agent for independent implementation and tool workflows.',
    advertiseToOrchestrator: false,
    models: [],
  },
  {
    presetId: 'zai-glm',
    id: 'hub-zai-glm',
    displayName: 'Z.AI GLM Coding Plan',
    description: 'Z.AI GLM Coding Plan (OpenAI-compatible) using ZAI_API_KEY from Harness credentials.',
    driver: 'openai-compat',
    authKind: 'api-key',
    apiStyle: 'openai-completions',
    baseURL: 'https://api.z.ai/api/coding/paas/v4',
    apiKeyEnv: 'ZAI_API_KEY',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_glm',
    roleHint: 'Z.AI GLM-5.4 fast coding specialist for focused implementation and verification.',
    advertiseToOrchestrator: false,
    models: [
      { id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 1000000, maxTokens: 131072, reasoningEfforts: ['off', 'low', 'high', 'max'], thinkingFormat: 'zai' },
    ],
  },
  {
    presetId: 'deepseek',
    id: 'hub-deepseek',
    displayName: 'DeepSeek API',
    description: 'DeepSeek Reasoner & Chat via DEEPSEEK_API_KEY stored in Harness credentials.',
    driver: 'openai-compat',
    authKind: 'api-key',
    apiStyle: 'openai-completions',
    baseURL: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_deepseek',
    roleHint: 'DeepSeek model for fast analytical tasks, summaries, and code checks.',
    advertiseToOrchestrator: false,
    models: [],
  },
  {
    presetId: 'openrouter',
    id: 'hub-openrouter',
    displayName: 'OpenRouter',
    description: 'OpenRouter multi-model gateway (Gemini, Claude, GPT, DeepSeek, Qwen) via OPENROUTER_API_KEY.',
    driver: 'openai-compat',
    authKind: 'api-key',
    apiStyle: 'openai-completions',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_openrouter',
    roleHint: 'OpenRouter model gateway for multi-vendor second opinions and specialized tasks.',
    advertiseToOrchestrator: false,
    models: [],
  },
  {
    presetId: 'openai-api',
    id: 'hub-openai',
    displayName: 'OpenAI API',
    description: 'OpenAI GPT / o-series models via OPENAI_API_KEY stored in Harness credentials.',
    driver: 'openai-compat',
    authKind: 'api-key',
    apiStyle: 'openai-completions',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_openai',
    roleHint: 'OpenAI API model for engineering, reasoning, and code review.',
    advertiseToOrchestrator: false,
    models: [],
  },
  {
    presetId: 'gemini-api',
    id: 'hub-gemini',
    displayName: 'Google Gemini API',
    description: 'Google Gemini models via GEMINI_API_KEY (Generative Language API) stored in Harness credentials.',
    driver: 'openai-compat',
    authKind: 'api-key',
    apiStyle: 'google-generative-ai',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    apiKeyEnv: 'GEMINI_API_KEY',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_gemini_api',
    roleHint: 'Google Gemini API model for long-context analysis and fast synthesis.',
    advertiseToOrchestrator: false,
    models: [],
  },
  {
    presetId: 'custom-api',
    id: 'custom-api',
    displayName: 'Custom OpenAI-Compatible API',
    description: 'Any OpenAI-compatible endpoint (Ollama, vLLM, LiteLLM, Anthropic/Mistral proxy, corporate gateway).',
    driver: 'openai-compat',
    authKind: 'api-key',
    apiStyle: 'openai-completions',
    baseURL: 'http://localhost:11434/v1',
    apiKeyEnv: 'CUSTOM_API_KEY',
    roles: { orchestrator: true, subagent: true },
    toolName: 'subagent_custom_api',
    roleHint: 'Custom OpenAI-compatible model endpoint.',
    advertiseToOrchestrator: false,
    models: [
      { id: 'default', name: 'Default Model', contextWindow: 128000, maxTokens: 16384 },
    ],
  },
  {
    presetId: 'custom-cli',
    id: 'custom-agent',
    displayName: 'Custom CLI Agent',
    description: 'Any local CLI agent accepting a prompt via argument or stdin.',
    driver: 'cli-exec',
    authKind: 'none',
    command: '',
    args: [],
    promptMode: 'stdin',
    outputMode: 'text',
    roles: { orchestrator: false, subagent: true },
    toolName: 'subagent_custom',
    roleHint: 'Custom local CLI agent.',
    advertiseToOrchestrator: false,
    models: [
      { id: 'default', name: 'Default', contextWindow: 128000, maxTokens: 16384 },
    ],
  },
]

export function listPresets() {
  return PRESETS.map((preset) => ({
    ...preset,
    command: typeof preset.command === 'function' ? preset.command() : preset.command,
    args: Array.isArray(preset.args) ? [...preset.args] : [],
    loginArgs: Array.isArray(preset.loginArgs) ? [...preset.loginArgs] : [],
    statusArgs: Array.isArray(preset.statusArgs) ? [...preset.statusArgs] : [],
    models: Array.isArray(preset.models) ? preset.models.map(m => ({ ...m })) : [],
    roles: { ...preset.roles },
  }))
}

export function findPreset(presetId) {
  const found = PRESETS.find(p => p.presetId === presetId)
  if (!found) return undefined
  return {
    ...found,
    command: typeof found.command === 'function' ? found.command() : found.command,
    args: Array.isArray(found.args) ? [...found.args] : [],
    loginArgs: Array.isArray(found.loginArgs) ? [...found.loginArgs] : [],
    statusArgs: Array.isArray(found.statusArgs) ? [...found.statusArgs] : [],
    models: Array.isArray(found.models) ? found.models.map(m => ({ ...m })) : [],
    roles: { ...found.roles },
  }
}

/** Default config installed with the bundle if `cordis.patch.yml` leaves config empty. */
export function defaultConfig() {
  const ag = findPreset('antigravity')
  const claude = findPreset('claude-code')
  const codex = findPreset('codex')
  return {
    providers: [
      {
        ...ag,
        enabled: true,
      },
      {
        ...claude,
        enabled: false,
      },
      {
        ...codex,
        commandMode: 'auto',
        enabled: false,
      },
    ],
    delegation: {
      enabled: true,
      additionalAgents: ['subagent_antigravity'],
      instructions: '',
      shareWithExternalOrchestrators: true,
    },
  }
}

/**
 * Validate and normalize the complete hub configuration.
 * Throws descriptive errors for malformed entries so configEditor rejects invalid writes.
 */
export function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' && Object.keys(raw).length > 0 ? raw : defaultConfig()
  const rawProviders = Array.isArray(source.providers) ? source.providers : defaultConfig().providers
  const seenIds = new Set()
  const seenTools = new Set()
  const providers = rawProviders.map((entry, idx) => normalizeProvider(entry, idx, seenIds, seenTools))

  const rawDelegation = source.delegation && typeof source.delegation === 'object' ? source.delegation : {}
  const delegation = {
    enabled: rawDelegation.enabled !== false,
    additionalAgents: Array.isArray(rawDelegation.additionalAgents)
      ? [...new Set(rawDelegation.additionalAgents.map(s => String(s).trim()).filter(Boolean))]
      : [],
    instructions: typeof rawDelegation.instructions === 'string' ? rawDelegation.instructions : '',
    shareWithExternalOrchestrators: rawDelegation.shareWithExternalOrchestrators !== false,
  }

  // Legacy `catalogs` key from pre-0.3.8 configs is ignored harmlessly on load and never re-emitted.
  return {
    providers,
    delegation,
    ...(source.goalAlias === true ? { goalAlias: true } : {}),
  }
}

export function normalizeProvider(raw, index = 0, seenIds = new Set(), seenTools = new Set()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`agent-hub: providers[${index}] must be an object`)
  }
  const preset = typeof raw.presetId === 'string' ? findPreset(raw.presetId) : undefined
  const merged = preset ? { ...preset, ...raw, roles: { ...preset.roles, ...(raw.roles ?? {}) } } : raw

  const id = String(merged.id ?? '').trim().toLowerCase()
  if (!ROUTE_ID_RE.test(id)) {
    throw new Error(`agent-hub: providers[${index}].id "${id}" must match ${ROUTE_ID_RE}`)
  }
  if (seenIds.has(id)) {
    throw new Error(`agent-hub: duplicate provider id "${id}"`)
  }
  seenIds.add(id)

  const driver = String(merged.driver ?? '').trim()
  if (!DRIVERS.includes(driver)) {
    throw new Error(`agent-hub: provider "${id}" has unsupported driver "${driver}" (expected one of ${DRIVERS.join(', ')})`)
  }

  const displayName = String(merged.displayName ?? id).trim() || id
  const enabled = merged.enabled !== false
  const roles = {
    orchestrator: merged.roles?.orchestrator !== false,
    subagent: merged.roles?.subagent !== false,
  }

  const defaultToolName = `subagent_${id.replace(/[^a-z0-9]+/g, '_')}`
  const explicitToolName = typeof raw.toolName === 'string' && raw.toolName.trim() !== '' ? raw.toolName : undefined
  const inheritedToolName = preset && id === preset.id ? preset.toolName : undefined
  const toolName = String(explicitToolName ?? inheritedToolName ?? defaultToolName).trim().toLowerCase()
  if (roles.subagent && !TOOL_NAME_RE.test(toolName)) {
    throw new Error(`agent-hub: provider "${id}" toolName "${toolName}" must match ${TOOL_NAME_RE}`)
  }
  if (enabled && roles.subagent) {
    if (seenTools.has(toolName)) {
      throw new Error(`agent-hub: duplicate subagent toolName "${toolName}"`)
    }
    seenTools.add(toolName)
  }

  const permissions = merged.permissions ?? DEFAULTS.permissions
  if (!PERMISSIONS.includes(permissions)) {
    throw new Error(`agent-hub: provider "${id}" permissions must be one of ${PERMISSIONS.join(', ')}`)
  }
  const subagentPermission = merged.subagentPermission ?? DEFAULTS.subagentPermission
  if (!SUBAGENT_PERMISSIONS.includes(subagentPermission)) {
    throw new Error(`agent-hub: provider "${id}" subagentPermission must be one of ${SUBAGENT_PERMISSIONS.join(', ')}`)
  }

  const idleTimeoutMs = merged.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 60_000) {
    throw new Error(`agent-hub: provider "${id}" idleTimeoutMs must be an integer >= 60000`)
  }
  const graceMs = merged.graceMs ?? DEFAULTS.graceMs
  if (!Number.isSafeInteger(graceMs) || graceMs < 100 || graceMs > 60_000) {
    throw new Error(`agent-hub: provider "${id}" graceMs must be an integer between 100 and 60000`)
  }

  const apiKeyEnv = typeof merged.apiKeyEnv === 'string' && merged.apiKeyEnv.trim() !== ''
    ? merged.apiKeyEnv.trim()
    : undefined
  if (apiKeyEnv !== undefined && !CRED_REF_RE.test(apiKeyEnv)) {
    throw new Error(`agent-hub: provider "${id}" apiKeyEnv "${apiKeyEnv}" must be a valid POSIX credential ref`)
  }

  const rawCommand = typeof raw.command === 'string' ? raw.command.trim() : ''
  const presetCommand = typeof preset?.command === 'string' ? preset.command.trim() : ''
  const automatic = Boolean(presetCommand && (raw.commandMode === 'auto' ||
    (!raw.commandMode && (!rawCommand || (driver === 'codex' && rawCommand === 'codex')))))
  const command = automatic ? presetCommand : raw.commandMode === 'manual' && rawCommand
    ? rawCommand : resolveEffectiveCommand(driver, merged.presetId, rawCommand, presetCommand)
  const args = Array.isArray(merged.args) ? merged.args.map(String) : []
  const loginArgs = Array.isArray(merged.loginArgs) ? merged.loginArgs.map(String) : []
  const statusArgs = Array.isArray(merged.statusArgs) ? merged.statusArgs.map(String) : []
  const env = normalizeStringMap(merged.env)
  const headers = normalizeStringMap(merged.headers)

  if (driver === 'openai-compat') {
    const baseURL = typeof merged.baseURL === 'string' ? merged.baseURL.trim().replace(/\/+$/, '') : ''
    if (enabled && baseURL === '') {
      throw new Error(`agent-hub: openai-compat provider "${id}" requires baseURL`)
    }
    const apiStyle = merged.apiStyle ?? 'openai-completions'
    if (!API_STYLES.includes(apiStyle)) {
      throw new Error(`agent-hub: provider "${id}" apiStyle must be one of ${API_STYLES.join(', ')}`)
    }
    const out = {
      id,
      displayName,
      description: typeof merged.description === 'string' ? merged.description : '',
      driver,
      authKind: merged.authKind ?? 'api-key',
      enabled,
      roles,
      toolName,
      subagentProviderName: typeof merged.subagentProviderName === 'string' && merged.subagentProviderName.trim() !== ''
        ? merged.subagentProviderName.trim()
        : `agent-hub:${id}`,
      baseURL,
      apiStyle,
      headers,
      timeoutMs: Number.isSafeInteger(merged.timeoutMs) && merged.timeoutMs >= 1000 ? merged.timeoutMs : 180_000,
      roleHint: typeof merged.roleHint === 'string' ? merged.roleHint : '',
      advertiseToOrchestrator: merged.advertiseToOrchestrator === true,
      models: normalizeModels(merged.models),
      idleTimeoutMs,
      graceMs,
      permissions,
      subagentPermission,
      env,
    }
    if (typeof merged.presetId === 'string' && merged.presetId.trim() !== '') out.presetId = merged.presetId
    if (typeof merged.defaultModel === 'string' && merged.defaultModel.trim() !== '') out.defaultModel = merged.defaultModel.trim()
    if (apiKeyEnv !== undefined) out.apiKeyEnv = apiKeyEnv
    return out
  }

  const out = {
    id,
    displayName,
    description: typeof merged.description === 'string' ? merged.description : '',
    driver,
    authKind: merged.authKind ?? (driver === 'cli-exec' ? 'none' : 'cli-login'),
    enabled,
    roles,
    toolName,
    subagentProviderName: typeof merged.subagentProviderName === 'string' && merged.subagentProviderName.trim() !== ''
      ? merged.subagentProviderName.trim()
      : `agent-hub:${id}`,
    command,
    ...(presetCommand ? {commandMode: automatic ? 'auto' : 'manual'} : {}),
    args,
    loginArgs,
    statusArgs,
    env,
    permissions,
    subagentPermission,
    includeClaude: merged.includeClaude !== false,
    promptMode: merged.promptMode === 'arg' ? 'arg' : 'stdin',
    outputMode: merged.outputMode === 'jsonl' ? 'jsonl' : 'text',
    roleHint: typeof merged.roleHint === 'string' ? merged.roleHint : '',
    advertiseToOrchestrator: merged.advertiseToOrchestrator === true,
    models: normalizeModels(merged.models),
    idleTimeoutMs,
    graceMs,
  }
  if (typeof merged.presetId === 'string' && merged.presetId.trim() !== '') out.presetId = merged.presetId
  if (apiKeyEnv !== undefined) out.apiKeyEnv = apiKeyEnv
  if (typeof merged.permissionMode === 'string' && merged.permissionMode !== '') out.permissionMode = merged.permissionMode
  if (typeof merged.orchestratorPermissionMode === 'string' && merged.orchestratorPermissionMode !== '') out.orchestratorPermissionMode = merged.orchestratorPermissionMode
  if (typeof merged.defaultModel === 'string' && merged.defaultModel.trim() !== '') out.defaultModel = merged.defaultModel.trim()
  // Intelligent UI guidance defaults on for every external route; persist only the opt-out.
  if (driver !== 'openai-compat' && merged.intelligentUi === false) out.intelligentUi = false
  if (driver === 'codex' && typeof merged.ephemeralRollout === 'boolean') out.ephemeralRollout = merged.ephemeralRollout
  if (typeof merged.promptFlag === 'string' && merged.promptFlag !== '') out.promptFlag = merged.promptFlag
  if (Array.isArray(merged.mcpServers)) out.mcpServers = normalizeMcpServers(merged.mcpServers)
  if (typeof merged.subagentMcpServers === 'boolean') out.subagentMcpServers = merged.subagentMcpServers
  return out
}

export function normalizeMcpServers(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (name === '') continue

    const rawType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : ''
    const command = typeof item.command === 'string' ? item.command.trim() : ''
    const url = typeof item.url === 'string' ? item.url.trim() : ''

    if (rawType === 'http' || rawType === 'sse') {
      if (url === '') continue
      out.push({
        type: rawType,
        name,
        url,
        headers: normalizeNameValuePairs(item.headers),
      })
      continue
    }

    if (rawType === '' || rawType === 'stdio') {
      if (command !== '') {
        out.push({
          name,
          command,
          args: Array.isArray(item.args) ? item.args.map(String) : [],
          env: normalizeNameValuePairs(item.env),
        })
        continue
      }
      if (rawType === '' && url !== '') {
        out.push({
          type: 'http',
          name,
          url,
          headers: normalizeNameValuePairs(item.headers),
        })
      }
    }
  }
  return out
}

function normalizeNameValuePairs(raw) {
  if (Array.isArray(raw)) {
    return raw
      .filter(e => e && typeof e === 'object' && !Array.isArray(e) && typeof e.name === 'string' && e.name.trim() !== '')
      .map(e => ({ name: e.name.trim(), value: e.value === undefined || e.value === null ? '' : String(e.value) }))
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .filter(([k, v]) => typeof k === 'string' && k.trim() !== '' && v !== undefined && v !== null)
      .map(([k, v]) => ({ name: k.trim(), value: String(v) }))
  }
  return []
}

function normalizeStringMap(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (typeof k === 'string' && k.trim() !== '' && v !== undefined && v !== null) {
      out[k] = String(v)
    }
  }
  return out
}

function normalizeModels(list) {
  if (!Array.isArray(list)) return []
  return list
    .filter(item => item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim() !== '')
    .map((item) => {
      const out = {
        id: item.id.trim(),
        name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : item.id.trim(),
        contextWindow: Number.isSafeInteger(item.contextWindow) && item.contextWindow > 0 ? item.contextWindow : 200_000,
        maxTokens: Number.isSafeInteger(item.maxTokens) && item.maxTokens > 0 ? item.maxTokens : 32_768,
        inputModalities: Array.isArray(item.inputModalities) ? item.inputModalities.filter(x => x === 'text' || x === 'image') : ['text', 'image'],
      }
      if (typeof item.description === 'string') out.description = item.description
      if (Array.isArray(item.reasoningEfforts)) out.reasoningEfforts = item.reasoningEfforts.map(String)
      if (typeof item.defaultEffort === 'string') out.defaultEffort = item.defaultEffort
      if (typeof item.thinkingFormat === 'string') out.thinkingFormat = item.thinkingFormat
      if (typeof item.maxTokensField === 'string' && (item.maxTokensField === 'max_tokens' || item.maxTokensField === 'max_completion_tokens')) {
        out.maxTokensField = item.maxTokensField
      }
      return out
    })
}

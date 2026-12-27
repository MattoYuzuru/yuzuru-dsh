/**
 * Built-in Quota Adapter definitions & default `QuotaRegistry` factory.
 *
 * Maps ANY DeepSeek Harness provider (from `ctx.llm.listConfigurableProviders()`,
 * `ctx.llm.listProviders()`, `@local/dsh-agent-hub`, `@deepseek-ai/dsh-llm-pi-ai`,
 * `@deepseek-ai/dsh-llm-pi-ai/provider`, `@deepseek-ai/dsh-llm-deepseek*`, or custom
 * plugins) to its best matching quota adapter via confidence scoring.
 */

import { QuotaRegistry } from '../registry.js'
import {
  ADAPTER_ID as ANTIGRAVITY_ID,
  deserializeAntigravityProjection,
  fetchAntigravityQuota,
  serializeAntigravityProjection,
} from './antigravity.js'
import { ADAPTER_ID as CODEX_ID, fetchCodexQuota } from './codex.js'
import {
  ADAPTER_ID as CLAUDE_ID,
  clearClaudeKeychainCache,
  deserializeClaudeProjection,
  fetchClaudeCodeQuota,
  serializeClaudeProjection,
} from './claude-code.js'
import { ADAPTER_ID as ZAI_ID, fetchZaiQuota, resolveZaiOrigin } from './zai.js'
import { ADAPTER_ID as DEEPSEEK_ID, fetchDeepSeekQuota } from './deepseek.js'
import { ADAPTER_ID as OPENROUTER_ID, fetchOpenRouterQuota } from './openrouter.js'
import { ADAPTER_ID as COPILOT_ID, fetchCopilotQuota } from './copilot.js'
import { ADAPTER_ID as KIMI_ID, fetchKimiQuota } from './kimi.js'
import { ADAPTER_ID as MINIMAX_ID, fetchMiniMaxQuota } from './minimax.js'
import {
  ADAPTER_ID as QWENCLOUD_ID,
  clearQwenCloudCache,
  DEFAULT_COOKIE_ENV as QWENCLOUD_COOKIE_ENV,
  fetchQwenCloudQuota,
} from './qwencloud.js'
import { openaiAdapter } from './openai.js'
import { moonshotAdapter } from './moonshot.js'
import { meteredApiAdapter } from './metered-api.js'

export { QuotaRegistry } from '../registry.js'

function descriptorFields(descriptor) {
  return {
    id: String(descriptor?.providerId ?? descriptor?.id ?? '').toLowerCase(),
    preset: String(descriptor?.presetId ?? '').toLowerCase(),
    driver: String(descriptor?.driver ?? '').toLowerCase(),
    baseURL: String(descriptor?.baseURL ?? '').toLowerCase(),
    command: String(descriptor?.command ?? '').toLowerCase(),
    apiKeyEnv: String(descriptor?.apiKeyEnv ?? '').trim().toUpperCase(),
  }
}

export const BUILTIN_ADAPTERS = [
  {
    id: ANTIGRAVITY_ID,
    label: 'Google Antigravity',
    shortLabel: 'Antigravity',
    priority: 0,
    transport: 'cli',
    supportsBudget: false,
    match(descriptor) {
      const { id, preset, command } = descriptorFields(descriptor)
      if (preset === 'antigravity' || id === 'antigravity' || id.startsWith('antigravity-') || /(^|\/)agy(\.exe)?$/.test(command)) {
        return 98
      }
      return 0
    },
    cacheKey(target) {
      return `antigravity:${target.command || 'default'}`
    },
    fetch: fetchAntigravityQuota,
    serializeProjection: serializeAntigravityProjection,
    deserializeProjection: deserializeAntigravityProjection,
  },
  {
    id: CODEX_ID,
    label: 'OpenAI Codex',
    shortLabel: 'Codex',
    priority: 1,
    transport: 'hybrid',
    supportsBudget: false,
    match(descriptor) {
      const { id, preset, driver, baseURL } = descriptorFields(descriptor)
      if (preset === 'codex' || driver === 'codex' || id === 'codex' || id === 'openai-codex' || id.startsWith('codex-') || baseURL.includes('chatgpt.com/backend-api')) {
        return 98
      }
      return 0
    },
    cacheKey(target) {
      return `codex:${target.authFile || 'default'}`
    },
    matchesCredentialRecord(recordKey) {
      return String(recordKey).includes('codex')
    },
    fetch: fetchCodexQuota,
  },
  {
    id: CLAUDE_ID,
    label: 'Claude Code',
    shortLabel: 'Claude',
    priority: 2,
    transport: 'http',
    supportsBudget: false,
    match(descriptor) {
      const { id, preset, driver, apiKeyEnv } = descriptorFields(descriptor)
      // Never misclassify pay-as-you-go `anthropic` (`ANTHROPIC_API_KEY`) or custom `claude-*` API-key routes as OAuth!
      if (
        preset === 'claude-code'
        || driver === 'claude-code'
        || id === 'claude-code'
        || (id.startsWith('claude-') && apiKeyEnv === '' && descriptor.hasApiKeyRecord !== true)
        || (id === 'anthropic' && apiKeyEnv === '' && descriptor.oauth === true)
      ) {
        return 96
      }
      return 0
    },
    cacheKey(target) {
      return `claude-code:${target.credentialsFile || 'default'}`
    },
    matchesCredentialRecord(recordKey) {
      const keyStr = String(recordKey)
      return keyStr.includes('anthropic') || keyStr.includes('claude')
    },
    clearState(_cacheKey, providerState) {
      clearClaudeKeychainCache(providerState)
    },
    fetch: fetchClaudeCodeQuota,
    serializeProjection: serializeClaudeProjection,
    deserializeProjection: deserializeClaudeProjection,
  },
  openaiAdapter,
  {
    id: ZAI_ID,
    label: 'Z.AI GLM Coding Plan',
    shortLabel: 'Z.AI GLM',
    priority: 4,
    transport: 'http',
    supportsBudget: false,
    match(descriptor) {
      const { id, preset, apiKeyEnv } = descriptorFields(descriptor)
      if (
        preset === 'zai-glm'
        || resolveZaiOrigin(descriptor.baseURL) !== null
        || id === 'zai'
        || id.startsWith('zai-')
        || id.includes('zai-glm')
        || /^glm(?:[-_/\d]|$)|^zhipu|^bigmodel/i.test(id)
        || apiKeyEnv === 'ZAI_API_KEY'
        || apiKeyEnv === 'ZAI_CODING_CN_API_KEY'
      ) {
        return 95
      }
      return 0
    },
    cacheKey(target) {
      const origin = resolveZaiOrigin(target.baseURL) || 'https://api.z.ai'
      const env = target.apiKeyEnv || (origin === 'https://open.bigmodel.cn' ? 'ZAI_CODING_CN_API_KEY' : 'ZAI_API_KEY')
      return `zai:${origin}:${env}`
    },
    fetch: fetchZaiQuota,
  },
  {
    id: QWENCLOUD_ID,
    label: 'Qwen Token Plan',
    shortLabel: 'Qwen',
    priority: 5,
    transport: 'native-helper',
    supportsBudget: false,
    match(descriptor) {
      const { id, preset, baseURL, apiKeyEnv } = descriptorFields(descriptor)
      if (
        preset === 'qwencloud'
        || preset === 'qwen-token-plan'
        || id === 'qwencloud'
        || id.startsWith('qwen-token-plan')
        || id.startsWith('qwencloud-')
        || baseURL.includes('token-plan.maas.qwencloudapi.com')
        || baseURL.includes('token-plan.maas.qianwenaiapi.com')
        || baseURL.includes('qwencloud.com')
        || apiKeyEnv.startsWith('QWEN_TOKEN_PLAN')
        || apiKeyEnv === 'QWENCLOUD_TOKEN_PLAN_API_KEY'
      ) {
        return 95
      }
      return 0
    },
    cacheKey(target) {
      return `qwencloud:${target.cookieEnv || QWENCLOUD_COOKIE_ENV}`
    },
    matchesCredentialRef(refName, target) {
      return refName === (target?.cookieEnv || QWENCLOUD_COOKIE_ENV)
    },
    matchesCredentialRecord(recordKey, target) {
      const keyStr = String(recordKey)
      if (keyStr.includes('qwencloud') || keyStr.includes('qwen-token-plan')) return true
      return Boolean(target?.providerId && keyStr === `model-quota/${target.providerId}`)
    },
    clearState(cacheKey, providerState) {
      clearQwenCloudCache(cacheKey, providerState)
    },
    fetch: fetchQwenCloudQuota,
  },
  {
    id: DEEPSEEK_ID,
    label: 'DeepSeek API',
    shortLabel: 'DeepSeek',
    priority: 6,
    transport: 'http',
    supportsBudget: false,
    match(descriptor) {
      const { id, preset, baseURL, apiKeyEnv } = descriptorFields(descriptor)
      if (
        preset === 'deepseek'
        || id === 'deepseek'
        || id === 'deepseek-official'
        || id === 'hub-deepseek'
        || (id.startsWith('deepseek-') && id !== 'deepseek-account')
        || baseURL.includes('api.deepseek.com')
        || apiKeyEnv === 'DEEPSEEK_API_KEY'
      ) {
        return 95
      }
      return 0
    },
    cacheKey(target) {
      return `deepseek:${target.apiKeyEnv || 'DEEPSEEK_API_KEY'}`
    },
    fetch: fetchDeepSeekQuota,
  },
  {
    id: OPENROUTER_ID,
    label: 'OpenRouter',
    shortLabel: 'OpenRouter',
    priority: 7,
    transport: 'http',
    supportsBudget: true,
    match(descriptor) {
      const { id, preset, baseURL, apiKeyEnv } = descriptorFields(descriptor)
      if (preset === 'openrouter' || id === 'openrouter' || id.includes('openrouter') || baseURL.includes('openrouter.ai') || apiKeyEnv === 'OPENROUTER_API_KEY') {
        return 95
      }
      return 0
    },
    cacheKey(target) {
      return `openrouter:${target.apiKeyEnv || 'OPENROUTER_API_KEY'}`
    },
    fetch: fetchOpenRouterQuota,
  },
  {
    id: COPILOT_ID,
    label: 'GitHub Copilot',
    shortLabel: 'Copilot',
    priority: 8,
    transport: 'http',
    supportsBudget: false,
    match(descriptor) {
      const { id, baseURL, apiKeyEnv } = descriptorFields(descriptor)
      if (id === 'github-copilot' || id.includes('copilot') || baseURL.includes('githubcopilot.com') || apiKeyEnv === 'COPILOT_GITHUB_TOKEN') {
        return 92
      }
      return 0
    },
    cacheKey(target) {
      return `copilot:${target.apiKeyEnv || 'COPILOT_GITHUB_TOKEN'}`
    },
    matchesCredentialRecord(recordKey) {
      return String(recordKey).includes('copilot')
    },
    fetch: fetchCopilotQuota,
  },
  {
    id: KIMI_ID,
    label: 'Kimi For Coding',
    shortLabel: 'Kimi',
    priority: 9,
    transport: 'http',
    supportsBudget: false,
    match(descriptor) {
      const { id, preset, baseURL, apiKeyEnv } = descriptorFields(descriptor)
      if (
        preset === 'kimi'
        || preset === 'kimi-coding'
        || id === 'kimi-coding'
        || id === 'kimi'
        || id.startsWith('kimi-')
        || baseURL.includes('api.kimi.com/coding')
        || apiKeyEnv === 'KIMI_API_KEY'
      ) {
        return 92
      }
      return 0
    },
    cacheKey(target) {
      return `kimi:${target.apiKeyEnv || 'KIMI_API_KEY'}`
    },
    matchesCredentialRecord(recordKey) {
      return String(recordKey).includes('kimi')
    },
    fetch: fetchKimiQuota,
  },
  moonshotAdapter,
  {
    id: MINIMAX_ID,
    label: 'MiniMax',
    shortLabel: 'MiniMax',
    priority: 11,
    transport: 'http',
    supportsBudget: false,
    match(descriptor) {
      const { id, baseURL, apiKeyEnv } = descriptorFields(descriptor)
      if (
        id === 'minimax'
        || id === 'minimax-cn'
        || baseURL.includes('minimax.io')
        || baseURL.includes('minimaxi.com')
        || apiKeyEnv === 'MINIMAX_API_KEY'
        || apiKeyEnv === 'MINIMAX_CN_API_KEY'
      ) {
        return 92
      }
      return 0
    },
    cacheKey(target) {
      const isCn = String(target.providerId ?? '').includes('-cn') || String(target.baseURL ?? '').includes('minimaxi.com')
      return `minimax:${isCn ? 'cn' : 'global'}:${target.apiKeyEnv || (isCn ? 'MINIMAX_CN_API_KEY' : 'MINIMAX_API_KEY')}`
    },
    fetch: fetchMiniMaxQuota,
  },
  meteredApiAdapter,
]

export function createDefaultRegistry() {
  return new QuotaRegistry(BUILTIN_ADAPTERS)
}

export const defaultRegistry = createDefaultRegistry()

/** Backwards-compatible static adapter map view. */
export const ADAPTERS = Object.fromEntries(BUILTIN_ADAPTERS.map(a => [a.id, a]))

/** Resolve the winning adapter id for a descriptor using the provided or default registry. */
export function resolveAdapterId(descriptor, options = {}, registry = defaultRegistry) {
  return registry.resolveId(descriptor, options)
}

/** Compute a stable account cache key using the provided or default registry. */
export function cacheKeyForTarget(target, registry = defaultRegistry) {
  return registry.cacheKeyFor(target)
}

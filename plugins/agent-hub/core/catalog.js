/**
 * Model catalog utilities shared across all Agent Hub drivers.
 *
 * Handles:
 *  - Grouping ACP suffix-encoded model variants (`gemini-4-neon-high`, ...) into
 *    single Harness picker entries with selectable reasoning efforts.
 *  - Converting live model listings from Codex (`model/list`), Claude Code
 *    (`initialize` control response), and OpenAI-compat / Gemini HTTP APIs
 *    (`/models`) into DSH `LlmModelInfo` / `LlmResolvedModelInfo` objects.
 *  - Providing offline fallback catalogs so presets never have to freeze stale
 *    model arrays into `cordis.patch.yml`.
 *  - Resolving exact upstream model variants from `(modelId, reasoningEffort)`.
 */

export const DEFAULT_CONTEXT_WINDOW = 1_048_576
export const DEFAULT_MAX_TOKENS = 65_536

export const EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
export const EFFORT_NAMES = {
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
}
export const DEFAULT_EFFORT = 'high'

const SUFFIX_ID = /^(.*)-(low|medium|high|xhigh|max|ultra)$/i
const SUFFIX_NAME = /^(.*)\s*\((low|medium|high|xhigh|max|ultra)\)$/i

export const AGENT_BADGE = { text: { en: 'agent', ru: 'агент' }, tone: 'neutral' }
export const SUBSCRIPTION_BADGE = { text: { en: 'hub', ru: 'хаб' }, tone: 'neutral' }

/** Fallback Antigravity listing used only before live ACP handshake completes. */
export const ANTIGRAVITY_FALLBACK_LISTING = [
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
  ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
  ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
  ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
]

/** Fallback Gemini CLI listing used only before live ACP handshake completes. */
export const GEMINI_CLI_FALLBACK_LISTING = [
  ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
  ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
]

/** Fallback Codex models used only before live `model/list` completes. */
export const CODEX_FALLBACK_MODELS = [
  { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', contextWindow: 500_000, maxTokens: 65_536, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
  { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', contextWindow: 272_000, maxTokens: 65_536, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', contextWindow: 500_000, maxTokens: 65_536, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
  { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', contextWindow: 500_000, maxTokens: 65_536, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
]

/** Fallback Claude Code aliases used only before live `initialize` completes. */
export const CLAUDE_CODE_FALLBACK_MODELS = [
  { id: 'opus', name: 'Claude Opus', contextWindow: 200_000, maxTokens: 32_000, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'sonnet', name: 'Claude Sonnet', contextWindow: 200_000, maxTokens: 16_384, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'haiku', name: 'Claude Haiku', contextWindow: 200_000, maxTokens: 8_192, inputModalities: ['text', 'image'] },
]

/** Fallback OpenAI-compat / Gemini HTTP API models used before live `/models` succeeds. */
export const OPENAI_COMPAT_FALLBACK_MODELS = {
  deepseek: [
    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', contextWindow: 128_000, maxTokens: 65_536, inputModalities: ['text'] },
    { id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 128_000, maxTokens: 8_192, inputModalities: ['text'] },
  ],
  openrouter: [
    { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro (OpenRouter)', contextWindow: 1_048_576, maxTokens: 65_536, inputModalities: ['text', 'image'] },
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4 (OpenRouter)', contextWindow: 200_000, maxTokens: 16_384, inputModalities: ['text', 'image'] },
  ],
  'openai-api': [
    { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 400_000, maxTokens: 32_768, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 1_000_000, maxTokens: 32_768, inputModalities: ['text', 'image'] },
  ],
  'gemini-api': [
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1_048_576, maxTokens: 65_536, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', contextWindow: 1_048_576, maxTokens: 65_536, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high'] },
  ],
}

const NON_CHAT_OPENAI_MODEL_RE = /(?:^|\/)(?:text-embedding|embedding|whisper|tts-|dall-e|gpt-image|chatgpt-image|sora|omni-moderation|text-moderation|babbage|davinci|ada|curie|computer-use-preview)|-transcribe\b|-tts\b|-audio-|-realtime\b|-search-preview\b|embedding/i
const NON_CHAT_GEMINI_MODEL_RE = /embedding|aqa|imagen|veo|lyria|-tts\b|audio-only|robotics/i
const DATED_SNAPSHOT_RE = /^(.+)-(?:20\d{2}-\d{2}-\d{2}|20\d{6}|\d{4})$/

/** Build catalog from an ACP raw model listing (arrays of `[id, name]` or `{ modelId, name }`). */
export function buildAcpCatalog(providerId, listing, options = {}) {
  const includeClaude = options.includeClaude !== false
  const isAntigravity = options.presetId === 'antigravity' || providerId === 'antigravity'
  const groups = new Map()
  const standalone = []
  let order = 0

  for (const raw of listing) {
    const [rawId, rawName, rawDesc] = Array.isArray(raw)
      ? [raw[0], raw[1], raw[2]]
      : [raw?.modelId ?? raw?.value ?? raw?.id, raw?.name, raw?.description]
    const modelId = String(rawId ?? '').trim()
    if (modelId === '') continue
    const name = String(rawName ?? '').trim() || modelId
    const description = typeof rawDesc === 'string' && rawDesc.trim() !== '' ? rawDesc.trim() : undefined
    if (!includeClaude && modelId.startsWith('claude')) continue

    const idMatch = SUFFIX_ID.exec(modelId)
    const nameMatch = SUFFIX_NAME.exec(name)
    if (idMatch === null) {
      standalone.push({ baseId: modelId, name, description, variants: {}, order: order++ })
      continue
    }
    const baseId = idMatch[1]
    const effort = idMatch[2].toLowerCase()
    const group = groups.get(baseId) ?? {
      baseId,
      name: nameMatch === null ? name : nameMatch[1].trim(),
      description,
      variants: {},
      order: order++,
    }
    if (!group.description && description) group.description = description
    group.variants[effort] = modelId
    groups.set(baseId, group)
  }

  const sorted = [...standalone, ...groups.values()].sort((a, b) => {
    if (!isAntigravity) return a.order - b.order
    return familyRank(a.baseId) - familyRank(b.baseId)
      || primaryRank(a.baseId) - primaryRank(b.baseId)
      || a.order - b.order
  })

  const models = sorted.map((entry) => {
    const levels = EFFORTS.filter(level => entry.variants[level] !== undefined)
    const efforts = levels.map(id => ({ id, name: EFFORT_NAMES[id] ?? id }))
    const reasoning = levels.length === 0 ? undefined : {
      efforts,
      defaultEffort: levels.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : levels[levels.length - 1],
    }
    return {
      provider: providerId,
      id: entry.baseId,
      name: entry.name,
      description: entry.description ?? (levels.length === 0
        ? `${options.displayName ?? providerId} agent working directly in the session workspace`
        : `${options.displayName ?? providerId} agent; reasoning effort selects the variant`),
      inputModalities: ['text', 'image'],
      badge: AGENT_BADGE,
      contextWindow: options.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
      variants: entry.variants,
      reasoning,
    }
  })

  return { models, byId: new Map(models.map(m => [m.id, m])) }
}

/** Build catalog from declared provider models or driver-specific offline fallbacks. */
export function buildStaticCatalog(providerConfig) {
  const isAgent = providerConfig.driver !== 'openai-compat'
  const rawList = fallbackModelsFor(providerConfig)

  const models = rawList.map((m) => {
    const levels = Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length > 0
      ? m.reasoningEfforts
      : undefined
    const reasoning = buildReasoningSpec(levels, m.defaultEffort)
    return {
      provider: providerConfig.id,
      id: m.id,
      name: m.name,
      description: m.description ?? (isAgent
        ? `${providerConfig.displayName} (${providerConfig.driver}) agent`
        : `${providerConfig.displayName} route via Agent Hub`),
      inputModalities: m.inputModalities?.length ? m.inputModalities : ['text'],
      badge: isAgent ? AGENT_BADGE : SUBSCRIPTION_BADGE,
      contextWindow: m.contextWindow ?? 200_000,
      maxTokens: m.maxTokens ?? 32_768,
      thinkingFormat: m.thinkingFormat,
      maxTokensField: m.maxTokensField,
      variants: {},
      reasoning,
    }
  })

  return { models, byId: new Map(models.map(m => [m.id, m])) }
}

/** Build live catalog from OpenAI Codex app-server `model/list` entries. */
export function buildCodexCatalog(providerConfig, rawModels, contextMap = {}) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return null
  const visible = rawModels.filter(m => m && typeof m === 'object' && m.hidden !== true)
  const source = visible.length > 0 ? visible : rawModels.filter(m => m && typeof m === 'object')
  const configById = new Map((providerConfig.models ?? []).map(m => [m.id, m]))
  const seen = new Set()
  const models = []

  for (const m of source) {
    const id = String(m.model ?? m.id ?? m.slug ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const configured = configById.get(id)
    const rawEfforts = Array.isArray(m.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts.map(e => (typeof e === 'string' ? e : e?.reasoningEffort ?? e?.effort))
      : (Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map(e => (typeof e === 'string' ? e : e?.effort ?? e?.reasoningEffort))
          : configured?.reasoningEfforts)
    const levels = normalizeEffortList(rawEfforts)
    const defaultEffort = typeof m.defaultReasoningEffort === 'string'
      ? m.defaultReasoningEffort
      : (typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : configured?.defaultEffort)
    const rawMods = Array.isArray(m.inputModalities)
      ? m.inputModalities
      : (Array.isArray(m.input_modalities) ? m.input_modalities : configured?.inputModalities)
    const inputModalities = normalizeModalities(rawMods, ['text', 'image'])
    const contextWindow = positiveInt(m.contextWindow ?? m.context_window ?? contextMap[id] ?? configured?.contextWindow)
      ?? (/^gpt-6\.[1-9]|^gpt-[7-9]/i.test(id) && !/astra|luna/i.test(id) ? 500_000 : 272_000)
    const maxTokens = positiveInt(m.maxTokens ?? m.max_output_tokens ?? configured?.maxTokens) ?? 65_536

    models.push({
      provider: providerConfig.id,
      id,
      name: String(m.displayName ?? m.display_name ?? configured?.name ?? id).trim() || id,
      description: (typeof m.description === 'string' && m.description.trim() !== '')
        ? m.description.trim()
        : `${providerConfig.displayName} (codex) agent`,
      inputModalities,
      badge: AGENT_BADGE,
      contextWindow,
      maxTokens,
      variants: {},
      reasoning: buildReasoningSpec(levels, defaultEffort),
    })
  }

  if (models.length === 0) return null
  return { models, byId: new Map(models.map(m => [m.id, m])) }
}

/** Build live catalog from Claude Code CLI `control_response` (`initialize`) `models` array. */
export function buildClaudeCodeCatalog(providerConfig, rawModels) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return null
  const objects = rawModels.filter(m => m && typeof m === 'object')
  const nonDefault = objects.filter(m => String(m.value ?? m.id ?? '').trim().toLowerCase() !== 'default')
  const coveredResolved = new Set(
    nonDefault
      .map(m => String(m.resolvedModel ?? m.value ?? m.id ?? '').trim().toLowerCase())
      .filter(Boolean),
  )
  const source = nonDefault.length > 0
    ? objects.filter((m) => {
        const val = String(m.value ?? m.id ?? '').trim().toLowerCase()
        if (val !== 'default') return true
        const resolved = String(m.resolvedModel ?? '').trim().toLowerCase()
        return resolved !== '' && !coveredResolved.has(resolved)
      })
    : objects

  const configById = new Map((providerConfig.models ?? []).map(m => [m.id, m]))
  const seen = new Set()
  const models = []

  for (const m of source) {
    const id = String(m.value ?? m.resolvedModel ?? m.id ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const configured = configById.get(id)
    const name = formatClaudeDisplayName(m, id)
    const description = typeof m.description === 'string' && m.description.trim() !== ''
      ? m.description.trim()
      : `${providerConfig.displayName} (claude-code) agent`
    const levels = m.supportsEffort === false
      ? undefined
      : normalizeEffortList(m.supportedEffortLevels ?? configured?.reasoningEfforts)
    const is1M = /\[1m\]/i.test(id) || /\[1m\]/i.test(String(m.resolvedModel ?? ''))
    const isHaiku = /haiku/i.test(id) || /haiku/i.test(String(m.resolvedModel ?? ''))
    const contextWindow = positiveInt(m.contextWindow ?? configured?.contextWindow) ?? (is1M ? 1_000_000 : 200_000)
    const maxTokens = positiveInt(m.maxTokens ?? configured?.maxTokens) ?? (isHaiku ? 8_192 : 32_000)

    models.push({
      provider: providerConfig.id,
      id,
      name,
      description,
      inputModalities: ['text', 'image'],
      badge: AGENT_BADGE,
      contextWindow,
      maxTokens,
      variants: {},
      reasoning: buildReasoningSpec(levels, configured?.defaultEffort),
    })
  }

  if (models.length === 0) return null
  return { models, byId: new Map(models.map(m => [m.id, m])) }
}

/** Build live catalog from OpenAI-compatible `/models` or Google Generative AI `/models` responses. */
export function buildOpenAiLiveCatalog(providerConfig, rawModels, apiStyle = providerConfig.apiStyle) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return null
  const configById = new Map((providerConfig.models ?? []).map(m => [m.id, m]))
  const fallbackById = new Map((OPENAI_COMPAT_FALLBACK_MODELS[providerConfig.presetId] ?? []).map(m => [m.id, m]))
  const seen = new Set()

  if (apiStyle === 'google-generative-ai') {
    const models = []
    for (const m of rawModels) {
      if (!m || typeof m !== 'object') continue
      const id = String(m.name ?? m.id ?? '').replace(/^models\//, '').trim()
      if (!id || seen.has(id)) continue
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : null
      const configured = configById.get(id) ?? fallbackById.get(id)
      if (!configured) {
        if (methods && !methods.includes('generateContent')) continue
        if (NON_CHAT_GEMINI_MODEL_RE.test(id)) continue
      }
      seen.add(id)
      const isThinking = /gemini-(?:2\.5|[3-9])|thinking/i.test(id)
      const levels = configured?.reasoningEfforts ?? (isThinking ? ['low', 'medium', 'high'] : undefined)
      models.push({
        provider: providerConfig.id,
        id,
        name: String(m.displayName ?? configured?.name ?? id).trim() || id,
        description: (typeof m.description === 'string' && m.description.trim() !== '')
          ? m.description.trim()
          : (configured?.description ?? `${providerConfig.displayName} route via Agent Hub`),
        inputModalities: configured?.inputModalities?.length ? configured.inputModalities : ['text', 'image'],
        badge: SUBSCRIPTION_BADGE,
        contextWindow: positiveInt(m.inputTokenLimit ?? configured?.contextWindow) ?? 1_048_576,
        maxTokens: positiveInt(m.outputTokenLimit ?? configured?.maxTokens) ?? 65_536,
        thinkingFormat: configured?.thinkingFormat,
        variants: {},
        reasoning: buildReasoningSpec(levels, configured?.defaultEffort),
      })
    }
    if (models.length === 0) return null
    return { models, byId: new Map(models.map(m => [m.id, m])) }
  }

  // OpenAI-compatible `/models` response (`{ data: [...] }`).
  const allIds = new Set(rawModels.map(m => String(m?.id ?? '').trim()).filter(Boolean))
  const candidates = []
  for (let i = 0; i < rawModels.length; i++) {
    const m = rawModels[i]
    if (!m || typeof m !== 'object') continue
    const id = String(m.id ?? '').trim()
    if (!id || seen.has(id)) continue
    const configured = configById.get(id) ?? fallbackById.get(id)
    if (!configured) {
      if (NON_CHAT_OPENAI_MODEL_RE.test(id)) continue
      const snap = DATED_SNAPSHOT_RE.exec(id)
      if (snap && allIds.has(snap[1])) continue
    }
    seen.add(id)
    const archMods = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : undefined
    const inferredVision = providerConfig.presetId === 'openai-api' && /^(?:gpt-4o|gpt-4\.1|gpt-[5-9]|o[34](?:-|$))/i.test(id)
    const inputModalities = normalizeModalities(archMods ?? configured?.inputModalities, inferredVision ? ['text', 'image'] : ['text'])
    const supportsReasoning = (Array.isArray(m.supported_parameters) && m.supported_parameters.includes('reasoning'))
      || (providerConfig.presetId === 'openai-api' && /^(?:o[134](?:-|$)|gpt-[5-9])(?!.*-chat-latest)/i.test(id))
    const levels = configured?.reasoningEfforts ?? (supportsReasoning ? ['low', 'medium', 'high'] : undefined)
    candidates.push({
      order: i,
      created: Number.isFinite(Number(m.created)) ? Number(m.created) : 0,
      configuredRank: configById.has(id) ? 0 : 1,
      entry: {
        provider: providerConfig.id,
        id,
        name: String(m.name ?? configured?.name ?? id).trim() || id,
        description: (typeof m.description === 'string' && m.description.trim() !== '')
          ? m.description.trim()
          : (configured?.description ?? `${providerConfig.displayName} route via Agent Hub`),
        inputModalities,
        badge: SUBSCRIPTION_BADGE,
        contextWindow: positiveInt(m.context_length ?? m.max_context_length ?? m.contextWindow ?? configured?.contextWindow) ?? 200_000,
        maxTokens: positiveInt(m.top_provider?.max_completion_tokens ?? m.max_output_tokens ?? m.maxTokens ?? configured?.maxTokens) ?? 32_768,
        thinkingFormat: configured?.thinkingFormat,
        maxTokensField: configured?.maxTokensField,
        variants: {},
        reasoning: buildReasoningSpec(levels, configured?.defaultEffort),
      },
    })
  }

  if (candidates.length === 0) return null

  // For OpenAI API directly, newest models first (by `created` desc) keeps flagship models at the top;
  // for gateways like OpenRouter / DeepSeek / Ollama, preserve server order with configured models first.
  const sortByCreated = providerConfig.presetId === 'openai-api' && candidates.some(c => c.created > 0)
  candidates.sort((a, b) => {
    if (a.configuredRank !== b.configuredRank) return a.configuredRank - b.configuredRank
    if (sortByCreated && a.created !== b.created) return b.created - a.created
    return a.order - b.order
  })

  const models = candidates.map(c => c.entry)
  return { models, byId: new Map(models.map(m => [m.id, m])) }
}

/** Stable signature for detecting catalog changes before emitting `llm/models-updated`. */
export function catalogSignature(catalog) {
  if (!catalog || !Array.isArray(catalog.models)) return ''
  return JSON.stringify(catalog.models.map(m => [
    m.id,
    m.name,
    m.description ?? '',
    m.variants ?? {},
    m.reasoning ?? null,
    m.contextWindow ?? 0,
  ]))
}

/** Public `LlmModelInfo` shape expected by `ctx.llm.listModels()`. */
export function toModelInfo(entry) {
  const out = {
    provider: entry.provider,
    id: entry.id,
    name: entry.name,
    inputModalities: entry.inputModalities,
  }
  if (entry.description !== undefined) out.description = entry.description
  if (entry.badge !== undefined) out.badge = entry.badge
  if (entry.reasoning !== undefined) out.reasoning = entry.reasoning
  return out
}

/** Public `LlmResolvedModelInfo` shape expected by `LlmAdapter.resolveModel()`. */
export function toResolvedModelInfo(providerId, entry, fallbackModelId) {
  if (!entry) {
    return {
      provider: providerId,
      id: fallbackModelId,
      name: fallbackModelId,
      inputModalities: ['text', 'image'],
      context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
    }
  }
  return {
    ...toModelInfo(entry),
    context: { contextWindow: entry.contextWindow ?? DEFAULT_CONTEXT_WINDOW },
    defaultMaxTokens: entry.maxTokens ?? DEFAULT_MAX_TOKENS,
  }
}

/** Resolve exact variant id for an ACP model given optional reasoning effort. */
export function resolveAcpVariant(catalog, modelId, effort) {
  const entry = catalog.byId.get(modelId)
  if (!entry) {
    return effort !== undefined && EFFORTS.includes(String(effort).toLowerCase())
      ? `${modelId}-${String(effort).toLowerCase()}`
      : modelId
  }
  const levels = Object.keys(entry.variants ?? {})
  if (levels.length === 0) return entry.id
  const requested = effort === undefined ? entry.reasoning?.defaultEffort : String(effort)
  const chosen = String(requested ?? '').toLowerCase()
  const variant = entry.variants[chosen]
  if (variant === undefined) {
    throw new Error(`Model "${entry.id}" has no reasoning level "${requested}"; choose one of: ${levels.join(', ')}`)
  }
  return variant
}

function fallbackModelsFor(providerConfig) {
  if (Array.isArray(providerConfig.models) && providerConfig.models.length > 0) {
    return providerConfig.models
  }
  if (providerConfig.driver === 'codex') return CODEX_FALLBACK_MODELS
  if (providerConfig.driver === 'claude-code') return CLAUDE_CODE_FALLBACK_MODELS
  if (providerConfig.driver === 'openai-compat' && OPENAI_COMPAT_FALLBACK_MODELS[providerConfig.presetId]) {
    return OPENAI_COMPAT_FALLBACK_MODELS[providerConfig.presetId]
  }
  return [{
    id: providerConfig.defaultModel ?? 'default',
    name: providerConfig.displayName,
    contextWindow: 200_000,
    maxTokens: 32_768,
    inputModalities: ['text'],
  }]
}

function buildReasoningSpec(rawLevels, defaultEffort) {
  const levels = normalizeEffortList(rawLevels)
  if (!levels || levels.length === 0) return undefined
  const normalizedDefault = typeof defaultEffort === 'string' ? defaultEffort.trim().toLowerCase() : undefined
  return {
    efforts: levels.map(id => ({ id, name: EFFORT_NAMES[id] ?? capitalize(id) })),
    defaultEffort: normalizedDefault && levels.includes(normalizedDefault)
      ? normalizedDefault
      : (levels.includes('high') ? 'high' : levels[levels.length - 1]),
  }
}

function normalizeEffortList(rawLevels) {
  if (!Array.isArray(rawLevels) || rawLevels.length === 0) return undefined
  const out = []
  for (const item of rawLevels) {
    const id = String(item ?? '').trim().toLowerCase()
    if (id && !out.includes(id)) out.push(id)
  }
  return out.length > 0 ? out : undefined
}

function normalizeModalities(raw, fallback) {
  if (!Array.isArray(raw)) return fallback
  const filtered = raw.map(x => String(x).toLowerCase()).filter(x => x === 'text' || x === 'image')
  return filtered.length > 0 ? [...new Set(filtered)] : fallback
}

function formatClaudeDisplayName(m, id) {
  const displayName = String(m.displayName ?? '').trim()
  const descHead = typeof m.description === 'string' ? m.description.split('·')[0].trim() : ''
  let label = displayName || id
  if (descHead && descHead.length <= 40 && displayName && descHead.toLowerCase().startsWith(displayName.toLowerCase())) {
    label = descHead
  }
  const resolved = String(m.resolvedModel ?? id).toLowerCase()
  const isClaude = resolved.startsWith('claude') || ['opus', 'sonnet', 'haiku', 'fable'].includes(id.toLowerCase())
  if (isClaude && !/^claude\b/i.test(label)) {
    label = `Claude ${label}`
  }
  return label
}

function positiveInt(v) {
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s
}

function familyRank(id) {
  if (id.includes('orchestrator')) return 0
  if (id.startsWith('claude')) return 2
  return 1
}

function primaryRank(id) {
  return id === 'gemini-pro-orchestrator' ? 0 : 1
}

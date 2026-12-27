/**
 * Self-contained Cross-Model & Cross-Provider Execution Router for DSH 0.4.0-rc.1.
 *
 * Supports:
 * - Native `llm-pi-ai` & `llm-deepseek` routes (`zai-54`, `zai`, `qwen-token-plan-individual`,
 *   `openai`, `google`, `venice`, `deepseek-official`, `deepseek-account`, OpenAI-compat)
 * - External `agent-hub` orchestrators & subagents (`agent-hub:antigravity`, `agent-hub:codex`,
 *   `agent-hub:claude-code`, `subagent_<id>`)
 * - Abstract Antigravity tiers: `inherit`, `flash_lite`, `flash`, `pro`
 * - Explicit `<provider>/<model>` strings or `{ provider, model, reasoningEffort }` objects
 */

import { getOptionalService } from './shared/cordis-utils.js';

export const EFFORT_LADDER = Object.freeze([
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

const ZERO_EFFORTS = new Set(['off', 'none']);

const EFFORT_OUTPUT_DEFAULTS = Object.freeze({
  off: 8192,
  none: 8192,
  minimal: 8192,
  low: 8192,
  medium: 12_288,
  high: 24_576,
  xhigh: 32_768,
  max: 49_152,
  ultra: 65_536,
});

const TIER_HINTS = Object.freeze({
  flash_lite: {
    google: ['gemini-4-hydrogen', 'gemini-3-flash-lite', 'gemini-2.5-flash-lite'],
    openai: ['gpt-6-luna', 'gpt-5-nano', 'gpt-4o-mini'],
    'qwen-token-plan-individual': ['qwen3.6-flash', 'qwen3.8-flash', 'deepseek-v4-flash-0731'],
    'zai-54': ['glm-5.4'],
    zai: ['glm-5.4', 'glm-5.3'],
    venice: ['deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false', 'deepseek-v4-1-flash'],
    'deepseek-official': ['deepseek-flash', 'deepseek-chat'],
    'deepseek-account': ['deepseek-flash', 'deepseek-chat'],
    'agent-hub:antigravity': ['gemini-4-hydrogen', 'gemini-4-neon'],
    defaultEffort: 'low',
    zaiEffort: 'off',
  },
  flash: {
    google: ['gemini-4-neon', 'gemini-3-flash', 'gemini-2.5-flash'],
    openai: ['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6-luna'],
    'qwen-token-plan-individual': ['qwen3.8-flash', 'qwen3.6-flash', 'deepseek-v4.1-flash'],
    'zai-54': ['glm-5.4'],
    zai: ['glm-5.4', 'glm-5.3'],
    venice: ['deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false', 'deepseek-v4-1-flash'],
    'deepseek-official': ['deepseek-flash', 'deepseek-chat'],
    'deepseek-account': ['deepseek-flash', 'deepseek-chat'],
    'agent-hub:antigravity': ['gemini-4-neon', 'gemini-4-hydrogen'],
    defaultEffort: 'medium',
    zaiEffort: 'low',
  },
  pro: {
    google: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-2.5-pro'],
    openai: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'],
    'qwen-token-plan-individual': ['qwen4-max', 'qwen3.8-max', 'qwen3.7-max', 'deepseek-v4-pro'],
    'zai-54': ['glm-5.4'],
    zai: ['glm-5.4', 'glm-5.3'],
    venice: ['deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false'],
    'deepseek-official': ['deepseek-v4-pro', 'deepseek-reasoner'],
    'deepseek-account': ['deepseek-v4-pro', 'deepseek-reasoner'],
    'agent-hub:antigravity': ['gemini-4-carbon', 'gemini-4-neon'],
    defaultEffort: 'high',
    zaiEffort: 'max',
  },
});

function safeCall(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export function extractModelMaxTokens(modelInfo) {
  if (!modelInfo || typeof modelInfo !== 'object') return null;
  for (const field of ['maxOutputTokens', 'maxTokens', 'defaultMaxTokens']) {
    const val = modelInfo[field];
    if (Number.isSafeInteger(val) && val >= 512) return val;
  }
  return null;
}

export function resolveOutputBudget(effort, configuredTokens, modelInfo) {
  const cap = extractModelMaxTokens(modelInfo);
  const floor = cap !== null ? Math.min(512, cap) : 512;

  if (Number.isSafeInteger(configuredTokens) && configuredTokens > 0) {
    const bounded = Math.max(floor, configuredTokens);
    return cap !== null ? Math.min(bounded, cap) : bounded;
  }

  let effectiveEffort = typeof effort === 'string' && effort.trim() && effort.trim().toLowerCase() !== 'auto'
    ? effort.trim().toLowerCase()
    : undefined;
  if (!effectiveEffort) {
    const modelDefault = modelInfo?.reasoning?.defaultEffort;
    if (typeof modelDefault === 'string' && modelDefault.trim()) {
      effectiveEffort = modelDefault.trim().toLowerCase();
    }
  }

  let desired;
  if (effectiveEffort) {
    desired = EFFORT_OUTPUT_DEFAULTS[effectiveEffort] ?? 16_384;
  } else if (modelInfo && (!modelInfo.reasoning || !Array.isArray(modelInfo.reasoning.efforts) || modelInfo.reasoning.efforts.length === 0)) {
    desired = 8192;
  } else {
    desired = 16_384;
  }

  return cap !== null ? Math.min(desired, cap) : desired;
}

export function resolveParentRoute(ctx, parent) {
  const candidates = [
    safeCall(() => parent?.model?.current?.()),
    safeCall(() => parent?.session?.requestHeader?.()?.config),
    parent?.options,
    parent?.agentOptions,
    safeCall(() => getOptionalService(ctx, 'agentDefaultModel')?.currentSelection?.()),
  ];

  let matched = null;
  let matchedIndex = -1;
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    if (!item || typeof item !== 'object') continue;
    const provider = typeof item.provider === 'string' ? item.provider.trim() : '';
    const model = typeof item.model === 'string' ? item.model.trim() : '';
    if (provider && model) {
      matched = {
        provider,
        model,
        ...(typeof item.reasoningEffort === 'string' && item.reasoningEffort.trim()
          ? { reasoningEffort: item.reasoningEffort.trim() }
          : {}),
      };
      matchedIndex = i;
      break;
    }
  }
  if (!matched) return null;

  if (!matched.reasoningEffort) {
    for (let i = 0; i < matchedIndex; i++) {
      const item = candidates[i];
      if (!item || typeof item !== 'object') continue;
      if (typeof item.reasoningEffort !== 'string' || !item.reasoningEffort.trim()) continue;
      const p = typeof item.provider === 'string' ? item.provider.trim() : '';
      const m = typeof item.model === 'string' ? item.model.trim() : '';
      if ((!p || p === matched.provider) && (!m || m === matched.model)) {
        matched.reasoningEffort = item.reasoningEffort.trim();
        break;
      }
    }
  }
  return matched;
}

export function matchSupportedEffort(requested, modelInfo) {
  const efforts = modelInfo?.reasoning?.efforts;
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined;

  const exact = efforts.find(item => item?.id === requested);
  if (exact) return exact.id;

  const targetLower = String(requested ?? '').toLowerCase();
  const ci = efforts.find(item => typeof item?.id === 'string' && item.id.toLowerCase() === targetLower);
  if (ci) return ci.id;

  const targetRank = EFFORT_LADDER.indexOf(targetLower);
  if (targetRank === -1) {
    const def = modelInfo?.reasoning?.defaultEffort;
    return typeof def === 'string' && efforts.some(item => item?.id === def) ? def : undefined;
  }

  const ranked = efforts
    .map(item => ({
      id: item?.id,
      lower: typeof item?.id === 'string' ? item.id.toLowerCase() : '',
      rank: typeof item?.id === 'string' ? EFFORT_LADDER.indexOf(item.id.toLowerCase()) : -1,
    }))
    .filter(item => item.id && item.rank >= 0);

  if (ranked.length === 0) {
    const def = modelInfo?.reasoning?.defaultEffort;
    return typeof def === 'string' && efforts.some(item => item?.id === def) ? def : undefined;
  }

  if (ZERO_EFFORTS.has(targetLower)) {
    const zero = ranked.find(item => ZERO_EFFORTS.has(item.lower));
    if (zero) return zero.id;
    ranked.sort((a, b) => a.rank - b.rank);
    return ranked[0].id;
  }

  const positive = ranked.filter(item => !ZERO_EFFORTS.has(item.lower));
  const pool = positive.length > 0 ? positive : ranked;
  pool.sort((a, b) => {
    const distDiff = Math.abs(a.rank - targetRank) - Math.abs(b.rank - targetRank);
    if (distDiff !== 0) return distDiff;
    return b.rank - a.rank;
  });
  return pool[0].id;
}

export async function fetchModelInfo(llm, provider, model, signal) {
  if (!llm || !provider || !model) return null;
  if (typeof llm.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(provider, model, signal);
      if (info && typeof info === 'object') return info;
    } catch {
      if (signal?.aborted) throw signal.reason;
    }
  }
  if (typeof llm.resolveModel === 'function') {
    try {
      const info = await llm.resolveModel(provider, model, signal);
      if (info && typeof info === 'object') return info;
    } catch {
      if (signal?.aborted) throw signal.reason;
    }
  }
  if (typeof llm.prepareCall === 'function') {
    let captured = null;
    try {
      await llm.prepareCall(
        { provider, model },
        signal,
        (controls, info) => {
          captured = info ?? null;
          return controls;
        },
      );
      return captured;
    } catch {
      if (signal?.aborted) throw signal.reason;
      return captured;
    }
  }
  return null;
}

export function isAgentBadge(badge) {
  if (!badge || typeof badge !== 'object') return false;
  const text = badge.text;
  if (typeof text === 'string') return text.trim().toLowerCase() === 'agent';
  if (text && typeof text === 'object') {
    return typeof text.en === 'string' && text.en.trim().toLowerCase() === 'agent';
  }
  return false;
}

export async function detectExternalCliRoute(ctx, provider, model, modelInfo, signal) {
  if (!provider) return false;
  if (provider.startsWith('agent-hub:') || provider.startsWith('subagent_')) return true;
  if (modelInfo && Object.hasOwn(modelInfo, 'badge')) {
    return isAgentBadge(modelInfo.badge);
  }
  const llm = getOptionalService(ctx, 'llm');
  if (!llm || typeof llm.listModels !== 'function') return false;
  try {
    const models = await llm.listModels(provider);
    if (signal?.aborted) throw signal.reason;
    if (!Array.isArray(models) || models.length === 0) return false;
    if (model) {
      const exact = models.find(item => item?.id === model);
      if (exact) return isAgentBadge(exact.badge);
    }
    return models.every(item => isAgentBadge(item?.badge));
  } catch {
    if (signal?.aborted) throw signal.reason;
    return false;
  }
}

async function listProvidersSafe(llm) {
  if (!llm) return [];
  if (typeof llm.listConfigurableProviders === 'function') {
    try {
      const list = await Promise.resolve(llm.listConfigurableProviders());
      if (Array.isArray(list) && list.length > 0) return list;
    } catch {}
  }
  if (typeof llm.listProviders === 'function') {
    try {
      const list = await Promise.resolve(llm.listProviders());
      if (Array.isArray(list)) return list;
    } catch {}
  }
  return [];
}

async function listModelsSafe(llm, provider) {
  if (!llm || !provider || typeof llm.listModels !== 'function') return [];
  try {
    const list = await Promise.resolve(llm.listModels(provider));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function normalizeProviderId(item) {
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object') {
    return String(item.id ?? item.provider ?? item.name ?? '').trim();
  }
  return '';
}

function normalizeModelId(item) {
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object') {
    return String(item.id ?? item.model ?? item.name ?? '').trim();
  }
  return '';
}

function pickModelForTier(provider, availableIds, tier) {
  const hint = TIER_HINTS[tier];
  if (!hint) return availableIds[0] ?? '';

  const exactCandidates = hint[provider] ?? [];
  for (const cand of exactCandidates) {
    if (availableIds.includes(cand)) return cand;
  }

  // Fuzzy family matching when provider name is custom or OpenAI-compatible.
  const lowerIds = availableIds.map(id => ({ id, low: id.toLowerCase() }));
  if (tier === 'flash_lite') {
    const match = lowerIds.find(x => /(?:hydrogen|lite|mini|nano|small|haiku|3\.6-flash)/.test(x.low));
    if (match) return match.id;
  } else if (tier === 'flash') {
    const match = lowerIds.find(x => /(?:neon|flash|terra|sol|sonnet|chat)/.test(x.low));
    if (match) return match.id;
  } else if (tier === 'pro') {
    const match = lowerIds.find(x => /(?:carbon|max|pro|astra|opus|reasoner|5\.4)/.test(x.low));
    if (match) return match.id;
  }

  // If provider has no catalog list (e.g. direct/mocked provider), return best known hint.
  if (availableIds.length === 0 && exactCandidates.length > 0) {
    return exactCandidates[0];
  }
  return availableIds[0] ?? '';
}

function resolveAgentHubSubagentProvider(ctx, subagents, requested) {
  if (!requested) return null;
  const hub = getOptionalService(ctx, 'localAgentHub');
  const trimmed = requested.trim();
  const baseSpec = trimmed.split('/')[0].trim();
  const candidates = [];
  if (baseSpec.startsWith('subagent_')) {
    candidates.push(baseSpec);
  } else if (baseSpec.startsWith('agent-hub:')) {
    const slug = baseSpec.slice('agent-hub:'.length).trim();
    if (slug) {
      candidates.push(`subagent_${slug}`, `subagent_${slug.replace(/-/g, '_')}`, baseSpec);
    }
  }

  const hubEntries = [];
  if (typeof hub?.getSubagents === 'function') {
    try { hubEntries.push(...(hub.getSubagents() ?? [])); } catch {}
  }
  if (typeof hub?.listProviders === 'function') {
    try { hubEntries.push(...(hub.listProviders() ?? [])); } catch {}
  }

  for (const entry of hubEntries) {
    const id = String(entry?.id ?? '').trim();
    const driver = String(entry?.driver ?? '').trim();
    const subagentProviderName = String(entry?.subagentProviderName ?? '').trim();
    const toolName = String(entry?.toolName ?? (id ? `subagent_${id}` : '')).trim();
    const matches =
      baseSpec === `agent-hub:${id}`
      || (driver && baseSpec === `agent-hub:${driver}`)
      || (subagentProviderName && baseSpec === subagentProviderName)
      || (toolName && baseSpec === toolName)
      || (id && baseSpec === id);
    if (!matches) continue;
    for (const cand of [subagentProviderName, toolName, ...candidates].filter(Boolean)) {
      if (subagents?.getProvider?.(cand)) {
        return { subagentProvider: cand, driver: driver || id, id: id || cand };
      }
    }
    return {
      subagentProvider: subagentProviderName || baseSpec,
      driver: driver || id,
      id: id || baseSpec,
      hubMatchedOnly: true,
    };
  }

  for (const cand of candidates) {
    if (subagents?.getProvider?.(cand)) {
      return { subagentProvider: cand, driver: cand.replace(/^subagent_/, ''), id: cand };
    }
  }
  return null;
}

/**
 * Resolve a model specification (`inherit`, `flash_lite`, `flash`, `pro`, `<provider>/<model>`,
 * `{ provider, model, reasoningEffort }`, or `agent-hub:<id>`) into DSH `agentOptions` + routing info.
 */
export async function resolveModelRoute(ctx, parent, requestedModel, options = {}) {
  const signal = options.signal;
  const subagents = getOptionalService(ctx, 'subagents');
  const llm = getOptionalService(ctx, 'llm');
  const parentRoute = resolveParentRoute(ctx, parent);

  // Explicit object override
  let specStr = '';
  let explicitProvider = '';
  let explicitModel = '';
  let explicitEffort = '';
  if (requestedModel && typeof requestedModel === 'object') {
    explicitProvider = String(requestedModel.provider ?? '').trim();
    explicitModel = String(requestedModel.model ?? '').trim();
    explicitEffort = String(requestedModel.reasoningEffort ?? '').trim();
  } else {
    specStr = String(requestedModel ?? 'inherit').trim() || 'inherit';
  }

  // Check if routing to an Agent Hub external subagent provider (`agent-hub:*` or `subagent_*`)
  if (specStr && (specStr.startsWith('agent-hub:') || specStr.startsWith('subagent_'))) {
    const hubTarget = resolveAgentHubSubagentProvider(ctx, subagents, specStr);
    const slashIdx = specStr.indexOf('/');
    const modelPart = slashIdx > 0 ? specStr.slice(slashIdx + 1).trim() : '';
    if (hubTarget && !hubTarget.hubMatchedOnly) {
      return {
        subagentProvider: hubTarget.subagentProvider,
        provider: specStr.split('/')[0],
        model: modelPart || hubTarget.id || '',
        isExternalAgentHub: true,
        isExternalCli: true,
        agentOptions: modelPart ? { model: modelPart } : {},
      };
    }
    if (slashIdx > 0) {
      explicitProvider = specStr.slice(0, slashIdx).trim();
      explicitModel = modelPart;
    } else {
      explicitProvider = hubTarget?.subagentProvider || specStr;
      // Never inherit parent's native model (e.g. glm-5.4) onto an external agent-hub:<id> provider.
      const models = await listModelsSafe(llm, explicitProvider);
      const firstId = normalizeModelId(models[0]);
      explicitModel = firstId || hubTarget?.id || explicitProvider.slice('agent-hub:'.length) || 'default';
    }
  } else if (!explicitProvider && specStr.includes('/')) {
    const slashIdx = specStr.indexOf('/');
    explicitProvider = specStr.slice(0, slashIdx).trim();
    explicitModel = specStr.slice(slashIdx + 1).trim();
  }

  const tier = (!explicitProvider && ['inherit', 'flash_lite', 'flash', 'pro'].includes(specStr.toLowerCase()))
    ? specStr.toLowerCase()
    : null;

  let targetProvider = explicitProvider || parentRoute?.provider || '';
  let targetModel = explicitModel || parentRoute?.model || '';
  let desiredEffort = explicitEffort || '';

  // If parent is absent or has no route yet, discover first healthy provider from llm/agentDefaultModel.
  if (!targetProvider) {
    const defaultSel = safeCall(() => getOptionalService(ctx, 'agentDefaultModel')?.currentSelection?.());
    if (defaultSel?.provider) {
      targetProvider = defaultSel.provider;
      targetModel = targetModel || defaultSel.model || '';
    } else {
      const providers = await listProvidersSafe(llm);
      const firstNonHub = providers.map(normalizeProviderId).find(id => id && !id.startsWith('agent-hub:'));
      targetProvider = firstNonHub || normalizeProviderId(providers[0]) || '';
    }
  }

  if (tier && tier !== 'inherit') {
    const models = await listModelsSafe(llm, targetProvider);
    const availableIds = models.map(normalizeModelId).filter(Boolean);
    const picked = pickModelForTier(targetProvider, availableIds, tier);
    if (picked) targetModel = picked;
    const hint = TIER_HINTS[tier];
    if (!desiredEffort && hint) {
      desiredEffort = (targetProvider === 'zai-54' || targetProvider === 'zai')
        ? hint.zaiEffort
        : hint.defaultEffort;
    }
  } else if (!targetModel && targetProvider) {
    const models = await listModelsSafe(llm, targetProvider);
    const availableIds = models.map(normalizeModelId).filter(Boolean);
    if (availableIds.length > 0) targetModel = availableIds[0];
  }

  const routeChanged = Boolean(targetProvider && targetModel)
    && (targetProvider !== parentRoute?.provider || targetModel !== parentRoute?.model);

  const modelInfo = (targetProvider && targetModel)
    ? await fetchModelInfo(llm, targetProvider, targetModel, signal)
    : null;
  const modelMaxTokens = extractModelMaxTokens(modelInfo);

  let emittedEffort;
  let sizingEffort;
  if (!desiredEffort || desiredEffort === 'auto' || tier === 'inherit') {
    emittedEffort = undefined;
    sizingEffort = (!routeChanged && parentRoute?.reasoningEffort)
      ? parentRoute.reasoningEffort
      : modelInfo?.reasoning?.defaultEffort;
  } else if (modelInfo) {
    const efforts = modelInfo.reasoning?.efforts;
    if (Array.isArray(efforts) && efforts.length > 0) {
      emittedEffort = matchSupportedEffort(desiredEffort, modelInfo);
      sizingEffort = emittedEffort ?? modelInfo.reasoning.defaultEffort;
    } else {
      emittedEffort = undefined;
      sizingEffort = 'off';
    }
  } else {
    emittedEffort = desiredEffort;
    sizingEffort = desiredEffort;
  }

  const baseBudget = resolveOutputBudget(sizingEffort, options.configuredMaxTokens ?? 0, modelInfo);
  const cap = modelMaxTokens ?? 131_072;
  const maxTokens = Math.min(cap, baseBudget);

  const isExternalCli = await detectExternalCliRoute(ctx, targetProvider, targetModel, modelInfo, signal);

  // When explicit override is set (or tier resolved to a different model), include provider/model in agentOptions.
  const includeRouteFields = Boolean(targetProvider && targetModel && (routeChanged || !parentRoute?.provider));
  const agentOptions = {
    maxTokens,
    ...(includeRouteFields ? { provider: targetProvider, model: targetModel } : {}),
    ...(emittedEffort ? { reasoningEffort: emittedEffort } : {}),
  };

  return {
    subagentProvider: 'spawn',
    provider: targetProvider,
    model: targetModel,
    modelInfo,
    modelMaxTokens,
    routeChanged,
    isExternalCli,
    agentOptions,
  };
}

/**
 * Pick a healthy native `ctx.llm` fallback route when the parent runs on an external CLI
 * orchestrator (`agent-hub:*`) and a mode requires native DSH tool isolation.
 */
export async function findNativeLlmFallback(ctx, signal) {
  const defaultSel = safeCall(() => getOptionalService(ctx, 'agentDefaultModel')?.currentSelection?.());
  if (defaultSel?.provider && defaultSel?.model && !defaultSel.provider.startsWith('agent-hub:')) {
    return defaultSel;
  }
  const llm = getOptionalService(ctx, 'llm');
  const providers = await listProvidersSafe(llm);
  for (const item of providers) {
    const id = normalizeProviderId(item);
    if (!id || id.startsWith('agent-hub:')) continue;
    const models = await listModelsSafe(llm, id);
    const firstNonAgent = models.find(m => normalizeModelId(m) && !isAgentBadge(m?.badge));
    if (firstNonAgent) {
      return { provider: id, model: normalizeModelId(firstNonAgent) };
    }
  }
  void signal;
  return null;
}

/**
 * Shared DSH `llm.prepareCall` guard & cross-model execution wrapper (`CM-1`).
 *
 * Enforces uniformly across `BotRunner` and `DualBrainOrchestrator`:
 *  - `limitedControls` stripping when `isolated` is true (prevents host tool/workspace leaks)
 *  - Strict `provider` / `model` invariance (`prepared_llm_route_changed`)
 *  - `tool-*` / `tool_*` chunk rejection when `isolated` is true
 *  - Explicit `Array.isArray(rawEfforts)` distinction (never deletes `reasoningEffort` when `efforts` is `undefined`)
 *  - `ZAI_NO_OFF_MODELS` pre-call and transform guard (never sends `'off'` to `zai/glm-5.3-flash`)
 *  - `providerId()` normalization for `agent-hub:` / `hub-` host route wrappers
 */

import { PolicyDeniedError } from '../shared/errors.js';
import { responseLimit } from './context-budget.js';

export const ZAI_NO_OFF_MODELS = new Set(['glm-5.3-flash']);
const VALID_EFFORT_RE = /^(?:off|none|minimal|low|medium|high|xhigh|max|ultra)$/;
const EFFORT_LADDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function providerId(provider) {
  return String(provider ?? '').trim().toLowerCase().replace(/^(?:agent-hub:|hub-)/, '');
}

export function isZaiNoOffModel(route) {
  const provider = providerId(route?.provider);
  const model = String(route?.model ?? '').trim().toLowerCase();
  return (provider === 'zai' || provider === 'zai-54' || provider === 'zai-coding-cn')
    && ZAI_NO_OFF_MODELS.has(model);
}

export function isNormalizedAntigravityHelium(route) {
  return providerId(route?.provider) === 'antigravity'
    && /^gemini[-_.]?helium(?:$|[-_.])/i.test(String(route?.model ?? '').trim());
}

/**
 * Normalize DSH `modelInfo.reasoning.efforts` (`[{ id, name }]` or `string[]`)
 * into canonical lowercase string IDs.
 */
export function extractSupportedEffortIds(rawEfforts = []) {
  if (!Array.isArray(rawEfforts)) return [];
  const out = [];
  for (const item of rawEfforts) {
    const id = typeof item === 'string'
      ? item.trim().toLowerCase()
      : (item && typeof item === 'object' && typeof item.id === 'string' ? item.id.trim().toLowerCase() : '');
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function matchEffort(desired, supported) {
  const ids = extractSupportedEffortIds(supported);
  if (ids.length === 0) return desired;
  if (ids.includes(desired)) return desired;
  const targetIdx = EFFORT_LADDER.indexOf(desired);
  if (targetIdx < 0) return ids[0];
  let best = ids[0];
  let bestDist = Infinity;
  for (const id of ids) {
    const idx = EFFORT_LADDER.indexOf(id);
    if (idx < 0) continue;
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist || (dist === bestDist && idx < EFFORT_LADDER.indexOf(best))) {
      best = id;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * Resolve a valid `reasoningEffort` string for a DSH `llm.prepareCall` transform callback.
 * Distinguishes `Array.isArray(rawEfforts)` (explicit empty list disables effort) from
 * `null`/`undefined` (metadata omitted -> preserves requested effort), and enforces `ZAI_NO_OFF_MODELS`.
 */
export function resolveReasoningEffortForCall({
  route = null,
  rawEfforts = null,
  existingEffort = undefined,
} = {}) {
  const isZaiNoOff = isZaiNoOffModel(route);
  const hasExplicitModelInfo = Array.isArray(rawEfforts);
  let effortIds = hasExplicitModelInfo ? extractSupportedEffortIds(rawEfforts) : [];

  if (isZaiNoOff) {
    effortIds = effortIds.length > 0
      ? effortIds.filter(id => id !== 'off' && id !== 'none')
      : ['low', 'high', 'max'];
    if (effortIds.length === 0) effortIds = ['low', 'high', 'max'];
  } else if (hasExplicitModelInfo && effortIds.length === 0) {
    return { omit: true, value: undefined };
  }

  const desiredRaw = route?.reasoningEffort && route.reasoningEffort !== 'auto'
    ? String(route.reasoningEffort).trim().toLowerCase()
    : (route?.capabilityTier === 'T0_REFLEX'
      ? 'off'
      : (typeof existingEffort === 'string' && existingEffort.trim() ? existingEffort.trim().toLowerCase() : null));

  if (effortIds.length === 0) {
    if (!desiredRaw) return { omit: false, value: undefined };
    return { omit: false, value: desiredRaw };
  }

  if (!desiredRaw) {
    return { omit: false, value: undefined };
  }

  const matched = matchEffort(desiredRaw, effortIds);
  const normalizedMatched = typeof matched === 'string' ? matched.trim().toLowerCase() : '';
  return {
    omit: false,
    value: effortIds.includes(normalizedMatched) ? normalizedMatched : effortIds[0],
  };
}

export function limitedControls(controls, { route, maxTokens = undefined } = {}) {
  const rawEffort = typeof controls?.reasoningEffort === 'string'
    ? controls.reasoningEffort.trim().toLowerCase()
    : '';
  let effort = VALID_EFFORT_RE.test(rawEffort) ? rawEffort : undefined;
  if (effort && isZaiNoOffModel(route) && (effort === 'off' || effort === 'none')) {
    effort = 'low';
  }
  return {
    provider: route.provider,
    model: route.model,
    ...(maxTokens ? { maxTokens } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

export function assertNoIsolatedToolChunk(chunk, { isolated = true, errorCode = 'isolated_tool_not_allowed' } = {}) {
  if (isolated && /^tool[-_]/i.test(String(chunk?.type ?? ''))) {
    throw new PolicyDeniedError(errorCode);
  }
}

/**
 * Unified `llm.prepareCall` wrapper enforcing `limitedControls`, `provider/model` invariance,
 * `Array.isArray(rawEfforts)` distinction, and `ZAI_NO_OFF_MODELS` pre-call guard.
 */
export async function prepareCall({
  llm,
  route,
  maxTokens = undefined,
  isolated = true,
  includeEffortInInitial = false,
  onModelInfo = null,
  signal = undefined,
} = {}) {
  if (!llm || typeof llm.prepareCall !== 'function') return null;

  const isZaiNoOff = isZaiNoOffModel(route);
  const preResolved = resolveReasoningEffortForCall({ route, rawEfforts: null });
  const initialConfig = {
    provider: route.provider,
    model: route.model,
    ...(maxTokens ? { maxTokens } : {}),
    ...((includeEffortInInitial || isZaiNoOff) && !preResolved.omit && preResolved.value
      ? { reasoningEffort: preResolved.value }
      : {}),
  };

  const prepared = await llm.prepareCall(
    initialConfig,
    signal,
    (controls, modelInfo) => {
      const rawEfforts = modelInfo?.reasoning?.efforts;
      onModelInfo?.(rawEfforts, modelInfo);
      const boundedMax = maxTokens ? responseLimit(controls, maxTokens) : undefined;
      const next = isolated
        ? limitedControls(controls, { route, maxTokens: boundedMax })
        : { ...controls, ...(boundedMax ? { maxTokens: boundedMax } : {}) };
      const resolved = resolveReasoningEffortForCall({
        route,
        rawEfforts: Array.isArray(rawEfforts) ? rawEfforts : null,
        existingEffort: next.reasoningEffort,
      });
      if (resolved.omit) {
        delete next.reasoningEffort;
      } else if (resolved.value) {
        next.reasoningEffort = resolved.value;
      }
      return next;
    },
  );

  signal?.throwIfAborted?.();
  if ((prepared?.config?.provider && prepared.config.provider !== route.provider)
    || (prepared?.config?.model && prepared.config.model !== route.model)) {
    throw new PolicyDeniedError('prepared_llm_route_changed');
  }

  const effectiveMax = maxTokens ? responseLimit(prepared?.config, maxTokens) : undefined;
  const streamConfig = isolated
    ? limitedControls(prepared?.config, { route, maxTokens: effectiveMax })
    : { ...(prepared?.config ?? {}), ...(effectiveMax ? { maxTokens: effectiveMax } : {}) };
  if (isZaiNoOff && (streamConfig.reasoningEffort === 'off' || streamConfig.reasoningEffort === 'none')) {
    streamConfig.reasoningEffort = 'low';
  }

  return { prepared, streamConfig };
}

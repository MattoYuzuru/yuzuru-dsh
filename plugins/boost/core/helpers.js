/**
 * Boost helpers — ported & upgraded from `verified-ralph/helpers.js`:
 * - Effort ladder & dynamic output token scaling (`resolveOutputBudget`, `computeRetryOutputBudget`)
 * - Cross-provider / cross-family model selection (plus external `agent-hub` fallback!)
 * - `CollectedOutput` balanced stdout/stderr tail extraction (`extractOutputTail`)
 * - `parseFencedJsonResult` & string-aware balanced JSON scanning (0.4.0 replacement for removed `outputSchema`)
 * - Normalized `AbortError` handling & Markdown formatting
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

const TRANSPORT_ERROR_RE = /\b(?:401|403|404|429|500|502|503|504|AUTH|RATE_LIMIT|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|UNSUPPORTED_REASONING_EFFORT|INVALID_CREDENTIAL|NO_ADAPTER)\b|network|timeout|rate limit|unauthorized|forbidden/i;

function safeCall(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export function optionalService(ctx, key) {
  return getOptionalService(ctx, key);
}

export function readVolatile(field, fallback) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
    const val = field.get();
    return val === undefined || val === null ? fallback : val;
  }
  return field === undefined || field === null ? fallback : field;
}

export function toAbortError(reason, fallbackMessage = 'Boost cancelled') {
  if (reason instanceof Error) {
    if (reason.message && reason.message !== '[object Object]') {
      return reason;
    }
    const enriched = new Error(fallbackMessage, { cause: reason });
    enriched.name = reason.name || 'AbortError';
    enriched.code = reason.code || 'ABORT_ERR';
    return enriched;
  }
  let message = fallbackMessage;
  if (typeof reason === 'string' && reason.trim()) {
    message = `${fallbackMessage}: ${reason.trim()}`;
  } else if (reason && typeof reason === 'object') {
    if (reason.kind === 'user') {
      message = 'Boost cancelled by user';
    } else if (reason.kind === 'parent') {
      message = 'Boost cancelled by parent agent';
    } else if (reason.kind === 'hook') {
      const detail = typeof reason.reason === 'string' && reason.reason.trim() ? `: ${reason.reason.trim()}` : '';
      message = `Boost cancelled by hook${detail}`;
    } else if (reason.kind === 'disposed') {
      message = 'Boost cancelled (session disposed)';
    } else if (typeof reason.message === 'string' && reason.message.trim()) {
      message = reason.message.trim();
    } else {
      const tag = typeof reason.kind === 'string' ? reason.kind
        : typeof reason.code === 'string' ? reason.code
          : safeCall(() => JSON.stringify(reason));
      message = tag ? `${fallbackMessage} (${tag})` : fallbackMessage;
    }
  }
  const err = new Error(message, { cause: reason });
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.abortReason = reason;
  return err;
}

export function throwIfAborted(signal, fallbackMessage) {
  if (signal?.aborted) {
    throw toAbortError(signal.reason, fallbackMessage);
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

export function computeRetryOutputBudget(usedMaxTokens, modelMaxTokens) {
  const base = Number.isSafeInteger(usedMaxTokens) && usedMaxTokens >= 512 ? usedMaxTokens : 8192;
  const cap = Number.isSafeInteger(modelMaxTokens) && modelMaxTokens >= 512 ? modelMaxTokens : 131_072;
  return Math.min(cap, Math.max(base * 2, base + 8192));
}

export function resolveParentRoute(ctx, parent) {
  const candidates = [
    safeCall(() => parent?.model?.current?.()),
    safeCall(() => parent?.session?.requestHeader?.()?.config),
    parent?.options,
    parent?.agentOptions,
    safeCall(() => optionalService(ctx, 'agentDefaultModel')?.currentSelection?.()),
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

function matchSupportedEffort(requested, modelInfo) {
  const efforts = modelInfo?.reasoning?.efforts;
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined;

  const exact = efforts.find(item => item?.id === requested);
  if (exact) return exact.id;

  const targetLower = requested.toLowerCase();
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

async function fetchModelInfo(llm, provider, model, signal) {
  if (!llm || !provider || !model) return null;
  if (typeof llm.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(provider, model, signal);
      if (info && typeof info === 'object') return info;
    } catch {
      throwIfAborted(signal);
    }
  }
  if (typeof llm.resolveModel === 'function') {
    try {
      const info = await llm.resolveModel(provider, model, signal);
      if (info && typeof info === 'object') return info;
    } catch {
      throwIfAborted(signal);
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
      throwIfAborted(signal);
      return captured;
    }
  }
  return null;
}

function isAgentBadge(badge) {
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
  const llm = optionalService(ctx, 'llm');
  if (!llm || typeof llm.listModels !== 'function') return false;
  try {
    const models = await llm.listModels(provider);
    throwIfAborted(signal);
    if (!Array.isArray(models) || models.length === 0) return false;
    if (model) {
      const exact = models.find(item => item?.id === model);
      if (exact) return isAgentBadge(exact.badge);
    }
    return models.every(item => isAgentBadge(item?.badge));
  } catch {
    throwIfAborted(signal);
    return false;
  }
}

async function listHealthyNativeRoutes(ctx, signal) {
  const routes = [];
  const defaultSel = safeCall(() => optionalService(ctx, 'agentDefaultModel')?.currentSelection?.());
  if (defaultSel?.provider && defaultSel?.model && !defaultSel.provider.startsWith('agent-hub:')) {
    routes.push({ provider: defaultSel.provider, model: defaultSel.model });
  }
  const llm = optionalService(ctx, 'llm');
  if (!llm) return routes;
  let providers = [];
  if (typeof llm.listConfigurableProviders === 'function') {
    try {
      providers = await Promise.resolve(llm.listConfigurableProviders());
    } catch {
      providers = [];
    }
  }
  if ((!Array.isArray(providers) || providers.length === 0) && typeof llm.listProviders === 'function') {
    try {
      providers = await Promise.resolve(llm.listProviders());
    } catch {
      providers = [];
    }
  }
  for (const p of providers ?? []) {
    const pId = typeof p === 'string' ? p : String(p?.id ?? p?.provider ?? '').trim();
    if (!pId || pId.startsWith('agent-hub:')) continue;
    let models = [];
    if (typeof llm.listModels === 'function') {
      try {
        models = await Promise.resolve(llm.listModels(pId));
      } catch {
        models = [];
      }
    }
    throwIfAborted(signal);
    for (const m of models ?? []) {
      const mId = typeof m === 'string' ? m : String(m?.id ?? '').trim();
      if (!mId || isAgentBadge(m?.badge)) continue;
      if (typeof llm.resolveCallConfig === 'function') {
        let ok = false;
        try {
          await Promise.resolve(llm.resolveCallConfig({ provider: pId, model: mId }, signal));
          ok = true;
        } catch {
          throwIfAborted(signal);
          ok = false;
        }
        if (!ok) continue;
      }
      if (!routes.some(r => r.provider === pId && r.model === mId)) {
        routes.push({ provider: pId, model: mId });
      }
    }
  }
  return routes;
}

function modelFamilyOf(provider, model) {
  const p = String(provider ?? '').toLowerCase();
  const m = String(model ?? '').toLowerCase();
  if (p.includes('google') || m.includes('gemini')) return 'google';
  if (p.includes('openai') || m.includes('gpt-')) return 'openai';
  if (p.includes('zai') || m.includes('glm')) return 'zai';
  if (p.includes('qwen') || m.includes('qwen')) return 'qwen';
  if (p.includes('deepseek') || m.includes('deepseek')) return 'deepseek';
  if (p.includes('anthropic') || m.includes('claude')) return 'anthropic';
  return p || m;
}

export async function prepareAgentOptionsDetailed(ctx, parent, kind, policy, signal, extra = {}) {
  const isChallenger = kind === 'challenger' || kind === 'reviewer';
  let providerOverride = String((isChallenger ? (policy.challengerProvider || policy.reviewerProvider) : policy.workerProvider) ?? '').trim();
  let modelOverride = String((isChallenger ? (policy.challengerModel || policy.reviewerModel) : policy.workerModel) ?? '').trim();
  const rawEffort = String((isChallenger ? (policy.challengerReasoningEffort || policy.reviewerReasoningEffort) : policy.workerReasoningEffort) ?? '').trim();
  const requestedEffort = rawEffort || 'auto';
  const configuredTokens = isChallenger ? (policy.challengerOutputTokens ?? policy.reviewerOutputTokens ?? 0) : (policy.workerOutputTokens ?? 0);

  // Support `agent-hub:<id>` (without `/`) passed as providerOverride alone or as modelOverride.
  if (!providerOverride && (modelOverride.startsWith('agent-hub:') || modelOverride.startsWith('subagent_'))) {
    const slashIdx = modelOverride.indexOf('/');
    if (slashIdx > 0) {
      providerOverride = modelOverride.slice(0, slashIdx).trim();
      modelOverride = modelOverride.slice(slashIdx + 1).trim();
    } else {
      providerOverride = modelOverride;
      modelOverride = '';
    }
  }

  const llm = optionalService(ctx, 'llm');
  if (providerOverride && !modelOverride && (providerOverride.startsWith('agent-hub:') || providerOverride.startsWith('subagent_'))) {
    let firstModel = '';
    if (typeof llm?.listModels === 'function') {
      try {
        const models = await Promise.resolve(llm.listModels(providerOverride));
        const first = Array.isArray(models) ? models[0] : null;
        firstModel = typeof first === 'string' ? first : String(first?.id ?? '').trim();
      } catch {}
    }
    modelOverride = firstModel || (providerOverride.startsWith('agent-hub:') ? providerOverride.slice('agent-hub:'.length) : providerOverride) || 'default';
  }

  if (Boolean(providerOverride) !== Boolean(modelOverride)) {
    throw new Error(`Provide both ${kind}Provider and ${kind}Model to override the default route`);
  }

  const parentRoute = resolveParentRoute(ctx, parent);
  let provider = providerOverride || parentRoute?.provider || '';
  let model = modelOverride || parentRoute?.model || '';
  let usedNativeFallbackForExternal = false;

  let modelInfo = await fetchModelInfo(llm, provider, model, signal);
  const parentIsExternal = await detectExternalCliRoute(ctx, provider, model, modelInfo, signal);

  // External orchestrator safety: when main session uses `agent-hub:*` and user did NOT pin an explicit route,
  // automatically pick a healthy native `ctx.llm` route for isolated tool execution if available;
  // otherwise keep external route and rely on `parseFencedJsonResult` instead of blocking!
  if (!providerOverride && parentIsExternal) {
    const nativeRoutes = await listHealthyNativeRoutes(ctx, signal);
    if (nativeRoutes.length > 0) {
      provider = nativeRoutes[0].provider;
      model = nativeRoutes[0].model;
      modelInfo = await fetchModelInfo(llm, provider, model, signal);
      usedNativeFallbackForExternal = true;
    }
  }

  // Cross-family preference for Break-It Challenger when no explicit challenger route is configured.
  if (isChallenger && !providerOverride && policy.crossFamilyChallenger !== false && extra?.workerRoute) {
    const workerFamily = modelFamilyOf(extra.workerRoute.provider, extra.workerRoute.model);
    const nativeRoutes = await listHealthyNativeRoutes(ctx, signal);
    const crossRoute = nativeRoutes.find(r => modelFamilyOf(r.provider, r.model) !== workerFamily);
    if (crossRoute) {
      provider = crossRoute.provider;
      model = crossRoute.model;
      modelInfo = await fetchModelInfo(llm, provider, model, signal);
    }
  }

  const routeChanged = Boolean(provider && model)
    && (provider !== parentRoute?.provider || model !== parentRoute?.model);
  const modelMaxTokens = extractModelMaxTokens(modelInfo);

  let emittedEffort;
  let sizingEffort;

  if (requestedEffort.toLowerCase() === 'auto') {
    emittedEffort = undefined;
    sizingEffort = (!routeChanged && parentRoute?.reasoningEffort)
      ? parentRoute.reasoningEffort
      : modelInfo?.reasoning?.defaultEffort;
  } else if (modelInfo) {
    const efforts = modelInfo.reasoning?.efforts;
    if (Array.isArray(efforts) && efforts.length > 0) {
      emittedEffort = matchSupportedEffort(requestedEffort, modelInfo);
      sizingEffort = emittedEffort ?? modelInfo.reasoning.defaultEffort;
    } else {
      emittedEffort = undefined;
      sizingEffort = 'off';
    }
  } else {
    emittedEffort = requestedEffort;
    sizingEffort = requestedEffort;
  }

  const baseBudget = resolveOutputBudget(sizingEffort, configuredTokens, modelInfo);
  const cap = modelMaxTokens ?? 131_072;
  const effectiveMin = Number.isSafeInteger(extra?.minMaxTokens) && extra.minMaxTokens >= 512 ? extra.minMaxTokens : 0;
  const maxTokens = Math.min(cap, Math.max(baseBudget, effectiveMin));
  const isExternalCli = await detectExternalCliRoute(ctx, provider, model, modelInfo, signal);

  const includeRouteFields = Boolean(provider && model && (providerOverride || usedNativeFallbackForExternal || routeChanged));
  const agentOptions = {
    maxTokens,
    ...(includeRouteFields ? { provider, model } : {}),
    ...(emittedEffort ? { reasoningEffort: emittedEffort } : {}),
  };

  return {
    agentOptions,
    provider,
    model,
    modelInfo,
    modelMaxTokens,
    routeChanged,
    isExternalCli,
    usedNativeFallbackForExternal,
  };
}

function readStreamOutput(stream) {
  if (typeof stream === 'string') return { text: stream, truncated: false, spillPath: undefined };
  if (Buffer.isBuffer(stream)) return { text: stream.toString('utf8'), truncated: false, spillPath: undefined };
  if (stream instanceof Uint8Array) return { text: Buffer.from(stream).toString('utf8'), truncated: false, spillPath: undefined };
  if (stream && typeof stream === 'object' && typeof stream.text === 'string') {
    return {
      text: stream.text,
      truncated: Boolean(stream.truncated),
      spillPath: typeof stream.spillPath === 'string' && stream.spillPath.trim() ? stream.spillPath.trim() : undefined,
    };
  }
  return { text: '', truncated: false, spillPath: undefined };
}

function tailSliceUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return `...[truncated]\n${buf.subarray(start).toString('utf8')}`;
}

export function extractOutputTail(result, maxBytes = 16_384) {
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : 16_384;
  const spills = [];

  const stdout = readStreamOutput(result?.stdout);
  const stderr = readStreamOutput(result?.stderr);
  const output = readStreamOutput(result?.output);

  if (stdout.spillPath) spills.push(`[stdout spill: ${stdout.spillPath}]`);
  if (stderr.spillPath) spills.push(`[stderr spill: ${stderr.spillPath}]`);
  const spillFooter = spills.join('\n');

  const outText = stdout.text.trim()
    ? `${stdout.truncated ? '[stdout truncated]\n' : ''}${stdout.text.trimEnd()}`
    : '';
  const errText = stderr.text.trim()
    ? `[stderr${stderr.truncated ? ' truncated' : ''}]\n${stderr.text.trimEnd()}`
    : '';

  const chunks = [];
  if (outText) chunks.push(outText);
  if (errText) chunks.push(errText);
  if (chunks.length === 0 && output.text.trim()) chunks.push(output.text.trimEnd());
  if (spillFooter) chunks.push(spillFooter);

  const combined = chunks.join('\n').trim();
  if (!combined) return '';
  if (Buffer.byteLength(combined, 'utf8') <= limit) return combined;

  if (outText && errText && limit >= 256) {
    const footerBytes = spillFooter ? Buffer.byteLength(spillFooter, 'utf8') + 1 : 0;
    const bodyLimit = Math.max(128, limit - footerBytes);
    const outBytes = Buffer.byteLength(outText, 'utf8');
    const errBytes = Buffer.byteLength(errText, 'utf8');
    let outBudget = Math.floor(bodyLimit * 0.45);
    let errBudget = bodyLimit - outBudget - 1;
    if (outBytes < outBudget) {
      errBudget += outBudget - outBytes;
      outBudget = outBytes;
    } else if (errBytes < errBudget) {
      outBudget += errBudget - errBytes;
      errBudget = errBytes;
    }
    return [
      tailSliceUtf8(outText, outBudget),
      tailSliceUtf8(errText, errBudget),
      ...(spillFooter ? [spillFooter] : []),
    ].join('\n').trim();
  }

  return tailSliceUtf8(combined, limit);
}

export function outputBlocksToText(output) {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  const parts = [];
  for (const block of output) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

function scanJsonObjects(text) {
  const found = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const slice = text.slice(i, j + 1);
          const parsed = safeCall(() => JSON.parse(slice));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            found.push(parsed);
          }
          i = j;
          break;
        }
      }
    }
  }
  return found;
}

function matchesKindShape(value, kind) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (kind === 'worker' || kind === 'investigator') {
    return typeof value.status === 'string' && ['complete', 'continue', 'blocked'].includes(value.status);
  }
  if (kind === 'challenger' || kind === 'reviewer') {
    return typeof value.digest === 'string'
      && typeof value.verdict === 'string'
      && ['pass', 'broken', 'changes-requested'].includes(value.verdict)
      && Array.isArray(value.findings);
  }
  return false;
}

/**
 * Parse fenced JSON report from assistant text (`parseFencedJsonResult`), replacing DSH 0.3's removed `outputSchema`.
 * Also handles bare JSON and embedded balanced JSON objects.
 */
export function parseFencedJsonResult(output, kind, diagnostic) {
  if (typeof diagnostic === 'string' && TRANSPORT_ERROR_RE.test(diagnostic)) {
    return undefined;
  }
  const text = outputBlocksToText(output);
  if (!text) return undefined;

  const candidates = [];
  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    const parsed = safeCall(() => JSON.parse(match[1].trim()));
    if (matchesKindShape(parsed, kind)) candidates.push(parsed);
  }
  if (candidates.length > 0) return candidates.at(-1);

  const direct = safeCall(() => JSON.parse(text.trim()));
  if (matchesKindShape(direct, kind)) return direct;

  const scanned = scanJsonObjects(text).filter(item => matchesKindShape(item, kind));
  return scanned.length > 0 ? scanned.at(-1) : undefined;
}

export function formatBoostMarkdown(result) {
  if (!result || typeof result !== 'object') {
    return String(result ?? '');
  }
  const rounds = Array.isArray(result.rounds) ? result.rounds : [];
  const lines = [`### Boost (\`${result.mode ?? 'deep-coder'}\`) — \`${result.status ?? 'unknown'}\``];

  if (result.detail) {
    lines.push(`**Detail:** ${result.detail}`);
  }

  const metrics = [
    `Phase: ${result.phase ?? '3'}`,
    `Rounds: ${rounds.length}`,
    `Tokens: ${result.meteredDelegatedTokens ?? 0} / ${result.maxDelegatedTokens ?? '?'}`,
  ];
  if (result.whitespaceOnly) metrics.push('Checks: whitespace-only (no test suite)');
  if (result.nonGitWorkspace) metrics.push('Workspace: non-Git manifest');
  if (result.rolledBack === true) metrics.push('Workspace: rolled back to baseline');
  else if (result.rollbackSkipped) metrics.push(`Rollback skipped: ${result.rollbackSkipped}`);
  else if (result.rollbackError) metrics.push(`Rollback error: ${result.rollbackError}`);
  lines.push(metrics.join(' · '));

  for (const round of rounds) {
    const checks = Array.isArray(round.checks) ? round.checks : [];
    const passedCount = checks.filter(c => c.passed).length;
    const failedNames = checks.filter(c => !c.passed).map(c => c.name);
    const checkSummary = checks.length > 0
      ? `${passedCount}/${checks.length} checks passed${failedNames.length ? ` (failed: ${failedNames.join(', ')})` : ''}`
      : 'no checks run';
    const verdict = round.verdict ?? round.stopReason ?? 'n/a';
    const summarySnippet = typeof round.summary === 'string' && round.summary.trim()
      ? ` — ${round.summary.trim().replace(/\s+/g, ' ').slice(0, 140)}`
      : '';
    lines.push(`- **Round ${round.number}:** ${checkSummary} · challenger \`${verdict}\`${round.recoveredFromMaxTokens ? ' (recovered from max-tokens)' : ''}${summarySnippet}`);

    if (Array.isArray(round.findings) && round.findings.length > 0) {
      for (const finding of round.findings.slice(0, 5)) {
        const evidence = String(finding.evidence ?? '').replace(/\s+/g, ' ').slice(0, 160);
        lines.push(`  - \`${finding.path}:${finding.line}\`: ${evidence}`);
      }
      if (round.findings.length > 5) {
        lines.push(`  - _…and ${round.findings.length - 5} more finding(s)_`);
      }
    }
  }

  const safeJson = JSON.stringify(result).replace(/```/g, '\\u0060\\u0060\\u0060');
  lines.push('', '```json', safeJson, '```');
  return lines.join('\n');
}

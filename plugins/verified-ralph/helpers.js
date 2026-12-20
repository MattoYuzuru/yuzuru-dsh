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

/** Strict Cordis 4.2.0 optional service accessor (never touches uninjected ctx[key] when ctx.get exists). */
export function optionalService(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') return ctx.get(key);
  return ctx[key];
}

export function readVolatile(field, fallback) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
    const val = field.get();
    return val === undefined || val === null ? fallback : val;
  }
  return field === undefined || field === null ? fallback : field;
}

/** Convert DSH plain-object AgentCancelCause or arbitrary abort reasons into a proper AbortError. */
export function toAbortError(reason, fallbackMessage = 'Verified Ralph cancelled') {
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
      message = 'Verified Ralph cancelled by user';
    } else if (reason.kind === 'parent') {
      message = 'Verified Ralph cancelled by parent agent';
    } else if (reason.kind === 'hook') {
      const detail = typeof reason.reason === 'string' && reason.reason.trim() ? `: ${reason.reason.trim()}` : '';
      message = `Verified Ralph cancelled by hook${detail}`;
    } else if (reason.kind === 'disposed') {
      message = 'Verified Ralph cancelled (session disposed)';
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

/** Throw a normalized AbortError if signal is aborted (safe against DSH `{ kind: 'user' }` reasons). */
export function throwIfAborted(signal, fallbackMessage) {
  if (signal?.aborted) {
    throw toAbortError(signal.reason, fallbackMessage);
  }
}

/** Extract model per-request output token cap from DSH `LlmResolvedModelInfo` or adapter metadata. */
export function extractModelMaxTokens(modelInfo) {
  if (!modelInfo || typeof modelInfo !== 'object') return null;
  for (const field of ['maxOutputTokens', 'maxTokens', 'defaultMaxTokens']) {
    const val = modelInfo[field];
    if (Number.isSafeInteger(val) && val >= 512) return val;
  }
  return null;
}

/** Compute dynamic output token limit scaling with reasoningEffort and clamping to real model caps. */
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

/** Compute bumped output token budget for one bounded max-tokens recovery retry. */
export function computeRetryOutputBudget(usedMaxTokens, modelMaxTokens) {
  const base = Number.isSafeInteger(usedMaxTokens) && usedMaxTokens >= 512 ? usedMaxTokens : 8192;
  const cap = Number.isSafeInteger(modelMaxTokens) && modelMaxTokens >= 512 ? modelMaxTokens : 131_072;
  return Math.min(cap, Math.max(base * 2, base + 8192));
}

/** Resolve the parent's active provider/model/reasoningEffort matching DSH 0.3.0-rc.1 precedence. */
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
    return b.rank - a.rank; // Prefer higher effort on equal-distance ties.
  });
  return pool[0].id;
}

async function fetchModelInfo(llm, provider, model, signal) {
  if (!llm || !provider || !model) return null;
  if (typeof llm.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(provider, model, signal);
      if (info && typeof info === 'object') return info;
    } catch (error) {
      throwIfAborted(signal);
      // Fall through to secondary lookup methods.
      void error;
    }
  }
  if (typeof llm.resolveModel === 'function') {
    try {
      const info = await llm.resolveModel(provider, model, signal);
      if (info && typeof info === 'object') return info;
    } catch (error) {
      throwIfAborted(signal);
      void error;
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
    } catch (error) {
      throwIfAborted(signal);
      return captured;
    }
  }
  return null;
}

/** Resolve full agent options + model metadata for one fresh Ralph subagent. */
export async function prepareAgentOptionsDetailed(ctx, parent, kind, policy, signal, extra = {}) {
  const providerOverride = String((kind === 'worker' ? policy.workerProvider : policy.reviewerProvider) ?? '').trim();
  const modelOverride = String((kind === 'worker' ? policy.workerModel : policy.reviewerModel) ?? '').trim();
  const rawEffort = String((kind === 'worker' ? policy.workerReasoningEffort : policy.reviewerReasoningEffort) ?? '').trim();
  const requestedEffort = rawEffort || 'auto';
  const configuredTokens = kind === 'worker' ? policy.workerOutputTokens : policy.reviewerOutputTokens;

  if (Boolean(providerOverride) !== Boolean(modelOverride)) {
    throw new Error(`Provide both ${kind}Provider and ${kind}Model to override the default route`);
  }

  const llm = optionalService(ctx, 'llm');
  const parentRoute = resolveParentRoute(ctx, parent);
  const provider = providerOverride || parentRoute?.provider || '';
  const model = modelOverride || parentRoute?.model || '';
  const routeChanged = Boolean(providerOverride && modelOverride)
    && (providerOverride !== parentRoute?.provider || modelOverride !== parentRoute?.model);

  const modelInfo = await fetchModelInfo(llm, provider, model, signal);
  const modelMaxTokens = extractModelMaxTokens(modelInfo);

  let emittedEffort;
  let sizingEffort;

  if (requestedEffort.toLowerCase() === 'auto') {
    // Do NOT emit reasoningEffort on 'auto' so DSH's resolveChildAgentOptions
    // naturally preserves parent's active effort (same route) or selects the
    // overridden model's default effort (route changed).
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
      // Model does not support reasoning effort — strip override to avoid UNSUPPORTED_REASONING_EFFORT.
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

  const agentOptions = {
    maxTokens,
    ...(providerOverride && modelOverride ? { provider: providerOverride, model: modelOverride } : {}),
    ...(emittedEffort ? { reasoningEffort: emittedEffort } : {}),
  };

  return { agentOptions, provider, model, modelInfo, modelMaxTokens, routeChanged };
}

/** Resolve provider, model, reasoningEffort and dynamic maxTokens for one fresh Ralph subagent. */
export async function prepareAgentOptions(ctx, parent, kind, policy, signal, extra = {}) {
  const { agentOptions } = await prepareAgentOptionsDetailed(ctx, parent, kind, policy, signal, extra);
  return agentOptions;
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

/**
 * Detect external CLI orchestrator routes (e.g. Agent Hub ACP / Claude Code / Codex / cli-exec)
 * that execute outside DSH's in-process tool mask and do not invoke `structured_output`.
 */
export async function detectExternalCliRoute(ctx, provider, model, modelInfo, signal) {
  if (!provider) return false;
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
  } catch (error) {
    throwIfAborted(signal);
    void error;
    return false;
  }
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

/** Extract bounded UTF-8 stdout/stderr tail from a DSH `ShellRunResult` (`CollectedOutput`, string, or Buffer). */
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

  // When BOTH stdout and stderr are present and exceed the total limit, reserve fair tail
  // slices for each stream so verbose stderr never erases stdout test failures (and vice versa).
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
    const balanced = [
      tailSliceUtf8(outText, outBudget),
      tailSliceUtf8(errText, errBudget),
      ...(spillFooter ? [spillFooter] : []),
    ].join('\n').trim();
    return balanced;
  }

  return tailSliceUtf8(combined, limit);
}

/** Extract concatenated text from DSH `ContentBlock[]` or a plain string. */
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

/** String-literal-aware balanced JSON object scanner (safe against braces inside quoted strings). */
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
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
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
  if (kind === 'worker') {
    return typeof value.status === 'string' && ['complete', 'continue', 'blocked'].includes(value.status);
  }
  if (kind === 'reviewer') {
    return typeof value.digest === 'string' && typeof value.verdict === 'string' && Array.isArray(value.findings);
  }
  return false;
}

/**
 * Fallback structured report extraction when a native model emitted valid schema JSON
 * in assistant text instead of calling `structured_output`.
 */
export function extractStructuredFallback(output, kind, diagnostic) {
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

/** Render a concise human-readable Markdown summary plus a fence-safe embedded JSON payload. */
export function formatRalphMarkdown(result) {
  if (!result || typeof result !== 'object') {
    return String(result ?? '');
  }
  const rounds = Array.isArray(result.rounds) ? result.rounds : [];
  const lines = [`### Verified Ralph — \`${result.status ?? 'unknown'}\``];

  if (result.detail) {
    lines.push(`**Detail:** ${result.detail}`);
  }

  const metrics = [
    `Rounds: ${rounds.length}`,
    `Tokens: ${result.meteredDelegatedTokens ?? 0} / ${result.maxDelegatedTokens ?? '?'}`,
  ];
  if (result.whitespaceOnly) metrics.push('Checks: whitespace-only (no test suite)');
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
    lines.push(`- **Round ${round.number}:** ${checkSummary} · verdict \`${verdict}\`${round.recoveredFromMaxTokens ? ' (recovered from max-tokens)' : ''}${summarySnippet}`);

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

  // Losslessly escape triple backticks inside JSON so Markdown code fencing can never break.
  const safeJson = JSON.stringify(result).replace(/```/g, '\\u0060\\u0060\\u0060');
  lines.push('', '```json', safeJson, '```');
  return lines.join('\n');
}

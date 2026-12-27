import { matchSupportedEffort, resolveDynamicMaxTokens } from '../catalog/model-catalog.js';
import { normalizeMcpServerList } from '../domain/schemas.js';
import { redactSecrets } from '../domain/redaction.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import { extractParentModelSelection } from '../service/parent-resolver.js';
import { snapshotArtifactWorkspace, snapshotGitWorkspace } from '../workspace/snapshot.js';
import { readChildSessionMetrics } from './cost-tracker.js';
import { toLocalMcpScopePolicy, withActivationToolPolicy } from './tool-scope.js';

export function presetForToolProfile(toolProfile) {
  switch (toolProfile) {
    case 'read-only':
      return 'factory-readonly';
    case 'workspace-write':
    case 'artifact-write':
      return 'factory-builder';
    case 'integrator':
      return 'factory-integrator';
    case 'research':
      return 'factory-research';
    default:
      return 'factory-builder';
  }
}

function matchesRequiredKeys(obj, outputSchema) {
  if (!outputSchema || typeof outputSchema !== 'object' || !Array.isArray(outputSchema.required) || outputSchema.required.length === 0) {
    return true;
  }
  return outputSchema.required.every(k => Object.prototype.hasOwnProperty.call(obj, k));
}

function scanLastBalancedJsonObject(raw) {
  // String-aware forward scan recording all balanced top-level `{ ... }` spans, returning candidates from last to first.
  const spans = [];
  let inString = false;
  let escape = false;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          spans.push([start, i + 1]);
          start = -1;
        }
      }
    }
  }
  return spans;
}

/** Extract a fenced ```factory-result ... ``` or raw JSON object from external CLI/ACP text output. */
export function parseFencedJsonResult(text, outputSchema = null) {
  const raw = String(text ?? '');
  const fencedRe = /```(?:factory-result|json)?\s*\n([\s\S]*?)```/gi;
  const matches = [...raw.matchAll(fencedRe)];
  let fallbackParsed = null;

  for (let i = matches.length - 1; i >= 0; i--) {
    const candidate = matches[i][1].trim();
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (matchesRequiredKeys(parsed, outputSchema)) return parsed;
        if (!fallbackParsed) fallbackParsed = parsed;
      }
    } catch {
      // try earlier block
    }
  }

  // Fallback: string-aware scan for balanced JSON objects from the end of the text
  const spans = scanLastBalancedJsonObject(raw);
  for (let i = spans.length - 1; i >= 0; i--) {
    const [s, e] = spans[i];
    try {
      const parsed = JSON.parse(raw.slice(s, e));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (matchesRequiredKeys(parsed, outputSchema)) return parsed;
        if (!fallbackParsed) fallbackParsed = parsed;
      }
    } catch {
      // continue scanning earlier objects
    }
  }

  return fallbackParsed;
}

const QUOTA_EXHAUSTED_PATTERNS = Object.freeze([
  /third[-\s]?party\s+quota\s+reached/i,
  /\bquota\s+(?:reached|exceeded|exhausted|depleted|limit\s+reached)\b/i,
  /\binsufficient[_\s-]?quota\b/i,
  /\bcredit\s+balance\b(?:\s+(?:is\s+too\s+low|exhausted|depleted|insufficient|zero))?/i,
  /\bout\s+of\s+credits\b/i,
  /\bbilling\s+hard\s+limit\b/i,
  /\busage\s+limit(?:\s+(?:reached|exceeded))?\b/i,
  /\bswitch\s+to\s+[^\n.]{1,80}\s+models?\b/i,
]);

const RATE_LIMIT_PATTERNS = Object.freeze([
  /\brate[\s_-]?limit(?:\s+(?:exceeded|reached|error|hit))?\b/i,
  /\btoo\s+many\s+requests\b/i,
  /(?:^|[\s([:])(?:http\s*|status\s*|error\s*|code\s*)429(?:\b|$)/i,
  /\boverloaded(?:_error)?\b/i,
  /\bcapacity\s+exhausted\b/i,
  /\bmodel\s+is\s+currently\s+overloaded\b/i,
]);

const RESET_IN_PATTERNS = Object.freeze([
  /(?:resets?\s+in|try\s+again\s+in|retry\s+after)\s+((?:[0-9]+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|d|h|m|s)\s*)+)/i,
  /(?:resets?\s+(?:at|on))\s+([^\n.;,]{3,40})/i,
]);

/**
 * Detect vendor quota-exhausted or rate-limit banners emitted in plain text
 * (including 0-token "completed" responses like Antigravity's
 * `"⚠ Third-party quota reached. Resets in 61h32m43s. Switch to Gemini models."`).
 */
export function detectQuotaOrRateLimitBanner(rawText = '', { strict = false, maxLength = 2400 } = {}) {
  const text = String(rawText ?? '').trim();
  if (!text) return { matched: false, kind: null, resetIn: null, snippet: '' };
  // Never misclassify long legitimate prose reports/research mentioning "rate limit" or "429"
  if (strict && text.length > maxLength) {
    return { matched: false, kind: null, resetIn: null, snippet: '' };
  }

  let kind = null;
  let matchedRe = null;

  for (const re of QUOTA_EXHAUSTED_PATTERNS) {
    if (re.test(text)) {
      kind = 'quota-exhausted';
      matchedRe = re;
      break;
    }
  }
  if (!kind) {
    for (const re of RATE_LIMIT_PATTERNS) {
      if (re.test(text)) {
        kind = 'rate-limit';
        matchedRe = re;
        break;
      }
    }
  }
  if (!kind) {
    return { matched: false, kind: null, resetIn: null, snippet: '' };
  }

  let resetIn = null;
  for (const re of RESET_IN_PATTERNS) {
    const m = re.exec(text);
    if (m?.[1]) {
      resetIn = m[1].trim().slice(0, 64);
      break;
    }
  }

  // Extract the tightest relevant lines around the banner for a clean diagnostic snippet
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const matchingLines = lines.filter(l =>
    (matchedRe && matchedRe.test(l))
    || /reset|retry|switch\s+to|quota|rate|429|limit|credit|overload/i.test(l),
  );
  const snippet = (matchingLines.length > 0 ? matchingLines.join(' ') : text)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);

  return {
    matched: true,
    kind,
    resetIn: resetIn ? redactSecrets(resetIn) : null,
    snippet: redactSecrets(snippet),
  };
}

function extractDiagnosticMessage(result) {
  if (!result || typeof result !== 'object') return '';
  if (typeof result.diagnostic === 'string' && result.diagnostic.trim()) return result.diagnostic.trim();
  if (typeof result.diagnostic?.message === 'string' && result.diagnostic.message.trim()) return result.diagnostic.message.trim();
  if (typeof result.error === 'string' && result.error.trim()) return result.error.trim();
  if (typeof result.error?.message === 'string' && result.error.message.trim()) return result.error.message.trim();
  return '';
}

async function extractChildTurnError(ctx, childId) {
  if (!childId) return '';
  const sessionQuery = typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : ctx?.sessionQuery;
  if (!sessionQuery || typeof sessionQuery.observeSession !== 'function') return '';
  let obs;
  try {
    obs = await sessionQuery.observeSession(childId, { signal: AbortSignal.timeout(2000) });
    const events = Array.isArray(obs?.events) ? obs.events : [];
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (!ev || typeof ev !== 'object') continue;
      if (ev.type === 'turn/end' || ev.type === 'agent/error' || ev.type === 'error') {
        const err = ev.data?.reason?.error ?? ev.data?.error ?? ev.error ?? null;
        if (err) {
          const code = typeof err.code === 'string' && err.code.trim() ? `[${err.code.trim()}] ` : '';
          const msg = typeof err === 'string' ? err : (err.message ?? '');
          if (msg) return redactSecrets(`${code}${msg}`).slice(0, 480);
        }
        if (typeof ev.data?.reason?.message === 'string' && ev.data.reason.message.trim()) {
          return redactSecrets(ev.data.reason.message.trim()).slice(0, 480);
        }
      }
    }
  } catch {
    // Best-effort diagnostic enrichment
  } finally {
    try { obs?.[Symbol.dispose]?.(); } catch {}
  }
  return '';
}

export function classifyStopFailure(stopReason, errorMessage = '') {
  const sr = String(stopReason ?? '').trim().toLowerCase();
  const combined = `${stopReason ?? ''} ${errorMessage ?? ''}`;
  const msg = combined.toLowerCase();
  if (sr === 'aborted' || sr === 'cancelled' || msg.includes('aborted') || msg.includes('cancelled')) return 'aborted';
  if (sr === 'timeout' || msg.includes('timeout') || msg.includes('deadline')) return 'timeout';
  if (
    /context[_\s-]*(?:length|window)[_\s-]*(?:exceeded|limit|overflow)/i.test(combined)
    || /maximum\s+context\s+length|prompt\s+is\s+too\s+long|input\s+(?:is\s+too\s+long|exceeds\s+the\s+maximum)|token\s+limit\s+exceeded/i.test(combined)
  ) {
    return 'context-overflow';
  }
  if (
    sr === 'max-tokens'
    || sr === 'max_tokens'
    || sr === 'length'
    || /finish_reason\s*[:=]\s*["']?length|max[_\s-]?tokens?\s*(?:reached|exceeded|limit)|output\s+truncated/i.test(combined)
  ) {
    return 'max-tokens';
  }
  const banner = detectQuotaOrRateLimitBanner(combined);
  if (banner.matched) return banner.kind;
  if (
    /\b(?:401|403|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication\s+failed|not\s+logged\s+in|token\s+expired|login\s+required|invalid_grant)\b/i.test(combined)
  ) {
    return 'auth-error';
  }
  if (
    /\b(?:econnrefused|econnreset|etimedout|enotfound|epipe|socket\s+hang\s+up|fetch\s+failed|process\s+exited|spawn\s+\S+\s+enoent|enoent|connection\s+closed)\b/i.test(combined)
  ) {
    return 'transport-dead';
  }
  if (
    /\b(?:500|502|503|504|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|provider[_\s-]?error)\b/i.test(combined)
    || msg.includes('provider')
  ) {
    return 'provider-error';
  }
  return 'error';
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'tool-call' || block.type === 'tool_use') {
      const name = block.name || 'tool';
      const args = typeof block.arguments === 'string'
        ? block.arguments
        : (block.input ? JSON.stringify(block.input) : '');
      parts.push(`[tool-call ${name}: ${String(args).slice(0, 260)}]`);
    } else if (block.type === 'tool-result' || block.type === 'tool_result') {
      const body = extractTextBlocks(block.content ?? block.text ?? '');
      if (body) parts.push(`[tool-result: ${body.slice(0, 260)}]`);
    }
  }
  return parts.join('\n').trim();
}

/**
 * Non-destructively capture a bounded tail of assistant output, tool activity,
 * and on-disk workspace files from an interrupted/quota-exhausted child attempt
 * so a hot-swapped peer model can seamlessly continue without redoing work.
 */
export async function capturePartialOutput(ctx, { childId, cwd, workspaceKind = 'artifact', rawText = '', signal } = {}) {
  const collected = [];
  const sessionQuery = typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : ctx?.sessionQuery;
  if (childId && sessionQuery && typeof sessionQuery.observeSession === 'function') {
    let obs;
    try {
      obs = await sessionQuery.observeSession(childId, signal ? { signal } : undefined);
      const events = Array.isArray(obs?.events) ? obs.events : [];
      const callIdToName = new Map();
      const recordToolCallsFromContent = (content) => {
        if (!Array.isArray(content)) return;
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if ((block.type === 'tool-call' || block.type === 'tool_use') && block.id && block.name) {
            callIdToName.set(String(block.id), String(block.name));
          }
        }
      };

      for (const ev of events) {
        if (!ev || typeof ev !== 'object') continue;
        const type = String(ev.type ?? '').toLowerCase();
        const data = ev.data ?? ev;
        const role = String(data?.role ?? data?.message?.role ?? '').toLowerCase();
        if (
          type.includes('assistant')
          || type.includes('model')
          || role === 'assistant'
        ) {
          const rawContent = data?.content ?? data?.message?.content ?? data?.text ?? '';
          recordToolCallsFromContent(rawContent);
          const text = extractTextBlocks(rawContent);
          if (text) collected.push(text);
        } else if (type.includes('tool') || role === 'tool') {
          const callId = data?.callId ?? data?.id ?? data?.toolCallId ?? data?.message?.toolCallId ?? data?.message?.source?.callId ?? null;
          const explicitName = data?.name ?? data?.toolName ?? data?.message?.name ?? '';
          if (callId && explicitName) {
            callIdToName.set(String(callId), String(explicitName));
          }
          const toolName = explicitName || (callId ? callIdToName.get(String(callId)) ?? '' : '');
          const body = extractTextBlocks(
            data?.message?.content ?? data?.content ?? data?.result ?? data?.output ?? data?.arguments ?? '',
          );
          if (toolName || body) {
            collected.push(`[${type || 'tool'}${toolName ? ` ${toolName}` : ''}] ${body.slice(0, 320)}`);
          }
        }
      }
    } catch {
      // Best-effort observation; always fall back cleanly to rawText + disk snapshot
    } finally {
      try {
        obs?.[Symbol.dispose]?.();
      } catch {
        // ignore disposal errors
      }
    }
  }

  let partialText = collected.join('\n').trim();
  if (!partialText && typeof rawText === 'string' && rawText.trim()) {
    partialText = rawText.trim();
  }
  if (partialText.length > 6000) {
    partialText = `…[truncated]\n${partialText.slice(-5900)}`;
  }

  let writtenFiles = [];
  let snapshotExcerpt = '';
  if (cwd) {
    try {
      const snap = workspaceKind === 'git'
        ? await snapshotGitWorkspace(cwd, signal, { reviewExcerptBytes: 8192 })
        : await snapshotArtifactWorkspace(cwd, signal, { reviewExcerptBytes: 8192 });
      writtenFiles = Array.isArray(snap?.fileManifest)
        ? snap.fileManifest.map(f => f?.path).filter(Boolean)
        : [];
      snapshotExcerpt = typeof snap?.reviewText === 'string'
        ? snap.reviewText.trim().slice(0, 4000)
        : '';
    } catch {
      // Never fail capture on snapshot error
    }
  }

  return {
    partialText: redactSecrets(partialText),
    writtenFiles,
    snapshotExcerpt: redactSecrets(snapshotExcerpt),
    capturedAt: Date.now(),
  };
}

function extractTextFromActivationResult(result) {
  if (!result) return '';
  if (typeof result.output === 'string') return result.output;
  if (Array.isArray(result.output)) {
    return result.output
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n');
  }
  if (typeof result.text === 'string') return result.text;
  return '';
}

/**
 * Unified Fresh-Context Agent Dispatcher.
 * Seamlessly runs:
 *  - Native DSH tool-calling providers (`llm-pi-ai`, `llm-deepseek`, `agent-hub:openai-compat`) via `spawn` + `outputSchema`
 *  - External agentic CLI/ACP providers registered in `ctx.llm` (`agent-hub:codex`, `claude-code`, `acp`, `cli-exec`) via `spawn` passthrough (`factory-external`) + fenced JSON contract
 *  - External subagent-only providers via `ctx.subagents.startActivation({ provider: <name> })`
 *  - Custom test/benchmark hooks (`deps.customInvoke`)
 */
export class NodeExecutor {
  constructor(ctx, { catalogService, customInvoke = null } = {}) {
    this.ctx = ctx;
    this.catalogService = catalogService;
    this.customInvoke = customInvoke;
  }

  async resolveAgentOptions(route, parent, signal) {
    const llm = typeof this.ctx?.get === 'function' ? this.ctx.get('llm') : this.ctx?.llm;
    const parentSelection = extractParentModelSelection(parent);
    const provider = route?.provider || parentSelection?.provider || '';
    const model = route?.model || parentSelection?.model || '';
    const requestedEffort = route?.reasoningEffort && route.reasoningEffort !== 'auto'
      ? route.reasoningEffort
      : (route?.reasoningEffort ? undefined : parentSelection?.reasoningEffort);
    let resolvedEffort = requestedEffort;
    let modelInfo = null;

    if (llm && provider && model) {
      if (typeof llm.prepareCall === 'function') {
        try {
          const prepared = await llm.prepareCall(
            { provider, model, ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}) },
            signal,
            (controls, info) => {
              modelInfo = info ?? null;
              const efforts = info?.reasoning?.efforts ?? [];
              if (efforts.length === 0) {
                const { reasoningEffort: _drop, ...rest } = controls ?? {};
                return rest;
              }
              const picked = matchSupportedEffort(route?.reasoningEffort ?? 'auto', efforts, info?.reasoning?.defaultEffort);
              return { ...controls, ...(picked ? { reasoningEffort: picked } : {}) };
            },
          );
          resolvedEffort = prepared?.config?.reasoningEffort;
        } catch {
          // Best-effort metadata preparation; try direct model info lookup as fallback
          if (!modelInfo && typeof llm.resolveModelInfo === 'function') {
            modelInfo = await llm.resolveModelInfo(provider, model).catch(() => null);
          }
        }
      } else if (typeof llm.resolveModelInfo === 'function') {
        modelInfo = await llm.resolveModelInfo(provider, model).catch(() => null);
        if (modelInfo && !(modelInfo.reasoning?.efforts?.length)) resolvedEffort = undefined;
      }
    }

    const effectiveModelInfo = modelInfo
      ? { id: model, ...modelInfo }
      : (model ? { id: model } : null);
    const maxTokens = resolveDynamicMaxTokens(resolvedEffort, route?.maxTokens, effectiveModelInfo);
    return {
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
      maxTokens,
    };
  }

  /**
   * Invoke one fresh isolated agent attempt.
   * Returns `{ ok, childId, structured, rawText, stopReason, failureKind, error, usage, costUsd, costComplete, durationMs, resolvedRoute }`.
   */
  async invoke({
    parent,
    resolveParent = null,
    cwd,
    label,
    role,
    toolProfile,
    route,
    prompt,
    outputSchema,
    timeoutMs = 600_000,
    onChildStarted = null,
    mcpServers = [],
    toolPolicy = null,
    signal,
  }) {
    const startedAt = Date.now();
    const localAbort = new AbortController();
    const timer = setTimeout(() => localAbort.abort(new Error(`Node "${label}" exceeded timeout (${timeoutMs}ms)`)), timeoutMs);
    timer.unref?.();
    const combinedSignal = signal ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal;

    const notifyChildStarted = (childId) => {
      if (!childId || typeof onChildStarted !== 'function') return;
      try {
        const ret = onChildStarted(childId, label);
        if (ret && typeof ret.catch === 'function') ret.catch(() => {});
      } catch {
        // Best-effort hook; never disrupt agent execution
      }
    };

    let activeChildId = null;

    try {
      // Pluggable hook for fast deterministic unit tests
      if (typeof this.customInvoke === 'function') {
        const liveParent = resolveParent ? await resolveParent() : parent;
        const res = await this.customInvoke({
          parent: liveParent, cwd, label, role, toolProfile, route, prompt, outputSchema, signal: combinedSignal,
        });
        const childId = res.childId ?? `mock-${Date.now()}`;
        activeChildId = childId;
        notifyChildStarted(childId);
        const rawText = res.rawText ?? '';
        const usage = res.usage ?? null;
        const zeroTokenShort = usage?.totalTokens === 0 && String(rawText).trim().length < 600;
        if (res.ok !== false && ((outputSchema && !res.structured) || zeroTokenShort)) {
          const banner = detectQuotaOrRateLimitBanner(rawText, { strict: !zeroTokenShort });
          if (banner.matched) {
            return {
              ok: false,
              childId,
              structured: null,
              rawText,
              stopReason: banner.kind,
              failureKind: banner.kind,
              error: banner.snippet,
              resetIn: banner.resetIn,
              usage,
              costUsd: res.costUsd ?? null,
              costComplete: res.costComplete ?? (res.costUsd !== null && res.costUsd !== undefined),
              durationMs: Date.now() - startedAt,
              resolvedRoute: res.resolvedRoute ?? route,
            };
          }
        }
        const failBanner = res.ok === false
          ? detectQuotaOrRateLimitBanner(`${res.error ?? ''} ${rawText}`)
          : { matched: false, kind: null, resetIn: null, snippet: '' };
        const failureKind = res.failureKind ?? (res.ok === false ? (failBanner.matched ? failBanner.kind : classifyStopFailure(res.stopReason, res.error)) : null);
        return {
          ok: res.ok !== false,
          childId,
          structured: res.structured ?? null,
          rawText,
          stopReason: res.stopReason ?? (res.ok === false ? (failureKind || 'error') : 'completed'),
          failureKind,
          error: res.error !== undefined && res.error !== null ? redactSecrets(res.error) : (failBanner.matched ? failBanner.snippet : null),
          resetIn: res.resetIn ?? failBanner.resetIn ?? null,
          usage,
          costUsd: res.costUsd ?? null,
          costComplete: res.costComplete ?? (res.costUsd !== null && res.costUsd !== undefined),
          durationMs: Date.now() - startedAt,
          resolvedRoute: res.resolvedRoute ?? route,
        };
      }

      const subagents = typeof this.ctx?.get === 'function' ? this.ctx.get('subagents') : this.ctx?.subagents;
      if (!subagents) throw new Error('Agent Factory requires ctx.subagents service');

      const liveParent = resolveParent ? await resolveParent() : parent;
      if (!liveParent || typeof liveParent !== 'object' || !liveParent.id) {
        throw new Error('No active parent session available to run subagent');
      }

      const transport = route?.transport || 'native-spawn';
      const basePolicy = toolPolicy && typeof toolPolicy === 'object' && !Array.isArray(toolPolicy) ? { ...toolPolicy } : {};
      const configuredServers = basePolicy.servers instanceof Set
        ? [...basePolicy.servers]
        : (Array.isArray(basePolicy.servers) ? basePolicy.servers : mcpServers);
      const isReadOnlyProfile = toolProfile === 'read-only';
      const activationPolicy = {
        ...basePolicy,
        ...(toolProfile ? { toolProfile } : {}),
        ...(isReadOnlyProfile
          ? { mode: 'read-only', blockMcp: true, servers: [] }
          : { servers: normalizeMcpServerList(configuredServers) }),
      };
      const externalBlocked = activationPolicy.blockExternal === true;
      const blockedExternalResult = () => ({
        ok: false,
        childId: null,
        structured: null,
        rawText: '',
        stopReason: 'policy-denied',
        failureKind: 'policy-denied',
        error: 'External agent transports are disabled by the run intake permissions (draftsOnly).',
        resetIn: null,
        usage: null,
        costUsd: null,
        costComplete: false,
        durationMs: Date.now() - startedAt,
        resolvedRoute: route,
      });
      if (externalBlocked && (transport === 'external-cli' || transport === 'external-subagent')) {
        return blockedExternalResult();
      }

      const localMcpScope = getOptionalService(this.ctx, 'localMcpScope');
      const mcpPolicy = toLocalMcpScopePolicy(activationPolicy, { toolProfile });
      const runWithMcpScope = async (activateFn, settleOpts) => {
        const boundPolicyKeys = [];
        const bindAgentKey = (key) => {
          if (!key || !localMcpScope || typeof localMcpScope.setAgentPolicy !== 'function') return;
          const strKey = String(key);
          if (boundPolicyKeys.includes(strKey)) return;
          try {
            localMcpScope.setAgentPolicy(strKey, mcpPolicy);
            boundPolicyKeys.push(strKey);
          } catch {}
        };
        try {
          const invokeActivation = () => withActivationToolPolicy(activationPolicy, activateFn);
          const activation = localMcpScope && typeof localMcpScope.runWithPolicy === 'function'
            ? await localMcpScope.runWithPolicy(mcpPolicy, invokeActivation)
            : await invokeActivation();
          activeChildId = activation?.childId ?? null;
          bindAgentKey(activation?.childId);
          bindAgentKey(activation?.sessionId);
          bindAgentKey(activation?.agent?.id);
          notifyChildStarted(activeChildId);
          return await this.settleActivation(activation, settleOpts);
        } finally {
          if (localMcpScope && typeof localMcpScope.clearAgentPolicy === 'function') {
            for (const key of boundPolicyKeys) {
              try { localMcpScope.clearAgentPolicy(key); } catch {}
            }
          }
        }
      };

      // Path C: Agent Hub subagent-only provider (no ctx.llm adapter)
      if (transport === 'external-subagent') {
        const extPrompt = appendExternalJsonContract(prompt, outputSchema);
        return await runWithMcpScope(
          () => subagents.startActivation({
            provider: route.provider,
            label,
            parent: liveParent,
            cwd,
            signal: combinedSignal,
            prompt: [{ type: 'text', text: extPrompt }],
            delivery: 'caller',
          }),
          {
            expectStructuredTool: false,
            outputSchema,
            startedAt,
            route,
            combinedSignal,
            parentSignal: signal,
            localAbort,
          },
        );
      }

      const spawnProvider = subagents.getProvider('spawn');
      if (!spawnProvider || spawnProvider.inheritsParentContext) {
        throw new Error('Agent Factory requires native fresh DSH spawn provider');
      }

      const agentOptions = await this.resolveAgentOptions(route, liveParent, combinedSignal);
      const isExternalCli = transport === 'external-cli';
      const agentPreset = isExternalCli ? 'factory-external' : presetForToolProfile(toolProfile);
      const finalPrompt = isExternalCli ? appendExternalJsonContract(prompt, outputSchema) : prompt;

      const activate = () => subagents.startActivation({
        provider: 'spawn',
        label,
        parent: liveParent,
        cwd,
        signal: combinedSignal,
        prompt: [{ type: 'text', text: finalPrompt }],
        agentPreset,
        agentOptions,
        ...(isExternalCli || !outputSchema ? {} : { outputSchema }),
        maxDepth: typeof subagents.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth() : undefined,
        delivery: 'caller',
      });
      // MCP grants come ONLY from the explicit user-configured allowlist (plus per-run
      // intake guards). Prompt text, upstream handoffs, and workspace content are untrusted
      // data and must never widen tool permissions by mentioning a connector or server name.
      return await runWithMcpScope(activate, {
        expectStructuredTool: !isExternalCli && Boolean(outputSchema),
        outputSchema,
        startedAt,
        route: { ...route, ...agentOptions },
        combinedSignal,
        parentSignal: signal,
        localAbort,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const errMsg = redactSecrets(error?.message ?? String(error));
      const errBanner = detectQuotaOrRateLimitBanner(errMsg);
      const failureKind = localAbort.signal.aborted
        ? 'timeout'
        : (errBanner.matched ? errBanner.kind : classifyStopFailure('error', errMsg));
      // Preserve actual spent tokens/cost from an already-spawned child session on timeout/error
      const recoveredMetrics = activeChildId
        ? await readChildSessionMetrics(this.ctx, activeChildId, AbortSignal.timeout(2000), route).catch(() => ({
            usage: null, costUsd: null, costComplete: false,
          }))
        : { usage: null, costUsd: null, costComplete: false };
      return {
        ok: false,
        childId: activeChildId,
        structured: null,
        rawText: '',
        stopReason: failureKind,
        failureKind,
        error: errMsg,
        resetIn: errBanner.resetIn ?? null,
        ...recoveredMetrics,
        durationMs: Date.now() - startedAt,
        resolvedRoute: route,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async settleActivation(activation, { expectStructuredTool, outputSchema, startedAt, route, combinedSignal, parentSignal, localAbort }) {
    let disposal;
    const dispose = () => (disposal ??= Promise.resolve().then(() => activation.dispose?.()).catch(() => undefined));
    const onAbort = () => { void dispose(); };
    combinedSignal.addEventListener('abort', onAbort, { once: true });
    try {
      if (combinedSignal.aborted) onAbort();
      const result = await activation.result;
      const childId = activation.childId ?? null;
      const metrics = await readChildSessionMetrics(this.ctx, childId, parentSignal, route).catch(() => ({
        usage: null, costUsd: null, costComplete: false,
      }));

      if (parentSignal?.aborted) {
        parentSignal.throwIfAborted();
      }
      if (localAbort.signal.aborted) {
        return {
          ok: false,
          childId,
          structured: null,
          rawText: extractTextFromActivationResult(result),
          stopReason: 'timeout',
          failureKind: 'timeout',
          error: redactSecrets(localAbort.signal.reason?.message ?? 'Attempt timed out'),
          resetIn: null,
          ...metrics,
          durationMs: Date.now() - startedAt,
          resolvedRoute: route,
        };
      }

      const rawText = extractTextFromActivationResult(result);
      if (result.stopReason !== 'completed') {
        let diagMsg = extractDiagnosticMessage(result);
        // DSH 0.3.0-rc.1 sets `result.diagnostic` as a plain string and omits `reason.error.message`
        // on child session failures; recover the underlying error from child `turn/end` events.
        if (childId && (!diagMsg || /agent stopped with error/i.test(diagMsg) || result.stopReason === 'error')) {
          const turnErr = await extractChildTurnError(this.ctx, childId);
          if (turnErr && (!diagMsg || !diagMsg.includes(turnErr))) {
            diagMsg = diagMsg ? `${diagMsg} — ${turnErr}` : turnErr;
          }
        }
        diagMsg = redactSecrets(diagMsg);
        const banner = detectQuotaOrRateLimitBanner(`${diagMsg}\n${rawText}`, { strict: !diagMsg });
        const failureKind = banner.matched
          ? banner.kind
          : classifyStopFailure(result.stopReason, diagMsg);
        return {
          ok: false,
          childId,
          structured: null,
          rawText,
          stopReason: banner.matched ? banner.kind : result.stopReason,
          failureKind,
          error: diagMsg || (banner.matched ? banner.snippet : `Agent stopped with ${result.stopReason}`),
          resetIn: banner.resetIn ?? null,
          ...metrics,
          durationMs: Date.now() - startedAt,
          resolvedRoute: route,
        };
      }

      const zeroTokenShort = metrics.usage?.totalTokens === 0 && rawText.trim().length < 600;

      if (expectStructuredTool) {
        if (!result.structured || typeof result.structured !== 'object' || zeroTokenShort) {
          const banner = detectQuotaOrRateLimitBanner(rawText, { strict: !zeroTokenShort });
          if (banner.matched) {
            return {
              ok: false,
              childId,
              structured: null,
              rawText,
              stopReason: banner.kind,
              failureKind: banner.kind,
              error: banner.snippet,
              resetIn: banner.resetIn,
              ...metrics,
              durationMs: Date.now() - startedAt,
              resolvedRoute: route,
            };
          }
        }
        if (!result.structured || typeof result.structured !== 'object') {
          return {
            ok: false,
            childId,
            structured: null,
            rawText,
            stopReason: 'invalid-output',
            failureKind: 'invalid-output',
            error: 'Agent completed without submitting required structured output',
            resetIn: null,
            ...metrics,
            durationMs: Date.now() - startedAt,
            resolvedRoute: route,
          };
        }
        return {
          ok: true,
          childId,
          structured: result.structured,
          rawText,
          stopReason: 'completed',
          failureKind: null,
          error: null,
          resetIn: null,
          ...metrics,
          durationMs: Date.now() - startedAt,
          resolvedRoute: route,
        };
      }

      // External CLI/ACP path (or non-schema completion): parse fenced ```factory-result JSON block
      const structured = outputSchema ? parseFencedJsonResult(rawText, outputSchema) : { text: rawText };
      if ((outputSchema && !structured) || zeroTokenShort) {
        const banner = detectQuotaOrRateLimitBanner(rawText, { strict: !zeroTokenShort });
        if (banner.matched) {
          return {
            ok: false,
            childId,
            structured: null,
            rawText,
            stopReason: banner.kind,
            failureKind: banner.kind,
            error: banner.snippet,
            resetIn: banner.resetIn,
            ...metrics,
            durationMs: Date.now() - startedAt,
            resolvedRoute: route,
          };
        }
      }
      if (outputSchema && !structured) {
        return {
          ok: false,
          childId,
          structured: null,
          rawText,
          stopReason: 'invalid-output',
          failureKind: 'invalid-output',
          error: 'External agent finished without a valid ```factory-result JSON block',
          resetIn: null,
          ...metrics,
          durationMs: Date.now() - startedAt,
          resolvedRoute: route,
        };
      }
      return {
        ok: true,
        childId,
        structured,
        rawText,
        stopReason: 'completed',
        failureKind: null,
        error: null,
        resetIn: null,
        ...metrics,
        durationMs: Date.now() - startedAt,
        resolvedRoute: route,
      };
    } finally {
      combinedSignal.removeEventListener('abort', onAbort);
      await dispose();
    }
  }
}

function appendExternalJsonContract(prompt, outputSchema) {
  if (!outputSchema) return prompt;
  return [
    prompt,
    '=== MANDATORY FINAL OUTPUT FORMAT ===',
    'At the very end of your final message, output a single fenced code block labelled `factory-result` containing ONLY valid JSON conforming strictly to this schema:',
    '```json',
    JSON.stringify(outputSchema, null, 2),
    '```',
    'Example ending:',
    '```factory-result',
    '{ ... }',
    '```',
  ].join('\n');
}

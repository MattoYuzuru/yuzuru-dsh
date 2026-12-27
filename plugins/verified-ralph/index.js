import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import S from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { runVerifiedRalph } from './runner.js';
import {
  checkWhitespaceDelta,
  createBaselineContext,
  detectWorkspaceChecks,
  gitRoot,
  hasGitAncestor,
  rollbackToBaseline,
  snapshot,
} from './workspace.js';
import {
  detectExternalCliRoute,
  extractOutputTail,
  extractStructuredFallback,
  formatRalphMarkdown,
  outputBlocksToText,
  prepareAgentOptions,
  prepareAgentOptionsDetailed,
  readVolatile,
  resolveOutputBudget,
  throwIfAborted,
} from './helpers.js';

export {
  detectExternalCliRoute,
  extractOutputTail,
  formatRalphMarkdown,
  prepareAgentOptions,
  prepareAgentOptionsDetailed,
  resolveOutputBudget,
};

export const name = 'verified-ralph';
export const inject = ['tools', 'subagents', 'agentPresets', 'workingDirectory', 'shell', 'sandboxPolicy', 'sessionQuery'];

const int = (min, max, fallback) => S.number().step(1).min(min).max(max).default(fallback);
export const Config = S.object({
  maxRounds: int(1, 12, 4).volatile(),
  maxWallTimeMs: int(1000, 3_600_000, 1_800_000).volatile(),
  maxDelegatedTokens: int(1000, 10_000_000, 500_000).volatile(),
  workerOutputTokens: int(0, 131_072, 0).volatile(),
  reviewerOutputTokens: int(0, 131_072, 0).volatile(),
  checkOutputBytes: int(1024, 131_072, 16_384).volatile(),
  reviewExcerptBytes: int(16_384, 2_097_152, 131_072).volatile(),
  allowAutoWorkspace: S.boolean().default(true).volatile(),
  allowDirtyBaseline: S.boolean().default(true).volatile(),
  allowBinary: S.boolean().default(false).volatile(),
  allowShell: S.boolean().default(true).volatile(),
  requireAcceptanceChecks: S.boolean().default(true).volatile(),
  rollbackOnFailure: S.boolean().default(false).volatile(),
  workerProvider: S.string().default('').volatile(),
  workerModel: S.string().default('').volatile(),
  workerReasoningEffort: S.string().default('auto').volatile(),
  reviewerProvider: S.string().default('').volatile(),
  reviewerModel: S.string().default('').volatile(),
  reviewerReasoningEffort: S.string().default('auto').volatile(),
  workspaces: S.array(S.object({
    root: S.string().required(),
    checks: S.array(S.object({
      name: S.string().required(),
      command: S.string().required(),
      timeoutMs: int(1000, 600_000, 120_000),
    })).required(),
  })).default([]),
});

const ALLOWED_CHECK_KEYS = new Set(['name', 'command', 'timeoutMs']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COMMAND_UNSAFE_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f]/;

export function sanitizeCheckList(checks, options = {}) {
  if (!Array.isArray(checks) || checks.length > 16) {
    throw new Error('Provide up to 16 acceptance checks');
  }
  if (options.allowShell === false && checks.length > 0) {
    throw new Error('Caller-supplied shell checks are disabled by policy (allowShell=false)');
  }
  const sanitized = [];
  const checkNames = new Set();
  for (const check of checks) {
    if (!check || typeof check !== 'object' || Array.isArray(check)) {
      throw new Error('Invalid or duplicate acceptance check');
    }
    const extraKeys = Object.keys(check).filter(k => !ALLOWED_CHECK_KEYS.has(k));
    if (extraKeys.length > 0) {
      throw new Error(`Unsupported check field(s): ${extraKeys.join(', ')}`);
    }
    if (typeof check.name !== 'string' || typeof check.command !== 'string') {
      throw new Error('Invalid or duplicate acceptance check');
    }
    if (CONTROL_CHAR_RE.test(check.name) || COMMAND_UNSAFE_CONTROL_RE.test(check.command)) {
      throw new Error('Acceptance check contains disallowed control characters or NUL bytes');
    }
    const trimmedName = check.name.trim();
    const trimmedCommand = check.command.trim();
    if (!trimmedName || check.name.length > 90 || !trimmedCommand || check.command.length > 2048) {
      throw new Error('Invalid or duplicate acceptance check');
    }
    const normalizedName = trimmedName.toLowerCase();
    if (normalizedName === 'git whitespace') {
      throw new Error('Check name "Git whitespace" is reserved by Verified Ralph');
    }
    if (checkNames.has(normalizedName)) {
      throw new Error('Invalid or duplicate acceptance check');
    }
    if (check.timeoutMs !== undefined
        && (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 1000 || check.timeoutMs > 600_000)) {
      throw new Error(`Invalid timeoutMs for check "${trimmedName}": expected integer between 1000 and 600000`);
    }
    checkNames.add(normalizedName);
    sanitized.push({
      name: trimmedName,
      command: trimmedCommand,
      ...(check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : {}),
    });
  }
  return sanitized;
}

export function validateCheckList(checks, options = {}) {
  sanitizeCheckList(checks, options);
}

function validateWorkspace(workspace) {
  if (!isAbsolute(workspace.root) || !Array.isArray(workspace.checks) || workspace.checks.length < 1) {
    throw new Error('Configure an absolute workspace and at least one acceptance check');
  }
  validateCheckList(workspace.checks);
}

function contains(root, directory) {
  if (!root || !directory) return false;
  const child = relative(root, directory);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

function externalCliDiagnostic(kind, provider, model) {
  return `Verified Ralph ${kind} route "${provider}/${model}" is an external CLI agent that runs outside DSH in-process tool isolation and structured_output. Configure workerProvider/workerModel and reviewerProvider/reviewerModel to a native API route (e.g. deepseek, zai-54, or an openai-compat provider) in Verified Ralph settings.`;
}

function earlyBlockedResult(maxDelegatedTokens, detail) {
  return {
    result: {
      runId: randomUUID(),
      status: 'blocked',
      rounds: [],
      meteredDelegatedTokens: 0,
      maxDelegatedTokens,
      detail,
    },
  };
}

async function delegatedTokens(ctx, sessionId, signal) {
  if (!sessionId) return null;
  const observation = await ctx.sessionQuery.observeSession(sessionId, { signal });
  try {
    const usage = observation.projections?.values.tokenUsage;
    if (!usage) return null;
    const buckets = [usage.uncachedInputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.outputTokens];
    if (buckets.some(value => !Number.isSafeInteger(value) || value < 0)) return null;
    const total = buckets.reduce((sum, value) => sum + value, 0);
    return Number.isSafeInteger(total) && total > 0 ? total : null;
  } finally {
    observation[Symbol.dispose]();
  }
}

export async function activateFresh(ctx, subagents, parent, cwd, kind, prompt, outputSchema, config, signal, extra = {}) {
  const provider = subagents.getProvider('spawn');
  if (provider?.continuable !== true || provider.inheritsParentContext !== false
      || !['agentOptions', 'agentPreset', 'outputSchema', 'depthLimit'].every(flag => provider.capabilities?.[flag] === true)) {
    throw new Error('Verified Ralph requires the native fresh spawn provider');
  }

  const detailed = await prepareAgentOptionsDetailed(ctx, parent, kind, config, signal, extra);
  const { agentOptions, provider: resolvedProvider, model: resolvedModel, modelInfo, modelMaxTokens } = detailed;

  if (await detectExternalCliRoute(ctx, resolvedProvider, resolvedModel, modelInfo, signal)) {
    return {
      id: null,
      result: undefined,
      tokens: 0,
      stopReason: 'blocked',
      diagnostic: externalCliDiagnostic(kind, resolvedProvider, resolvedModel),
      usedMaxTokens: agentOptions.maxTokens,
      modelMaxTokens,
    };
  }

  let activation;
  try {
    activation = await subagents.startActivation({
      provider: 'spawn', label: `Verified Ralph ${kind}`, parent, cwd, outputSchema, signal,
      prompt: [{ type: 'text', text: prompt }], agentPreset: `verified-ralph-${kind}`,
      agentOptions, maxDepth: subagents.resolveMaxDepth(), delivery: 'caller',
    });
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }
  let disposal;
  const dispose = () => disposal ??= activation.dispose();
  const abort = () => { void dispose().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  let result;
  try {
    if (signal.aborted) abort();
    result = await activation.result;
    throwIfAborted(signal);
  } finally {
    signal.removeEventListener('abort', abort);
    await dispose();
  }

  const tokens = await delegatedTokens(ctx, activation.childId, signal).catch((error) => {
    throwIfAborted(signal);
    if (result?.stopReason === 'completed') throw error;
    return null;
  });

  if (result.stopReason === 'completed') {
    return {
      id: activation.childId,
      result: result.structured,
      tokens,
      stopReason: 'completed',
      usedMaxTokens: agentOptions.maxTokens,
      modelMaxTokens,
    };
  }

  // If a native model emitted valid structured JSON in assistant text without calling structured_output,
  // dsh-subagent settles with stopReason: 'error' and structured: undefined. Recover cleanly if valid.
  if (result.stopReason === 'error' && result.structured === undefined) {
    const recovered = extractStructuredFallback(result.output, kind, result.diagnostic);
    if (recovered !== undefined) {
      return {
        id: activation.childId,
        result: recovered,
        tokens,
        stopReason: 'completed',
        recoveredStructuredFallback: true,
        usedMaxTokens: agentOptions.maxTokens,
        modelMaxTokens,
      };
    }
  }

  return {
    id: activation.childId,
    result: result.structured,
    tokens,
    stopReason: result.stopReason,
    diagnostic: result.diagnostic,
    outputText: outputBlocksToText(result.output),
    usedMaxTokens: agentOptions.maxTokens,
    modelMaxTokens,
  };
}

export async function checksAt(ctx, parent, cwd, checks, signal, options = {}) {
  const maxOutputBytes = options.checkOutputBytes ?? 16_384;
  const includePassedOutput = options.includePassedOutput === true;
  const results = [];
  const sandboxPolicy = ctx.sandboxPolicy.resolve({ session: parent.session });

  let commands;
  if (options.baseline) {
    throwIfAborted(signal);
    results.push(await checkWhitespaceDelta(options.baseline, options.currentSnapshot, signal, { checkOutputBytes: maxOutputBytes }));
    commands = checks;
  } else {
    commands = [
      { name: 'Git whitespace', command: 'git diff --check HEAD --', timeoutMs: 15_000 },
      ...checks,
    ];
  }

  for (const check of commands) {
    throwIfAborted(signal);
    const startedAt = Date.now();
    const spec = ctx.shell.resolve({
      command: check.command, workdir: cwd, timeoutMs: check.timeoutMs ?? 120_000,
      onExpiry: 'kill', stdoutMaxBytes: maxOutputBytes, sandboxPolicy, signal,
    });
    const result = await (await ctx.shell.execute(spec)).result();
    throwIfAborted(signal);
    const passed = result.exitCode === 0 && !result.timedOut && !result.aborted && !result.sandbox?.denied;
    const outputTail = (!passed || includePassedOutput) ? extractOutputTail(result, maxOutputBytes) : '';
    results.push({
      name: check.name,
      passed,
      exitCode: result.exitCode,
      timedOut: Boolean(result.timedOut),
      denied: result.sandbox?.denied ?? false,
      durationMs: Date.now() - startedAt,
      ...(outputTail ? { outputTail } : {}),
    });
  }
  return results;
}

export function apply(ctx, config) {
  // Note: do NOT throw at boot on half-paired volatile provider/model overrides so a
  // misconfigured Settings edit cannot self-brick the plugin; validated at run time.
  for (const workspace of config.workspaces ?? []) validateWorkspace(workspace);
  const activeRoots = new Set();

  const tool = defineTool({
    name: 'verified_ralph',
    description: 'On explicit user request, run fresh worker and independent read-only review rounds in a Git worktree with acceptance checks, failure logs, dirty-baseline delta diffing, and max-tokens recovery. No commit or publication.',
    parameters: {
      objective: { type: 'string', required: true, description: 'The exact task requested by the user.' },
      criteria: { type: 'string', required: true, description: 'Observable acceptance criteria supplied by the user or repository.' },
      maxRounds: { type: 'integer', description: 'Optional positive cap within the deployment limit.' },
      maxDelegatedTokens: { type: 'integer', description: 'Optional cumulative token ceiling checked after each child settles.' },
      allowWhitespaceOnly: { type: 'boolean', description: 'Explicitly allow running with only the Git whitespace check when no acceptance checks can be detected.' },
      rollbackOnFailure: { type: 'boolean', description: 'Restore the worktree delta back to baseline if the run does not reach verified-complete (skipped on workspace-changed or HEAD moves).' },
      checks: {
        type: 'array',
        description: 'Optional acceptance check commands (used when no static profile matches, or merged with static checks when allowAutoWorkspace is enabled).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            command: { type: 'string', required: true },
            timeoutMs: { type: 'integer' },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'json', required: true } } },
      render: (_args, { result }) => [{ type: 'text', text: formatRalphMarkdown(result) }],
    },
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent || ctx.subagents.rootOf(parent) !== parent) throw new Error('Verified Ralph must run from the root session');
      const policy = {
        maxRounds: readVolatile(config.maxRounds, 4),
        maxWallTimeMs: readVolatile(config.maxWallTimeMs, 1_800_000),
        maxDelegatedTokens: readVolatile(config.maxDelegatedTokens, 500_000),
        workerOutputTokens: readVolatile(config.workerOutputTokens, 0),
        reviewerOutputTokens: readVolatile(config.reviewerOutputTokens, 0),
        checkOutputBytes: readVolatile(config.checkOutputBytes, 16_384),
        reviewExcerptBytes: readVolatile(config.reviewExcerptBytes, 131_072),
        allowAutoWorkspace: readVolatile(config.allowAutoWorkspace, true),
        allowDirtyBaseline: readVolatile(config.allowDirtyBaseline, true),
        allowBinary: readVolatile(config.allowBinary, false),
        allowShell: readVolatile(config.allowShell, true),
        requireAcceptanceChecks: readVolatile(config.requireAcceptanceChecks, true),
        rollbackOnFailure: readVolatile(config.rollbackOnFailure, false),
        workerProvider: readVolatile(config.workerProvider, ''),
        workerModel: readVolatile(config.workerModel, ''),
        workerReasoningEffort: readVolatile(config.workerReasoningEffort, 'auto'),
        reviewerProvider: readVolatile(config.reviewerProvider, ''),
        reviewerModel: readVolatile(config.reviewerModel, ''),
        reviewerReasoningEffort: readVolatile(config.reviewerReasoningEffort, 'auto'),
      };

      const effectiveMaxTokens = Number.isSafeInteger(args.maxDelegatedTokens) && args.maxDelegatedTokens > 0
        ? Math.min(args.maxDelegatedTokens, policy.maxDelegatedTokens)
        : policy.maxDelegatedTokens;

      const initialDir = await ctx.workingDirectory.ensure(parent, exec.signal);
      const cwd = await gitRoot(initialDir, exec.signal);
      const workspaces = await Promise.all((config.workspaces ?? []).map(async entry => ({
        ...entry, physical: await realpath(entry.root).catch(() => undefined),
      })));
      const matches = workspaces.filter(entry => entry.physical === cwd);

      if (args.checks !== undefined && !Array.isArray(args.checks)) {
        throw new Error('Invalid acceptance checks: expected an array');
      }
      const sandbox = ctx.sandboxPolicy?.resolve?.({ session: parent.session });
      const effectiveAllowShell =
        policy.allowShell !== false &&
        sandbox?.allowShell !== false &&
        sandbox?.mode !== 'read-only';

      let checks;
      if (matches.length === 1) {
        checks = [...matches[0].checks];
        // Honor caller-supplied extra checks ONLY when allowAutoWorkspace is enabled;
        // when allowAutoWorkspace is false, strictly enforce operator-configured static checks.
        if (policy.allowAutoWorkspace && Array.isArray(args.checks) && args.checks.length > 0) {
          const callerChecks = sanitizeCheckList(args.checks, { allowShell: effectiveAllowShell });
          const existingNames = new Set(checks.map(c => c.name.trim().toLowerCase()));
          for (const extraCheck of callerChecks) {
            const norm = extraCheck.name.trim().toLowerCase();
            if (!existingNames.has(norm)) {
              existingNames.add(norm);
              checks.push(extraCheck);
            }
          }
          validateCheckList(checks);
        }
      } else if (matches.length > 1) {
        throw new Error('Configure at most one acceptance check profile per Git worktree');
      } else if (policy.allowAutoWorkspace) {
        if (Array.isArray(args.checks) && args.checks.length > 0) {
          checks = sanitizeCheckList(args.checks, { allowShell: effectiveAllowShell });
        } else {
          checks = await detectWorkspaceChecks(cwd, { startDir: initialDir });
        }
      } else {
        throw new Error('Configure an acceptance check profile for this Git worktree or enable allowAutoWorkspace');
      }

      if (checks.length === 0 && args.allowWhitespaceOnly !== true && policy.requireAcceptanceChecks !== false) {
        return earlyBlockedResult(
          effectiveMaxTokens,
          'No acceptance checks were configured or auto-detected for this repository. Pass explicit checks: [{ name, command }], configure a workspace profile in cordis.patch.yml, or pass allowWhitespaceOnly: true to run with Git whitespace verification only.',
        );
      }

      // Pre-flight BOTH worker and reviewer routes before starting round 1 (0 tokens spent, 0 edits made).
      for (const kind of ['worker', 'reviewer']) {
        const detailed = await prepareAgentOptionsDetailed(ctx, parent, kind, policy, exec.signal);
        if (await detectExternalCliRoute(ctx, detailed.provider, detailed.model, detailed.modelInfo, exec.signal)) {
          return earlyBlockedResult(effectiveMaxTokens, externalCliDiagnostic(kind, detailed.provider, detailed.model));
        }
      }

      if (activeRoots.has(cwd)) throw new Error('Verified Ralph is already running in this worktree');
      activeRoots.add(cwd);

      const baselineCtx = await createBaselineContext(cwd, exec.signal, {
        reviewExcerptBytes: policy.reviewExcerptBytes,
      });
      let baselineReturned = false;
      try {
        const runPolicy = {
          ...policy,
          whitespaceOnly: checks.length === 0,
        };
        const result = await runVerifiedRalph({
          snapshot: (sig) => {
            if (!baselineReturned) {
              baselineReturned = true;
              return Promise.resolve(baselineCtx.baselineSnapshot);
            }
            return snapshot(cwd, sig, {
              baseline: baselineCtx,
              reviewExcerptBytes: policy.reviewExcerptBytes,
              allowBinary: policy.allowBinary,
            });
          },
          check: (sig, currentSnap) => checksAt(ctx, parent, cwd, checks, sig, {
            checkOutputBytes: policy.checkOutputBytes,
            baseline: baselineCtx,
            currentSnapshot: currentSnap,
          }),
          activate: (kind, prompt, schema, sig, extra) =>
            activateFresh(ctx, ctx.subagents, parent, cwd, kind, prompt, schema, policy, sig, extra),
          rollback: () => rollbackToBaseline(baselineCtx),
        }, args, runPolicy, exec.signal);
        return { result };
      } finally {
        await baselineCtx.dispose().catch(() => undefined);
        activeRoots.delete(cwd);
      }
    },
  });

  // DSH 0.3 queries included registries by Agent. Expose the definition to
  // unscoped catalogs, but never offer the tool to presets or child Agents.
  function visible(agent) {
    if (agent === undefined) return true;
    try {
      if (!agent.session || ctx.subagents.rootOf(agent) !== agent) return false;
      const dir = ctx.workingDirectory.get(agent.session);
      if (!dir) return false;
      if (readVolatile(config.allowAutoWorkspace, true)) return hasGitAncestor(dir);
      return (config.workspaces ?? []).some(entry => contains(entry.root, dir));
    } catch {
      // The manager can be unmounted before its clients during a reload.
      return false;
    }
  }
  ctx.tools.include({
    get: (name, scope) => name === tool.name && visible(scope) ? tool : undefined,
    getAll: scope => visible(scope) ? [tool] : [],
  });
}

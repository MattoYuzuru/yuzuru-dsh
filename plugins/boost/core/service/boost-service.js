/**
 * Core `dshBoost` service (`@local/dsh-boost`).
 *
 * Exposes `runBoost(opts, signal)`, `getStatus(runId?)`, `listRuns()`, `stopRun(runId?)`.
 */

import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import {
  extractOutputTail,
  optionalService,
  outputBlocksToText,
  parseFencedJsonResult,
  prepareAgentOptionsDetailed,
  readVolatile,
  throwIfAborted,
} from '../helpers.js';
import { BoostEventBus } from './event-bus.js';
import { runBoostLoop, classifyBoostMode } from '../engine/runner.js';
import {
  checkWhitespaceDelta,
  createWorkspaceBaselineContext,
  detectWorkspaceChecks,
  rollbackToBaseline,
  snapshotWithBaseline,
} from '../workspace/snapshot.js';
import { BoostIsolationManager, ROLE_ALLOW_TOOLS, isRootAgent } from '../../isolate-tools.js';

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
      throw new Error('Check name "Git whitespace" is reserved by Boost');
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

function contains(root, directory) {
  if (!root || !directory) return false;
  const child = relative(root, directory);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

async function delegatedTokens(ctx, sessionId, signal) {
  if (!sessionId) return null;
  const sq = optionalService(ctx, 'sessionQuery');
  if (!sq || typeof sq.observeSession !== 'function') return null;
  const observation = await sq.observeSession(sessionId, { signal });
  try {
    const usage = observation.projections?.values?.tokenUsage;
    if (!usage) return null;
    const buckets = [usage.uncachedInputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.outputTokens];
    if (buckets.some(value => !Number.isSafeInteger(value) || value < 0)) return null;
    const total = buckets.reduce((sum, value) => sum + value, 0);
    return Number.isSafeInteger(total) && total > 0 ? total : null;
  } finally {
    observation[Symbol.dispose]?.();
  }
}

export class BoostService {
  constructor(ctx, config, store) {
    this.ctx = ctx;
    this.config = config;
    this.store = store;
    this.eventBus = new BoostEventBus();
    this.isolation = new BoostIsolationManager(ctx);
    this.activeRoots = new Set();
    this.activeControllers = new Map();
    this.disposers = [];
    this.disposed = false;
  }

  install() {
    this.disposers.push(this.isolation.install());
    return () => this.dispose();
  }

  readPolicy() {
    return {
      maxRounds: readVolatile(this.config.maxRounds, 4),
      maxWallTimeMs: readVolatile(this.config.maxWallTimeMs, 1_800_000),
      maxDelegatedTokens: readVolatile(this.config.maxDelegatedTokens, 500_000),
      workerOutputTokens: readVolatile(this.config.workerOutputTokens, 0),
      challengerOutputTokens: readVolatile(this.config.challengerOutputTokens, readVolatile(this.config.reviewerOutputTokens, 0)),
      checkOutputBytes: readVolatile(this.config.checkOutputBytes, 16_384),
      reviewExcerptBytes: readVolatile(this.config.reviewExcerptBytes, 131_072),
      allowAutoWorkspace: readVolatile(this.config.allowAutoWorkspace, true),
      allowDirtyBaseline: readVolatile(this.config.allowDirtyBaseline, true),
      allowBinary: readVolatile(this.config.allowBinary, false),
      allowShell: readVolatile(this.config.allowShell, true),
      requireAcceptanceChecks: readVolatile(this.config.requireAcceptanceChecks, true),
      rollbackOnFailure: readVolatile(this.config.rollbackOnFailure, false),
      crossFamilyChallenger: readVolatile(this.config.crossFamilyChallenger, true),
      workerProvider: readVolatile(this.config.workerProvider, ''),
      workerModel: readVolatile(this.config.workerModel, ''),
      workerReasoningEffort: readVolatile(this.config.workerReasoningEffort, 'auto'),
      challengerProvider: readVolatile(this.config.challengerProvider, readVolatile(this.config.reviewerProvider, '')),
      challengerModel: readVolatile(this.config.challengerModel, readVolatile(this.config.reviewerModel, '')),
      challengerReasoningEffort: readVolatile(this.config.challengerReasoningEffort, readVolatile(this.config.reviewerReasoningEffort, 'auto')),
    };
  }

  async resolveCwd(opts, parent, signal) {
    if (typeof opts?.cwd === 'string' && opts.cwd.trim()) {
      return realpath(opts.cwd).catch(() => opts.cwd);
    }
    const wd = optionalService(this.ctx, 'workingDirectory');
    if (wd && parent) {
      if (typeof wd.ensure === 'function') return wd.ensure(parent, signal);
      if (typeof wd.get === 'function' && parent.session) {
        const dir = wd.get(parent.session);
        if (dir) return dir;
      }
    }
    return parent?.session?.header?.cwd || process.cwd();
  }

  async checksAt(parent, cwd, checks, signal, options = {}) {
    const maxOutputBytes = options.checkOutputBytes ?? 16_384;
    const includePassedOutput = options.includePassedOutput === true;
    const results = [];
    const shellSvc = optionalService(this.ctx, 'shell');
    const sandboxSvc = optionalService(this.ctx, 'sandboxPolicy');
    const sandboxPolicy = sandboxSvc?.resolve?.({ session: parent?.session });

    if (options.baseline) {
      throwIfAborted(signal);
      results.push(await checkWhitespaceDelta(options.baseline, options.currentSnapshot, signal, { checkOutputBytes: maxOutputBytes }));
    }

    for (const check of checks) {
      throwIfAborted(signal);
      const startedAt = Date.now();
      if (!shellSvc || typeof shellSvc.execute !== 'function') {
        throw new Error('DSH shell service is unavailable for executing checks');
      }
      const spec = shellSvc.resolve({
        command: check.command,
        workdir: cwd,
        timeoutMs: check.timeoutMs ?? 120_000,
        onExpiry: 'kill',
        stdoutMaxBytes: maxOutputBytes,
        sandboxPolicy,
        signal,
      });
      const result = await (await shellSvc.execute(spec)).result();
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

  async activateFresh(parent, cwd, kind, prompt, policy, signal, extra = {}) {
    const subagents = optionalService(this.ctx, 'subagents');
    if (!subagents || typeof subagents.startActivation !== 'function') {
      throw new Error('DSH subagents service is unavailable');
    }
    const provider = subagents.getProvider?.('spawn');
    if (provider?.continuable !== true || provider.inheritsParentContext !== false) {
      throw new Error('Boost requires the native continuable spawn subagent provider');
    }

    const detailed = await prepareAgentOptionsDetailed(this.ctx, parent, kind, policy, signal, extra);
    const { agentOptions, provider: resolvedProvider, model: resolvedModel, modelMaxTokens } = detailed;

    const childId = randomUUID();
    const roleKey = kind === 'challenger'
      ? 'challenger'
      : kind === 'investigator'
        ? 'deep-investigator'
        : 'deep-coder';
    this.isolation.registerPending(childId, {
      allow: [...(ROLE_ALLOW_TOOLS[roleKey] ?? ROLE_ALLOW_TOOLS['deep-coder'])],
      blockCua: true,
      readOnly: roleKey === 'deep-investigator',
    });

    const maxDepth = typeof subagents.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth() : 1;

    let activation;
    try {
      activation = await subagents.startActivation({
        provider: 'spawn',
        childId,
        label: `Boost ${roleKey}`,
        parent,
        cwd,
        signal,
        prompt: [{ type: 'text', text: prompt }],
        agentOptions,
        ...(provider.capabilities?.depthLimit ? { maxDepth } : {}),
        delivery: 'caller',
        // Headless-safe: omit agentPreset so missing agentPresets never throws PRESET_UNAVAILABLE.
      });
    } catch (error) {
      this.isolation.clearChild(childId);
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
      const captured = this.isolation.takeCapturedReport(activation.childId ?? childId);
      this.isolation.clearChild(childId);
      if (captured !== undefined) {
        activation.__capturedBoostReport = captured;
      }
    }

    const tokens = await delegatedTokens(this.ctx, activation.childId, signal).catch((error) => {
      throwIfAborted(signal);
      if (result?.stopReason === 'completed') throw error;
      return null;
    });

    const capturedReport = activation.__capturedBoostReport;
    const parsedTextReport = parseFencedJsonResult(result?.output, kind, result?.diagnostic);
    const structuredResult = capturedReport ?? parsedTextReport;

    const route = { provider: resolvedProvider, model: resolvedModel };
    if (result?.stopReason === 'completed') {
      if (!structuredResult) {
        // If worker finished naturally with text but no JSON block, synthesize a complete report cleanly.
        if (kind === 'worker' || kind === 'investigator') {
          const text = outputBlocksToText(result.output);
          if (text) {
            return {
              id: activation.childId,
              result: { status: 'complete', summary: text.slice(0, 3900) },
              tokens,
              stopReason: 'completed',
              route,
              usedMaxTokens: agentOptions.maxTokens,
              modelMaxTokens,
            };
          }
        }
      }
      return {
        id: activation.childId,
        result: structuredResult,
        tokens,
        stopReason: 'completed',
        route,
        usedMaxTokens: agentOptions.maxTokens,
        modelMaxTokens,
      };
    }

    if (result?.stopReason === 'error' && structuredResult !== undefined) {
      return {
        id: activation.childId,
        result: structuredResult,
        tokens,
        stopReason: 'completed',
        recoveredStructuredFallback: true,
        route,
        usedMaxTokens: agentOptions.maxTokens,
        modelMaxTokens,
      };
    }

    return {
      id: activation.childId,
      result: structuredResult,
      tokens,
      stopReason: result?.stopReason ?? 'error',
      diagnostic: result?.diagnostic,
      outputText: outputBlocksToText(result?.output),
      route,
      usedMaxTokens: agentOptions.maxTokens,
      modelMaxTokens,
    };
  }

  async runBoost(opts = {}, parentSignal) {
    if (this.disposed) throw new Error('Boost service is disposed');
    const parent = opts.parent;
    if (parent && !isRootAgent(this.ctx, parent)) {
      throw new Error('Boost must run from the root session');
    }

    const policy = this.readPolicy();
    const effectiveMaxTokens = Number.isSafeInteger(opts.maxDelegatedTokens) && opts.maxDelegatedTokens > 0
      ? Math.min(opts.maxDelegatedTokens, policy.maxDelegatedTokens)
      : policy.maxDelegatedTokens;

    const signalController = new AbortController();
    const combinedSignal = parentSignal
      ? AbortSignal.any([parentSignal, signalController.signal])
      : signalController.signal;

    const initialDir = await this.resolveCwd(opts, parent, combinedSignal);
    const mode = classifyBoostMode(opts.objective, opts.mode);
    const baselineCtx = await createWorkspaceBaselineContext(initialDir, combinedSignal, {
      reviewExcerptBytes: policy.reviewExcerptBytes,
    });
    const cwd = baselineCtx.workspaceRoot;

    try {
      const workspaces = await Promise.all((this.config.workspaces ?? []).map(async entry => ({
        ...entry,
        physical: await realpath(entry.root).catch(() => undefined),
      })));
      const matches = workspaces.filter(entry => entry.physical === cwd || contains(entry.physical, cwd));

      const sandbox = optionalService(this.ctx, 'sandboxPolicy')?.resolve?.({ session: parent?.session });
      const effectiveAllowShell =
        policy.allowShell !== false &&
        sandbox?.allowShell !== false &&
        sandbox?.mode !== 'read-only';

      let checks = [];
      if (mode === 'deep-investigator') {
        checks = [];
      } else if (matches.length === 1) {
        checks = [...matches[0].checks];
        if (policy.allowAutoWorkspace && Array.isArray(opts.checks) && opts.checks.length > 0) {
          const callerChecks = sanitizeCheckList(opts.checks, { allowShell: effectiveAllowShell });
          const existingNames = new Set(checks.map(c => c.name.trim().toLowerCase()));
          for (const extraCheck of callerChecks) {
            const norm = extraCheck.name.trim().toLowerCase();
            if (!existingNames.has(norm)) {
              existingNames.add(norm);
              checks.push(extraCheck);
            }
          }
        }
      } else if (matches.length > 1) {
        throw new Error('Configure at most one acceptance check profile per workspace');
      } else if (policy.allowAutoWorkspace) {
        if (Array.isArray(opts.checks) && opts.checks.length > 0) {
          checks = sanitizeCheckList(opts.checks, { allowShell: effectiveAllowShell });
        } else {
          checks = await detectWorkspaceChecks(cwd, { startDir: initialDir });
        }
      } else {
        throw new Error('Configure an acceptance check profile for this workspace or enable allowAutoWorkspace');
      }

      if (mode === 'deep-coder' && checks.length === 0 && opts.allowWhitespaceOnly !== true && policy.requireAcceptanceChecks !== false) {
        const blockedRes = {
          runId: randomUUID(),
          mode,
          phase: 1,
          status: 'blocked',
          rounds: [],
          meteredDelegatedTokens: 0,
          maxDelegatedTokens: effectiveMaxTokens,
          detail: 'No acceptance checks were configured or auto-detected for this workspace. Pass explicit checks: [{ name, command }], or pass allowWhitespaceOnly: true.',
        };
        await this.store.saveRun({
          ...blockedRes,
          objective: String(opts.objective ?? ''),
          round: 0,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          cwd,
        });
        return blockedRes;
      }

      if (this.activeRoots.has(cwd)) {
        throw new Error('Boost is already running in this workspace');
      }
      this.activeRoots.add(cwd);

      const runId = randomUUID();
      const startedAt = Date.now();
      this.activeControllers.set(runId, { controller: signalController, objective: opts.objective, cwd, startedAt });

      let baselineReturned = false;
      const runPolicy = {
        ...policy,
        whitespaceOnly: checks.length === 0,
      };

      try {
        const result = await runBoostLoop({
          snapshot: (sig) => {
            if (!baselineReturned) {
              baselineReturned = true;
              return Promise.resolve(baselineCtx.baselineSnapshot);
            }
            return snapshotWithBaseline(baselineCtx, sig, {
              reviewExcerptBytes: policy.reviewExcerptBytes,
              allowBinary: policy.allowBinary,
            });
          },
          check: (sig, currentSnap) => this.checksAt(parent, cwd, checks, sig, {
            checkOutputBytes: policy.checkOutputBytes,
            baseline: baselineCtx,
            currentSnapshot: currentSnap,
          }),
          activate: (kind, prompt, sig, extra) =>
            this.activateFresh(parent, cwd, kind, prompt, policy, sig, extra),
          rollback: () => rollbackToBaseline(baselineCtx),
          onProgress: (progress) => {
            const rec = {
              runId: progress.runId,
              objective: String(opts.objective ?? ''),
              mode: progress.mode,
              status: progress.status,
              phase: progress.phase,
              round: progress.round ?? (progress.rounds?.length ?? 0),
              meteredDelegatedTokens: progress.meteredDelegatedTokens ?? 0,
              maxDelegatedTokens: progress.maxDelegatedTokens ?? effectiveMaxTokens,
              startedAt,
              finishedAt: progress.status === 'running' ? null : Date.now(),
              cwd,
              detail: progress.detail ?? '',
              rounds: progress.rounds ?? [],
              nonGitWorkspace: Boolean(progress.nonGitWorkspace),
            };
            void this.store.saveRun(rec).catch(() => {});
            this.eventBus.publish('boost/progress', rec);
          },
        }, {
          runId,
          objective: opts.objective,
          criteria: opts.criteria,
          mode: opts.mode,
          maxRounds: opts.maxRounds ?? policy.maxRounds,
          maxDelegatedTokens: effectiveMaxTokens,
          rollbackOnFailure: opts.rollbackOnFailure,
        }, runPolicy, combinedSignal);

        return result;
      } finally {
        this.activeControllers.delete(runId);
        this.activeRoots.delete(cwd);
      }
    } finally {
      await baselineCtx.dispose().catch(() => undefined);
    }
  }

  listRuns() {
    return this.store.listRuns();
  }

  listActiveRuns() {
    return this.store.listRuns().filter(r => r.status === 'running');
  }

  getStatus(runId) {
    if (runId) return { run: this.store.getRun(runId) };
    const all = this.store.listRuns();
    return {
      active: all.filter(r => r.status === 'running'),
      recent: all.filter(r => r.status !== 'running').slice(0, 12),
    };
  }

  stopRun(runId) {
    if (runId) {
      const active = this.activeControllers.get(runId);
      if (!active) return 0;
      active.controller.abort(new Error('Boost stopped by user'));
      return 1;
    }
    let count = 0;
    for (const entry of this.activeControllers.values()) {
      entry.controller.abort(new Error('Boost stopped by user'));
      count++;
    }
    return count;
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopRun();
    for (const fn of [...this.disposers].reverse()) {
      try { fn?.(); } catch {}
    }
    this.disposers.length = 0;
    this.eventBus.clear();
    await this.store.close().catch(() => {});
  }
}

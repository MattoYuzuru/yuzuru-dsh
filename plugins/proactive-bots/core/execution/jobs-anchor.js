/**
 * DSH `ctx.jobs` Admission & Detached `RunParentAnchor` Lifecycle for `@local/dsh-proactive-bots`.
 *
 * Mirrors `@local/dsh-agent-factory`'s verified DSH 0.3.0-rc.4 pattern:
 *  - Every background proactive run registers in `ctx.jobs` (`kind: 'proactive-bot'`)
 *    under a private synthetic `RunParentAnchor` so Desktop updater drain & `dispose()`
 *    cleanly cancel and drain every live bot run.
 *  - Works seamlessly both inside DSH Host and in standalone unit tests (mock/no-host fallback).
 */

import { randomUUID } from 'node:crypto';
import { DEFAULT_GOVERNANCE } from '../domain/defaults.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import { ValidationError } from '../shared/errors.js';

export class RunParentAnchor {
  constructor({ ctx = null, runId, cwd = process.cwd(), defaultSelection = null } = {}) {
    this.ctx = ctx;
    this.runId = runId || `dot-${Date.now().toString(36)}`;
    this.cwd = cwd;
    this.defaultSelection = defaultSelection;
    this.anchorHandle = null;
    this._controllerDispose = null;
    this.disposed = false;
  }

  async resolveParent() {
    if (this.disposed) throw new Error('RunParentAnchor already disposed');
    const agents = getOptionalService(this.ctx, 'agents');
    if (this.anchorHandle?.agent) return this.anchorHandle.agent;

    if (agents && typeof agents.create === 'function') {
      const sessionId = `proactive-anchor-${this.runId}-${randomUUID().slice(0, 8)}`;
      const controllerName = `proactive-bot-anchor:${this.runId}`;
      const attachScopedJobs = (agentCtx) => {
        if (!agentCtx) return null;
        // Never use bare `agentCtx.jobs` without inject — Cordis 4.2 throws when uninjected!
        if (typeof agentCtx.inject === 'function') {
          try {
            let innerOff = null;
            const fork = agentCtx.inject(['jobs'], (scopedCtx) => {
              if (this.disposed) return;
              const j = typeof scopedCtx.get === 'function' ? scopedCtx.get('jobs') : scopedCtx.jobs;
              if (j && typeof j.attachController === 'function') {
                innerOff = j.attachController(controllerName);
                scopedCtx.effect?.(() => () => { try { innerOff?.(); } catch {} });
              }
            });
            return () => {
              try { innerOff?.(); } catch {}
              try { fork?.dispose?.(); } catch {}
            };
          } catch {
            // Fall through to get()
          }
        }
        try {
          const j = typeof agentCtx.get === 'function' ? agentCtx.get('jobs') : agentCtx.jobs;
          if (j && typeof j.attachController === 'function') {
            return j.attachController(controllerName);
          }
        } catch {}
        return null;
      };

      const handle = await agents.create({
        sessionId,
        agentOptions: this.defaultSelection ?? {},
        meta: { cwd: this.cwd, origin: 'side' },
        setup: (agentCtx) => {
          if (this.disposed) return;
          const off = attachScopedJobs(agentCtx);
          if (off) this._controllerDispose = off;
        },
      });
      if (this.disposed) {
        try { await handle?.dispose?.(); } catch {}
        throw new Error('RunParentAnchor disposed during create');
      }
      this.anchorHandle = handle;
      const anchorAgent = handle?.agent ?? handle;
      if (!this._controllerDispose && anchorAgent?.ctx) {
        this._controllerDispose = attachScopedJobs(anchorAgent.ctx);
      }
      return anchorAgent;
    }

    return {
      id: `proactive-mock-parent-${this.runId}`,
      session: { id: `proactive-mock-parent-${this.runId}`, header: { cwd: this.cwd } },
    };
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try { this._controllerDispose?.(); } catch {}
    this._controllerDispose = null;
    const handle = this.anchorHandle;
    this.anchorHandle = null;
    try { await handle?.dispose?.(); } catch {}
  }
}

export class ProactiveJobsAnchor {
  constructor(ctx = null, jobsRegistry = null) {
    this.ctx = ctx;
    this.registry = jobsRegistry ?? getOptionalService(ctx, 'jobs') ?? null;
    this.active = new Map(); // runId -> { cancel, drained, controller }
    this.closed = false;
  }

  async admit(runId, { botId, label, runFn, maxWallClockMs, signal: externalSignal = null, cwd = process.cwd() }) {
    if (this.closed) throw new ValidationError('ProactiveJobsAnchor is shutting down');
    if (this.active.has(runId)) throw new ValidationError(`Proactive run "${runId}" is already active`);

    const controller = new AbortController();
    const onExternalAbort = () => {
      if (!controller.signal.aborted) controller.abort(externalSignal?.reason ?? new Error('Run aborted'));
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const cancel = (reason = 'Proactive job cancelled') => {
      if (!controller.signal.aborted) controller.abort(new DOMException(reason, 'AbortError'));
    };

    const cancelled = Promise.withResolvers();
    const onCancel = () => cancelled.reject(controller.signal.reason);
    if (!controller.signal.aborted) controller.signal.addEventListener('abort', onCancel, { once: true });
    // Admission and shutdown share the worker's wall clock budget. A stalled
    // parent or job controller must not occupy the only available worker slot.
    const budget = Math.min(3_600_000, Math.max(1, Number(maxWallClockMs) || DEFAULT_GOVERNANCE.budgets.maxWallClockMs));
    const deadline = setTimeout(() => controller.abort(new Error(`max_wall_clock_ms_exceeded:${budget}`)), budget);
    const drained = Promise.withResolvers();
    this.active.set(runId, { botId, cancel, controller, drained: drained.promise });

    const anchor = new RunParentAnchor({ ctx: this.ctx, runId, cwd });
    let jobId = null;
    let owner = null;

    const release = async action => {
      let timeout;
      try {
        await Promise.race([
          action(),
          controller.signal.aborted ? Promise.resolve() : cancelled.promise,
          new Promise(resolve => { timeout = setTimeout(resolve, 1000); }),
        ]);
      } catch {
        // The host may already have torn down this job or detached its owner.
      } finally {
        clearTimeout(timeout);
      }
    };
    const cleanup = async () => {
      try {
        if (!controller.signal.aborted && this.registry && jobId && owner?.id) {
          await release(() => this.registry.wait?.(jobId, 1000, owner.id));
        }
        await release(() => anchor.dispose());
      } finally {
        clearTimeout(deadline);
        controller.signal.removeEventListener('abort', onCancel);
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        this.active.delete(runId);
        drained.resolve();
      }
    };

    // A host may invoke run() synchronously and then throw while registering the job.
    // Share one execution promise with the controller-less fallback and late callbacks.
    let execPromise;
    const runOnce = () => execPromise ??= Promise.resolve().then(async () => {
      controller.signal.throwIfAborted();
      const result = await runFn({ parent: owner, signal: controller.signal });
      controller.signal.throwIfAborted();
      return result;
    });

    try {
      controller.signal.throwIfAborted();
      owner = await Promise.race([anchor.resolveParent(), cancelled.promise]);
      controller.signal.throwIfAborted();
      if (!this.registry || typeof this.registry.start !== 'function') return await Promise.race([runOnce(), cancelled.promise]);
      try {
        jobId = await Promise.race([this.registry.start({
          kind: 'proactive-bot',
          label: label || `Dot ${botId} (${runId})`,
          owner: owner.id,
          run: () => ({
            cancel,
            done: runOnce().then(
              () => ({ status: 'completed' }),
              () => (controller.signal.aborted
                ? { status: 'killed' }
                : { status: 'failed', detail: 'Proactive run failed' }),
            ),
          }),
        }), cancelled.promise]);
      } catch (jobErr) {
        if (jobErr?.code === 'JOB_CONTROLLER_UNAVAILABLE'
          || String(jobErr?.message ?? '').includes('no job controller serves this agent')) {
          return await Promise.race([runOnce(), cancelled.promise]);
        }
        cancel('Job registration failed');
        if (execPromise) void execPromise.catch(() => {});
        throw jobErr;
      }
      if (!execPromise) {
        // An acknowledgement without starting the callback is not a completed run.
        cancel('Job controller did not start run');
        throw controller.signal.reason;
      }
      return await Promise.race([execPromise, cancelled.promise]);
    } finally {
      await cleanup();
    }
  }

  abortAll(reason = 'Shutdown') {
    for (const entry of this.active.values()) {
      entry.cancel(reason);
    }
  }

  async dispose(timeoutMs = 3000) {
    this.closed = true;
    this.abortAll('Proactive bots runtime disposing');
    const entries = [...this.active.values()];
    if (entries.length === 0) return;
    let timer;
    try {
      await Promise.race([
        Promise.allSettled(entries.map(e => e.drained)),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

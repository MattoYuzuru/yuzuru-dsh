import { ValidationError } from '../domain/errors.js';
import { RunParentAnchor } from './parent-resolver.js';

function outcome(run) {
  switch (run.status) {
    case 'completed': return { status: 'completed' };
    case 'stopped':
    case 'cancelled': return { status: 'killed' };
    default: return { status: 'failed', detail: 'Factory: ' + run.status };
  }
}

/**
 * One registry entry covers the entire detached run, including planning, approval
 * and final cleanup. Foreground tools are already owned by a running DSH agent.
 * Admission precedes all Factory writes (including restart cleanup).
 */
export class FactoryJobs {
  constructor(ctx, registry) {
    this.ctx = ctx;
    this.registry = registry;
    this.active = new Map();
    this.closed = false;
  }

  async launch(run, start, toolCall, options = {}) {
    if (this.closed) throw new ValidationError('Agent Factory is shutting down');
    if (this.active.has(run.id)) throw new ValidationError('Factory run is already starting or active');
    // Pure domain tests can run without a Host. The plugin requires jobs via inject.
    if (!this.registry) return (await start({})).snapshot;

    const controller = new AbortController();
    const { signal } = controller;
    const cancel = (reason = 'Factory job cancelled') => {
      if (!signal.aborted) controller.abort(new Error(reason));
    };
    const drained = Promise.withResolvers();
    this.active.set(run.id, { cancel, drained: drained.promise });
    let anchor, owner, jobId;
    const release = async () => {
      try {
        // Disposing the synthetic owner before done settles would deadlock:
        // DSH owner disposal itself awaits every owned producer.
        if (anchor && jobId) {
          try { await this.registry.wait(jobId, 1000, owner.id); } catch { /* owner disposed */ }
        }
        await anchor?.dispose();
      } finally {
        this.active.delete(run.id);
        drained.resolve();
      }
    };
    let launch;
    try {
      if (run.sessionId) {
        const get = key => this.ctx.get ? this.ctx.get(key) : this.ctx[key];
        owner = get('agents')?.get(run.sessionId);
        if (!owner) owner = (await get('sessionController')?.resolveAgent(run.sessionId))?.agent;
        if (!owner || owner.id !== run.sessionId) {
          if (options.allowAnchorFallback === true) {
            anchor = new RunParentAnchor({ ctx: this.ctx, runId: run.id, cwd: run.targetWorkspaceRoot || run.workspaceRoot });
            owner = await anchor.resolveParent();
            if (!owner?.id) throw new ValidationError('Cannot create a private Factory job owner');
          } else {
            throw new ValidationError('Factory job owner is not available');
          }
        }
      } else {
        // A Studio launch without a session needs a private owner too. Unowned
        // jobs could be read and killed from ANY session.
        anchor = new RunParentAnchor({ ctx: this.ctx, runId: run.id, cwd: run.targetWorkspaceRoot || run.workspaceRoot });
        owner = await anchor.resolveParent();
        if (!owner?.id) throw new ValidationError('Cannot create a private Factory job owner');
      }
      signal.throwIfAborted();
      let done;
      jobId = this.registry.start({
        kind: 'factory',
        label: 'Agent Factory ' + run.id,
        owner: owner.id,
        ...(toolCall ? { toolCall } : {}),
        run: () => {
          // Schedule only after synchronous registration has committed. Even a
          // kill from a registered-event listener is observed before startup.
          launch = Promise.resolve().then(() => {
            signal.throwIfAborted();
            return start({ parent: owner, signal });
          });
          done = launch.then(({ finished }) => finished).then(outcome).catch(() => (
            signal.aborted ? { status: 'killed' } : { status: 'failed', detail: 'Factory execution failed' }
          ));
          return { cancel, done };
        },
      });
      void done.then(release);
    } catch (error) {
      await release();
      throw error;
    }
    return (await launch).snapshot;
  }

  async drain(runId) {
    await this.active.get(runId)?.drained;
  }

  async dispose(timeoutMs = 5000) {
    this.closed = true;
    const entries = [...this.active.values()];
    for (const entry of entries) entry.cancel('Agent Factory shutting down');
    if (entries.length === 0) return;
    let timer;
    try {
      await Promise.race([
        Promise.allSettled(entries.map(entry => entry.drained)),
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

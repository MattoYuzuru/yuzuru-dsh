/**
 * Live Parent Session & Workspace CWD Resolver for `@local/dsh-agent-factory`.
 *
 * Eliminates `Cannot read properties of null (reading 'id')` when runs are
 * launched from the Studio UI (`POST /api/agent-factory/runs`), restarted after
 * completion/failure, or resumed after a Host restart where no live root agent
 * was passed directly into the service call.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const MAX_ANCHOR_CREATE_RETRIES = 3;

function getSvc(ctx, key) {
  if (!ctx) return undefined;
  return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
}

function cleanDir(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    if (typeof value.cwd === 'string' && value.cwd.trim()) return value.cwd.trim();
    if (typeof value.path === 'string' && value.path.trim()) return value.path.trim();
    if (typeof value.directory === 'string' && value.directory.trim()) return value.directory.trim();
  }
  return null;
}

function validateExistingDir(value) {
  const raw = cleanDir(value);
  if (!raw) return null;
  try {
    const abs = resolve(raw);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      return abs;
    }
  } catch {
    // invalid or inaccessible path
  }
  return null;
}

function isSessionCollisionError(error) {
  if (!error) return false;
  const tag = `${error.name ?? ''} ${error.code ?? ''} ${error.message ?? ''}`;
  return /SessionAlready(?:Exists|Owned)/i.test(tag);
}

/**
 * Extract live provider/model/effort selection from a real DSH `ReactLoopAgent`
 * (`parent.model.current()`, `parent.agentOptions`, or `parent.options`).
 */
export function extractParentModelSelection(parent) {
  if (!parent || typeof parent !== 'object') return null;
  let fromCurrent = null;
  try {
    if (typeof parent.model?.current === 'function') {
      fromCurrent = parent.model.current();
    }
  } catch {
    // ignore
  }
  const opts = parent.agentOptions ?? parent.options ?? null;
  const provider = fromCurrent?.provider || opts?.provider || '';
  const model = fromCurrent?.model || opts?.model || '';
  const reasoningEffort = fromCurrent?.reasoningEffort || opts?.reasoningEffort || undefined;
  if (!provider && !model) return null;
  return {
    ...(provider ? { provider: String(provider) } : {}),
    ...(model ? { model: String(model) } : {}),
    ...(reasoningEffort ? { reasoningEffort: String(reasoningEffort) } : {}),
  };
}

/**
 * Deterministically resolve an existing target workspace directory from
 * explicit input, live parent session, `workingDirectory` service,
 * `sessionQuery.observeSession`, or fallback `process.cwd()`.
 */
export async function resolveWorkspaceCwd(ctx, { explicitCwd = null, parent = null, sessionId = null, signal = null } = {}) {
  const direct = validateExistingDir(explicitCwd);
  if (direct) return direct;

  const workingDirectory = getSvc(ctx, 'workingDirectory');
  if (workingDirectory) {
    try {
      if (parent?.session && typeof workingDirectory.get === 'function') {
        const got = validateExistingDir(workingDirectory.get(parent.session));
        if (got) return got;
      }
    } catch {
      // fall through
    }
    try {
      if (parent && typeof workingDirectory.ensure === 'function') {
        const ensured = validateExistingDir(await workingDirectory.ensure(parent, signal));
        if (ensured) return ensured;
      }
    } catch {
      // fall through
    }
  }

  const fromParentHeader = validateExistingDir(parent?.session?.header?.cwd);
  if (fromParentHeader) return fromParentHeader;

  // Fast lookup via live agents registry before opening a session observation
  const agents = getSvc(ctx, 'agents');
  if (sessionId && agents && typeof agents.get === 'function') {
    try {
      const liveAgent = agents.get(sessionId);
      if (liveAgent?.session && workingDirectory && typeof workingDirectory.get === 'function') {
        const got = validateExistingDir(workingDirectory.get(liveAgent.session));
        if (got) return got;
      }
      const fromLiveHeader = validateExistingDir(liveAgent?.session?.header?.cwd);
      if (fromLiveHeader) return fromLiveHeader;
    } catch {
      // fall through
    }
  }

  const sessionQuery = getSvc(ctx, 'sessionQuery');
  const defaultDir = validateExistingDir(workingDirectory?.defaultDirectory);
  if (sessionId && sessionQuery && typeof sessionQuery.observeSession === 'function') {
    let obs;
    try {
      obs = await sessionQuery.observeSession(sessionId, signal ? { signal } : undefined);
      const obsProjected = validateExistingDir(obs?.projections?.values?.workingDirectory);
      const obsHeader = validateExistingDir(obs?.header?.cwd);
      const fromObs = (obsProjected && (!defaultDir || obsProjected !== defaultDir))
        ? obsProjected
        : (obsHeader ?? obsProjected);
      if (fromObs) return fromObs;
    } catch {
      // best effort
    } finally {
      try {
        obs?.[Symbol.dispose]?.();
      } catch {
        // ignore disposal errors
      }
    }
  }

  if (defaultDir) return defaultDir;

  return process.cwd();
}

/**
 * Maintains a live DSH parent agent handle for the entire duration of a Factory run.
 *
 * DSH's `subagents.startActivation(spec)` requires `agents.get(spec.parent.id) === spec.parent`.
 * `RunParentAnchor` resolves a live parent from:
 *  1. `initialParent` (if still live in `ctx.agents`)
 *  2. An existing dedicated anchor agent created for this run (if still live)
 *  3. Live `agents.get(sessionId)`
 *  4. `sessionController.resolveAgent(sessionId)` or `sessionController.agents.resolveAgent(sessionId)`
 *  5. Dedicated hidden run anchor via `agents.create({ sessionId: 'factory-anchor-<runId>-<nonce>', ... })`
 *  6. Lightweight mock parent ONLY when `ctx.agents` service is absent (minimal unit tests)
 */
export class RunParentAnchor {
  constructor({ ctx = null, runId, sessionId = null, initialParent = null, cwd = null, defaultSelection = null } = {}) {
    this.ctx = ctx;
    this.runId = runId || `run-${Date.now().toString(36)}`;
    this.sessionId = sessionId ?? null;
    this.initialParent = initialParent ?? null;
    this.cwd = cwd ?? null;
    this.defaultSelection = defaultSelection ?? null;

    this.anchorHandle = null;
    this._anchorControllerDispose = null;
    this.disposed = false;
    this._creatingPromise = null;
  }

  isLive(agent, agents) {
    if (!agent || typeof agent !== 'object') return false;
    if (!agents || typeof agents.get !== 'function') return true;
    if (!agent.id) return false;
    try {
      return agents.get(agent.id) === agent;
    } catch {
      return false;
    }
  }

  async resolveParent() {
    if (this.disposed) {
      throw new Error('Run parent anchor has already been disposed');
    }

    const agents = getSvc(this.ctx, 'agents');
    const sessionController = getSvc(this.ctx, 'sessionController');

    // 1. Live initialParent
    if (this.initialParent && this.isLive(this.initialParent, agents)) {
      return this.initialParent;
    }

    // 2. Live existing dedicated anchor agent
    if (this.anchorHandle?.agent && this.isLive(this.anchorHandle.agent, agents)) {
      return this.anchorHandle.agent;
    }

    // 3. Live agent registered under sessionId
    if (this.sessionId && agents && typeof agents.get === 'function') {
      try {
        const bySession = agents.get(this.sessionId);
        if (bySession && this.isLive(bySession, agents)) {
          return bySession;
        }
      } catch {
        // fall through
      }
    }

    // 4. Resolve via sessionController.resolveAgent(sessionId) first, then sessionController.agents.resolveAgent(sessionId)
    if (this.sessionId && sessionController) {
      const resolvers = [];
      if (typeof sessionController.resolveAgent === 'function') {
        resolvers.push(sid => sessionController.resolveAgent(sid));
      }
      if (typeof sessionController.agents?.resolveAgent === 'function') {
        resolvers.push(sid => sessionController.agents.resolveAgent(sid));
      }
      for (const resolveFn of resolvers) {
        try {
          const resolved = await resolveFn(this.sessionId);
          const candidate = resolved?.agent ?? (resolved?.id ? resolved : null);
          if (candidate && this.isLive(candidate, agents)) {
            return candidate;
          }
        } catch {
          // try next resolver / fall through to anchor creation
        }
      }
    }

    // 5. Dedicated hidden run anchor via agents.create(...)
    if (agents && typeof agents.create === 'function') {
      return await this._ensureAnchorAgent(agents);
    }

    // 6. Minimal unit-test context where ctx.agents service does not exist: never return null
    if (!agents) {
      const mockId = this.sessionId || `mock-parent-${this.runId}`;
      return this.initialParent ?? {
        id: mockId,
        session: {
          id: mockId,
          header: { cwd: validateExistingDir(this.cwd) ?? process.cwd() },
        },
      };
    }

    return null;
  }

  async _ensureAnchorAgent(agents) {
    if (this._creatingPromise) {
      return await this._creatingPromise;
    }
    this._creatingPromise = (async () => {
      if (this.anchorHandle?.agent && this.isLive(this.anchorHandle.agent, agents)) {
        return this.anchorHandle.agent;
      }
      if (this.anchorHandle && typeof this.anchorHandle.dispose === 'function') {
        try { await this.anchorHandle.dispose(); } catch {}
        this.anchorHandle = null;
      }

      const dm = getSvc(this.ctx, 'agentDefaultModel')?.currentSelection?.();
      const agentOptions = dm?.provider && dm?.model
        ? {
            provider: dm.provider,
            model: dm.model,
            ...(dm.reasoningEffort ? { reasoningEffort: dm.reasoningEffort } : {}),
          }
        : (this.defaultSelection?.provider && this.defaultSelection?.model
          ? {
              provider: this.defaultSelection.provider,
              model: this.defaultSelection.model,
              ...(this.defaultSelection.reasoningEffort ? { reasoningEffort: this.defaultSelection.reasoningEffort } : {}),
            }
          : {});

      const safeCwd = validateExistingDir(this.cwd)
        ?? validateExistingDir(getSvc(this.ctx, 'workingDirectory')?.defaultDirectory)
        ?? process.cwd();

      let handle = null;
      let lastErr = null;
      for (let attempt = 0; attempt <= MAX_ANCHOR_CREATE_RETRIES; attempt++) {
        if (this.disposed) {
          throw new Error('Run parent anchor disposed during initialization');
        }
        const nonce = randomUUID().slice(0, 8);
        const sessionId = `factory-anchor-${this.runId}-${nonce}`;
        try {
          handle = await agents.create({
            sessionId,
            agentOptions,
            meta: { cwd: safeCwd, origin: 'side' },
          });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (!isSessionCollisionError(err) || attempt >= MAX_ANCHOR_CREATE_RETRIES) {
            throw err;
          }
        }
      }
      if (lastErr) throw lastErr;

      if (this.disposed) {
        try { await handle?.dispose?.(); } catch {}
        throw new Error('Run parent anchor disposed during initialization');
      }

      this.anchorHandle = handle;
      const anchorAgent = handle?.agent ?? handle;
      // Attach a scoped job controller for this private synthetic anchor so Desktop
      // profiles (where `dsh-tool-jobs` lives inside presets) admit sessionless runs.
      try {
        const scopedJobs = anchorAgent?.ctx?.jobs;
        if (scopedJobs && typeof scopedJobs.attachController === 'function') {
          this._anchorControllerDispose = scopedJobs.attachController(`agent-factory-anchor:${this.runId}`);
        }
      } catch {
        // optional when jobs service is absent or already has a global controller
      }
      return anchorAgent;
    })();

    try {
      return await this._creatingPromise;
    } finally {
      this._creatingPromise = null;
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const inflight = this._creatingPromise;
    if (inflight) {
      try { await inflight; } catch {}
    }
    const ctrlDispose = this._anchorControllerDispose;
    this._anchorControllerDispose = null;
    if (typeof ctrlDispose === 'function') {
      try { ctrlDispose(); } catch {}
    }
    const handle = this.anchorHandle;
    this.anchorHandle = null;
    if (handle && typeof handle.dispose === 'function') {
      try {
        await handle.dispose();
      } catch {
        // ignore disposal errors
      }
    }
  }
}

/**
 * Core `localSubagentModes` service for Mode 1 (`Subagents`).
 *
 * Coordinates:
 * - Built-in (`self`, `research`, `browser`), `.agents/agents/*.md`, `~/.dsh/agents/*.md`,
 *   and transient `define_subagent` types
 * - Cross-provider routing (`inherit`, `flash_lite`, `flash`, `pro`, `<provider>/<model>`, `agent-hub:*`)
 * - Isolated `branch` / `share` Git worktrees with automatic diff summary & cleanup
 * - Scoped tool restrictions & CUA/recursion guards via `WorkerIsolationCoordinator`
 * - Live & recent subagent run tracking for `/agents`
 */

import { randomUUID } from 'node:crypto';
import { getOptionalService, readVolatile } from '../shared/cordis-utils.js';
import { resolveModelRoute } from '../model-router.js';
import { AgentTypeCatalog } from '../agents/discovery.js';
import { prepareSubagentWorkspace } from '../workspace/worktree-manager.js';
import { WorkerIsolationCoordinator, isRootAgent } from '../isolation/worker-guard.js';

const MAX_HISTORY_RUNS = 64;

function blocksToText(output) {
  if (typeof output === 'string') return output.trim();
  if (!Array.isArray(output)) return '';
  const chunks = [];
  for (const block of output) {
    if (typeof block === 'string') chunks.push(block);
    else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      chunks.push(block.text);
    }
  }
  return chunks.join('\n').trim();
}

function buildChildPrompt(promptText, typeDef, role, workspaceInfo) {
  const sections = [];
  if (typeDef.systemPrompt) {
    sections.push(`[Subagent Type: ${typeDef.name}]\n${typeDef.systemPrompt}`);
  }
  if (role) {
    sections.push(`Assigned Role: ${role}`);
  }
  if (workspaceInfo && workspaceInfo.mode !== 'inherit') {
    sections.push(`Isolated Worktree (${workspaceInfo.mode}): ${workspaceInfo.cwd}${workspaceInfo.branch ? ` (branch: ${workspaceInfo.branch})` : ''}`);
  }
  sections.push(promptText);
  sections.push('Return a clear, self-contained final answer with concrete findings/outcomes.');
  return sections.join('\n\n');
}

export class SubagentModeService {
  constructor(ctx, config = {}, options = {}) {
    this.ctx = ctx;
    this.config = config;
    this.homeDir = options.homeDir;
    this.catalog = new AgentTypeCatalog();
    this.isolation = new WorkerIsolationCoordinator(ctx);
    this.runs = new Map();
    this.runOrder = [];
    this.disposers = [];
    this.disposed = false;
  }

  install() {
    this.disposers.push(this.isolation.install());
    if (typeof this.ctx?.on === 'function') {
      const offSessionDisposed = this.ctx.on('session/disposed', (session) => {
        const id = session?.id ?? session;
        if (id) this.catalog.clearSession(String(id));
      });
      if (typeof offSessionDisposed === 'function') this.disposers.push(offSessionDisposed);
    }
    return () => this.dispose();
  }

  recordRun(entry) {
    this.runs.set(entry.id, entry);
    if (!this.runOrder.includes(entry.id)) {
      this.runOrder.push(entry.id);
    }
    while (this.runOrder.length > MAX_HISTORY_RUNS) {
      const oldest = this.runOrder.shift();
      if (oldest && this.runs.get(oldest)?.status !== 'running') {
        this.runs.delete(oldest);
      }
    }
  }

  async resolveParentCwd(parent, signal) {
    const wd = getOptionalService(this.ctx, 'workingDirectory');
    if (wd) {
      if (typeof wd.ensure === 'function' && parent) {
        return wd.ensure(parent, signal);
      }
      if (typeof wd.get === 'function' && parent?.session) {
        const dir = wd.get(parent.session);
        if (dir) return dir;
      }
    }
    return parent?.session?.header?.cwd || process.cwd();
  }

  async defineSubagent(args, exec = {}) {
    const parent = exec.agent;
    const sessionKey = parent?.session?.id ?? exec.sessionId ?? '__global__';
    const entry = this.catalog.defineTransient(sessionKey, args);
    return {
      ok: true,
      name: entry.name,
      description: entry.description,
      model: entry.model,
      workspace: entry.workspace,
      tools: entry.tools,
      source: entry.source,
    };
  }

  async listTypes({ cwd, sessionId } = {}) {
    return this.catalog.listAll(cwd || process.cwd(), sessionId, { homeDir: this.homeDir });
  }

  listRuns() {
    return this.runOrder
      .map(id => this.runs.get(id))
      .filter(Boolean)
      .slice()
      .reverse();
  }

  async invokeSubagent(args, exec = {}) {
    if (this.disposed) {
      throw new Error('mode-subagents service is disposed');
    }
    const parent = exec.agent;
    if (!parent) {
      throw new Error('invoke_subagent requires an active Agent execution context');
    }
    if (!isRootAgent(this.ctx, parent)) {
      throw new Error('invoke_subagent is only available from top-level root agents');
    }

    const subagents = getOptionalService(this.ctx, 'subagents');
    if (!subagents || typeof subagents.startActivation !== 'function') {
      throw new Error('DSH subagents service is unavailable');
    }

    const promptText = String(args?.Prompt ?? '').trim();
    if (!promptText) {
      throw new Error('invoke_subagent requires a non-empty Prompt');
    }

    const signal = exec.signal ?? new AbortController().signal;
    const parentCwd = await this.resolveParentCwd(parent, signal);
    const sessionKey = parent.session?.id ?? '__global__';
    const requestedType = String(args?.TypeName ?? 'self').trim() || 'self';
    const typeDef = await this.catalog.resolveType(requestedType, parentCwd, sessionKey, {
      homeDir: this.homeDir,
    });

    const role = typeof args?.Role === 'string' && args.Role.trim() ? args.Role.trim() : typeDef.name;
    const requestedModel = args?.Model || typeDef.model || readVolatile(this.config.defaultModel, 'inherit');
    const requestedWorkspace = args?.Workspace || typeDef.workspace || readVolatile(this.config.defaultWorkspace, 'inherit');

    const route = await resolveModelRoute(this.ctx, parent, requestedModel, { signal });
    const providerName = route.subagentProvider || 'spawn';
    const provider = subagents.getProvider?.(providerName);
    if (!provider) {
      throw new Error(`Subagent provider "${providerName}" is not registered`);
    }

    const workspaceInfo = await prepareSubagentWorkspace(this.ctx, parent, parentCwd, requestedWorkspace, { signal });
    const useLocalChildId = provider.continuable === true || providerName === 'spawn';
    const reservedChildId = useLocalChildId ? randomUUID() : undefined;

    if (reservedChildId) {
      this.isolation.registerPending(reservedChildId, {
        typeName: typeDef.name,
        allowTools: typeDef.tools,
        allowCua: typeDef.allowCua === true,
        readOnly: typeDef.readOnly === true,
      });
    }

    const runKey = reservedChildId || randomUUID();
    const startedAt = Date.now();
    this.recordRun({
      id: runKey,
      conversationId: reservedChildId ?? runKey,
      role,
      typeName: typeDef.name,
      provider: route.provider || providerName,
      model: route.model || 'inherit',
      workspace: workspaceInfo.mode,
      cwd: workspaceInfo.cwd,
      status: 'running',
      startedAt,
      finishedAt: null,
    });

    const maxDepth = typeof subagents.resolveMaxDepth === 'function'
      ? subagents.resolveMaxDepth()
      : 1;

    const fullPrompt = buildChildPrompt(promptText, typeDef, role, workspaceInfo);
    const startSpec = {
      provider: providerName,
      label: `${role} (${typeDef.name})`,
      parent,
      cwd: workspaceInfo.cwd,
      prompt: [{ type: 'text', text: fullPrompt }],
      delivery: 'caller',
      signal,
      ...(reservedChildId ? { childId: reservedChildId } : {}),
      ...(provider.capabilities?.agentOptions ? { agentOptions: route.agentOptions } : {}),
      ...(provider.capabilities?.depthLimit ? { maxDepth } : {}),
      // Headless-safe: never pass `agentPreset` when `agentPresets` is absent.
      // Even in desktop, inherit parent's preset composition and enforce isolation via `agent/created`.
    };

    let activation = null;
    let diffSummary = null;
    try {
      activation = await subagents.startActivation(startSpec);
      const conversationId = activation.childId ?? runKey;
      const runRecord = this.runs.get(runKey);
      if (runRecord) runRecord.conversationId = conversationId;

      const onAbort = () => {
        void activation?.dispose?.().catch(() => {});
      };
      signal.addEventListener('abort', onAbort, { once: true });

      let result;
      try {
        result = await activation.result;
      } finally {
        signal.removeEventListener('abort', onAbort);
        await activation.dispose?.().catch(() => {});
      }

      if (workspaceInfo.mode !== 'inherit') {
        diffSummary = await workspaceInfo.collectAndCleanup(AbortSignal.timeout(15_000)).catch(() => null);
      }

      const stopReason = result?.stopReason ?? 'completed';
      const answer = blocksToText(result?.output);
      const status = stopReason === 'completed' ? 'completed' : stopReason;
      const finalRecord = this.runs.get(runKey);
      if (finalRecord) {
        finalRecord.status = status;
        finalRecord.finishedAt = Date.now();
        finalRecord.stopReason = stopReason;
      }

      return {
        answer: answer || result?.diagnostic || `Subagent finished with status "${stopReason}".`,
        conversationId,
        typeName: typeDef.name,
        role,
        provider: route.provider || providerName,
        model: route.model || 'inherit',
        workspace: workspaceInfo.mode,
        ...(workspaceInfo.branch ? { branch: workspaceInfo.branch } : {}),
        ...(diffSummary ? { diffSummary } : {}),
        status,
        stopReason,
        ...(result?.diagnostic ? { diagnostic: result.diagnostic } : {}),
      };
    } catch (error) {
      if (workspaceInfo.mode !== 'inherit') {
        await workspaceInfo.collectAndCleanup(AbortSignal.timeout(10_000)).catch(() => {});
      }
      if (reservedChildId) {
        this.isolation.clearChild(reservedChildId);
      }
      const finalRecord = this.runs.get(runKey);
      if (finalRecord) {
        finalRecord.status = 'error';
        finalRecord.finishedAt = Date.now();
        finalRecord.error = error?.message || String(error);
      }
      throw error;
    } finally {
      if (reservedChildId) {
        this.isolation.clearChild(reservedChildId);
      }
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const fn of this.disposers.splice(0).reverse()) {
      try { fn?.(); } catch {}
    }
    this.catalog.transientBySession.clear();
  }
}

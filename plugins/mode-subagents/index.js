/**
 * Host entry point for `@local/dsh-mode-subagents` (Mode 1: Subagents).
 *
 * Provides `localSubagentModes` Cordis service + `invoke_subagent` / `define_subagent`
 * tools + `/agents` slash command + `local-mode-subagents:guidance` prompt section (`2580`).
 */

import { bindOptionalService, readVolatile } from './core/shared/cordis-utils.js';
import { SubagentModeService } from './core/service/subagent-mode-service.js';
import { registerModeSubagentTools } from './core/agent/tools.js';
import { registerPromptSection } from './core/agent/prompt-section.js';
import { registerAgentsCommand } from './core/agent/commands.js';

let CordisService = null;
try {
  const mod = await import('@deepseek-ai/cordis');
  if (typeof mod?.Service === 'function') CordisService = mod.Service;
} catch {
  // Standalone/test runtime without @deepseek-ai/cordis installed.
}

let S = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  S = mod?.default ?? mod;
} catch {
  // Standalone/test runtime without @deepseek-ai/schemastery installed.
}

export const name = 'mode-subagents';
export const inject = [];
export const provide = ['localSubagentModes'];

export const Config = S
  ? S.object({
      defaultModel: S.string().default('inherit').volatile(),
      defaultWorkspace: S.string().default('inherit').volatile(),
    })
  : undefined;

function registerLocalSubagentModesService(ctx, service) {
  const api = {
    invokeSubagent: (args, exec) => service.invokeSubagent(args, exec),
    defineSubagent: (args, exec) => service.defineSubagent(args, exec),
    listTypes: opts => service.listTypes(opts),
    listRuns: () => service.listRuns(),
    resolveParentCwd: (parent, signal) => service.resolveParentCwd(parent, signal),
  };

  if (CordisService && typeof ctx?.provide === 'function') {
    class LocalSubagentModesService extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'localSubagentModes', true);
      }
      invokeSubagent(args, exec) { return api.invokeSubagent(args, exec); }
      defineSubagent(args, exec) { return api.defineSubagent(args, exec); }
      listTypes(opts) { return api.listTypes(opts); }
      listRuns() { return api.listRuns(); }
      resolveParentCwd(parent, signal) { return api.resolveParentCwd(parent, signal); }
    }
    new LocalSubagentModesService(ctx);
  } else if (ctx && typeof ctx === 'object') {
    if (typeof ctx.provide === 'function') {
      try { ctx.provide('localSubagentModes', api); } catch {}
    }
    if (typeof ctx.set === 'function') {
      try { ctx.set('localSubagentModes', api); } catch {}
    }
    if (ctx.fiber === undefined) {
      ctx.localSubagentModes = api;
    }
  }
  return api;
}

export function createModeSubagentsRuntime(ctx, config = {}, options = {}) {
  const service = new SubagentModeService(ctx, config, options);
  const publicApi = registerLocalSubagentModesService(ctx, service);
  const disposers = [];
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const fn of [...disposers].reverse()) {
      try { fn?.(); } catch {}
    }
    service.dispose();
  };

  try {
    disposers.push(service.install());
    bindOptionalService(ctx, 'tools', disposers, targetCtx => registerModeSubagentTools(targetCtx, service));
    bindOptionalService(ctx, 'systemPrompt', disposers, targetCtx => registerPromptSection(targetCtx));
    bindOptionalService(ctx, 'commands', disposers, targetCtx => registerAgentsCommand(targetCtx, service));
  } catch (error) {
    dispose();
    throw error;
  }

  return { service, publicApi, dispose };
}

export function apply(ctx, config = {}) {
  const runtime = createModeSubagentsRuntime(ctx, {
    defaultModel: readVolatile(config.defaultModel, 'inherit'),
    defaultWorkspace: readVolatile(config.defaultWorkspace, 'inherit'),
  });

  ctx.effect(() => () => {
    runtime.dispose();
  }, 'mode-subagents: lifecycle');
}

/**
 * Host entry point for `@local/dsh-boost` (Mode 2: Boost, absorbing `verified-ralph`).
 *
 * Provides `dshBoost` service (`runBoost`, `getStatus`, `listRuns`, `stopRun`)
 * + `boost_run` tool + `/boost` slash command + `local-boost:guidance` prompt section (`2585`)
 * + `local_boost` durable store + `/api/dsh-boost/*` HTTP + `localDshBoost/follow` Typert Remote stream.
 */

import { bindOptionalService, getOptionalService } from './core/shared/cordis-utils.js';
import { BoostStore } from './core/storage/boost-store.js';
import { BoostService } from './core/service/boost-service.js';
import { BoostHttpController } from './core/transport/http-controller.js';
import { registerBoostTool } from './core/agent/tools.js';
import { registerPromptSection } from './core/agent/prompt-section.js';
import { registerBoostCommand } from './core/agent/commands.js';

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

const int = (min, max, fallback) => (S ? S.number().step(1).min(min).max(max).default(fallback) : undefined);

export const name = 'boost';
export const inject = [];
export const provide = ['dshBoost'];

export const Config = S
  ? S.object({
      maxRounds: int(1, 12, 4).volatile(),
      maxWallTimeMs: int(1000, 3_600_000, 1_800_000).volatile(),
      maxDelegatedTokens: int(1000, 10_000_000, 500_000).volatile(),
      workerOutputTokens: int(0, 131_072, 0).volatile(),
      challengerOutputTokens: int(0, 131_072, 0).volatile(),
      checkOutputBytes: int(1024, 131_072, 16_384).volatile(),
      reviewExcerptBytes: int(16_384, 2_097_152, 131_072).volatile(),
      allowAutoWorkspace: S.boolean().default(true).volatile(),
      allowDirtyBaseline: S.boolean().default(true).volatile(),
      allowBinary: S.boolean().default(false).volatile(),
      allowShell: S.boolean().default(true).volatile(),
      requireAcceptanceChecks: S.boolean().default(true).volatile(),
      rollbackOnFailure: S.boolean().default(false).volatile(),
      crossFamilyChallenger: S.boolean().default(true).volatile(),
      workerProvider: S.string().default('').volatile(),
      workerModel: S.string().default('').volatile(),
      workerReasoningEffort: S.string().default('auto').volatile(),
      challengerProvider: S.string().default('').volatile(),
      challengerModel: S.string().default('').volatile(),
      challengerReasoningEffort: S.string().default('auto').volatile(),
      workspaces: S.array(S.object({
        root: S.string().required(),
        checks: S.array(S.object({
          name: S.string().required(),
          command: S.string().required(),
          timeoutMs: int(1000, 600_000, 120_000),
        })).required(),
      })).default([]),
    })
  : undefined;

function registerDshBoostService(ctx, service) {
  const api = {
    runBoost: (opts, signal) => service.runBoost(opts, signal),
    getStatus: runId => service.getStatus(runId),
    listRuns: () => service.listRuns(),
    listActiveRuns: () => service.listActiveRuns(),
    stopRun: runId => service.stopRun(runId),
    get eventBus() { return service.eventBus; },
  };

  if (CordisService && typeof ctx?.provide === 'function') {
    class DshBoostService extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'dshBoost', true);
      }
      runBoost(opts, signal) { return api.runBoost(opts, signal); }
      getStatus(runId) { return api.getStatus(runId); }
      listRuns() { return api.listRuns(); }
      listActiveRuns() { return api.listActiveRuns(); }
      stopRun(runId) { return api.stopRun(runId); }
      get eventBus() { return api.eventBus; }
    }
    new DshBoostService(ctx);
  } else if (ctx && typeof ctx === 'object') {
    if (typeof ctx.provide === 'function') {
      try { ctx.provide('dshBoost', api); } catch {}
    }
    if (typeof ctx.set === 'function') {
      try { ctx.set('dshBoost', api); } catch {}
    }
    if (ctx.fiber === undefined) {
      ctx.dshBoost = api;
    }
  }
  return api;
}

export async function createBoostRuntime(ctx, config = {}, overrides = {}) {
  const storageDomain = getOptionalService(ctx, 'storageDomain');
  const store = overrides.store ?? await BoostStore.open(storageDomain);
  if (overrides.isDisposed?.()) {
    await store.close().catch(() => {});
    return null;
  }

  const service = new BoostService(ctx, config, store);
  const http = new BoostHttpController(service);
  const publicApi = registerDshBoostService(ctx, service);
  const disposers = [];
  let disposed = false;

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    for (const fn of [...disposers].reverse()) {
      try { await fn?.(); } catch {}
    }
    await service.dispose();
  };

  try {
    disposers.push(service.install());
    bindOptionalService(ctx, 'connection', disposers, targetCtx => http.register(targetCtx));
    bindOptionalService(ctx, 'tools', disposers, targetCtx => registerBoostTool(targetCtx, service));
    bindOptionalService(ctx, 'systemPrompt', disposers, targetCtx => registerPromptSection(targetCtx));
    bindOptionalService(ctx, 'commands', disposers, targetCtx => registerBoostCommand(targetCtx, service));
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }

  return { service, publicApi, store, http, dispose };
}

export async function apply(ctx, config = {}) {
  let disposed = false;
  let runtime;
  const ready = Promise.withResolvers();

  ctx.effect(() => async () => {
    disposed = true;
    if (!runtime) await ready.promise;
    return runtime?.dispose();
  }, 'boost: lifecycle');

  try {
    runtime = await createBoostRuntime(ctx, config, { isDisposed: () => disposed });
  } finally {
    ready.resolve();
  }
  if (disposed || !runtime) {
    await runtime?.dispose();
    return;
  }

  let TypertRemoteService = null;
  try {
    const mod = await import('@deepseek-ai/dsh-typert-protocol');
    if (typeof mod?.TypertRemoteService === 'function') {
      TypertRemoteService = mod.TypertRemoteService;
    }
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error;
    }
  }

  if (!disposed && typeof TypertRemoteService === 'function') {
    const { install } = await import('./core/transport/follow.js');
    if (!disposed) {
      install(ctx, {
        eventBus: runtime.service.eventBus,
        baseline: () => runtime.service.getStatus(),
      }, 'localDshBoost', domain => domain.baseline(), TypertRemoteService);
    }
  }
}

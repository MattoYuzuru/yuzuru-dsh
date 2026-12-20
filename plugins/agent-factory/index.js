import { factorySkill, registerPlanner } from './core/agent/planner.js';
/**
 * Host entry point for `@local/dsh-agent-factory`.
 *
 * Composes:
 *  - Per-record durable storage via `@deepseek-ai/dsh-storage-domain` (`local_agent_factory`)
 *  - Live multi-provider/model/effort catalog (`ctx.llm` + `@local/dsh-agent-hub` + `ctx.subagents`)
 *  - Unified fresh-context NodeExecutor + Ralph Loop v2 + Dedicated Integrator + Meta-Orchestrator
 *  - Authenticated Host HTTP + DSH Remote transport (`/api/agent-factory/*`)
 *  - Root-session agent tools (`factory_orchestrate`, `factory_inspect`, `factory_control`)
 *  - Static KV-cache-safe prompt section + dynamic per-session armed-mode directive
 *  - Zero-token `/factory` slash command
 */

import { DomainFactoryRepository } from './core/storage/domain-repository.js';
import { InMemoryFactoryRepository } from './core/storage/repository.js';
import { normalizeSettings } from './core/domain/schemas.js';
import { ModelCatalogService } from './core/catalog/model-catalog.js';
import { NodeExecutor } from './core/execution/node-executor.js';
import { OrchestratorAgent } from './core/execution/orchestrator-agent.js';
import { NarratorService } from './core/execution/narrator-service.js';
import { IntakeEngine } from './core/execution/intake-engine.js';
import { FlowObserver } from './core/execution/flow-observer.js';
import { FactoryService } from './core/service/factory-service.js';
import { FactoryHttpController } from './core/transport/http-controller.js';
import { registerFactoryTools } from './core/agent/tools.js';
import { registerFactoryPromptSections } from './core/agent/prompt-section.js';
import { registerFactoryCommands } from './core/agent/commands.js';

export const name = 'agent-factory';
// Keep `inject` minimal for headless/test compatibility; optional services (`agents`,
// `sessionController`, `agentDefaultModel`, `connection`, `systemPrompt`, `commands`,
// `localModelQuota`) are read dynamically via `ctx.get(...)`.
export const inject = ['jobs', 'storageDomain', 'tools', 'subagents', 'agentPresets', 'workingDirectory', 'shell', 'sandboxPolicy', 'sessionQuery', 'llm'];

const getService = (ctx, key) => (typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]);

export async function createAgentFactoryRuntime(ctx, rawConfig = {}, overrides = {}) {
  const defaults = normalizeSettings(rawConfig);
  const repository = overrides.repository
    ?? (getService(ctx, 'storageDomain')
      ? await DomainFactoryRepository.open(getService(ctx, 'storageDomain'), defaults)
      : new InMemoryFactoryRepository({ initialSettings: defaults }));

  // An unload during open/migration must not attach handlers to a retired fiber.
  if (overrides.isDisposed?.()) {
    await repository.close?.();
    return null;
  }

  const disposers = [];
  let disposal;
  let service = null;

  const dispose = () => (disposal ??= cleanup());
  const cleanup = async () => {
    service?.beginShutdown();
    const errors = [];
    for (const fn of [...disposers].reverse()) {
      try { await fn?.(); } catch (e) { errors.push(e); }
    }
    if (service) {
      try { await service.dispose(); } catch (e) { errors.push(e); }
    } else if (typeof repository?.close === 'function') {
      try { await repository.close(); } catch (e) { errors.push(e); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'agent-factory cleanup failed');
  };

  let catalogService, executor, orchestrator, narratorService, intakeEngine, flowObserver, http;

  const bindOptionalService = (serviceKey, attach) => {
    if (typeof ctx?.inject === 'function') {
      try {
        const fork = ctx.inject([serviceKey], (childCtx) => {
          const off = attach(childCtx);
          if (typeof off === 'function' && typeof childCtx.effect === 'function') {
            childCtx.effect(() => off);
          }
        });
        if (typeof fork?.dispose === 'function') {
          disposers.push(() => fork.dispose());
          return;
        }
      } catch {
        // fall through to direct binding in minimal test contexts
      }
    }
    if (getService(ctx, serviceKey)) {
      const off = attach(ctx);
      if (typeof off === 'function') disposers.push(off);
    }
  };

  try {
    catalogService = overrides.catalogService ?? new ModelCatalogService(ctx);
    executor = overrides.executor ?? new NodeExecutor(ctx, { catalogService, customInvoke: overrides.customInvoke });
    orchestrator = overrides.orchestrator ?? new OrchestratorAgent({ catalogService, executor });
    narratorService = overrides.narratorService ?? new NarratorService(ctx, { catalogService });
    intakeEngine = overrides.intakeEngine ?? new IntakeEngine(ctx, { catalogService, narratorService });
    flowObserver = overrides.flowObserver ?? new FlowObserver({ narratorService, catalogService });
    service = new FactoryService({
      jobs: getService(ctx, 'jobs'),
      repository,
      catalogService,
      executor,
      orchestrator,
      narratorService,
      intakeEngine,
      flowObserver,
      ctx,
    });
    http = new FactoryHttpController(service);

    disposers.push(registerFactoryTools(ctx, service));
    disposers.push(registerPlanner(ctx, service));
    bindOptionalService('skills', childCtx => getService(childCtx, 'skills')?.register?.(factorySkill));

    // Bind optional Host services reactively via `ctx.inject` when available so hot-reloads
    // cleanly tear down and re-bind across headless, web, and desktop profiles.
    bindOptionalService('connection', childCtx => http.register(childCtx));
    bindOptionalService('systemPrompt', childCtx => registerFactoryPromptSections(childCtx, service));
    bindOptionalService('commands', childCtx => registerFactoryCommands(childCtx, service));
    bindOptionalService('localModelQuota', (childCtx) => {
      const svc = getService(childCtx, 'localModelQuota');
      catalogService.setQuotaService(svc);
      return () => catalogService.setQuotaService(null);
    });
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }

  return {
    repository,
    catalogService,
    executor,
    orchestrator,
    narratorService,
    intakeEngine,
    flowObserver,
    service,
    http,
    dispose,
  };
}

export async function apply(ctx, config = {}) {
  let disposed = false
  let runtime
  // Join just the open/registration phase, not apply() or its own disposal.
  const ready = Promise.withResolvers()
  ctx.effect(() => async () => {
    disposed = true
    if (!runtime) await ready.promise
    return runtime?.dispose()
  }, 'agent-factory: lifecycle')
  try {
    runtime = await createAgentFactoryRuntime(ctx, config, { isDisposed: () => disposed })
  } finally {
    ready.resolve()
  }
  if (disposed) return runtime?.dispose()
  const [{ install }, { TypertRemoteService }] = await Promise.all([
    import('./core/transport/follow.js'), import('@deepseek-ai/dsh-typert-protocol'),
  ])
  if (!disposed) install(ctx, runtime.service, 'localAgentFactory', () => ({}), TypertRemoteService)
}

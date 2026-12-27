import { Service } from '@deepseek-ai/cordis';
import schema from '@deepseek-ai/schemastery';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createVoiceService, ENDPOINTS, strictObject } from './runtime/service.js';
import { ANALYZER_PRESET } from './runtime/analyzer.js';
import { routeHandler } from './runtime/transport.js';

export const inject = ['connection', 'sessions', 'workingDirectory', 'workspaceRegistry', 'sessionQuery', 'storageDomain', 'agents', 'agentPresets', 'agentDefaultModel', 'llm', 'tools'];
export const Config = schema.object({
  cliPath: schema.string().default('/opt/homebrew/bin/whisper-cli'),
  serverPath: schema.string().default('/opt/homebrew/bin/whisper-server'),
  modelPath: schema.string().default(join(homedir(), '.dsh/speech-to-text/models/ggml-large-v3-turbo.bin')),
  timeoutMs: schema.natural().min(1000).max(600000).default(120000),
  maxAudioSeconds: schema.number().min(1).max(120).default(120)
});
const spec = defineDomain({ name: 'local_voice_whisper', version: 1, tables: {
  records: domainTable(z.object({ schemaVersion: z.literal(1), payload: z.unknown() }))
} });
class LocalVoice extends Service {
  constructor(ctx, api) { super(ctx, 'localVoice'); this.api = api; }
  status(request) { return this.api.status(request); }
  composerStatus(request) { return this.api.composerStatus ? this.api.composerStatus(request) : this.api.status({ ...(request ?? {}), mode: 'composer' }); }
  dispatch(...args) { return this.api.dispatch(...args); }
  transcribeCallChunk(request, signal) { return this.api.transcribeCallChunk(request, signal); }
  prepareModel(modelId, signal) { return this.api.prepareModel(modelId, signal); }
}
export async function apply(ctx, config) {
  const domain = await ctx.storageDomain.open(spec); const records = domain.table('records');
  let api, removePreset, unregister, removeTool, closing;
  const lifetime = new AbortController(); const ownership = { pending: new Set(), closing: false }; const removeRoutes = [];
  const cleanup = () => closing ??= (async () => {
    ownership.closing = true; lifetime.abort(); const errors = [];
    const settle = async operation => { try { await operation(); } catch (error) { errors.push(error); } };
    await settle(async () => removeTool?.());
    const unregistering = Promise.resolve().then(() => unregister?.());
    // Observe rejection immediately while other resources drain.
    unregistering.catch(() => {});
    await Promise.all(removeRoutes.map(dispose => settle(dispose)));
    await Promise.allSettled([...ownership.pending]);
    await settle(async () => api?.dispose());
    await settle(() => unregistering);
    await settle(async () => removePreset?.());
    await settle(async () => domain.close());
    if (errors.length) throw new AggregateError(errors, 'Voice plugin cleanup failed');
  })();
  try {
    api = await createVoiceService(ctx, {
      config,
      loadState: async () => records.get('vocabulary')?.payload ?? null,
      saveState: async payload => records.put('vocabulary', { schemaVersion: 1, payload }),
      loadSettings: async () => records.get('preferences')?.payload ?? null,
      saveSettings: async payload => records.put('preferences', { schemaVersion: 1, payload }),
      loadLog: async () => records.get('dictations')?.payload ?? null,
      saveLog: async payload => records.put('dictations', { schemaVersion: 1, payload }),
      loadAudits: async () => records.get('audits')?.payload ?? null,
      saveAudits: async payload => records.put('audits', { schemaVersion: 1, payload })
    });
    removePreset = await ctx.agentPresets.register({ id: ANALYZER_PRESET, plugins: [] });
    new LocalVoice(ctx, api);
    const checkHealth = (opts) => api.engineHealth ? api.engineHealth(opts) : api.engine.health();
    let lastHealth = await checkHealth(); // stat only on active sttModelId; never model load / preparation.
    // DSH 0.3 follows readiness changes. Share a single filesystem probe
    // across simultaneous prepare requests and drain it during disposal.
    const listeners = new Set();
    let probe;
    const updateHealth = next => {
      if (ownership.closing || Boolean(next?.ready) === Boolean(lastHealth?.ready)) return;
      lastHealth = next;
      for (const listener of listeners) listener();
    };
    const bindOptionalService = (serviceName, bindFn) => {
      const isCordis = typeof ctx.get === 'function';
      const service = isCordis ? ctx.get(serviceName) : ctx[serviceName];
      if (service) return bindFn(service);
      if (typeof ctx.inject === 'function') {
        try {
          const fork = ctx.inject([serviceName], childCtx => {
            const target = typeof childCtx.get === 'function' ? childCtx.get(serviceName) : childCtx[serviceName];
            if (!target) return;
            const off = bindFn(target);
            if (typeof off === 'function') childCtx.effect?.(() => off);
          });
          if (typeof fork?.dispose === 'function') return () => fork.dispose();
        } catch { /* optional service absent */ }
      }
      return undefined;
    };

    unregister = bindOptionalService('speechToText', sttService => sttService.register({
        info: { id: 'whisper-local', name: 'Local Voice · Multi-Engine', location: 'host-local', languages: ['auto', 'ru', 'en'] },
        preparation: {
          snapshot: () => lastHealth?.ready ? { phase: 'ready' } : { phase: 'failed', message: 'Local speech runtime or model is unavailable' },
          subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
          },
          prepare() {
            if (ownership.closing || probe) return;
            probe = Promise.resolve().then(() => checkHealth({ fresh: true }))
              .then(updateHealth, () => updateHealth({ ready: false }))
              .finally(() => { ownership.pending.delete(probe); probe = undefined; });
            ownership.pending.add(probe);
            probe.catch(() => {});
          },
          cancel: async () => { await probe; }
        },
        transcribe: async (input, signal) => {
          const active = api.activeSttOptions?.() ?? {};
          const { hints, prompt } = api.globalPromptBundle
            ? await api.globalPromptBundle()
            : { hints: await api.globalHints(), prompt: (await api.globalPrompt?.()) ?? '' };
          const rawResult = await api.engine.transcribe({ ...input, ...active, hints, prompt }, signal);
          return typeof api.finalizeTranscript === 'function' ? api.finalizeTranscript(rawResult) : rawResult;
        }
      }));
    for (const endpoint of ENDPOINTS) removeRoutes.push(ctx.connection.fetch.register({ path: `/api/${endpoint}`, methods: ['POST'], requestBody: 'buffered', fetch: routeHandler(api, endpoint, lifetime.signal, ownership) }));
    removeTool = ctx.tools.register({
        name: 'voice_vocabulary', description: 'Read the current project voice vocabulary or propose terms for human review. Cannot approve entries, read other projects, change settings, access microphone, or start history analysis.',
        parameters: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'propose'] }, expectedRevision: { type: 'integer', minimum: 0 }, requestId: { type: 'string', maxLength: 160 }, candidates: { type: 'array', maxItems: 30, items: { type: 'object', properties: { canonical: { type: 'string', maxLength: 120 }, aliases: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 120 } }, kind: { type: 'string', enum: ['term', 'proper_name', 'acronym', 'code_symbol', 'correction', 'uncertain'] } }, required: ['canonical'], additionalProperties: false } } }, required: ['action'], additionalProperties: false },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        isConcurrencySafe: args => args?.action === 'get',
        async execute(args, exec) {
          strictObject(args, ['action', 'expectedRevision', 'requestId', 'candidates']);
          if (!exec.agent?.id || !['get', 'propose'].includes(args.action)) throw new Error('Vocabulary proposals require the current agent scope');
          return api.dispatch('localVoice/dictionary', { operation: args.action === 'get' ? 'get' : 'stage', expectedRevision: args.expectedRevision, requestId: args.requestId, candidates: args.candidates }, exec.signal, { kind: 'tool', sessionId: exec.agent.id });
        }
      });
    ctx.effect(() => cleanup);
  } catch (error) { try { await cleanup(); } catch (cleanupError) { error.cleanupError = cleanupError; } throw error; }
}

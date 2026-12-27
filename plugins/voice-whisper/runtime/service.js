import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  VocabularyStore, DictationLog, buildWhisperPrompt, rankTermsForPrompt, rankTermsForTranscript, normalizeWithEntries,
  filterSttHallucination, validateWav,
  AUDIT_LIMITS, prepareAuditData, planBatches, runAudit, scopeKey, validateContextText,
  POST_PROCESS_MODES, POST_PROCESS_BACKENDS, buildChatContextSnippet,
  listPresetPacks, getPresetItems
} from '../core/index.js';
import { createAnalyzer } from './analyzer.js';
import { RuntimeManager } from './runtime-manager.js';
import { LocalLlmRuntime } from './llm-runtime.js';

export const ENDPOINTS = new Set(['status', 'composerStatus', 'settings', 'dictionary', 'audit', 'transcribe', 'journal', 'runtime', 'polish'].map(name => `localVoice/${name}`));
const AUDIT_SCOPES = new Set(['new', '30d', 'all', 'selected']);
const HOTKEYS = new Set(['option', 'right-option', 'double-option', 'right-cmd', 'alt-space', 'ctrl-shift-space', 'off']);
const EFFORT_RE = /^[a-z0-9_-]{1,32}$/i;
const PARAKEET_MODES = new Set(['greedy', 'beam-boost']);
const GIGAAM_LANG_MODES = new Set(['auto', 'follow']);
const KEEP_ALIVE_RE = /^(?:0|\d+[smh])$/i;
const REMIND_AFTER_DICTATIONS = 30;
const ESTIMATE_TTL_MS = 90000;
const MAX_AUDIT_HISTORY = 15;

const projectKey = root => createHash('sha256').update(root).digest('hex').slice(0, 24);
const getOptionalService = (ctx, name) => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]);
const DEFAULT_LOCAL_PROVIDERS = Object.freeze([{ id: 'whisper-local', name: 'Local Voice · Multi-Engine', languages: ['auto', 'ru', 'en'] }]);
const fail = (code, message) => { const error = new Error(message); error.code = `voice/${code}`; throw error; };
export function strictObject(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('invalid-input', 'Expected a plain request object');
  if (Object.keys(value).some(key => !keys.includes(key) || ['__proto__', 'prototype', 'constructor'].includes(key))) fail('invalid-input', 'Unknown request field');
  return value;
}
const str = (value, max = 200) => typeof value === 'string' && value.length > 0 && value.length <= max;
const requestId = value => { if (typeof value !== 'string' || !/^[\w:-]{1,80}$/u.test(value)) fail('invalid-input', 'A bounded ASCII requestId is required'); return value; };
const clampBudget = value => {
  if (!Number.isSafeInteger(value) || value < AUDIT_LIMITS.minBudget || value > AUDIT_LIMITS.maxBudget) {
    fail('invalid-input', `Token budget must be between ${AUDIT_LIMITS.minBudget} and ${AUDIT_LIMITS.maxBudget}`);
  }
  return value;
};
const validateGgufPath = value => {
  if (typeof value !== 'string' || value.length > 500 || value.includes('\0')) {
    fail('invalid-input', 'Invalid GGUF path');
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (!path.isAbsolute(trimmed) || !trimmed.toLowerCase().endsWith('.gguf')) {
    fail('invalid-input', 'GGUF path must be an absolute path ending with .gguf');
  }
  return trimmed;
};

export async function createVoiceService(ctx, {
  config, loadState, saveState, loadSettings, saveSettings,
  loadLog, saveLog, loadAudits, saveAudits,
  engine: suppliedEngine, llmRuntime: suppliedLlmRuntime, invokeModel: suppliedInvokeModel, resolvePath = realpath, now = Date.now
}) {
  const managedRuntime = !suppliedEngine;
  const engine = suppliedEngine ?? new RuntimeManager({ config, maxAudioSeconds: config.maxAudioSeconds, now });
  const hasDshLlm = () => typeof getOptionalService(ctx, 'llm')?.prepareCall === 'function';
  const dshLlmPolish = async ({ messages, model: modelSpec, maxTokens, timeoutMs }, signal) => {
    const llmService = getOptionalService(ctx, 'llm');
    if (typeof llmService?.prepareCall !== 'function') {
      throw new Error('dsh-llm-unavailable');
    }
    let provider = '';
    let model = '';
    const spec = String(modelSpec ?? '').trim();
    const sep = spec.indexOf('::');
    if (sep > 0) {
      provider = spec.slice(0, sep);
      model = spec.slice(sep + 2);
    } else {
      const def = getOptionalService(ctx, 'agentDefaultModel')?.currentSelection?.() ?? {};
      provider = def.provider ?? '';
      model = spec && spec !== 'qwen3.5:4b' ? spec : (def.model ?? '');
    }
    if (!provider || !model) {
      const providers = llmService.listProviders?.() ?? [];
      for (const p of providers) {
        const list = await llmService.listModels?.(p.id).catch(() => []);
        if (list?.length) { provider = p.id; model = list[0].id; break; }
      }
    }
    if (!provider || !model) throw new Error('dsh-llm-unavailable');

    const local = new AbortController();
    const combined = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
    const timer = setTimeout(() => local.abort(new Error('Super-Edit deadline exceeded')), timeoutMs ?? 30000);
    try {
      const prepared = await llmService.prepareCall({ provider, model }, combined, (controls, info) => {
        const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [];
        const fastEffort = efforts.find(e => /^(?:off|none|minimal|low)$/i.test(e.id));
        const next = { ...controls, maxTokens: Math.max(128, Math.min(2400, maxTokens ?? 1024)) };
        if (fastEffort) next.reasoningEffort = fastEffort.id;
        else delete next.reasoningEffort;
        return next;
      });
      if (typeof prepared?.stream !== 'function') throw new Error('dsh-llm-unavailable');
      const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      const reqMessages = messages.filter(m => m.role !== 'system').map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: [{ type: 'text', text: String(m.content ?? '') }]
      }));
      let text = '';
      let evalTokens = null;
      for await (const chunk of prepared.stream({ ...prepared.config, system, messages: reqMessages, signal: combined })) {
        combined.throwIfAborted();
        if (!chunk || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk.type === 'usage' && Number.isFinite(chunk.usage?.outputTokens)) evalTokens = chunk.usage.outputTokens;
      }
      return { text, evalTokens };
    } finally {
      clearTimeout(timer);
    }
  };
  const llmRuntime = suppliedLlmRuntime ?? (managedRuntime ? new LocalLlmRuntime({ dshLlmPolish, hasDshLlm }) : null);
  const store = new VocabularyStore({ load: loadState, save: saveState });
  let memLog = null;
  const log = new DictationLog({
    load: loadLog ?? (async () => memLog),
    save: saveLog ?? (async payload => { memLog = structuredClone(payload); }),
    now
  });
  const postProcessDefaults = {
    mode: 'off',
    backend: 'ollama',
    model: 'qwen3.5:4b',
    ggufPath: '',
    keepAlive: '5m',
    useChatContext: true
  };
  const settingsDefaults = {
    revision: 0, language: 'ru', providerId: 'whisper-local', hotkey: 'option',
    keepDictationLog: true, auditTokenBudget: AUDIT_LIMITS.defaultBudget, auditReasoningEffort: 'auto', model: {}, lastAuditAt: 0,
    sttModelId: 'whisper-turbo',
    sttIdleUnloadMs: 600000,
    whisperCarryPrompt: true,
    parakeetDecodeMode: 'greedy',
    parakeetBoostWeight: 2.0,
    fluidCleanMode: false,
    gigaamLanguage: 'auto',
    postProcess: { ...postProcessDefaults }
  };
  const loadedSettings = await loadSettings?.() ?? {};
  const loadedPP = loadedSettings?.postProcess && typeof loadedSettings.postProcess === 'object' ? loadedSettings.postProcess : {};
  let settings = {
    ...settingsDefaults,
    ...loadedSettings,
    hotkey: HOTKEYS.has(loadedSettings?.hotkey) ? loadedSettings.hotkey : 'option',
    keepDictationLog: loadedSettings?.keepDictationLog !== false,
    auditTokenBudget: Number.isSafeInteger(loadedSettings?.auditTokenBudget)
      ? Math.max(AUDIT_LIMITS.minBudget, Math.min(AUDIT_LIMITS.maxBudget, loadedSettings.auditTokenBudget))
      : AUDIT_LIMITS.defaultBudget,
    auditReasoningEffort: typeof loadedSettings?.auditReasoningEffort === 'string' && EFFORT_RE.test(loadedSettings.auditReasoningEffort)
      ? loadedSettings.auditReasoningEffort : 'auto',
    lastAuditAt: Number.isFinite(loadedSettings?.lastAuditAt) ? loadedSettings.lastAuditAt : 0,
    model: loadedSettings?.model && typeof loadedSettings.model === 'object' ? { ...loadedSettings.model } : {},
    sttModelId: typeof loadedSettings?.sttModelId === 'string' && loadedSettings.sttModelId.trim() ? loadedSettings.sttModelId.trim() : 'whisper-turbo',
    sttIdleUnloadMs: Number.isSafeInteger(loadedSettings?.sttIdleUnloadMs) && loadedSettings.sttIdleUnloadMs >= 0 && loadedSettings.sttIdleUnloadMs <= 3600000 ? loadedSettings.sttIdleUnloadMs : 600000,
    whisperCarryPrompt: loadedSettings?.whisperCarryPrompt !== false,
    parakeetDecodeMode: PARAKEET_MODES.has(loadedSettings?.parakeetDecodeMode) ? loadedSettings.parakeetDecodeMode : 'greedy',
    parakeetBoostWeight: Number.isFinite(loadedSettings?.parakeetBoostWeight) ? Math.max(0.5, Math.min(4.0, loadedSettings.parakeetBoostWeight)) : 2.0,
    fluidCleanMode: Boolean(loadedSettings?.fluidCleanMode),
    gigaamLanguage: GIGAAM_LANG_MODES.has(loadedSettings?.gigaamLanguage) ? loadedSettings.gigaamLanguage : 'auto',
    postProcess: {
      mode: POST_PROCESS_MODES.includes(loadedPP.mode) ? loadedPP.mode : 'off',
      backend: POST_PROCESS_BACKENDS.includes(loadedPP.backend) ? loadedPP.backend : 'ollama',
      model: typeof loadedPP.model === 'string' && loadedPP.model.trim() ? loadedPP.model.trim() : postProcessDefaults.model,
      ggufPath: typeof loadedPP.ggufPath === 'string' ? loadedPP.ggufPath.trim() : '',
      keepAlive: KEEP_ALIVE_RE.test(String(loadedPP.keepAlive ?? '')) ? String(loadedPP.keepAlive) : '5m',
      useChatContext: loadedPP.useChatContext !== false
    }
  };
  if (typeof engine.setIdleUnloadMs === 'function') engine.setIdleUnloadMs(settings.sttIdleUnloadMs);
  const loadedAudits = await loadAudits?.();
  let audits = Array.isArray(loadedAudits) ? loadedAudits.slice(0, MAX_AUDIT_HISTORY) : [];
  let settingQueue = Promise.resolve();
  let auditStoreQueue = Promise.resolve();
  const jobs = new Map();
  const modelCalls = new Set();
  const knownProjects = new Map();
  const realpathCache = new Map();
  const lifetime = new AbortController();
  let estimateCache = null;

  // Ready without cloning the full 260 KB vocabulary state during DSH startup apply().
  await store.ready();
  await log.ready().catch(() => {});

  function projects() {
    for (const workspace of ctx.workspaceRegistry.list()) {
      knownProjects.set(projectKey(workspace.path), {
        id: projectKey(workspace.path), workspaceId: workspace.id, path: workspace.path, title: workspace.title, updatedAt: workspace.updatedAt
      });
    }
    return [...knownProjects.values()].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))).map(item => ({ ...item }));
  }

  async function cachedRealpath(cwd) {
    const cached = realpathCache.get(cwd);
    if (cached && now() - cached.at < 60000) return cached.root;
    const root = await resolvePath(cwd);
    if (realpathCache.size >= 256) realpathCache.delete(realpathCache.keys().next().value);
    realpathCache.set(cwd, { root, at: now() });
    return root;
  }

  async function projectForSession(sessionId) {
    if (!str(sessionId, 200)) fail('scope', 'A live session identity is required');
    const session = ctx.sessions.get(sessionId); if (!session) fail('scope', 'The session is not live');
    const cwd = ctx.workingDirectory.get(session); if (!cwd) fail('scope', 'Choose a project directory first');
    const root = await cachedRealpath(cwd); const workspace = await ctx.workspaceRegistry.resolveByPath(root);
    const item = { id: projectKey(root), workspaceId: workspace?.id ?? null, path: root, title: workspace?.title ?? path.basename(root), updatedAt: workspace?.updatedAt ?? '' };
    knownProjects.set(item.id, item); return item;
  }

  async function scopeFor(request, caller) {
    if (caller.kind === 'tool') return { projectId: (await projectForSession(caller.sessionId)).id };
    if (request.global === true) return { global: true };
    if (request.sessionId) return { projectId: (await projectForSession(request.sessionId)).id };
    projects(); if (!str(request.projectId, 100) || !knownProjects.has(request.projectId)) fail('scope', 'Select an existing project');
    return { projectId: request.projectId };
  }

  const inScope = (entry, scope) => scope.global ? entry.scope?.global === true : entry.scope?.projectId === scope.projectId;
  const scopeMatches = (itemScope, targetScope) => targetScope.global ? itemScope?.global === true : itemScope?.projectId === targetScope.projectId;
  const scopedChange = (change, scope) => {
    const scopes = Array.isArray(change.scopes) && change.scopes.length
      ? change.scopes
      : [change.before?.scope, change.after?.scope].filter(Boolean);
    return scopes.length > 0 && scopes.every(itemScope => scopeMatches(itemScope, scope));
  };
  const scopedContextChange = (change, scope) => change.key === scopeKey(scope);

  function view(state, scope, { includeGlobal = false, all = false, callerKind = 'ui' } = {}) {
    const visible = callerKind === 'ui' && all
      ? [...state.entries]
      : callerKind === 'ui' && includeGlobal && !scope.global
        ? state.entries.filter(entry => inScope(entry, scope) || entry.scope?.global === true)
        : state.entries.filter(entry => inScope(entry, scope));
    const contexts = {
      own: state.contexts?.[scopeKey(scope)]?.text ?? '',
      ...(callerKind === 'ui' ? { global: state.contexts?.global?.text ?? '' } : {})
    };
    const journal = state.journal
      .filter(record => {
        const hasEntries = record.changes.length > 0;
        const hasContexts = (record.contextChanges?.length ?? 0) > 0;
        if (!hasEntries && !hasContexts) return false;
        return record.changes.every(change => scopedChange(change, scope))
          && (record.contextChanges ?? []).every(change => scopedContextChange(change, scope));
      })
      .slice(-30)
      .map(({ id, action, revision, at, undoneBy, changes, contextChanges }) => ({
        id, action, revision, at, ...(undoneBy === undefined ? {} : { undoneBy }),
        count: changes.length + (contextChanges?.length ?? 0)
      }));
    return { schemaVersion: 1, revision: state.revision, scope, entries: visible, contexts, journal };
  }

  function defaultModel() {
    const def = getOptionalService(ctx, 'agentDefaultModel')?.currentSelection?.() ?? {};
    return { provider: settings.model?.provider || def.provider || '', model: settings.model?.model || def.model || '' };
  }

  async function listAvailableModels() {
    const llmService = getOptionalService(ctx, 'llm');
    if (!llmService?.listProviders || !llmService?.listModels) return [];
    const providers = llmService.listProviders() ?? [];
    const perProvider = await Promise.all(providers.map(async provider => {
      try {
        const models = await llmService.listModels(provider.id);
        const valid = (models ?? []).filter(item => Boolean(item?.id));
        return Promise.all(valid.map(async item => {
          let efforts = null, defaultEffort = null;
          if (typeof llmService.resolveModelInfo === 'function') {
            try {
              const info = await llmService.resolveModelInfo(provider.id, item.id);
              if (Array.isArray(info?.reasoning?.efforts) && info.reasoning.efforts.length) {
                efforts = info.reasoning.efforts.map(e => ({ id: e.id, name: e.name ?? e.id }));
                defaultEffort = info.reasoning.defaultEffort ?? null;
              }
            } catch { /* metadata lookup is best-effort */ }
          }
          return {
            provider: provider.id, providerName: provider.name ?? provider.id,
            id: item.id, name: item.name ?? item.id,
            ...(efforts ? { efforts, defaultEffort } : {})
          };
        }));
      } catch { return []; }
    }));
    return perProvider.flat();
  }

  function listSttProviders() {
    const stt = getOptionalService(ctx, 'speechToText');
    const list = stt?.listProviders?.();
    return Array.isArray(list) && list.length ? list : [...DEFAULT_LOCAL_PROVIDERS];
  }

  function persistAudits(next) {
    audits = next.slice(0, MAX_AUDIT_HISTORY);
    if (!saveAudits) return Promise.resolve();
    const op = auditStoreQueue.then(() => saveAudits(structuredClone(audits)));
    auditStoreQueue = op.catch(() => {});
    return op;
  }

  function persistSettingsPatch(patch) {
    const op = settingQueue.then(async () => {
      const next = { ...settings, ...patch, revision: settings.revision + 1 };
      await saveSettings?.(next);
      settings = next;
      return structuredClone(settings);
    });
    settingQueue = op.catch(() => {});
    return op;
  }

  function engineOptions() {
    return {
      carryInitialPrompt: settings.whisperCarryPrompt,
      decodeMode: settings.parakeetDecodeMode,
      boostWeight: settings.parakeetBoostWeight,
      cleanMode: settings.fluidCleanMode,
      gigaamLanguage: settings.gigaamLanguage
    };
  }

  function presetPackStats(entries = []) {
    const basePacks = listPresetPacks();
    return basePacks.map(pack => {
      const tag = `preset:${pack.id}`;
      let installedCount = 0, removableCount = 0, editedCount = 0;
      for (const entry of entries) {
        if (!Array.isArray(entry.sourceRefs) || !entry.sourceRefs.includes(tag)) continue;
        if (entry.status === 'rejected') continue;
        installedCount++;
        const untouched = Boolean(entry.scope?.global) && entry.sourceRefs.every(ref => ref.startsWith('preset:'));
        if (untouched) removableCount++;
        else editedCount++;
      }
      return { ...pack, installedCount, removableCount, editedCount };
    });
  }

  function engineHealth({ fresh = false } = {}) {
    if (typeof engine.quickHealth === 'function') {
      return engine.quickHealth(settings.sttModelId, engineOptions(), { fresh });
    }
    return engine.health(settings.sttModelId, engineOptions());
  }

  /** Ultra-fast status for the chat composer widget (<2ms: zero /bin/ps, zero Ollama HTTP, zero full-catalog scan, zero vocab clone). */
  async function composerStatus(request = {}) {
    strictObject(request, ['sessionId', 'fresh']);
    const [currentProject, health] = await Promise.all([
      request.sessionId ? projectForSession(request.sessionId) : Promise.resolve(null),
      engineHealth({ fresh: request.fresh === true })
    ]);
    return {
      schemaVersion: 1,
      mode: 'composer',
      currentProject,
      engine: { ready: Boolean(health?.ready), modelId: health?.modelId ?? settings.sttModelId },
      settings: {
        revision: settings.revision,
        providerId: settings.providerId,
        language: settings.language,
        hotkey: settings.hotkey,
        sttModelId: settings.sttModelId,
        postProcess: { mode: settings.postProcess.mode }
      },
      audio: { sampleRate: 16000, channels: 1, maxSeconds: config.maxAudioSeconds }
    };
  }

  async function status(request = {}) {
    strictObject(request, ['sessionId', 'mode', 'fresh']);
    if (request.mode === 'composer') {
      return composerStatus({
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
        ...(request.fresh !== undefined ? { fresh: request.fresh } : {})
      });
    }
    if (request.mode !== undefined && request.mode !== 'full') {
      fail('invalid-input', 'Unknown status mode');
    }
    const currentProject = request.sessionId ? await projectForSession(request.sessionId) : null;
    const [catalog, runtimeState, postProcessStatus, models, logBundle, vocabSnap] = await Promise.all([
      typeof engine.catalog === 'function' ? engine.catalog() : Promise.resolve([]),
      typeof engine.runtimeStatus === 'function' ? engine.runtimeStatus() : Promise.resolve(null),
      llmRuntime ? llmRuntime.status().catch(() => null) : Promise.resolve(null),
      listAvailableModels(),
      log.statusBundle({ since: settings.lastAuditAt, days: 90 }).catch(() => ({
        segments: 0,
        sinceLastAudit: { dictations: 0, seconds: 0, fixes: 0, fixedDictations: 0, topFixes: [] },
        analytics: null
      })),
      store.snapshot().catch(() => ({ entries: [] }))
    ]);
    const engineHealthResult = typeof engine.catalog === 'function'
      ? await engine.health(settings.sttModelId, engineOptions(), { catalog, runtime: runtimeState })
      : await engine.health(settings.sttModelId, engineOptions());
    return {
      schemaVersion: 1,
      engine: engineHealthResult,
      catalog,
      runtime: runtimeState,
      postProcessStatus,
      currentProject,
      projects: projects(),
      providers: listSttProviders(),
      models,
      settings: structuredClone(settings),
      model: defaultModel(),
      audio: { sampleRate: 16000, channels: 1, maxSeconds: config.maxAudioSeconds },
      inference: typeof engine.runtimeStatus === 'function' ? 'local-warm-runtime-manager' : 'local-cold-cli-per-recording',
      microphoneOnMount: false,
      activeJobs: [...jobs.values()].filter(job => ['queued', 'running'].includes(job.status)).map(publicJob),
      journal: {
        enabled: settings.keepDictationLog,
        segments: logBundle.segments,
        sinceLastAudit: logBundle.sinceLastAudit,
        remind: logBundle.sinceLastAudit.dictations >= REMIND_AFTER_DICTATIONS
      },
      analytics: logBundle.analytics,
      presetPacks: presetPackStats(vocabSnap.entries),
      audits: structuredClone(audits)
    };
  }

  async function updateSettings(request, caller) {
    if (caller.kind !== 'ui') fail('user-only', 'Settings can only be changed from the user interface');
    strictObject(request, [
      'expectedRevision', 'language', 'providerId', 'hotkey', 'keepDictationLog', 'auditTokenBudget', 'auditReasoningEffort', 'model',
      'sttModelId', 'sttIdleUnloadMs', 'whisperCarryPrompt', 'parakeetDecodeMode', 'parakeetBoostWeight',
      'fluidCleanMode', 'gigaamLanguage', 'postProcess'
    ]);
    const operation = settingQueue.then(async () => {
      if (request.expectedRevision !== settings.revision) fail('stale-revision', 'Settings changed; refresh and review again');
      const next = { ...settings, postProcess: { ...settings.postProcess } };
      if (request.providerId !== undefined) {
        if (!listSttProviders().some(p => p.id === request.providerId)) fail('invalid-input', 'Unknown recognizer');
        next.providerId = request.providerId;
      }
      if (request.language !== undefined) {
        if (!str(request.language, 12) || !listSttProviders().find(p => p.id === next.providerId)?.languages.includes(request.language)) {
          fail('invalid-input', 'The recognizer does not support this language');
        }
        next.language = request.language;
      }
      if (!listSttProviders().find(p => p.id === next.providerId)?.languages.includes(next.language)) {
        fail('invalid-input', 'Select a language supported by this recognizer');
      }
      if (request.hotkey !== undefined) {
        if (!HOTKEYS.has(request.hotkey)) fail('invalid-input', 'Unknown hotkey mode');
        next.hotkey = request.hotkey;
      }
      if (request.keepDictationLog !== undefined) {
        if (typeof request.keepDictationLog !== 'boolean') fail('invalid-input', 'keepDictationLog must be boolean');
        next.keepDictationLog = request.keepDictationLog;
      }
      if (request.auditTokenBudget !== undefined) next.auditTokenBudget = clampBudget(request.auditTokenBudget);
      if (request.auditReasoningEffort !== undefined) {
        if (typeof request.auditReasoningEffort !== 'string' || !EFFORT_RE.test(request.auditReasoningEffort)) fail('invalid-input', 'Invalid audit reasoning effort');
        next.auditReasoningEffort = request.auditReasoningEffort;
      }
      if (request.model !== undefined) {
        strictObject(request.model, ['provider', 'model']);
        if (!str(request.model.provider) || !str(request.model.model)) fail('invalid-input', 'Explicit audit provider and model are required');
        next.model = { provider: request.model.provider, model: request.model.model };
      }
      if (request.sttModelId !== undefined) {
        if (!str(request.sttModelId, 80)) fail('invalid-input', 'Invalid STT model identifier');
        if (typeof engine.catalog === 'function') {
          const items = await engine.catalog();
          if (!items.some(item => item.id === request.sttModelId)) fail('invalid-input', 'Unknown STT model');
        }
        next.sttModelId = request.sttModelId;
      }
      if (request.sttIdleUnloadMs !== undefined) {
        if (!Number.isSafeInteger(request.sttIdleUnloadMs) || request.sttIdleUnloadMs < 0 || request.sttIdleUnloadMs > 3600000) {
          fail('invalid-input', 'Invalid idle unload timeout');
        }
        next.sttIdleUnloadMs = request.sttIdleUnloadMs;
      }
      if (request.whisperCarryPrompt !== undefined) {
        if (typeof request.whisperCarryPrompt !== 'boolean') fail('invalid-input', 'whisperCarryPrompt must be boolean');
        next.whisperCarryPrompt = request.whisperCarryPrompt;
      }
      if (request.parakeetDecodeMode !== undefined) {
        if (!PARAKEET_MODES.has(request.parakeetDecodeMode)) fail('invalid-input', 'Unknown Parakeet decode mode');
        next.parakeetDecodeMode = request.parakeetDecodeMode;
      }
      if (request.parakeetBoostWeight !== undefined) {
        if (!Number.isFinite(request.parakeetBoostWeight) || request.parakeetBoostWeight < 0.5 || request.parakeetBoostWeight > 4.0) {
          fail('invalid-input', 'Parakeet boost weight must be between 0.5 and 4.0');
        }
        next.parakeetBoostWeight = Math.round(request.parakeetBoostWeight * 10) / 10;
      }
      if (request.fluidCleanMode !== undefined) {
        if (typeof request.fluidCleanMode !== 'boolean') fail('invalid-input', 'fluidCleanMode must be boolean');
        next.fluidCleanMode = request.fluidCleanMode;
      }
      if (request.gigaamLanguage !== undefined) {
        if (!GIGAAM_LANG_MODES.has(request.gigaamLanguage)) fail('invalid-input', 'Unknown GigaAM language mode');
        next.gigaamLanguage = request.gigaamLanguage;
      }
      if (request.postProcess !== undefined) {
        strictObject(request.postProcess, ['mode', 'backend', 'model', 'ggufPath', 'keepAlive', 'useChatContext']);
        if (request.postProcess.mode !== undefined) {
          if (!POST_PROCESS_MODES.includes(request.postProcess.mode)) fail('invalid-input', 'Unknown post-process mode');
          next.postProcess.mode = request.postProcess.mode;
        }
        if (request.postProcess.backend !== undefined) {
          if (!POST_PROCESS_BACKENDS.includes(request.postProcess.backend)) fail('invalid-input', 'Unknown post-process backend');
          next.postProcess.backend = request.postProcess.backend;
        }
        if (request.postProcess.model !== undefined) {
          if (typeof request.postProcess.model !== 'string' || request.postProcess.model.length > 160) fail('invalid-input', 'Invalid post-process model');
          next.postProcess.model = request.postProcess.model.trim();
        }
        if (request.postProcess.ggufPath !== undefined) {
          next.postProcess.ggufPath = validateGgufPath(request.postProcess.ggufPath);
        }
        if (request.postProcess.keepAlive !== undefined) {
          if (!KEEP_ALIVE_RE.test(String(request.postProcess.keepAlive))) fail('invalid-input', 'Invalid keepAlive duration');
          next.postProcess.keepAlive = String(request.postProcess.keepAlive);
        }
        if (request.postProcess.useChatContext !== undefined) {
          if (typeof request.postProcess.useChatContext !== 'boolean') fail('invalid-input', 'useChatContext must be boolean');
          next.postProcess.useChatContext = request.postProcess.useChatContext;
        }
      }
      const modelChanged = next.sttModelId !== settings.sttModelId || next.parakeetDecodeMode !== settings.parakeetDecodeMode;
      next.revision++;
      await saveSettings?.(next);
      settings = next;
      if (typeof engine.setIdleUnloadMs === 'function') engine.setIdleUnloadMs(settings.sttIdleUnloadMs);
      if (modelChanged && typeof engine.unloadAll === 'function') {
        // Switching STT model awaits unloading the old runtime so two models never sit in RAM together or race warm-up.
        await engine.unloadAll().catch(() => {});
      }
      return structuredClone(settings);
    });
    settingQueue = operation.catch(() => {});
    return operation;
  }

  async function dictionary(request, caller) {
    strictObject(request, ['operation', 'projectId', 'sessionId', 'global', 'includeGlobal', 'all', 'expectedRevision', 'requestId', 'candidates', 'ids', 'id', 'canonical', 'aliases', 'packIds', 'status', 'journalId', 'targetScope', 'context']);
    const scope = await scopeFor(request, caller);
    const state = await store.snapshot();
    const viewOpts = { includeGlobal: request.includeGlobal === true, all: request.all === true, callerKind: caller.kind };
    if (request.operation === 'get' || !request.operation) return view(state, scope, viewOpts);
    if (caller.kind === 'tool' && request.operation !== 'stage') fail('user-only', 'Agents can propose entries, not approve, move, promote or undo them');
    const common = { expectedRevision: request.expectedRevision, requestId: requestId(request.requestId) };

    const validateScopedIds = ids => {
      if (!Array.isArray(ids) || !ids.length || ids.length > 250 || ids.some(id => !state.entries.some(entry => entry.id === id && inScope(entry, scope)))) {
        fail('scope', 'Selected entries do not belong to this scope');
      }
    };

    let result;
    if (request.operation === 'stage') {
      if (!Array.isArray(request.candidates) || !request.candidates.length || request.candidates.length > 250) fail('invalid-input', 'Expected bounded vocabulary candidates');
      const items = request.candidates.map(candidate => {
        strictObject(candidate, ['canonical', 'aliases', 'kind']);
        return {
          ...candidate, scope, status: 'pending',
          evidenceStrength: caller.kind === 'tool' ? 'assistant_only' : 'single_user',
          sourceRefs: [`${caller.kind === 'tool' ? 'agent-proposal' : 'manual'}:${caller.sessionId ?? 'settings'}:${common.requestId}`]
        };
      });
      result = await store.apply({ ...common, items, revive: false });
    } else if (request.operation === 'add') {
      if (!Array.isArray(request.candidates) || !request.candidates.length || request.candidates.length > 30) fail('invalid-input', 'Expected between 1 and 30 manual terms');
      const items = request.candidates.map(candidate => {
        strictObject(candidate, ['canonical', 'aliases', 'kind']);
        return {
          ...candidate, scope, status: 'confirmed', evidenceStrength: 'user_edit',
          sourceRefs: [`manual:settings:${common.requestId}`]
        };
      });
      result = await store.apply({ ...common, items, revive: true });
    } else if (request.operation === 'installPreset') {
      const items = getPresetItems(request.packIds ?? 'all');
      result = await store.apply({ ...common, items, revive: false });
      return {
        ...view(result.state, scope, { ...viewOpts, all: true }),
        journalId: result.journalId,
        replayed: result.replayed,
        presetDelta: {
          added: result.summary?.added?.length ?? 0,
          merged: result.summary?.merged?.length ?? 0,
          skipped: result.summary?.skipped ?? 0
        }
      };
    } else if (request.operation === 'removePreset') {
      const targetPacks = request.packIds === 'all' || !request.packIds
        ? listPresetPacks().map(p => p.id)
        : (Array.isArray(request.packIds) ? request.packIds : fail('invalid-input', 'packIds must be "all" or an array'));
      const validIds = new Set(listPresetPacks().map(p => p.id));
      if (!targetPacks.length || targetPacks.some(id => typeof id !== 'string' || !validIds.has(id))) {
        fail('invalid-input', 'Unknown preset pack id');
      }
      const targetTags = new Set(targetPacks.map(id => `preset:${id}`));
      const removableIds = [];
      let keptEdited = 0;
      for (const entry of state.entries) {
        if (!Array.isArray(entry.sourceRefs) || !entry.sourceRefs.some(ref => targetTags.has(ref))) continue;
        if (entry.status === 'rejected') continue;
        const untouched = Boolean(entry.scope?.global) && entry.sourceRefs.every(ref => ref.startsWith('preset:'));
        if (untouched) removableIds.push(entry.id);
        else keptEdited++;
      }
      if (!removableIds.length) {
        return {
          ...view(state, scope, { ...viewOpts, all: true }),
          journalId: null,
          replayed: false,
          presetDelta: { removed: 0, keptEdited }
        };
      }
      result = await store.removeIds({ ...common, ids: removableIds });
      return {
        ...view(result.state, scope, { ...viewOpts, all: true }),
        journalId: result.journalId,
        replayed: result.replayed,
        presetDelta: { removed: removableIds.length, keptEdited }
      };
    } else if (request.operation === 'shareAll') {
      const projectIds = state.entries.filter(entry => !entry.scope?.global).map(entry => entry.id);
      if (!projectIds.length) return { ...view(state, { global: true }, { ...viewOpts, all: true }), journalId: null, replayed: false };
      result = await store.move({ ...common, ids: projectIds, scope: { global: true } });
    } else if (request.operation === 'update') {
      if (!str(request.id, 128)) fail('invalid-input', 'Entry id is required');
      validateScopedIds([request.id]);
      if (request.canonical !== undefined && !str(request.canonical, 120)) fail('invalid-input', 'Invalid canonical term');
      if (request.aliases !== undefined && (!Array.isArray(request.aliases) || request.aliases.length > 12)) fail('invalid-input', 'Invalid aliases list');
      result = await store.update({ ...common, id: request.id, canonical: request.canonical, aliases: request.aliases });
    } else if (request.operation === 'review') {
      if (!['confirmed', 'rejected', 'pending'].includes(request.status)) fail('invalid-input', 'Unknown review status');
      validateScopedIds(request.ids);
      result = await store.review({ ...common, ids: request.ids, status: request.status });
    } else if (request.operation === 'move') {
      validateScopedIds(request.ids);
      if (!request.targetScope || typeof request.targetScope !== 'object') fail('invalid-input', 'Target scope is required');
      strictObject(request.targetScope, ['global', 'projectId']);
      const target = await scopeFor(request.targetScope, caller);
      result = await store.move({ ...common, ids: request.ids, scope: target });
    } else if (request.operation === 'promote') {
      validateScopedIds(request.ids);
      result = await store.promote({ ...common, ids: request.ids });
    } else if (request.operation === 'context') {
      if (request.context !== null && typeof request.context !== 'string') fail('invalid-input', 'Context must be text or null');
      const cleaned = request.context === null ? null : validateContextText(request.context);
      result = await store.apply({ ...common, items: [], contexts: { [scopeKey(scope)]: cleaned || null } });
    } else if (request.operation === 'undo') {
      const change = state.journal.find(item => item.id === request.journalId || item.journalId === request.journalId);
      if (!change) fail('invalid-input', 'Unknown change');
      const hasEntries = change.changes.length > 0;
      const hasContexts = (change.contextChanges?.length ?? 0) > 0;
      if ((!hasEntries && !hasContexts)
        || !change.changes.every(item => scopedChange(item, scope))
        || !(change.contextChanges ?? []).every(item => scopedContextChange(item, scope))) {
        fail('scope', 'This change belongs to a different dictionary scope');
      }
      result = await store.undo({ ...common, journalId: request.journalId });
    } else fail('invalid-input', 'Unknown dictionary operation');
    return { ...view(result.state, scope, viewOpts), journalId: result.journalId, replayed: result.replayed };
  }

  // A long dictation keeps streaming fragments after the user opens another chat. If the Host has
  // meanwhile unloaded the original session, the project verified when recording started stays
  // authoritative; a live session is still re-checked, so a changed working directory is refused.
  async function projectForDictation(sessionId, expectedProjectId) {
    try { return await projectForSession(sessionId); }
    catch (error) {
      if (error.code === 'voice/scope' && /not live/.test(error.message) && str(expectedProjectId, 100) && knownProjects.has(expectedProjectId)) {
        return { ...knownProjects.get(expectedProjectId) };
      }
      throw error;
    }
  }

  function extractMessageText(message) {
    if (!message || typeof message !== 'object') return '';
    if (typeof message.text === 'string') return message.text;
    if (typeof message.content === 'string') return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .filter(block => block && block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join(' ');
    }
    return '';
  }

  /** Strictly synchronous in-memory chat tail reader (zero disk I/O, never calls sessionQuery). */
  function readLiveChatContext(sessionId) {
    if (!sessionId || typeof ctx.sessions?.get !== 'function') return '';
    try {
      const live = ctx.sessions.get(sessionId);
      if (!live) return '';
      if (typeof live.deriveMessages === 'function') {
        const derived = live.deriveMessages();
        const recent = [];
        for (let i = derived.length - 1; i >= 0 && recent.length < 6; i--) {
          const msg = derived[i];
          if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
          const text = extractMessageText(msg).trim();
          if (text) recent.unshift({ role: msg.role, text });
        }
        return buildChatContextSnippet(recent);
      }
      if (typeof live.eventAt === 'function' && Number.isSafeInteger(live.seq) && live.seq > 0) {
        const recent = [];
        const minSeq = Math.max(0, live.seq - 80);
        for (let seq = live.seq - 1; seq >= minSeq && recent.length < 6; seq--) {
          const ev = live.eventAt(seq);
          if (!ev || (ev.type !== 'user/message' && ev.type !== 'assistant/message')) continue;
          const text = extractMessageText(ev.data?.message ?? ev.data).trim();
          if (text) recent.unshift({ role: ev.type === 'user/message' ? 'user' : 'assistant', text });
        }
        return buildChatContextSnippet(recent);
      }
    } catch { /* best-effort synchronous hint */ }
    return '';
  }

  function promptFor(snapshot, projectId, previousText = '', hitCounts = null, { chatContext = '', projectTitle = '' } = {}) {
    const contexts = [
      projectId ? snapshot.contexts?.[scopeKey({ projectId })]?.text : '',
      snapshot.contexts?.global?.text
    ].filter(Boolean);
    const contextText = [projectTitle, ...contexts].filter(Boolean).join(' ');
    const terms = rankTermsForPrompt(snapshot.entries, {
      projectId,
      recentText: previousText,
      contextText,
      chatContext,
      hitCounts,
      maxTerms: 64
    });
    const hints = [];
    let hintChars = 0;
    for (const term of terms) {
      if (hints.length >= 64 || hintChars + term.length + 2 > 900) break;
      hints.push(term); hintChars += term.length + 2;
    }
    const prompt = buildWhisperPrompt({ contexts, terms, previousText });
    return { hints, prompt };
  }

  async function transcribe(request, signal) {
    strictObject(request, ['target', 'sessionId', 'expectedProjectId', 'audioBase64', 'language', 'providerId', 'modelId', 'dictationId', 'segment', 'previousText']);
    if (!str(request.audioBase64, Math.ceil(4 * 1024 * 1024 * 4 / 3) + 8)) fail('invalid-audio', 'Recording is missing or too large');
    if (request.dictationId !== undefined && !str(request.dictationId, 128)) fail('invalid-input', 'Invalid dictationId');
    if (request.segment !== undefined && (!Number.isSafeInteger(request.segment) || request.segment < 0 || request.segment >= 100000)) fail('invalid-input', 'Invalid segment index');
    if (request.previousText !== undefined && (typeof request.previousText !== 'string' || request.previousText.length > 2000)) fail('invalid-input', 'Invalid previousText');

    const field = request.target === 'field';
    if ((request.target !== undefined && !field) || (field && (request.sessionId !== undefined || request.expectedProjectId !== undefined))) {
      fail('invalid-input', 'Invalid dictation target');
    }
    const project = field ? null : await projectForDictation(request.sessionId, request.expectedProjectId);
    const snapshot = await store.snapshot();
    if (request.expectedProjectId !== undefined && request.expectedProjectId !== project.id) fail('scope-changed', 'The project changed since recording started');

    const hitCounts = await log.hitCounts().catch(() => null);
    const liveChatContext = field ? '' : readLiveChatContext(request.sessionId);
    const { hints, prompt } = promptFor(snapshot, project?.id, request.previousText ?? '', hitCounts, {
      chatContext: liveChatContext,
      projectTitle: project?.title ?? ''
    });
    const language = request.language ?? settings.language;
    const providerId = request.providerId ?? settings.providerId;
    const modelId = request.modelId ?? settings.sttModelId;
    if (!str(language, 12)) fail('invalid-input', 'Invalid language');

    const audio = request.audioBase64;
    let result;
    if (providerId === 'whisper-local') {
      const payload = typeof engine.runtimeStatus === 'function'
        ? { audio, language, hints, prompt, modelId, options: engineOptions() }
        : { audio, language, hints, prompt };
      result = await engine.transcribe(payload, signal);
    } else {
      const stt = getOptionalService(ctx, 'speechToText');
      if (typeof stt?.transcribe !== 'function' || typeof stt?.resolve !== 'function') {
        fail('provider-unavailable', 'External speech-to-text service is unavailable');
      }
      let bytes;
      try {
        bytes = validateWav(audio, { maxAudioSeconds: config.maxAudioSeconds }).bytes;
      } catch (err) {
        if (err?.code === 'INVALID_AUDIO' || err?.code === 'AUDIO_TOO_LARGE') fail('invalid-audio', err.message);
        throw err;
      }
      result = await stt.transcribe(stt.resolve({ audio: bytes, providerId, language }), signal);
    }
    signal.throwIfAborted();
    if (!field) {
      const current = await projectForDictation(request.sessionId, project.id);
      if (current.id !== project.id) fail('scope-changed', 'The project changed during transcription');
    }
    const destination = field ? { target: 'field' } : { project };

    const guard = filterSttHallucination(result.text, {
      audioSeconds: result.audioSeconds,
      rmsDb: result.rmsDb,
      peakDb: result.peakDb,
      avgNoSpeechProb: result.avgNoSpeechProb,
      avgLogprob: result.avgLogprob
    });
    if (guard.filtered && !guard.text) {
      return {
        ...result,
        text: '',
        rawText: result.text,
        replacements: [],
        filteredHallucination: guard.reason,
        ...destination,
        dictionaryRevision: snapshot.revision
      };
    }

    const effectiveRaw = guard.text;
    const corrected = normalizeWithEntries(effectiveRaw, snapshot.entries, { projectId: project?.id });
    if (!field && settings.keepDictationLog && effectiveRaw.trim()) {
      await log.append({
        dictationId: request.dictationId ?? randomUUID(),
        segment: request.segment ?? 0,
        sessionId: request.sessionId,
        projectId: project.id,
        seconds: result.audioSeconds ?? 0,
        modelId: result.modelId ?? modelId,
        inferSeconds: result.inferenceSeconds,
        loadSeconds: result.loadSeconds,
        raw: effectiveRaw,
        text: corrected.text,
        hits: corrected.replacements
      }).catch(() => {});
    }
    return {
      ...result,
      text: corrected.text,
      rawText: effectiveRaw,
      replacements: corrected.replacements,
      ...(guard.filtered ? { filteredHallucination: guard.reason } : {}),
      ...destination,
      dictionaryRevision: snapshot.revision
    };
  }

  /**
   * Warm the active (or specified) STT model ahead of a live voice call without
   * waiting for the first audio chunk.
   */
  async function prepareModel(modelId, signal) {
    signal?.throwIfAborted?.();
    const targetId = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : settings.sttModelId;
    if (typeof engine.prepare !== 'function') {
      const health = await engineHealth();
      return { ready: Boolean(health?.ready), modelId: targetId, runtime: null };
    }
    const runtime = await engine.prepare(targetId, signal, engineOptions());
    return { ready: true, modelId: targetId, runtime };
  }

  /**
   * Low-latency live Voice Call transcription fast-path:
   *  - Uses active STT engine with latest-wins `coalesceKey` for partial chunks
   *  - Runs `filterSttHallucination()` + deterministic Trie `normalizeWithEntries()`
   *  - Explicitly bypasses Ollama Super-Edit (zero 2.9-5.3s latency penalty)
   *  - Skips `DictationLog` writes when `isPartial === true`
   */
  async function transcribeCallChunk(request = {}, signal) {
    const startedAt = now();
    signal?.throwIfAborted?.();
    strictObject(request, ['audio', 'audioBase64', 'language', 'projectId', 'sessionId', 'previousText', 'isPartial', 'modelId', 'coalesceKey']);

    const audio = request.audio ?? request.audioBase64;
    if (audio === undefined || audio === null || audio === '') fail('invalid-audio', 'Call audio chunk is required');
    if (typeof audio === 'string' && audio.length > Math.ceil(4 * 1024 * 1024 * 4 / 3) + 8) {
      fail('invalid-audio', 'Call audio chunk is too large');
    }
    if (request.previousText !== undefined && (typeof request.previousText !== 'string' || request.previousText.length > 2000)) {
      fail('invalid-input', 'Invalid previousText');
    }
    if (request.coalesceKey !== undefined && (typeof request.coalesceKey !== 'string' || request.coalesceKey.length > 160)) {
      fail('invalid-input', 'Invalid coalesceKey');
    }
    if (request.modelId !== undefined && !str(request.modelId, 80)) {
      fail('invalid-input', 'Invalid STT model identifier');
    }

    const isPartial = Boolean(request.isPartial);
    const language = request.language ?? settings.language;
    if (!str(language, 12)) fail('invalid-input', 'Invalid language');
    const modelId = (typeof request.modelId === 'string' && request.modelId.trim()) ? request.modelId.trim() : settings.sttModelId;

    let project = null;
    if (typeof request.projectId === 'string' && request.projectId.trim()) {
      projects();
      project = knownProjects.get(request.projectId.trim()) ?? { id: request.projectId.trim(), title: '' };
    } else if (typeof request.sessionId === 'string' && request.sessionId.trim()) {
      try { project = await projectForSession(request.sessionId.trim()); } catch { /* calls may run outside a workspace session */ }
    }
    const effectiveProjectId = project?.id ?? null;

    const [snapshot, hitCounts] = await Promise.all([
      store.snapshot(),
      log.hitCounts().catch(() => null)
    ]);
    signal?.throwIfAborted?.();

    const liveChatContext = request.sessionId ? readLiveChatContext(request.sessionId) : '';
    const { hints, prompt } = promptFor(snapshot, effectiveProjectId, request.previousText ?? '', hitCounts, {
      chatContext: liveChatContext,
      projectTitle: project?.title ?? ''
    });

    const effectiveCoalesceKey = isPartial
      ? ((typeof request.coalesceKey === 'string' && request.coalesceKey.trim()) || `call:${request.sessionId || 'default'}:partial`)
      : undefined;

    const payload = {
      audio,
      language,
      hints,
      prompt,
      ...(effectiveCoalesceKey ? { coalesceKey: effectiveCoalesceKey } : {}),
      ...(typeof engine.runtimeStatus === 'function'
        ? { modelId, options: engineOptions() }
        : (request.modelId ? { modelId } : {}))
    };

    const result = await engine.transcribe(payload, signal);
    signal?.throwIfAborted?.();

    const rawOutput = typeof result?.text === 'string' ? result.text : '';
    const durationMs = Number.isFinite(result?.audioSeconds) ? Math.max(0, Math.round(result.audioSeconds * 1000)) : 0;
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    const resolvedModelId = result?.modelId ?? modelId;

    const guard = filterSttHallucination(rawOutput, {
      audioSeconds: result?.audioSeconds,
      rmsDb: result?.rmsDb,
      peakDb: result?.peakDb,
      avgNoSpeechProb: result?.avgNoSpeechProb,
      avgLogprob: result?.avgLogprob
    });

    if (guard.filtered && !guard.text) {
      return {
        text: '',
        rawText: rawOutput,
        filtered: true,
        filteredReason: guard.reason ?? null,
        replacements: [],
        modelId: resolvedModelId,
        durationMs,
        latencyMs,
        rmsDb: result?.rmsDb ?? null,
        peakDb: result?.peakDb ?? null,
        audioSeconds: result?.audioSeconds ?? null,
        isPartial
      };
    }

    const effectiveRaw = guard.text;
    const corrected = normalizeWithEntries(effectiveRaw, snapshot.entries, { projectId: effectiveProjectId });

    // Skip DictationLog writes on speculative partials; only log finalized chunks with valid session & project ids.
    if (!isPartial && settings.keepDictationLog && effectiveRaw.trim()
      && str(request.sessionId, 200) && str(effectiveProjectId, 100)) {
      await log.append({
        dictationId: `call:${request.sessionId}:${randomUUID().slice(0, 8)}`,
        segment: 0,
        sessionId: request.sessionId,
        projectId: effectiveProjectId,
        seconds: result?.audioSeconds ?? 0,
        modelId: resolvedModelId,
        inferSeconds: result?.inferenceSeconds,
        loadSeconds: result?.loadSeconds,
        raw: effectiveRaw,
        text: corrected.text,
        hits: corrected.replacements
      }).catch(() => {});
    }

    return {
      text: corrected.text,
      rawText: effectiveRaw,
      filtered: Boolean(guard.filtered),
      ...(guard.filtered ? { filteredReason: guard.reason } : {}),
      replacements: corrected.replacements,
      modelId: resolvedModelId,
      durationMs,
      latencyMs,
      rmsDb: result?.rmsDb ?? null,
      peakDb: result?.peakDb ?? null,
      audioSeconds: result?.audioSeconds ?? null,
      isPartial
    };
  }

  async function runtimeControl(request, caller, signal) {
    if (caller.kind !== 'ui') fail('user-only', 'Runtime controls are user-only');
    strictObject(request, ['operation', 'modelId']);
    if (request.operation === 'status' || !request.operation) {
      return {
        runtime: typeof engine.runtimeStatus === 'function' ? await engine.runtimeStatus() : null,
        postProcessStatus: llmRuntime ? await llmRuntime.status(signal) : null
      };
    }
    if (request.operation === 'prepare') {
      const targetId = request.modelId ?? settings.sttModelId;
      if (typeof engine.prepare !== 'function') return { runtime: null };
      const st = await engine.prepare(targetId, signal, engineOptions());
      return { runtime: st };
    }
    if (request.operation === 'unload') {
      if (typeof engine.unloadAll !== 'function') return { runtime: null };
      const st = await engine.unloadAll();
      return { runtime: st };
    }
    if (request.operation === 'warmLlm') {
      const postProcessStatus = llmRuntime
        ? await llmRuntime.warmUp({
          backend: settings.postProcess.backend,
          model: settings.postProcess.model,
          ggufPath: settings.postProcess.ggufPath,
          keepAlive: settings.postProcess.keepAlive
        }, signal)
        : null;
      return { postProcessStatus };
    }
    if (request.operation === 'unloadLlm') {
      if (llmRuntime) await llmRuntime.unload(settings.postProcess.backend, settings.postProcess.model);
      return { postProcessStatus: llmRuntime ? await llmRuntime.status(signal) : null };
    }
    fail('invalid-input', 'Unknown runtime operation');
  }

  async function readRecentChatContext(sessionId, signal) {
    if (!sessionId) return '';
    // Fast path: live in-memory session (zero disk I/O, avoids full-log document construction).
    const liveSnippet = readLiveChatContext(sessionId);
    if (liveSnippet) return liveSnippet;
    if (!ctx.sessionQuery?.filterEvents) return '';
    try {
      const docs = await ctx.sessionQuery.filterEvents(sessionId, [
        { kind: 'type', values: ['user/message', 'assistant/message'] },
        { kind: 'surface', values: ['current'] }
      ]);
      signal?.throwIfAborted?.();
      const recent = (docs ?? []).slice(-6).map(doc => ({
        role: doc.type === 'user/message' ? 'user' : 'assistant',
        text: doc.text ?? ''
      }));
      return buildChatContextSnippet(recent);
    } catch { return ''; }
  }

  async function polish(request, caller, signal) {
    if (caller.kind !== 'ui') fail('user-only', 'Post-processing is user-only');
    strictObject(request, ['text', 'sessionId', 'projectId', 'dictationId', 'segment', 'segments', 'mode', 'backend', 'model', 'ggufPath', 'keepAlive', 'useChatContext']);
    if (typeof request.text !== 'string' || request.text.length > 20000) fail('invalid-input', 'Invalid text for post-processing');
    if (request.segment !== undefined && (!Number.isSafeInteger(request.segment) || request.segment < 0 || request.segment >= 100000)) {
      fail('invalid-input', 'Invalid segment index');
    }
    if (request.segments !== undefined) {
      if (!Array.isArray(request.segments) || !request.segments.length || request.segments.length > 200
        || request.segments.some(s => !Number.isSafeInteger(s) || s < 0 || s >= 100000)) {
        fail('invalid-input', 'Invalid segments list');
      }
    }
    const safeGgufPath = request.ggufPath !== undefined ? validateGgufPath(request.ggufPath) : settings.postProcess.ggufPath;
    const pp = settings.postProcess;
    const mode = request.mode ?? pp.mode;
    if (!POST_PROCESS_MODES.includes(mode)) fail('invalid-input', 'Unknown post-process mode');
    if (mode === 'off' || !llmRuntime) {
      return { text: request.text.trim(), rawText: request.text.trim(), attempted: false, applied: false, changed: false, succeeded: false, fallbackReason: mode === 'off' ? 'disabled' : 'runtime-unavailable', latencyMs: 0 };
    }
    let project = null;
    if (request.sessionId) {
      try { project = await projectForDictation(request.sessionId, request.projectId); } catch { /* sandbox test without live session */ }
    } else if (request.projectId && knownProjects.has(request.projectId)) {
      project = knownProjects.get(request.projectId);
    }
    const [snapshot, hitCounts] = await Promise.all([store.snapshot(), log.hitCounts().catch(() => null)]);
    const contextText = [
      project?.id ? snapshot.contexts?.[scopeKey({ projectId: project.id })]?.text : '',
      snapshot.contexts?.global?.text
    ].filter(Boolean).join(' ');
    const useChatContext = request.useChatContext ?? pp.useChatContext;
    const chatContext = useChatContext && request.sessionId ? await readRecentChatContext(request.sessionId, signal) : '';
    const terms = rankTermsForTranscript(snapshot.entries, {
      projectId: project?.id ?? null,
      transcript: request.text,
      chatContext,
      contextText,
      hitCounts,
      maxTerms: 48
    });

    const polished = await llmRuntime.polish({
      text: request.text,
      mode,
      backend: request.backend ?? pp.backend,
      model: request.model ?? pp.model,
      ggufPath: safeGgufPath,
      keepAlive: request.keepAlive ?? pp.keepAlive,
      terms,
      contextText,
      chatContext,
      projectTitle: project?.title ?? '',
      chunkThreshold: 1800
    }, signal);
    if (settings.keepDictationLog && request.dictationId && str(request.dictationId, 128)) {
      await log.recordPolish({
        dictationId: request.dictationId,
        ...(request.segment !== undefined ? { segment: request.segment } : {}),
        ...(request.segments !== undefined ? { segments: request.segments } : {}),
        polishMs: polished.latencyMs,
        polishMode: mode,
        polishModel: polished.model,
        polishAttempted: polished.attempted ?? true,
        polishApplied: polished.applied,
        polishChanged: polished.changed ?? polished.applied,
        polishFallbackReason: polished.fallbackReason ?? null,
        polishedPreview: polished.applied ? polished.text : undefined
      }).catch(() => {});
    }
    return polished;
  }

  async function journal(request, caller) {
    if (caller.kind !== 'ui') fail('user-only', 'Dictation journal is user-only');
    strictObject(request, ['operation']);
    if (request.operation === 'clear') {
      await log.clear();
      estimateCache = null;
      return { cleared: true, segments: 0 };
    }
    if (request.operation === 'summary' || !request.operation) {
      return {
        enabled: settings.keepDictationLog,
        segments: await log.size(),
        total: await log.summary(0),
        sinceLastAudit: await log.summary(settings.lastAuditAt)
      };
    }
    fail('invalid-input', 'Unknown journal operation');
  }

  async function readTitles(ids, signal) {
    const titles = new Map();
    if (!ids.length || !ctx.sessionQuery?.readTitleSnapshots) return titles;
    try {
      const results = await ctx.sessionQuery.readTitleSnapshots(ids, signal);
      for (const [index, entry] of (results ?? []).entries()) {
        const sid = typeof entry?.value?.session === 'string' ? entry.value.session : entry?.value?.session?.id ?? ids[index];
        const text = entry?.value?.title?.title;
        if (typeof sid === 'string' && typeof text === 'string' && text.trim()) titles.set(sid, text.trim());
      }
    } catch { /* titles are a helpful clue, never fatal */ }
    return titles;
  }

  async function listAuditSessions(signal) {
    const list = [];
    for (const project of projects()) {
      signal.throwIfAborted();
      const records = await ctx.sessionQuery.filterSessions([{ kind: 'cwd', values: [project.path] }], signal);
      for (const record of records ?? []) {
        const header = record?.header;
        if (!header?.id || header.id.startsWith('voice-analysis-') || header.origin === 'subagent') continue;
        list.push({ id: header.id, projectId: project.id, projectTitle: project.title, createdAt: header.createdAt ?? 0, title: '' });
      }
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    const bounded = list.slice(0, 200);
    const titles = await readTitles(bounded.map(item => item.id), signal);
    for (const item of bounded) item.title = titles.get(item.id) ?? '';
    return bounded;
  }

  function resolveSince(scope) {
    if (scope === 'all' || scope === 'selected') return 0;
    if (scope === '30d') return now() - 30 * 86400000;
    // Default 'new': since last audit, or last 30 days on the very first run.
    return settings.lastAuditAt > 0 ? settings.lastAuditAt : now() - 30 * 86400000;
  }

  async function collectAuditBundle({ scope, sessionIds, tokenBudget }, signal) {
    const since = resolveSince(scope);
    const cacheKey = JSON.stringify({ scope, sessionIds: sessionIds ? [...sessionIds].sort() : null, tokenBudget, since, lastAuditAt: settings.lastAuditAt });
    if (estimateCache && estimateCache.key === cacheKey && now() - estimateCache.at < ESTIMATE_TTL_MS) {
      return estimateCache.bundle;
    }
    const allSessions = await listAuditSessions(signal);
    const wantedIds = scope === 'selected' ? new Set(sessionIds) : null;
    const dictations = await log.dictations({ since: scope === 'selected' ? 0 : since, ...(wantedIds ? { sessionIds: [...wantedIds] } : {}) });
    const dictatedSessions = new Set(dictations.map(item => item.sessionId));

    const candidates = allSessions.filter(session => {
      if (wantedIds) return wantedIds.has(session.id);
      if (scope === 'all') return true;
      return session.createdAt >= since || dictatedSessions.has(session.id);
    });

    const loaded = [];
    for (const session of candidates) {
      signal.throwIfAborted();
      const documents = await ctx.sessionQuery.filterEvents(session.id, [
        { kind: 'type', values: ['user/message', 'assistant/message'] },
        { kind: 'surface', values: ['current'] }
      ]);
      signal.throwIfAborted();
      const messages = [];
      let latestUserTime = 0;
      for (const doc of (documents ?? []).slice(-600)) {
        if (typeof doc?.text !== 'string' || !doc.text.trim()) continue;
        const role = doc.type === 'user/message' ? 'user' : 'assistant';
        if (role === 'user' && Number.isFinite(doc.time)) latestUserTime = Math.max(latestUserTime, doc.time);
        messages.push({ role, text: doc.text, time: doc.time ?? 0 });
      }
      if (scope === 'new' && settings.lastAuditAt > 0 && latestUserTime <= since && !dictatedSessions.has(session.id)) continue;
      if (!messages.some(m => m.role === 'user') && !dictatedSessions.has(session.id)) continue;
      loaded.push({ ...session, messages });
    }
    const data = prepareAuditData({ sessions: loaded, dictations });
    const plan = planBatches(data.sessions, { budget: tokenBudget });
    const bundle = { scope, since, data, plan, dictationsCount: dictations.length };
    estimateCache = { key: cacheKey, at: now(), bundle };
    return bundle;
  }

  function publicJob(job) {
    return {
      id: job.id, status: job.status, scope: job.scope, startedAt: job.startedAt, completedAt: job.completedAt,
      model: job.model ?? null, reasoningEffort: job.reasoningEffort ?? 'auto',
      progress: job.progress ?? null, report: job.report ?? null, error: job.error ?? null
    };
  }

  async function audit(request, caller, signal) {
    if (caller.kind !== 'ui') fail('user-only', 'Speech-recognition audit requires explicit user action');
    strictObject(request, ['operation', 'jobId', 'scope', 'sessionIds', 'model', 'reasoningEffort', 'tokenBudget', 'requestId', 'auditId']);
    if (request.operation === 'sessions') {
      return { sessions: await listAuditSessions(signal) };
    }
    if (request.operation === 'status' || request.operation === 'cancel') {
      const job = jobs.get(request.jobId);
      if (!job) fail('invalid-input', 'Unknown audit job');
      if (request.operation === 'cancel') job.controller.abort();
      return publicJob(job);
    }
    if (request.operation === 'rollback') {
      const id = requestId(request.requestId);
      const record = audits.find(item => item.id === request.auditId);
      if (!record || !record.journalId || record.undone) fail('invalid-input', 'This audit cannot be rolled back');
      const state = await store.snapshot();
      const undone = await store.undo({ expectedRevision: state.revision, requestId: id, journalId: record.journalId });
      const next = audits.map(item => item.id === record.id ? { ...item, undone: true } : item);
      await persistAudits(next);
      return { audit: next.find(item => item.id === record.id), revision: undone.state.revision };
    }
    const scope = request.scope ?? 'new';
    if (!AUDIT_SCOPES.has(scope)) fail('invalid-input', 'Unknown audit scope');
    if (scope === 'selected') {
      if (!Array.isArray(request.sessionIds) || !request.sessionIds.length || request.sessionIds.length > 100 || request.sessionIds.some(s => !str(s, 200))) {
        fail('invalid-input', 'Select between 1 and 100 sessions');
      }
    }
    const tokenBudget = request.tokenBudget !== undefined ? clampBudget(request.tokenBudget) : settings.auditTokenBudget;

    if (request.operation === 'estimate') {
      const bundle = await collectAuditBundle({ scope, sessionIds: request.sessionIds, tokenBudget }, signal);
      return {
        scope, since: bundle.since, sessions: bundle.plan.sessions, totalSessions: bundle.data.sessions.length,
        dictations: bundle.dictationsCount, batches: bundle.plan.batches.length,
        tokens: bundle.plan.tokens, skippedParts: bundle.plan.skippedParts, zeroCost: true
      };
    }

    if (request.operation !== 'start') fail('invalid-input', 'Unknown audit operation');
    const id = requestId(request.requestId);
    const chosenModel = request.model ? (() => {
      strictObject(request.model, ['provider', 'model']);
      if (!str(request.model.provider) || !str(request.model.model)) fail('invalid-input', 'Explicit audit provider and model are required');
      return { provider: request.model.provider, model: request.model.model };
    })() : defaultModel();
    const chosenEffort = request.reasoningEffort !== undefined
      ? (typeof request.reasoningEffort === 'string' && EFFORT_RE.test(request.reasoningEffort) ? request.reasoningEffort : fail('invalid-input', 'Invalid reasoning effort'))
      : settings.auditReasoningEffort;
    const fingerprint = JSON.stringify({ scope, sessionIds: request.sessionIds ? [...request.sessionIds].sort() : null, tokenBudget, model: chosenModel, reasoningEffort: chosenEffort });
    const existing = jobs.get(id);
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('idempotency-conflict', 'This requestId was used for different audit settings');
      return publicJob(existing);
    }
    if ([...jobs.values()].some(job => ['queued', 'running'].includes(job.status))) fail('busy', 'An audit is already running');

    const controller = new AbortController();
    const runSignal = AbortSignal.any([controller.signal, lifetime.signal]);
    const job = { id, fingerprint, controller, status: 'queued', scope, model: chosenModel, reasoningEffort: chosenEffort, startedAt: now(), progress: { phase: 'reading', batch: 0, batches: 0, found: 0 } };
    jobs.set(id, job);

    job.promise = (async () => {
      try {
        job.status = 'running';
        const prevAuditAt = settings.lastAuditAt;
        const metrics = await log.summary(prevAuditAt).catch(() => ({ dictations: 0, seconds: 0, fixes: 0, fixedDictations: 0, topFixes: [] }));
        const bundle = await collectAuditBundle({ scope, sessionIds: request.sessionIds, tokenBudget }, runSignal);
        runSignal.throwIfAborted();
        job.progress = { phase: 'auditing', batch: 0, batches: bundle.plan.batches.length, found: 0 };

        const stateBefore = await store.snapshot();
        const previousContext = stateBefore.contexts?.global?.text ?? '';
        const isDeepEffort = /^(?:xhigh|max|ultra)$/i.test(chosenEffort);
        const effortHeadroom = isDeepEffort ? 65536 : /^high$/i.test(chosenEffort) ? 32768 : 24576;
        const perCallBudget = Math.min(AUDIT_LIMITS.batchTokens, tokenBudget) + Math.max(AUDIT_LIMITS.maxOutputTokens, effortHeadroom) + 8192;
        const modelCallback = suppliedInvokeModel ?? createAnalyzer(ctx, {
          ...chosenModel,
          ...(chosenEffort && chosenEffort !== 'auto' ? { reasoningEffort: chosenEffort } : {}),
          totalTokens: perCallBudget,
          timeoutMs: isDeepEffort ? 420000 : 240000
        });
        const invokeModel = options => {
          const call = Promise.resolve().then(() => modelCallback(options));
          modelCalls.add(call);
          const release = () => modelCalls.delete(call);
          call.then(release, release);
          return call;
        };

        const result = bundle.plan.batches.length
          ? await runAudit({
            data: bundle.data, plan: bundle.plan, dictionary: stateBefore.entries, projects: projects(),
            previousContext, invokeModel, signal: runSignal, auditId: job.id,
            onProgress: progress => { job.progress = progress; }
          })
          : { items: [], context: '', usage: { inputTokens: 0, outputTokens: 0 }, rejected: 0, errors: [] };
        runSignal.throwIfAborted();

        job.progress = { phase: 'applying', batch: bundle.plan.batches.length, batches: bundle.plan.batches.length, found: result.items.length };
        const contextChanged = Boolean(result.context && result.context !== previousContext);
        let applied = null;
        if (result.items.length || contextChanged) {
          for (let attempt = 0; attempt < 2; attempt++) {
            const current = await store.snapshot();
            try {
              applied = await store.apply({
                expectedRevision: current.revision,
                requestId: `audit:${job.id}`,
                items: result.items,
                ...(contextChanged ? { contexts: { global: result.context } } : {})
              });
              break;
            } catch (error) {
              if (error?.code !== 'STALE_REVISION' || attempt === 1) throw error;
            }
          }
        }
        const confirmedCount = result.items.filter(item => item.status === 'confirmed').length;
        const pendingCount = result.items.filter(item => item.status === 'pending').length;
        const report = {
          id: job.id, at: now(), scope, model: chosenModel,
          sessions: bundle.plan.sessions, dictations: bundle.dictationsCount,
          batches: bundle.plan.batches.length, tokens: bundle.plan.tokens,
          added: applied?.summary?.added?.length ?? 0,
          merged: applied?.summary?.merged?.length ?? 0,
          confirmed: confirmedCount, pending: pendingCount,
          skipped: applied?.summary?.skipped ?? 0,
          rejected: result.rejected, errors: result.errors,
          context: contextChanged ? result.context : '',
          journalId: applied?.journalId ?? null,
          undone: false,
          usage: result.usage,
          metrics
        };
        await persistAudits([report, ...audits]);
        await persistSettingsPatch({ model: chosenModel, auditReasoningEffort: chosenEffort, auditTokenBudget: tokenBudget, lastAuditAt: report.at });
        estimateCache = null;
        job.report = report;
        job.status = 'complete';
      } catch (error) {
        job.status = runSignal.aborted ? 'cancelled' : 'failed';
        job.error = {
          code: error?.code ?? 'voice/audit-failed',
          message: runSignal.aborted ? 'Audit cancelled' : String(error?.message ?? error).slice(0, 250)
        };
      } finally {
        job.completedAt = now();
      }
    })();

    for (const [key, value] of jobs) if (jobs.size > 20 && !['queued', 'running'].includes(value.status)) jobs.delete(key);
    return publicJob(job);
  }

  async function dispatch(endpoint, payload, signal, caller = { kind: 'ui' }) {
    signal.throwIfAborted();
    if (!ENDPOINTS.has(endpoint)) fail('not-found', 'Unknown plugin operation');
    const operation = endpoint.split('/')[1];
    if (operation === 'status') return status(payload);
    if (operation === 'composerStatus') return composerStatus(payload);
    if (operation === 'settings') return updateSettings(payload, caller);
    if (operation === 'dictionary') return dictionary(payload, caller);
    if (operation === 'transcribe') {
      if (caller.kind !== 'ui') fail('user-only', 'Microphone transcription is user initiated');
      return transcribe(payload, signal);
    }
    if (operation === 'journal') return journal(payload, caller);
    if (operation === 'runtime') return runtimeControl(payload, caller, signal);
    if (operation === 'polish') return polish(payload, caller, signal);
    return audit(payload, caller, signal);
  }

  let cachedGlobalBundle = null;
  async function globalPromptBundle() {
    const snapshot = await store.snapshot();
    if (cachedGlobalBundle && cachedGlobalBundle.revision === snapshot.revision) {
      return cachedGlobalBundle.value;
    }
    const hitCounts = await log.hitCounts().catch(() => null);
    const { hints, prompt } = promptFor(snapshot, null, '', hitCounts);
    const value = Object.freeze({ hints: Object.freeze([...hints]), prompt });
    cachedGlobalBundle = { revision: snapshot.revision, value };
    return value;
  }

  async function finalizeTranscript(result) {
    const rawText = typeof result?.text === 'string' ? result.text : '';
    const guard = filterSttHallucination(rawText, {
      audioSeconds: result?.audioSeconds,
      rmsDb: result?.rmsDb,
      peakDb: result?.peakDb,
      avgNoSpeechProb: result?.avgNoSpeechProb,
      avgLogprob: result?.avgLogprob
    });
    if (guard.filtered && !guard.text) {
      return {
        ...result,
        text: '',
        rawText,
        replacements: [],
        filteredHallucination: guard.reason
      };
    }
    const snapshot = await store.snapshot();
    const corrected = normalizeWithEntries(guard.text, snapshot.entries, {});
    return {
      ...result,
      text: corrected.text,
      rawText: guard.text,
      replacements: corrected.replacements,
      ...(guard.filtered ? { filteredHallucination: guard.reason } : {})
    };
  }

  return {
    status, composerStatus, engineHealth, dispatch, transcribeCallChunk, prepareModel, store, log, engine, llmRuntime,
    globalPromptBundle,
    finalizeTranscript,
    globalHints: async () => (await globalPromptBundle()).hints,
    globalPrompt: async () => (await globalPromptBundle()).prompt,
    activeSttOptions: () => ({ modelId: settings.sttModelId, options: engineOptions() }),
    async dispose() {
      lifetime.abort();
      for (const job of jobs.values()) job.controller.abort();
      await Promise.all([...jobs.values()].map(job => job.promise).filter(Boolean));
      await Promise.allSettled([...modelCalls]);
      await settingQueue;
      await auditStoreQueue;
      await log.tail;
      await llmRuntime?.dispose?.();
      await engine.dispose();
    }
  };
}

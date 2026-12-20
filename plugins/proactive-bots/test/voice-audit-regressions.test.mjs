import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import {
  CALL_STATES,
  CallSessionManager,
  ControlHeaderStreamParser,
  DualBrainOrchestrator,
  LocalMlxTtsProvider,
  RamGuard,
  TtsRouter,
  TtsRuntimeManager,
  extractSupportedEffortIds,
  parseVoiceBrainCommand,
  resolveReasoningEffortForCall,
  resolveVoiceForEngine,
} from '../core/voice-call/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

function loadBuiltClientPlugin() {
  const src = readFileSync(resolve(rootDir, 'client.js'), 'utf8');
  let registered = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) { registered = mod; },
      },
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false }),
      devicePixelRatio: 2,
    },
    globalThis: {},
    document: { head: { appendChild() {} }, createElement: () => ({ style: {}, setAttribute() {} }), getElementById: () => null },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Blob,
    Buffer,
    TextEncoder,
    TextDecoder,
    Float32Array,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Object,
    Array,
    RegExp,
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    atob: s => Buffer.from(s, 'base64').toString('binary'),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: 'client.js' });
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: Symbol('Fragment'),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useSyncExternalStore: (sub, get) => get(),
  };
  const req = (id) => {
    if (id === 'react') return fakeReact;
    return {};
  };
  return registered.factory(req);
}

test('Audit 1: DualBrainOrchestrator & CallSessionManager enforce ModelRouter.resolveRoute(userPinned:false) with zero hidden cash spillover', async () => {
  const baseRouter = new ModelRouter();
  const resolveCalls = [];
  const spyRouter = Object.create(baseRouter);
  spyRouter.resolveRoute = function (opts = {}) {
    resolveCalls.push({
      pinnedRoute: opts.policy?.pinnedRoute ?? null,
      billingPolicy: opts.policy?.billingPolicy ?? 'subscription_first',
      userPinned: opts.userPinned,
      tier: opts.tier,
      voiceFastTrack: opts.voiceFastTrack,
    });
    // Simulate execution team's resolveRoute enforcing userPinned:false against cash_api
    const res = baseRouter.resolveRoute(opts);
    if (
      res?.selected
      && opts.userPinned === false
      && (opts.policy?.billingPolicy ?? 'subscription_first') === 'subscription_first'
      && res.selected.billingTier === 'cash_api'
    ) {
      return {
        selected: null,
        action: 'pause_and_ask',
        reason: 'Hidden cash route rejected under subscription_first with userPinned=false',
      };
    }
    return res;
  };

  // 1a. policy.triage AND plain override without userPinned:true pointing to cash_api MUST be rejected under subscription_first!
  const orch = new DualBrainOrchestrator({ modelRouter: spyRouter });
  const unpinnedCashOverride = orch.resolveFastBrain({
    policy: { billingPolicy: 'subscription_first' },
    fastOverride: { provider: 'openai', model: 'gpt-6-luna' },
  });
  assert.equal(unpinnedCashOverride.selected, null, 'Override without explicit userPinned:true must NOT bypass hidden-cash guard');

  const fastFromCashTriage = orch.resolveFastBrain({
    policy: {
      billingPolicy: 'subscription_first',
      triage: { provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low' },
    },
  });
  assert.ok(fastFromCashTriage.selected, 'Should fall back to subscription model instead of cash triage');
  assert.notEqual(fastFromCashTriage.selected.provider, 'openai', 'Cash triage route must NEVER bypass resolveRoute');
  assert.ok(
    resolveCalls.some(c => c.pinnedRoute?.provider === 'openai' && c.userPinned === false),
    'policy.triage must be checked through resolveRoute({ policy: { ...policy, pinnedRoute }, userPinned: false })',
  );

  // 1b. runFastTurn fallback candidates MUST pass through resolveRoute(userPinned:false) and never invoke cash requestedFastBrain
  const attemptedProviders = [];
  const mockLlmCtx = {
    llm: {
      async prepareCall(config) {
        attemptedProviders.push(`${config.provider}/${config.model}`);
        if (config.model === 'qwen3.8-flash') throw new Error('Transient 503');
        return {
          config,
          async *stream() {
            yield { type: 'text-delta', text: '{"track":"fast_only"}\nОтвет от подписочной модели.' };
          },
        };
      },
    },
  };
  resolveCalls.length = 0;
  const orchLive = new DualBrainOrchestrator({ ctx: mockLlmCtx, modelRouter: spyRouter });
  const fastTurn = await orchLive.runFastTurn({
    callId: 'c_no_cash',
    turnId: 't_no_cash',
    transcript: 'Привет, как дела?',
    policy: { billingPolicy: 'subscription_first' },
    callSession: {
      requestedFastBrain: { provider: 'openai', model: 'gpt-6-luna' },
    },
  });
  assert.equal(attemptedProviders.some(p => p.startsWith('openai/')), false, 'Cash requestedFastBrain must NEVER be called');
  assert.ok(attemptedProviders.some(p => p.startsWith('zai/glm-5.3-flash') || p.startsWith('qwen-token-plan-individual/deepseek-v4.1-flash')));
  assert.match(fastTurn.spokenText, /подписочной модели/);
  assert.ok(
    resolveCalls.some(c => c.pinnedRoute?.model === 'glm-5.3-flash' && c.userPinned === false),
    'Fallback pool candidates must be validated via resolveRoute({ policy: { ...policy, pinnedRoute }, userPinned: false })',
  );

  // 1c. When resolveRoute returns pause_and_ask (all pools exhausted), neither Fast nor Deep fabricates a hardcoded cloud route!
  const exhaustedRouter = {
    cashGuard: new CashGuard(),
    resolveRoute: () => ({ selected: null, action: 'pause_and_ask', reason: 'All subscription pools exhausted' }),
  };
  let llmCallsWhenExhausted = 0;
  const exhaustedOrch = new DualBrainOrchestrator({
    ctx: { llm: { prepareCall: async () => { llmCallsWhenExhausted += 1; throw new Error('Should not run'); } } },
    modelRouter: exhaustedRouter,
  });
  const fastBlocked = await exhaustedOrch.runFastTurn({ turnId: 't_ex1', transcript: 'Test' });
  const deepBlocked = await exhaustedOrch.runDeepTrack({ turnId: 't_ex2', transcript: 'Deep test' });
  assert.equal(fastBlocked.policyUnavailable, true);
  assert.equal(fastBlocked.pauseAndAsk, true);
  assert.equal(deepBlocked.policyUnavailable, true);
  assert.equal(llmCallsWhenExhausted, 0, 'Must NEVER fabricate a hardcoded route on pause_and_ask');

  // 1d. CallSessionManager startCall + endCall summary + switch_brain enforce resolveRoute & block hidden cash!
  const eventBus = new ProactiveEventBus();
  const repo = new MemoryProactiveRepository();
  const summaryAttempted = [];
  const summaryCtx = {
    llm: {
      async prepareCall(config) {
        summaryAttempted.push(`${config.provider}/${config.model}`);
        return {
          config,
          async *stream() {
            yield { type: 'text-delta', text: 'Короткая сводка звонка.' };
          },
        };
      },
    },
  };
  const manager = new CallSessionManager({
    ctx: summaryCtx,
    eventBus,
    modelRouter: spyRouter,
    repository: repo,
    orchestrator: new DualBrainOrchestrator({
      ctx: summaryCtx,
      modelRouter: spyRouter,
      fastInvoker: async () => ({ text: '{"track":"fast_only"}\nПринято.' }),
    }),
    ttsRouter: new TtsRouter({ defaultEngineId: 'browser-webspeech', env: {} }),
  });

  // Passing non-userPinned cash fastBrain to startCall under subscription_first MUST be rejected (not silently used)
  const started = await manager.startCall({
    botId: 'bot_prime',
    ttsEngineId: 'browser-webspeech',
    fastBrain: 'openai/gpt-6-luna',
  });
  assert.notEqual(started.fastBrain?.provider, 'openai', 'startCall must not silently accept unpinned cash route');

  // switch_brain accepts string format "provider/model" and normalizes cleanly
  const swOk = await manager.handleControl({
    callId: started.callId,
    action: 'switch_brain',
    fastBrain: 'zai/glm-5.3-flash',
    deepBrain: 'zai-54/glm-5.4',
  });
  assert.equal(swOk.fastBrain.provider, 'zai');
  assert.equal(swOk.fastBrain.model, 'glm-5.3-flash');
  assert.equal(swOk.deepBrain.provider, 'zai-54');
  assert.equal(swOk.deepBrain.model, 'glm-5.4');

  // Force session.fastBrain to a cash route and endCall: _summarizeCall must validate via resolveRoute(userPinned:false) and NOT call openai!
  await manager.handleAudioChunk({ callId: started.callId, text: 'Обсудили план релиза' });
  const liveSess = manager._sessions.get(started.callId);
  liveSess.fastBrain = { provider: 'openai', model: 'gpt-6-luna', userPinned: true };
  await manager.endCall(started.callId, { reason: 'user_hangup' });
  assert.equal(summaryAttempted.some(p => p.startsWith('openai/')), false, '_summarizeCall must NEVER invoke cash route with userPinned:false');
  await manager.dispose();
});

test('Audit 2: DSH modelInfo.reasoning.efforts [{id,name}] normalization & zai/glm-5.3-flash never sends off', async () => {
  // Unit checks for object array efforts
  const rawEfforts = [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ];
  assert.deepEqual(extractSupportedEffortIds(rawEfforts), ['low', 'high', 'max']);

  const resolvedGlm = resolveReasoningEffortForCall({
    route: { provider: 'zai', model: 'glm-5.3-flash', reasoningEffort: 'off', capabilityTier: 'T0_REFLEX' },
    rawEfforts,
    existingEffort: 'off',
  });
  assert.equal(resolvedGlm.omit, false);
  assert.equal(resolvedGlm.value, 'low', 'zai/glm-5.3-flash must clamp off -> low');

  // Even when modelInfo is missing, zai/glm-5.3-flash must NEVER send off!
  const resolvedNoMeta = resolveReasoningEffortForCall({
    route: { provider: 'zai', model: 'glm-5.3-flash', reasoningEffort: 'off', capabilityTier: 'T0_REFLEX' },
    rawEfforts: null,
    existingEffort: 'off',
  });
  assert.equal(resolvedNoMeta.value, 'low');

  // Voice switch command for GLM must use 'low' (not 'off')
  const glmCmd = parseVoiceBrainCommand('переключись на GLM');
  assert.equal(glmCmd?.target?.provider, 'zai');
  assert.equal(glmCmd?.target?.model, 'glm-5.3-flash');
  assert.equal(glmCmd?.target?.reasoningEffort, 'low');

  // End-to-end prepareCall transform check with real DSH modelInfo shape
  const sentConfigs = [];
  const ctx = {
    llm: {
      async prepareCall(config, _signal, transform) {
        const transformed = transform(
          { ...config, reasoningEffort: 'off' },
          { reasoning: { efforts: rawEfforts } },
        );
        sentConfigs.push(transformed);
        return {
          config: transformed,
          async *stream() {
            yield { type: 'text-delta', text: '{"track":"fast_only"}\nGLM ответил быстро!' };
          },
        };
      },
    },
  };
  const orch = new DualBrainOrchestrator({ ctx, modelRouter: new ModelRouter() });
  const res = await orch.runFastTurn({
    turnId: 't_glm_eff',
    transcript: 'Проверка GLM',
    fastOverride: { provider: 'zai', model: 'glm-5.3-flash', reasoningEffort: 'off' },
  });
  assert.equal(sentConfigs.length, 1);
  assert.equal(typeof sentConfigs[0].reasoningEffort, 'string');
  assert.equal(sentConfigs[0].reasoningEffort, 'low');
  assert.match(res.spokenText, /GLM ответил быстро/);
});

test('Audit 3: DSH stream {type:"finish", reason:{kind, failure:{code,status,message}}} triggers failover & scrubs secrets + same-line JSON header', async () => {
  // 3a. Finish-with-failure MUST throw & trigger failover instead of silent empty response
  const tried = [];
  const ctx = {
    llm: {
      async prepareCall(config) {
        tried.push(`${config.provider}/${config.model}`);
        if (tried.length === 1) {
          return {
            config,
            async *stream() {
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    code: 'rate_limit',
                    status: 429,
                    message: 'Upstream 429 with key sk-liveSecretToken1234567890',
                  },
                },
              };
            },
          };
        }
        return {
          config,
          async *stream() {
            yield { type: 'text-delta', text: '{"track":"fast_only"} Сразу говорю без переноса строки!' };
          },
        };
      },
    },
  };

  const orch = new DualBrainOrchestrator({ ctx, modelRouter: new ModelRouter() });
  const res = await orch.runFastTurn({
    turnId: 't_finish_fail',
    transcript: 'Ответь мне',
  });
  assert.ok(tried.length >= 2, 'Finish-with-failure must fail over to second candidate');
  assert.equal(res.spokenText, 'Сразу говорю без переноса строки!', 'Same-line control header must strip cleanly with zero spoken JSON');
  assert.equal(res.control.track, 'fast_only');

  // Verify direct _streamFromDshLlm scrubs Bearer+sk secrets AND fails non-benign finish kind 'overloaded'
  const failCtx = {
    llm: {
      async prepareCall(config) {
        return {
          config,
          async *stream() {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: { code: 'auth', status: 401, message: 'Bad key sk-superSecretLeak99999999 and Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret' },
              },
            };
          },
        };
      },
    },
  };
  const failOrch = new DualBrainOrchestrator({ ctx: failCtx, modelRouter: new ModelRouter() });
  await assert.rejects(async () => {
    for await (const _ of failOrch._streamFromDshLlm({
      route: { provider: 'zai', model: 'glm-5.3-flash' },
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      // consume
    }
  }, (err) => {
    assert.equal(err.code, 'auth');
    assert.equal(err.status, 401);
    assert.equal(err.message.includes('sk-superSecretLeak99999999'), false, 'sk secret must be scrubbed from error message');
    assert.equal(err.message.includes('eyJhbGciOiJIUzI1NiJ9'), false, 'Bearer token must be scrubbed from error message');
    return true;
  });

  const overloadedOrch = new DualBrainOrchestrator({
    ctx: {
      llm: {
        async prepareCall(config) {
          return {
            config,
            async *stream() {
              yield { type: 'finish', reason: { kind: 'overloaded' } };
            },
          };
        },
      },
    },
    modelRouter: new ModelRouter(),
  });
  await assert.rejects(async () => {
    for await (const _ of overloadedOrch._streamFromDshLlm({
      route: { provider: 'zai', model: 'glm-5.3-flash' },
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      // consume
    }
  }, /overloaded/i);

  // 3b. ControlHeaderStreamParser handles same-line JSON + prose across split token chunks
  const p = new ControlHeaderStreamParser();
  const c1 = p.push('{"track":"fast_');
  assert.equal(c1.textDelta, '');
  const c2 = p.push('only"} Привет, мир!');
  assert.equal(c2.controlReady, true);
  assert.equal(c2.control.track, 'fast_only');
  assert.equal(c2.textDelta, 'Привет, мир!');
});

test('Audit 4: Stable TTS voice within/across calls, sticky per-call fallback, gender-preserving voice mapping, and persistence vs autoswitch', async () => {
  // 4a. Voice gender/persona mapping prevents silent wrong-gender switch on fallback
  const mappedOpenAi = resolveVoiceForEngine('prime_warm_male', 'openai-gpt-4o-mini-tts', { language: 'ru' });
  assert.equal(mappedOpenAi.voice, 'echo');
  assert.equal(mappedOpenAi.mappedFrom, 'prime_warm_male');

  const mappedWebSpeech = resolveVoiceForEngine('prime_warm_male', 'browser-webspeech', { language: 'ru' });
  assert.equal(mappedWebSpeech.voice, 'Yuri');

  const mappedFemale = resolveVoiceForEngine('akira_crisp_female', 'yandex-speechkit-v3', { language: 'ru' });
  assert.equal(mappedFemale.voice, 'alena');

  // 4b. Mid-turn sticky fallback: if primary fails on clause 0 (non-429 500), clause 1 stays on SAME fallback engine (NO flip-flop!)
  let openaiCalls = 0;
  let geminiCalls = 0;
  const router = new TtsRouter({
    env: { OPENAI_API_KEY: 'sk-test-1', GOOGLE_API_KEY: 'AIza-test-2' },
    defaultEngineId: 'openai-gpt-4o-mini-tts',
    defaultVoice: 'echo',
    localProvider: new LocalMlxTtsProvider({
      runtimeManager: new TtsRuntimeManager({
        pythonPath: '/nonexistent/python3',
        fs: { stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
        ramGuard: new RamGuard({ fetchImpl: async () => { throw new Error('offline'); } }),
      }),
    }),
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('11434/api/ps')) {
        throw new Error('Ollama offline');
      }
      if (u.includes('api.openai.com')) {
        openaiCalls += 1;
        // Clause 0 fails with 500 (no 429 cooldown); if clause 1 retried OpenAI it would succeed and flip voice mid-turn!
        if (openaiCalls === 1) return new Response('Internal server error', { status: 500 });
        return new Response(Buffer.alloc(4800), { status: 200 });
      }
      assert.ok(u.includes('generativelanguage.googleapis.com'), `Unexpected fallback URL: ${u}`);
      geminiCalls += 1;
      const sse = `data: ${JSON.stringify({ delta: { type: 'audio', data: Buffer.alloc(4800).toString('base64') } })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  // Same-engine speed update MUST preserve activeVoice ('echo'), NOT reset to 'coral'!
  const afterSpeed = router.setEngine('openai-gpt-4o-mini-tts', { speed: 1.15 });
  assert.equal(afterSpeed.voice, 'echo', 'Same-engine setEngine without voice must preserve activeVoice');

  const cl0 = [];
  for await (const ch of router.synthesizeClause({ callId: 'call_sticky', turnId: 't1', clauseIndex: 0, text: 'Первая фраза.' })) {
    cl0.push(ch);
  }
  const cl1 = [];
  for await (const ch of router.synthesizeClause({ callId: 'call_sticky', turnId: 't1', clauseIndex: 1, text: 'Вторая фраза.' })) {
    cl1.push(ch);
  }
  assert.equal(cl0[0].engineId, 'gemini-3.8-flash-lite-tts');
  assert.equal(cl0[0].voice, 'Charon', 'Male echo must map to male Charon on Gemini fallback');
  assert.equal(cl1[0].engineId, 'gemini-3.8-flash-lite-tts', 'Clause 1 MUST stay locked on fallback engine (zero mid-turn voice flip-flop!)');
  assert.equal(cl1[0].voice, 'Charon');
  assert.equal(openaiCalls, 1, 'Primary engine must NOT be retried mid-call after sticky fallback locked');
  assert.equal(geminiCalls, 2);

  // After call ends, preferred engine is STILL openai-gpt-4o-mini-tts (NOT corrupted by transient fallback!)
  router.clearCallCoalescers('call_sticky');
  router.onCallEnded();
  assert.equal(router.getPreferredConfig().engineId, 'openai-gpt-4o-mini-tts');
  assert.equal(router.getActiveConfig().engineId, 'openai-gpt-4o-mini-tts');
  assert.equal(router.getActiveConfig().voice, 'echo');

  // Next call cleanly recovers back to OpenAI!
  const nextCallChunk = [];
  for await (const ch of router.synthesizeClause({ callId: 'call_next', turnId: 't2', clauseIndex: 0, text: 'Новый звонок.' })) {
    nextCallChunk.push(ch);
  }
  assert.equal(nextCallChunk[0].engineId, 'openai-gpt-4o-mini-tts');
  assert.equal(nextCallChunk[0].voice, 'echo');
  await router.dispose();

  // 4c. Empty 0-chunk cloud response MUST trigger fallback instead of silence!
  const emptyRouter = new TtsRouter({
    env: { GOOGLE_API_KEY: 'AIza-empty' },
    defaultEngineId: 'gemini-3.8-flash-tts',
    localProvider: new LocalMlxTtsProvider({
      runtimeManager: new TtsRuntimeManager({
        pythonPath: '/nonexistent/python3',
        fs: { stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
        ramGuard: new RamGuard({ fetchImpl: async () => { throw new Error('offline'); } }),
      }),
    }),
    fetchImpl: async () => new Response('data: [DONE]\n\n', { status: 200 }),
  });
  const emptyFallback = [];
  for await (const ch of emptyRouter.synthesizeClause({ callId: 'c_empty', turnId: 't_e', text: 'Не молчи!' })) {
    emptyFallback.push(ch);
  }
  assert.equal(emptyFallback.length, 1);
  assert.equal(emptyFallback[0].engineId, 'browser-webspeech');
  assert.equal(emptyFallback[0].fallbackFrom, 'gemini-3.8-flash-tts');
  await emptyRouter.dispose();

  // 4d. Explicit switch_voice persists across calls in repository, while temporary prewarm fallback does NOT overwrite user preference!
  const repo = new MemoryProactiveRepository();
  await repo.saveBot({
    id: 'bot_prime',
    slug: 'prime',
    name: 'Prime',
    role: 'chief_meta',
    voiceConfig: { ttsEngineId: 'browser-webspeech', voice: 'Milena' },
  });
  const eventBus = new ProactiveEventBus();
  const persistMgr = new CallSessionManager({
    eventBus,
    modelRouter: new ModelRouter(),
    repository: repo,
    ttsRouter: new TtsRouter({ defaultEngineId: 'browser-webspeech', env: {} }),
  });

  const priorDefault = (await repo.getSettings()).defaultTtsEngineId;
  const c1 = await persistMgr.startCall({ botId: 'bot_prime' });
  await persistMgr.handleControl({
    callId: c1.callId,
    action: 'switch_voice',
    engineId: 'browser-webspeech',
    voice: 'Yuri',
  });
  await persistMgr.endCall(c1.callId);

  const savedSettings = await repo.getSettings();
  const savedBot = await repo.getBot('bot_prime');
  assert.equal(savedSettings.defaultTtsEngineId, priorDefault, 'changing one Dot must not change the entire fleet');
  assert.equal(savedBot.voiceConfig.voice, 'Yuri');

  // Call #2 automatically inherits persisted voice 'Yuri'!
  const c2 = await persistMgr.startCall({ botId: 'bot_prime' });
  assert.equal(c2.tts.voice, 'Yuri');
  await persistMgr.endCall(c2.callId);
  await persistMgr.dispose();
});

test('Audit 5: Transcript dedup on concurrent finals, mid-stream barge-in retention (no duplicate history), amendment barge-in & queued card contract', async () => {
  const eventBus = new ProactiveEventBus();
  const modelRouter = new ModelRouter();
  let sttCalls = 0;
  let releaseStt;
  const sttGate = new Promise(r => { releaseStt = r; });

  let fastCalls = 0;
  let releaseMidStream;
  const midStreamGate = new Promise(r => { releaseMidStream = r; });

  const orchestrator = new DualBrainOrchestrator({
    modelRouter,
    fastInvoker: async function* ({ turnId, signal }) {
      fastCalls += 1;
      if (turnId === 'turn_mid_barge') {
        yield '{"track":"fast_only"}\n';
        yield 'Первая часть ответа, которую пользователь услышал. ';
        await new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
          midStreamGate.then(resolve);
        });
        signal?.throwIfAborted?.();
        yield 'Вторая часть которую точно не слышал.';
        return;
      }
      yield '{"track":"spawn_deep","deep_brief":"Check details","lanes":["verify"]}\n';
      yield 'Принял, проверяю детали.';
    },
    deepInvoker: async () => ({
      spokenAmendment: 'Проверил: всё сходится по метрикам.',
      visualCard: { v: 1, title: 'Metrics', blocks: [{ type: 'text', text: 'OK' }] },
      lanesSummary: 'verify',
    }),
  });

  const manager = new CallSessionManager({
    eventBus,
    modelRouter,
    orchestrator,
    localVoice: {
      async transcribeCallChunk() {
        sttCalls += 1;
        await sttGate;
        return { text: 'Параллельный запрос', modelId: 'gigaam-dev', durationMs: 1400, rmsDb: -18, peakDb: -6 };
      },
    },
    ttsRouter: new TtsRouter({ defaultEngineId: 'browser-webspeech', env: {} }),
  });

  const started = await manager.startCall({ botId: 'bot_prime', ttsEngineId: 'browser-webspeech', language: 'ru' });

  // 5a. Concurrent duplicate final chunks for the SAME turnId MUST deduplicate!
  const p1 = manager.handleAudioChunk({
    callId: started.callId,
    turnId: 'turn_dup_1',
    seq: 1,
    isPartial: false,
    audioBase64: Buffer.from('wav1').toString('base64'),
  });
  const p2 = manager.handleAudioChunk({
    callId: started.callId,
    turnId: 'turn_dup_1',
    seq: 1,
    isPartial: false,
    audioBase64: Buffer.from('wav1').toString('base64'),
  });
  const dupRes = await p2;
  assert.equal(dupRes.ignored, true);
  assert.equal(dupRes.reason, 'duplicate_final_in_flight');
  releaseStt();
  const r1 = await p1;
  assert.equal(sttCalls, 1, 'Duplicate concurrent final must NOT invoke STT twice');
  assert.equal(fastCalls, 1, 'Duplicate concurrent final must NOT invoke LLM twice');
  if (r1.deepPromise) await r1.deepPromise;

  // Check queued deep card event includes queued:true & spokenAmendment
  const deepCardEv = eventBus.eventsSince(0).find(e => e.type === 'call.deep.card');
  assert.ok(deepCardEv, 'Expected call.deep.card');
  assert.equal(deepCardEv.payload.queued, true, 'call.deep.card must include queued:true when bot is speaking');
  assert.match(deepCardEv.payload.spokenAmendment, /Проверил/);

  // 5b. Mid-playback barge-in on System 2 amendment MUST succeed (not ignored: not_speaking!)
  const amendId = deepCardEv.payload.amendmentId;
  const speakRes = await manager.handleControl({
    callId: started.callId,
    action: 'speak_amendment',
    amendmentId: amendId,
  });
  assert.equal(speakRes.ok, true);
  assert.equal(manager.getState(started.callId).state, CALL_STATES.FAST_SPEAKING, 'Amendment must stay FAST_SPEAKING until playback_ended');
  const amendBarge = await manager.handleControl({
    callId: started.callId,
    action: 'barge_in',
    turnId: `${r1.turnId}:amendment`,
    spokenCharOffset: 10,
  });
  assert.equal(amendBarge.ignored, undefined, 'Barge-in during amendment playback must NOT be ignored');

  // 5c. Mid-stream barge-in MUST keep spoken prefix in fullTranscript in user->assistant order AND avoid duplicate history entries!
  const midTurnPromise = manager.handleAudioChunk({
    callId: started.callId,
    turnId: 'turn_mid_barge',
    isPartial: false,
    text: 'Расскажи длинный ответ',
  });
  await new Promise(r => setTimeout(r, 25));
  const midBarge = await manager.handleControl({
    callId: started.callId,
    action: 'barge_in',
    turnId: 'turn_mid_barge',
    spokenCharOffset: 24,
  });
  releaseMidStream();
  const midTurnRes = await midTurnPromise;
  assert.equal(midTurnRes.aborted, true);
  assert.equal(midBarge.ignored, undefined);

  const sess = manager._sessions.get(started.callId);
  const midEntries = sess.fullTranscript.filter(t => t.turnId === 'turn_mid_barge');
  assert.equal(midEntries.length, 2, 'fullTranscript must retain BOTH user turn and interrupted assistant spoken prefix');
  assert.equal(midEntries[0].role, 'user');
  assert.equal(midEntries[1].role, 'assistant');
  assert.equal(midEntries[1].interrupted, true);
  assert.ok(midEntries[1].text.includes('Первая часть'));
  assert.equal(midEntries[1].text.includes('Вторая часть'), false);

  const midHistAssistants = sess.conversationHistory.filter(h => h.role === 'assistant' && h.turnId === 'turn_mid_barge');
  assert.equal(midHistAssistants.length, 1, 'conversationHistory must contain exactly ONE assistant entry for interrupted turn (no duplicates!)');

  // 5d. toggle_deep_auto honors { enabled: false }
  const toggleRes = await manager.handleControl({
    callId: started.callId,
    action: 'toggle_deep_auto',
    enabled: false,
  });
  assert.equal(toggleRes.autoDeep, false);

  await manager.dispose();
});

test('Audit 6: Client CallPlaybackEngine (WebSpeech deterministic voice, multi-clause queue, stale callback immunity, no PCM fade overlap) & CallAudioPipeline barge-in/PTT', async () => {
  const plugin = loadBuiltClientPlugin();

  // 6a. Deterministic WebSpeech voice selection + multi-clause queue + stale callback immunity
  const spokenUtterances = [];
  const speakingTransitions = [];
  let cancelCalls = 0;
  const mockVoices = [
    { name: 'Samantha', lang: 'en-US', voiceURI: 'samantha', localService: true },
    { name: 'Milena', lang: 'ru-RU', voiceURI: 'milena', localService: true },
    { name: 'Yuri', lang: 'ru-RU', voiceURI: 'yuri', localService: true },
  ];
  class MockUtterance {
    constructor(text) { this.text = text; this.lang = ''; this.voice = null; this.rate = 1; }
  }
  const env = {
    SpeechSynthesisUtterance: MockUtterance,
    speechSynthesis: {
      getVoices: () => mockVoices,
      speak: (utt) => { spokenUtterances.push(utt); },
      cancel: () => { cancelCalls += 1; },
      addEventListener() {},
      removeEventListener() {},
    },
    performance: { now: () => 1000 },
  };

  const playback = new plugin.CallPlaybackEngine({
    env,
    onSpeakingChange: (speaking, turnId, meta) => speakingTransitions.push({ speaking, turnId, meta }),
  });

  playback.enqueueChunk({ turnId: 't_ws', clauseIndex: 0, format: 'webspeech_directive', engineId: 'browser-webspeech', text: 'Первая фраза.', lang: 'ru-RU', voice: 'Yuri' });
  playback.enqueueChunk({ turnId: 't_ws', clauseIndex: 1, format: 'webspeech_directive', engineId: 'browser-webspeech', text: 'Вторая фраза.', lang: 'ru-RU' });

  assert.equal(spokenUtterances.length, 2);
  assert.equal(spokenUtterances[0].voice?.name, 'Yuri', 'Must deterministically select requested RU voice Yuri');
  assert.equal(spokenUtterances[1].voice?.name, 'Yuri', 'Must keep locked RU voice Yuri on second clause');

  // Finishing clause 0 MUST NOT flip isSpeaking=false while clause 1 is still pending!
  spokenUtterances[0].onend();
  assert.equal(playback.isSpeaking, true, 'Must remain speaking until ALL queued WebSpeech clauses finish');
  assert.equal(speakingTransitions.filter(t => !t.speaking).length, 0);

  // Finishing clause 1 flips isSpeaking=false once with interrupted:false
  spokenUtterances[1].onend();
  assert.equal(playback.isSpeaking, false);
  assert.equal(speakingTransitions.at(-1).turnId, 't_ws');
  assert.equal(speakingTransitions.at(-1).meta.interrupted, false);

  // Barge-in stopImmediate neutralizes stale async onerror('interrupted') callback!
  playback.enqueueChunk({ turnId: 't_ws2', clauseIndex: 0, format: 'webspeech_directive', engineId: 'browser-webspeech', text: 'Прерываемая фраза.', lang: 'ru-RU' });
  const staleUtt = spokenUtterances[2];
  const savedOnError = staleUtt.onerror;
  playback.stopImmediate();
  assert.ok(cancelCalls >= 1);
  const countAfterStop = speakingTransitions.length;
  // Simulate browser firing stale onerror asynchronously after a new turn starts
  playback.enqueueChunk({ turnId: 't_ws3', clauseIndex: 0, format: 'webspeech_directive', engineId: 'browser-webspeech', text: 'Новая фраза.', lang: 'ru-RU' });
  savedOnError?.();
  assert.equal(playback.isSpeaking, true, 'Stale onerror from aborted utterance must NEVER clear active new turn');
  assert.equal(speakingTransitions.length, countAfterStop + 1);
  playback.dispose();

  // 6b. Rapid enqueueChunk within 16ms of stopImmediate MUST immediately stop old PCM AudioBufferSourceNode (no double audio!)
  const createdSources = [];
  class MockAudioContext {
    constructor() { this.currentTime = 1.0; this.state = 'running'; this.destination = {}; }
    createGain() {
      return {
        gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
        connect() {},
        disconnect() {},
      };
    }
    createBuffer(_ch, len, sr) {
      const data = new Float32Array(len);
      return { duration: len / sr, getChannelData: () => data };
    }
    createBufferSource() {
      const src = {
        stopped: false,
        started: false,
        onended: null,
        connect() {},
        disconnect() {},
        start() { this.started = true; },
        stop() { this.stopped = true; },
      };
      createdSources.push(src);
      return src;
    }
  }
  const pcmEngine = new plugin.CallPlaybackEngine({ env: { AudioContext: MockAudioContext, btoa: s => Buffer.from(s, 'binary').toString('base64'), atob: s => Buffer.from(s, 'base64').toString('binary') } });
  const pcmSample = Buffer.alloc(4800).toString('base64');
  pcmEngine.enqueueChunk({ turnId: 't_pcm1', clauseIndex: 0, audioBase64: pcmSample, sampleRate: 24000, text: 'Old turn' });
  pcmEngine.stopImmediate();
  assert.equal(createdSources[0].onended, null, 'Old source onended must be detached immediately on stopImmediate');
  // New chunk arrives immediately (within 16ms fade window!)
  pcmEngine.enqueueChunk({ turnId: 't_pcm2', clauseIndex: 0, audioBase64: pcmSample, sampleRate: 24000, text: 'New turn' });
  assert.equal(createdSources[0].stopped, true, 'Fading old AudioBufferSourceNode MUST be stopped synchronously before playing new turn!');
  assert.equal(createdSources[1].started, true);
  pcmEngine.dispose();

  // 6c. CallAudioPipeline preserves opening barge-in words (no 260ms echo-tail suppression when interrupted:true) & flushes PTT on release!
  const emittedSegments = [];
  const pipe = new plugin.CallAudioPipeline({
    env: { btoa: s => Buffer.from(s, 'binary').toString('base64') },
    onSegment: (seg) => emittedSegments.push(seg),
  });
  pipe.active = true;
  pipe.setBotSpeaking(true);
  // Barge-in interrupts bot -> interrupted:true MUST NOT set botStoppedAtMs echo tail!
  pipe.setBotSpeaking(false, { interrupted: true });
  assert.equal(pipe.botStoppedAtMs, 0, 'Barge-in interrupted stop must NOT trigger 260ms echo-tail gate');

  // Feed 10 voiced 512-sample frames then call flushSegment() (simulating PTT Space release!)
  const voicedFrame = new Float32Array(512).fill(0.25);
  for (let i = 0; i < 10; i++) pipe.ingestSamples(voicedFrame);
  assert.equal(emittedSegments.length, 0, 'Still speaking before silence EOU');
  const flushed = pipe.flushSegment();
  assert.ok(flushed, 'PTT release flushSegment() must emit buffered speech instead of dropping it');
  assert.equal(emittedSegments.length, 1);
  assert.equal(emittedSegments[0].isPartial, false);
});

test('Audit 7: mlx_tts_server.py preserves VoiceDesign gender preset when style is passed & returns HTTP 500 JSON (not 200 PCM) on pre-chunk error', async () => {
  const { execFileSync } = await import('node:child_process');
  const scriptPath = resolve(rootDir, 'core/voice-call/tts/sidecars/mlx_tts_server.py');
  const pyCheck = `
import importlib.util, json, io
spec = importlib.util.spec_from_file_location("mlx_tts_server", ${JSON.stringify(scriptPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. VoiceDesign preset + style must NOT drop female voice preset!
seen_kwargs = {}
class DummyModel:
    def generate(self, text="", instruct="", lang_code="", stream=True, streaming_interval=0.5):
        seen_kwargs["instruct"] = instruct
        seen_kwargs["lang_code"] = lang_code
        yield [0.1, -0.1, 0.2, -0.2]

mod.STATE.update({"model": DummyModel(), "backend": "mlx-audio", "model_id": "local-qwen3-tts-voicedesign", "hf_repo": "mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-8bit", "sample_rate": 24000})
chunks = list(mod.iter_synthesize_pcm16({"text": "Привет!", "voice": "akira_crisp_female", "style": "energetic, crisp", "language": "ru"}))
assert len(chunks) == 1 and len(chunks[0]) == 8
assert "female voice" in seen_kwargs["instruct"].lower(), f"Lost female preset: {seen_kwargs}"
assert "energetic, crisp" in seen_kwargs["instruct"].lower(), f"Lost style: {seen_kwargs}"
assert seen_kwargs["lang_code"] == "Russian"

# 2. Pre-first-chunk error must return real HTTP 500 JSON (headers NOT sent as 200!)
class FailingModel:
    def generate(self, **kwargs):
        raise RuntimeError("Synthetic MLX failure")
        yield []

mod.STATE.update({"model": FailingModel(), "backend": "mlx-audio", "model_id": "local-qwen3-tts-voicedesign", "hf_repo": "VoiceDesign", "sample_rate": 24000})
mod.TOKEN = "test-tok"

sent = {"code": None, "headers": {}, "body": b""}
class FakeHandler(mod.Handler):
    def __init__(self, body_bytes):
        self.path = "/synthesize"
        self.headers = {"Authorization": "Bearer test-tok", "Content-Length": str(len(body_bytes))}
        self.rfile = io.BytesIO(body_bytes)
        self.wfile = io.BytesIO()
        self.close_connection = False
    def send_response(self, code, message=None):
        sent["code"] = code
    def send_header(self, k, v):
        sent["headers"][k] = v
    def end_headers(self):
        pass

h = FakeHandler(json.dumps({"text": "Тест ошибки", "format": "pcm16"}).encode("utf-8"))
h.do_POST()
assert sent["code"] == 500, f"Expected HTTP 500, got {sent['code']}"
payload = json.loads(h.wfile.getvalue().decode("utf-8"))
assert payload["ok"] is False and "Synthetic MLX failure" in payload["error"]
print("OK")
`;
  const out = execFileSync('python3', ['-c', pyCheck], { encoding: 'utf8' });
  assert.equal(out.trim(), 'OK');
});

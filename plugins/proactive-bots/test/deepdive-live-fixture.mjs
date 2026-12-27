import { setTimeout as sleep } from 'node:timers/promises';
import { createLearning } from '../core/dive/learning.js';
import { createFeature } from '../core/features/dive.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { CallSessionManager, DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';

export const row = (text, x=.88, y=.08) => ({ text, x, y });
export const waitFor = async (test, timeout = 2500) => {
  const started = Date.now();
  do {
    if (await test()) return;
    await sleep(8);
  } while (Date.now() - started < timeout);
  throw new Error('test condition timeout');
};
export async function windowFixture(opts = {}) {
  const eventBus = new ProactiveEventBus();
  const live = [];
  eventBus.subscribe(frame => live.push(frame));
  const ramGuard = { check:async () => ({ allowed:true }) };
  const botId = 'bot_visual';
  const killSwitch = new KillSwitch(), redactor = new RedactionEngine();
  const cloud = { provider:'fixture', model:'voice', billingTier:'flat_subscription' };
  const local = { provider:'ollama', model:'test:4b', billingTier:'free_local' };
  const policy = { billingPolicy:'subscription_first' };
  const settings = { billingPolicy:'subscription_first' };
  const bot = { id:botId, name:'Demo', status:'active', modelRouting:policy };
  const repository = new MemoryProactiveRepository();
  repository.getBot = async id => id === botId ? bot : null;
  repository.getSettings = async () => settings;
  const calls = [], physical = [], fast = [], deep = [], reservations = [], settlements = [], localCalls = [];
  let time = Date.now();
  const services = {
    dataDir:':memory:', redactor, killSwitch, repository,
    botRunner:{ async _streamDirectLlm(args) {
      calls.push(args);
      if (opts.answer) return opts.answer(args);
      return { text:'Фильтр вверху справа.' };
    } },
    cashGuard:{
      reserveSpend(request) { reservations.push(request); return { ok:!opts.deny, reservationId:'reservation' }; },
      settleSpend(request) { settlements.push(request); },
    },
    modelRouter:{ ollamaBaseUrl:'http://127.0.0.1:11434',
      resolveRoute:({policy}) => ({ selected:policy.billingPolicy === 'free_only' ? local : cloud }) },
  };
  const learning = createLearning(services, { now:() => time });
  const dive = createFeature(services, { learning,
    available:true, now:() => time,
    async localModel(path, payload, signal) {
      localCalls.push({ path, payload, signal });
      if (path === '/api/tags') return { models:opts.models || [{ model:'test:4b' }] };
      if (path === '/api/show') return { details:{format:'gguf'}, model_info:{'general.architecture':'demo','general.parameter_count':1}, ...opts.info };
      return { done:true, done_reason:'stop', response:opts.localAnswer || 'На складе изменился остаток.' };
    },
    launchNative:opts.native || (async ({ onMessage, onClose, signal }) => {
      const state = (phase,reason = '') => onMessage({ kind:'state', phase, reason, source:'call' });
      const handle = {
        closed:false, commands:[], signal, state, emit:onMessage,
        send(message) {
          this.commands.push(message);
          if (message.cmd === 'configure') state('idle');
          if (message.cmd === 'call') { state('picking'); if (!opts.delayPicker) state('recording'); }
          if (message.cmd === 'read') {
            if (opts.read) opts.read(message, this);
            else this.frame([row('Filter'),row('Inventory sample')]);
          }
        },
        frame(rows, extra = {}) {
          onMessage({ kind:'reading', request:this.commands.findLast(c => c.cmd === 'read')?.request,
            audit:rows.map(r => r.text).join('\n'), rows, ...extra });
        },
        close() { this.closed = true; onClose(false); },
      };
      physical.push(handle);
      return handle;
    }),
  });
  services.features = { dive };
  const modelRouter = new ModelRouter();
  const manager = new CallSessionManager({
    servicesRef:services, repository, eventBus, modelRouter, ramGuard, redactor,
    localVoice:opts.localVoice || null,
    ttsRouter:new TtsRouter({ env:{}, ramGuard, defaultEngineId:'browser-webspeech' }),
    orchestrator:new DualBrainOrchestrator({ modelRouter,
      fastInvoker:async args => { fast.push(args); return 'Обычный ответ.'; },
      deepInvoker:async args => { deep.push(args); return { spokenAmendment:'Фоновый ответ.' }; },
    }),
  });
  services.callManager = manager;
  const { callId } = await manager.startCall({ botId, language:'ru' });
  const control = (action, data = {}) => manager.handleControl({ callId, action, ...data });
  const speak = (text, turnId, extra = {}) => manager.handleAudioChunk({ callId, turnId, text, ...extra });
  const session = manager._sessions.get(callId);
  const state = async () => (await control('window_status')).visual;
  const begin = (mode = 'guide', extra = {}) => control('window_start', { mode, consent:true,
    cloudConsent:mode === 'cloud', route:mode === 'guide' ? '' : mode === 'cloud' ? 'fixture/voice' : 'ollama/test:4b', ...extra });
  const open = async (mode, extra) => {
    await begin(mode, extra);
    await waitFor(async () => (await state())?.phase === 'ready', opts.native ? 60000 : 2500);
    return physical.at(-1);
  };
  const events = type => live.filter(event => event.type === type).map(event => event.payload);
  const dispose = async () => { await manager.dispose(); await dive.dispose(); };
  return { manager, services, session, learning, bot, settings, botId, callId, calls, localCalls, physical, fast, deep,
    reservations, settlements, redactor, killSwitch, dive, control, open, begin, speak, events, dispose, state,
    cloud, local, advance:(ms=1200) => { time += ms; } };
}

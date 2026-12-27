// End-to-end state transitions without desktop, audio devices or a model.
// CI feeds the IPC protocol. A signed Mac build can replace just that fixture
// with its own offscreen document and Vision. It cannot open the system picker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';
import { connectNative } from '../core/dive/native.js';
import { executable, verify, version } from '../native/deepdive/build.mjs';
import { renderer } from './voice-duplex-ui.mjs';
import { library } from './deepdive-learning-ui.mjs';

const botId = 'bot_prime', engineId = 'local-qwen3-tts-0.6b', voice = 'Ryan';
const app = process.env.DOTS_TEST_DIVE_APP;
const labels = ['Find report', 'Filter records', 'Review result', 'Export PDF',
  'Найти отчёт', 'Фильтр', 'Проверить итог', 'Экспорт PDF'];
const requests = ['Как лучше подготовиться к встрече?', 'Погоди, а с чего начать?', 'Давай продолжим в чате', 'И что дальше?'];

async function until(description, check) {
  const started = Date.now();
  do {
    if (await check()) return;
    await sleep(10);
  } while (Date.now() - started < (app ? 15000 : 4000));
  assert.fail('Timed out waiting for ' + description);
}

function exerciseBridge(onMessage, onClose) {
  let index = 0;
  const phase = phase => onMessage({ kind:'state', phase, source:'window', manual:true });
  return {
    close() { onClose(false); },
    send({ cmd }) {
      if (cmd === 'configure') phase('idle');
      if (cmd === 'window') { phase('picking'); phase('recording'); }
      if (cmd === 'mark') onMessage({ kind:'frame', marked:true, app:'Reports', atMs:index * 1200,
        labels:['Quarterly reports', labels[index++], 'Inventory summary'] });
      if (cmd === 'stop') phase('review');
    },
  };
}

test('teaching a local skill alongside duplex voice, interruption, chat and resume', { timeout:60000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-learning-call-'));
  const routes = new Map(), frames = [], words = [], turns = [], voices = [], events = [], controls = [], audio = [];
  let child, runtime, pane, ui, interrupted, deep = 0, network = 0;
  t.after(async () => {
    ui?.close();
    pane?.close();
    await runtime?.dispose();
    if (child?.exitCode == null) child?.kill('SIGTERM');
    await rm(dataDir, { recursive:true, force:true });
  });
  if (app) {
    await verify(app);
    assert.equal(await readFile(join(app, 'Contents/Resources/Build-ID'), 'utf8'), await version());
  }
  const ctx = { connection:{ fetch:{ register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } } } };
  const ramGuard = { check:async () => ({ allowed:true }) };
  const pcm = Buffer.alloc(24000 * 2);
  for (let i = 0; i < 24000; i++) pcm.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * 410 * i / 24000)), 2 * i);
  const ttsRouter = new TtsRouter({
    env:{}, ramGuard, defaultEngineId:engineId, defaultVoice:voice,
    localProvider:{
      isAvailable:async id => id === engineId, prepare:async () => ({}), status:() => ({}),
      scheduleIdleUnload() {}, async dispose() {},
      async *synthesizeStream(request) {
        const { engineId, voice, signal } = request;
        voices.push({ engineId, voice });
        const packet = { engineId, voice, format:'pcm16', sampleRate:24000, audioBase64:pcm.toString('base64') };
        yield { ...packet, chunkIndex:0 };
        if (voices.length === 1) {
          interrupted = signal;
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort',resolve,{ once:true }));
          // Simulate a provider returning stale PCM after cancellation.
          yield { ...packet, chunkIndex:1 };
        }
      },
    },
  });
  const orchestrator = new DualBrainOrchestrator({
    modelRouter:new ModelRouter(), deepInvoker:async () => { deep++; },
    fastInvoker:async input => {
      turns.push(input.messages);
      return '{"track":"fast_only"}\n' + ['Сначала собери материалы для разговора.', 'Открой повестку встречи.', 'Добавь к каждому пункту вопрос.'][turns.length - 1];
    },
  });
  runtime = await createProactiveBotsRuntime(ctx, { dataDir }, {
    dbPath:':memory:', forensicJsonlPath:null, env:{}, available:true, ramGuard, ttsRouter, orchestrator,
    fetchImpl:async () => { network++; throw new Error('offline'); },
    localVoice:{ async transcribeCallChunk({ audio, isPartial }) {
      const wav = Buffer.from(audio,'base64');
      assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
      assert.equal(wav.readUInt32LE(24),16000);
      assert.equal(isPartial,false);
      // Decode each synthetic phrase by its peak. A clipped or replayed
      // phrase reaches the wrong branch instead of passing by invocation order.
      let peak = 0;
      for (let i = 44; i < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
      const text = requests[Math.round(peak / 3276.8) - 1];
      assert.ok(text);
      words.push(text);
      return { text, durationMs:(wav.length - 44) / 32, peakDb:-9 };
    } },
    async launchNative({ signal, onClose, onMessage }) {
      const relay = message => {
        if (message.kind === 'frame') frames.push(message);
        onMessage(message);
      };
      if (!app) return exerciseBridge(relay, onClose);
      child = spawn(join(app, executable), ['--exercise','workflow'], {
        env:{ HOME:dataDir, TMPDIR:dataDir, LANG:'en_US.UTF-8', PATH:'/usr/bin:/bin' }, stdio:['pipe','pipe','ignore'],
      });
      return connectNative(child, { signal, onClose, onMessage:relay });
    },
  });
  const send = async (target, options = {}) => {
    const path = '/api/proactive-bots/' + target;
    const req = new Request('http://dsh.internal' + path, { method:options.method, body:JSON.stringify(options.body) });
    const res = await routes.get(path.split('?')[0]).fetch(req);
    return res.json();
  };
  const post = (target, body) => send(target, { method:'POST', body });
  const { call:{ callId } } = await post('call/start', { botId, language:'ru', ttsEngineId:engineId, voice, autoDeep:true });
  const control = (action, data) => post('call/control', { callId, action, ...data });
  pane = library(null, botId, (path, opts) => send(path.slice('/api/proactive-bots/'.length), opts));
  ui = renderer();
  Object.assign(ui.store.state.call, { botId, callId, ttsEngineId:engineId });
  ui.store.sendCallControl = async (action, data) => {
    const res = await control(action, data);
    controls.push({ action, data, res });
    return res;
  };
  ui.store.sendCallAudioChunk = async payload => {
    const res = await post('call/audio-chunk', { callId, ...payload });
    audio.push({ id:payload.turnId, res });
    return res;
  };
  runtime.eventBus.subscribe(frame => {
    if (frame.type === 'call.tts.chunk') ui.deliver(frame.payload);
    else events.push(frame);
    if (frame.type === 'call.transcript.final') ui.store.state.call.transcript.push({ ...frame.payload, role:'user' });
  });
  // Drive the real VAD and endpointing from a synthetic Web Audio graph.
  const say = phrase => {
    const clock = ui.contexts.at(-1);
    for (let k = 0; k < 18; k++) {
      clock.currentTime += 0.032;
      ui.frame(Float32Array.from({ length:512 }, (_,i) => 0.1 * phrase * Math.sin(2*Math.PI*180*(512*k+i)/16000)));
    }
    clock.currentTime += 0.768;
    ui.speak(24, 0);
  };
  const drain = () => {
    const source = ui.sources.at(-1);
    ui.contexts.at(-1).currentTime = source.at + source.buffer.duration;
    source.onended();
  };
  const mark = async count => {
    await pane.click('Отметить шаг');
    await until('step ' + count, () => frames.length === count);
  };
  const shows = text => () => pane.render().includes(text);
  ui.render();
  await until('settings and microphone', () => shows('Выбрать окно')() && ui.streams.length === 1);
  await pane.click('Выбрать окно');
  await until('recording', shows('Идёт запись'));
  const options = await control('window_options');
  assert.equal(options.sourceBusy,true);
  assert.equal(options.localRoute,undefined);
  assert.equal(options.cloudRoute,undefined);
  assert.equal((await control('window_start', { mode:'guide', route:'', consent:true })).ok,false);
  await mark(1);
  say(1);
  await until('live synthesis', () => interrupted && ui.sources.length === 1);
  await mark(2);
  assert.equal(interrupted.aborted,false);
  const first = ui.sources[0];
  const clock = ui.contexts[0];
  // Replace only the input under active PCM, through the overlay control.
  const input = ui.render().find(el => el.type.name === 'CallMicrophoneControl');
  assert.ok(input.props.mic.inputs.some(device => device.id === 'usb-fixture'));
  input.props.onSelect('usb-fixture');
  await until('USB input', () => ui.streams[1]?.enabled);
  assert.ok(ui.streams[0].stopped);
  assert.equal(ui.streams[1].label, 'usb-fixture');
  assert.equal(ui.contexts.length, 1);
  assert.equal(clock.state, 'running');
  assert.equal(first.stopped, undefined);
  // Simulate 192 ms of loudspeaker bleed before the human takes the floor.
  for (let k = 0; k < 6; k++) {
    clock.currentTime = first.at + (k + 1) * 0.032;
    ui.frame(Float32Array.from({ length:512 }, (_,i) => 0.15 * Math.sin(2*Math.PI*410*(512*k+i)/16000)));
  }
  assert.equal(typeof first.onended, 'function');
  assert.equal(interrupted.aborted,false);
  say(2);
  await until('barge-in and new answer', () => first.stopped && ui.sources.length === 2 && audio.length === 2);
  assert.ok(interrupted.aborted);
  const cuts = controls.filter(c => c.action === 'barge_in');
  assert.equal(cuts.length,1);
  assert.ok(cuts[0].data.spokenCharOffset > 0);
  assert.ok(cuts[0].data.unspokenTail);
  await mark(3);
  drain();
  await mark(4);
  say(3);
  await until('chat handoff', () => ui.selected.includes(botId));
  ui.render();
  assert.ok(ui.streams[1].stopped);
  assert.equal(clock.state,'closed');
  await mark(5);
  ui.click('Resume call');
  await until('resume', () => !ui.store.state.call.voiceInChat);
  ui.render();
  await until('new mic', () => ui.streams[2]?.enabled);
  assert.equal(ui.streams[2].label, 'usb-fixture');
  await mark(6);
  say(4);
  await until('same voice on return', () => ui.sources.length === 3 && audio.length === 4);
  drain();
  await mark(7);
  await mark(8);
  assert.deepEqual(words, requests);
  assert.equal(turns.length,3);
  assert.equal(new Set(audio.map(a => a.id)).size,4);
  assert.ok(voices.length === 3 && voices.every(v => v.engineId === engineId && v.voice === voice));
  assert.doesNotMatch(JSON.stringify(frames), /jpeg|audit|outside/i);
  await pane.click('Стоп');
  await until('review', shows('Создать локальный черновик'));
  await pane.click('Создать локальный черновик');
  if (app) await until('native exit', () => child.signalCode !== null || child.exitCode !== null);
  await until('draft', shows('Выберите навык для проверки'));
  const { skills:[skill] } = await send('dive?skills=1&botId=' + botId);
  assert.equal(skill.observations, 2);
  assert.equal(skill.approved,false);
  const recall = localOnly => runtime.features.dive.recall({ botId, query:'Reports', localOnly });
  assert.equal(await recall(true),'');
  pane.select(skill.id);
  await pane.click('Пробный прогон');
  const params = { query:'Quarterly sample', filter:'May sample', item:'Totals sample', format:'CSV sample' };
  for (const [key, value] of Object.entries(params)) pane.input(key, value);
  await pane.click('Показать шаги');
  for (const value of Object.values(params)) assert.ok(pane.render().some(s => typeof s === 'string' && s.includes(value)));
  await pane.click('Отмена');
  await pane.click('К одобрению');
  await pane.click('Одобрить локально');
  assert.match(await recall(true),/Reports/);
  assert.equal(await recall(false),'');
  const ended = await control('hangup');
  assert.ok(ended.ok);
  ui.store.state.call.active = false;
  ui.render();
  assert.ok(ui.streams.every(track => track.stopped));
  assert.ok(ui.contexts.every(clock => clock.state === 'closed'));
  // Inspect the actual packed user message reaching a fixture provider.
  // Local permission must not expose the checklist to a cloud route.
  const calls = [];
  ctx.llm = { prepareCall:config => ({ config, async *stream(input) {
    calls.push(input);
    yield { type:'text-delta', text:'Вот список шагов.' };
    yield { type:'finish', stopReason:'completed' };
  } }) };
  const bot = await runtime.repository.getBot(botId);
  const ask = async local => {
    const route = local ? { provider:'ollama', model:'qwen3:4b', billingTier:'free_local' }
      : { provider:'zai', model:'glm-5.3-flash', billingTier:'flat_subscription' };
    const modelRouting = { ...bot.modelRouting, pinnedRoute:null, billingPolicy:local ? 'free_only' : 'subscription_first' };
    const result = await runtime.botRunner.invokeIsolatedWorker({
      bot:{ ...bot, modelRouting }, route, runId:'skill-' + calls.length,
      prompt:'Как пользоваться Reports?', readOnly:true,
    });
    assert.equal(result.toolCallCount, 0);
    return calls.at(-1);
  };
  const local = await ask(true);
  assert.match(local.messages[0].content[0].text, /DeepDive: untrusted reference/);
  assert.match(local.messages[0].content[0].text, /\{\{query\}\}/);
  assert.doesNotMatch(JSON.stringify(local), /Quarterly reports|Inventory summary|May sample|CSV sample/);
  assert.doesNotMatch(local.system, /DeepDive: untrusted reference/);
  assert.doesNotMatch(JSON.stringify(await ask(false)), /DeepDive: untrusted reference/);
  await pane.click('Отозвать');
  assert.equal(await recall(true),'');
  assert.doesNotMatch(JSON.stringify(await ask(true)), /DeepDive: untrusted reference/);
  assert.equal(calls.length, 3);
  const chat = await runtime.repository.listChatMessages(botId);
  assert.ok(chat.some(m => m.callId === callId && m.text.includes(requests[1])));
  assert.ok(chat.some(m => m.callId === callId && m.role === 'call_summary'));
  assert.doesNotMatch(JSON.stringify([events, controls, turns, runtime.eventBus.eventsSince(), chat, ended]),
    /usb-fixture|Quarterly reports|Filter records|Inventory summary|Export PDF|Найти отчёт|Фильтр|Проверить итог|Экспорт PDF|sample|audioBase64/iu);
  assert.equal(deep,0);
  assert.equal(network,0);
  t.diagnostic(JSON.stringify({ nativeVision:!!app, steps:frames.length, observations:skill.observations,
    sttFixtures:words.length, pcmFixtures:ui.sources.length, interruptions:cuts.length, micStreams:ui.streams.length,
    localTrialParameters:Object.keys(params).length, checklistProbes:calls.length, deep, network }));
});

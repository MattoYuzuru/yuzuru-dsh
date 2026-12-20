import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRouter } from '../core/execution/model-router.js';
import { CallSessionManager } from '../core/voice-call/call-session-manager.js';
import { DualBrainOrchestrator } from '../core/voice-call/dual-brain-orchestrator.js';
import { TtsRouter } from '../core/voice-call/tts/tts-router.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';

test('simultaneous calls isolate voices, including a third call with no explicit voice', async t => {
  const router = new TtsRouter({ defaultEngineId: 'browser-webspeech', defaultVoice:'Milena', env:{} });
  const manager = new CallSessionManager({ eventBus:new ProactiveEventBus(), modelRouter:new ModelRouter(), ttsRouter:router });
  t.after(()=>manager.dispose());
  const a=await manager.startCall({botId:'a',voice:'Yuri'});
  const b=await manager.startCall({botId:'b',voice:'Milena'});
  assert.equal(manager.getState(a.callId).tts.voice,'Yuri');
  assert.equal(manager.getState(a.callId).tts.lastActual.voice,'Yuri');
  assert.equal(manager.getState(b.callId).tts.voice,'Milena');
  await manager.endCall(b.callId);
  const c=await manager.startCall({botId:'c'});
  assert.equal(c.tts.voice,'Milena');
  assert.equal(manager.getState(a.callId).tts.voice,'Yuri');
});

test('failed pinned TTS visibly falls back without sending to a second cloud or losing the transcript', async t => {
  const modelRouter=new ModelRouter();
  const eventBus=new ProactiveEventBus(), events=[];
  const publish=eventBus.publish.bind(eventBus);
  eventBus.publish=(type,data)=>{events.push(type);return publish(type,data)};
  const router=new TtsRouter({defaultEngineId:'gemini-3.8-flash-tts',env:{},geminiProvider:{
    isAvailable:async()=>true,async *synthesizeStream(){throw new Error('test outage')}
  }});
  router.localProvider.isAvailable = async()=>false;
  const m=new CallSessionManager({eventBus,modelRouter,ttsRouter:router,
    orchestrator:new DualBrainOrchestrator({modelRouter, fastInvoker:async()=>'{"track":"fast_only"}\nОтвет сохранён.'})});
  t.after(()=>m.dispose());
  const call=await m.startCall({botId:'a',voice:'Kore'});
  const reply=await m.handleAudioChunk({callId:call.callId,turnId:'one',text:'Как дела?',isPartial:false});
  assert.equal(reply.spokenText,'Ответ сохранён.');
  assert.ok(events.includes('call.config.updated'));
  assert.ok(events.includes('call.tts.chunk'));
  assert.equal(m.getState(call.callId).tts.lastActual.fallbackFrom,'gemini-3.8-flash-tts');
  assert.equal(m.getState(call.callId).tts.engineId,'browser-webspeech');
  await m.handleControl({callId:call.callId,action:'playback_ended',turnId:'one'});
  const session=m._sessions.get(call.callId);
  assert.equal(session.fullTranscript.at(-1).text,'Ответ сохранён.');
  assert.equal(m.getState(call.callId).state,'LISTENING');
});

import {MemoryProactiveRepository} from '../core/storage/repository.js';

async function fallbackFixture(t, local) {
  const repository=new MemoryProactiveRepository();
  await repository.saveBot({id:'alpha',name:'Alpha',slug:'alpha',voiceConfig:{ttsEngineId:'gemini-3.8-flash-tts',voice:'Kore'}});
  const chunks=[];
  let attempts=0;
  const modelRouter=new ModelRouter();
  const router=new TtsRouter({env:{},geminiProvider:{isAvailable:async()=>true,async *synthesizeStream(){attempts++;throw new Error('test outage')}},
    localProvider:{dispose(){},scheduleIdleUnload(){},isAvailable:async()=>false,...local}, ramGuard:{check:async()=>({allowed:true})}});
  const m=new CallSessionManager({repository,modelRouter,ttsRouter:router,eventBus:{publish(type,data){if(type==='call.tts.chunk')chunks.push(data)}}});
  t.after(()=>m.dispose());
  const {callId}=await m.startCall({botId:'alpha'});
  const session=m._sessions.get(callId);
  const speak=turnId=>m._speakClause(session,{turnId,text:'Голос.',clauseIndex:0,isFinal:true,signal:session.abortController.signal});
  return {m,session,callId,repository,chunks,speak,attempts:()=>attempts};
}

test('system voice requires a real playback receipt and survives a new call; a late receipt cannot undo manual selection',async t=>{
  const {m,callId,repository,chunks,speak,attempts}=await fallbackFixture(t);
  await speak('a');
  assert.equal(chunks[0].engineId,'browser-webspeech');
  assert.equal((await repository.getBot('alpha')).voiceConfig.voice,'Kore');
  const receipt={callId,action:'browser_voice_result',turnId:'a',voiceEpoch:chunks[0].voiceEpoch,voice:'Milena',ok:true};
  assert.equal((await m.handleControl(receipt)).ok,true);
  await speak('b');
  assert.equal(attempts(),1);
  assert.equal((await repository.getBot('alpha')).voiceConfig.voice,'Milena');
  await m.endCall(callId);
  const next=await m.startCall({botId:'alpha'});
  assert.equal(next.tts.engineId,'browser-webspeech');
  assert.equal(next.tts.voice,'Milena');
  await m._speakClause(m._sessions.get(next.callId),{turnId:'a',text:'Тест.',isFinal:true});
  await m.handleControl({callId:next.callId,action:'switch_voice',engineId:'browser-webspeech',voice:'Yuri'});
  assert.equal((await m.handleControl({...receipt,callId:next.callId})).stale,true);
  assert.equal((await repository.getBot('alpha')).voiceConfig.voice,'Yuri');
});

test('failed Web Speech retains transcript and local retry sends no cloud request',async t=>{
  const {m,session,callId,repository,chunks,speak,attempts}=await fallbackFixture(t);
  await speak('a');
  session.fullTranscript.push({role:'assistant',text:'Текст сохранён.'});
  await m.handleControl({callId,action:'browser_voice_result',turnId:'a',voiceEpoch:chunks[0].voiceEpoch,ok:false});
  assert.equal(m.getState(callId).ttsUnavailable,true);
  assert.equal((await repository.getBot('alpha')).voiceConfig.voice,'Kore');
  await m.handleControl({callId,action:'retry_local_voice'});
  assert.equal(attempts(),1);
  assert.equal(chunks.at(-1).text,'Текст сохранён.');
  assert.equal(session.fullTranscript.length,1);
});

for (const fails of [false,true]) test('local fallback only persists after complete audio, midstream failure='+fails,async t=>{
 const local={isAvailable:async id=>id==='local-qwen3-tts-0.6b',async *synthesizeStream({engineId,voice}) {
   yield {engineId,voice,audioBase64:'AQI=',chunkIndex:0};if(fails)throw Error('interrupted');
 }};
 const {repository,chunks,speak}=await fallbackFixture(t,local);
 if(fails)await assert.rejects(speak('a'),/interrupted/);else await speak('a');
 assert.equal(chunks.length,1);
 assert.equal((await repository.getBot('alpha')).voiceConfig.ttsEngineId,fails?'gemini-3.8-flash-tts':'local-qwen3-tts-0.6b');
});

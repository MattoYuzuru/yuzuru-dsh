import test from 'node:test';
import assert from 'node:assert/strict';
import { windowFixture, waitFor } from './deepdive-live-fixture.mjs';

async function setup(t, options = {}) {
  const h = await windowFixture(options);
  t.after(() => h.dispose());
  const { learning, dive, botId, callId } = h;
  const events = ['Filter','Save','Export'].map(text => ({ kind:'frame', app:'Reports', labels:[text] }));
  const { ids:[id] } = await learning.ingest({ source:'window', events, botId, locale:'ru' });
  const post = (action, data = {}) => dive.handle({ method:'POST', body:{ botId, action, ...data } });
  const { skill } = await post('skill.approve', { id, revision:1 });
  const { practice } = await post('practice.start', { id, revision:skill.revision, callId,
    voiceConsent:true, language:'ru', params:{ filter:'Pineapple' } });
  const status = async () => (await post('practice.status', { id:practice.id })).practice;
  const stop = async () => post('practice.stop', { id:practice.id, version:(await status()).version });
  return { ...h, status, stop };
}

test('DeepDive runs live commands only for the linked practice and keeps private words and instructions off every route', async t => {
  const h = await setup(t);
  let warmed = 0;
  h.manager.prewarmer.onPartialTranscript = async () => { warmed++; return {}; };
  const partial = await h.speak('Дип дайв', 'next', { isPartial:true, seq:1 });
  assert.equal(partial.prewarmTriggered, false);
  assert.equal(warmed, 0);
  assert.equal((await h.status()).step, 1);
  const next = await h.speak('Дип дайв, дальше.', 'next');
  assert.match(next.spokenText, /Шаг 2 из 3/);
  assert.equal((await h.status()).step, 2);
  assert.equal((await h.speak('Дип дайв, дальше.', 'next')).ignored, true);
  assert.equal((await h.status()).step, 2);
  assert.match((await h.speak('DeepDive back', 'back')).spokenText, /Шаг 1/);
  assert.match((await h.speak('Дипдайв, пауза.', 'pause')).spokenText, /на паузе/);
  assert.match((await h.speak('Дипдайв, продолжить.', 'resume')).spokenText, /Шаг 1/);
  assert.match((await h.speak('Дипдайв, сохрани в чат Pineapple', 'unknown')).spokenText, /скажите/);
  assert.equal((await h.status()).step, 1);
  assert.equal(h.calls.length + h.fast.length + h.deep.length + h.localCalls.length, 0);
  assert.equal(h.session.ttsRouter.localOnly, false);
  assert.ok(h.events('call.tts.chunk').length > 0);
  assert.ok(h.events('call.tts.chunk').every(e => e.localOnly === true));
  for (const kind of ['call.fast.delta', 'call.transcript.partial', 'call.transcript.final']) {
    assert.ok(h.events(kind).length && h.events(kind).every(e => e.visual === true));
    assert.doesNotMatch(JSON.stringify(h.events(kind)), /Pineapple|Reports/);
  }
  assert.deepEqual(h.session.conversationHistory, []);
  assert.deepEqual(h.session.fullTranscript, []);
  assert.deepEqual(await h.services.repository.listChatMessages(h.botId), []);
  await h.speak('Дипдайв, стоп.', 'stop');
  assert.equal(h.dive.practiceVoice(h), null);
  const result = await h.speak('Что на выходных?', 'normal');
  assert.match(result.spokenText, /Обычный/);
  assert.doesNotMatch(JSON.stringify(h.fast[0].messages), /Pineapple|Reports|Дипдайв|дальше/iu);
  const ended = await h.manager.endCall(h.callId);
  assert.doesNotMatch(JSON.stringify(ended.callRecord), /Pineapple|Reports|Дипдайв|дальше/iu);
});

test('practice cues stay text-only with a cloud voice while unrelated requests still work', async t => {
  const h = await setup(t);
  h.session.ttsConfig.activeEngineId = h.session.ttsConfig.preferredEngineId = 'openai-gpt-realtime-2.1-mini';
  const audio = [];
  h.session.ttsRouter.synthesizeClause = async function* (r) { audio.push(r.text); };
  const next = await h.speak('Дипдайв, следующий шаг.', 'next');
  assert.equal(next.playbackPending, false);
  assert.equal(h.session.state, 'LISTENING');
  assert.equal(h.fast.length, 0);
  assert.deepEqual(audio, []);
  assert.match((await h.speak('Что дальше?', 'normal')).spokenText, /Обычный/);
  assert.equal((await h.status()).step, 2);
  assert.equal(h.fast.length, 1);
});

test('a permission change during STT or between fragments does not redirect an unfinished practice command to chat', async t => {
  let finish;
  const h = await setup(t, { localVoice:{ transcribeCallChunk:() => new Promise(resolve => { finish = resolve; }) } });
  await h.speak('Дипдайв', 'partial', { seq:1, isPartial:true });
  const slow = h.speak(null, 'inflight', { audioBase64:'AA==' });
  await waitFor(() => Boolean(finish));
  await h.stop();
  finish({ text:'Дипдайв, дальше' });
  assert.equal((await slow).reason, 'practice_changed');
  assert.equal((await h.speak('Дипдайв, дальше', 'partial')).reason, 'practice_changed');
  assert.equal(h.fast.length + h.calls.length, 0);
  assert.deepEqual(h.session.fullTranscript, []);
});

test('after purely local practice, hangup leaves no dummy chat message or memory', async t => {
  const h = await setup(t);
  const a = await h.speak('Дибдев, дальше.', 'one');
  assert.match(a.spokenText, /Шаг 2/);
  const back = await h.speak('Дибэв назад.', 'back');
  assert.match(back.spokenText, /Шаг 1/);
  assert.equal(h.fast.length + h.deep.length, 0);
  await h.speak('Практика, стоп.', 'two');
  assert.equal(h.dive.practiceVoice(h), null);
  const r = await h.speak('Заверши звонок.', 'three');
  assert.equal(r.ended, true);
  assert.deepEqual(await h.services.repository.listChatMessages(h.botId), []);
  assert.equal((await h.services.repository.listCallRecords({ botId:h.botId })).length, 0);
});

test('voice finish releases practice for an ordinary turn and a new call with its own window', async t => {
  const h = await setup(t);
  await h.speak('Практика, готово.', 'early');
  assert.equal((await h.status()).step, 1);
  await h.speak('Практика, дальше.', 'first');
  await h.speak('Практика, дальше.', 'second');
  assert.match((await h.speak('Практика, дальше.', 'third')).spokenText, /Практика, завершить/);
  assert.equal((await h.status()).result, true);
  await h.speak('Практика, завершить.', 'finish');
  assert.equal(h.dive.practiceVoice(h), null);
  assert.equal(await h.status(), null);
  assert.equal(h.fast.length + h.deep.length + h.calls.length, 0);
  assert.equal(h.session.state, 'LISTENING');
  assert.match((await h.speak('Как дела?', 'again')).spokenText, /Обычный/);
  assert.doesNotMatch(JSON.stringify(h.fast[0].messages), /Pineapple|Reports|Практика/iu);
  await h.manager.endCall(h.callId);
  const { callId } = await h.manager.startCall({ botId:h.botId, language:'ru' });
  assert.notEqual(callId, h.callId);
  assert.equal(h.dive.practiceVoice({ botId:h.botId, callId }), null);
  const control = (action, data) => h.manager.handleControl({ callId, action, ...data });
  assert.ok(!(await control('window_options')).sourceBusy);
  await control('window_start', { mode:'guide', route:'', consent:true });
  await waitFor(async () => (await control('window_status')).visual?.phase === 'ready');
  await control('window_stop');
  assert.equal(h.physical.at(-1).closed, true);
  await h.manager.endCall(callId);
});

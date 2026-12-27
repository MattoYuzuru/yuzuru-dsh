import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setImmediate as tick } from 'node:timers/promises';
import { Script } from 'node:vm';
import { ModelRouter } from '../core/execution/model-router.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { CallHttpController, CallSessionManager, DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';

const bundle = new Script(await readFile(new URL('../client.js', import.meta.url), 'utf8'));
const minute = 60_000;

// Each tab has independent JS timers, so it can freeze while the server clock
// continues. Use the actual host HTTP handlers and broadcast stream in memory.
function fixture(t) {
  const modelRouter = new ModelRouter(), eventBus = new ProactiveEventBus();
  const ramGuard = { check:async () => ({ allowed:true }) };
  const recognition = [];
  let unloads = 0;
  const manager = new CallSessionManager({
    modelRouter, eventBus, ramGuard,
    localVoice:{ transcribeCallChunk:async ({ language, isPartial }) => {
      recognition.push({ language, isPartial });
      return { text:isPartial ? 'пример' : 'What does this button do?', durationMs:1250 };
    } },
    ttsRouter:new TtsRouter({ env:{}, ramGuard, defaultEngineId:'browser-webspeech',
      localProvider:{ scheduleIdleUnload() { unloads++; }, dispose() {} } }),
    orchestrator:new DualBrainOrchestrator({ modelRouter, fastInvoker:async () => '{"track":"fast_only"}\nОтвет.' }),
  });
  const http = new CallHttpController(manager);
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.dispose();
    await tick();
    await manager.dispose();
  });

  function tab({ dropHangup = false, skipEvents = false, delayStart } = {}) {
    const window = new EventTarget(), document = Object.assign(new EventTarget(), { hidden:false });
    let plugin;
    window.__ModuleLoader__ = { load:spec => { plugin = spec.factory(name => { assert.equal(name, 'react'); return {}; }); } };
    const timers = new Map(), requests = [];
    bundle.runInNewContext({
      window, document, AbortController, queueMicrotask,
      setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    });
    const store = new plugin.DotsClientStore({ fetchImpl:async (path, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const req = new Request('https://dots.invalid' + path, init);
      if (path === plugin.API.CALL_START) {
        const response = await http.handleStart(req);
        if (delayStart) {
          delayStart.ready.resolve();
          await delayStart.wait.promise;
        }
        return response;
      }
      if (path === plugin.API.CALL_AUDIO_CHUNK) return http.handleAudioChunk(req);
      assert.equal(path, plugin.API.CALL_CONTROL);
      if (body.action === 'hangup' && dropHangup) throw Error('lost tab');
      return http.handleControl(req);
    } });
    clients.push(store);
    if (!skipEvents) store.stopEvents = eventBus.subscribe(frame => store.applyFrame(frame));
    const show = async hidden => {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      await tick();
    };
    const pulse = async ms => {
      const callbacks = [...timers].filter(([, delay]) => delay === ms);
      assert.equal(callbacks.length, 1);
      await callbacks[0][0]();
    };
    const closed = () => {
      assert.equal(store.state.call.active, false);
      assert.equal(timers.size, 0);
      assert.equal(getEventListeners(window, 'pagehide').length, 0);
      assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
    };
    return { store, show, pulse, closed, requests, leave:() => window.dispatchEvent(new Event('pagehide')) };
  }
  return { tab, manager, recognition, unloads:() => unloads };
}

test('speech recognition follows the session across UI locale changes, including partials and explicit overrides', async t => {
  const f = fixture(t), a = f.tab();
  a.store.setState({ interfaceLanguage:'en', chatMessagesByBot:{ alpha:[{ text:'Привет' }] } });
  await a.store.startCall('alpha');
  const id = a.store.state.call.callId;
  assert.equal(f.manager.getState(id).language, 'ru');
  const send = (turnId, seq, isPartial, language) =>
    a.store.sendCallAudioChunk({ turnId, seq, isPartial, language, audioBase64:'AQI=' });
  await send('first', 1, true);
  await send('first', 2, false);
  assert.equal(f.manager.getState(id).language, 'en');
  a.store.setState({ interfaceLanguage:'ru' });
  await send('second', 1, true);
  await send('second', 2, false, 'en');
  assert.deepEqual(f.recognition, [
    { language:'ru', isPartial:true }, { language:'ru', isPartial:false },
    { language:'en', isPartial:true }, { language:'en', isPartial:false },
  ]);
});

test('pagehide and disposal affect only the owning call, even when start HTTP arrives after the event', async t => {
  const f = fixture(t), delayStart = { ready:Promise.withResolvers(), wait:Promise.withResolvers() };
  const first = f.tab({ delayStart }), second = f.tab();
  const opening = first.store.startCall('alpha');
  await delayStart.ready.promise;
  const old = first.store.state.call.callId;
  await second.store.startCall('alpha');
  const live = second.store.state.call.callId;
  assert.notEqual(old, live);
  first.leave();
  first.closed();
  first.store.dispose();
  delayStart.wait.resolve();
  await opening;
  await tick();
  assert.deepEqual(first.requests.filter(x => x.action === 'hangup').map(x => x.callId), [old]);
  assert.deepEqual(f.manager.getState().calls.map(x => x.callId), [live]);
  assert.equal(f.unloads(), 0);
  second.store.dispose();
  second.closed();
  await tick();
  assert.equal(f.manager.getState().calls.length, 0);
  assert.equal(f.unloads(), 1);
});

test('a late HTTP-only start after pagehide is closed without attaching it to a new call', async t => {
  const f = fixture(t), delayStart = { ready:Promise.withResolvers(), wait:Promise.withResolvers() };
  const a = f.tab({ delayStart, skipEvents:true });
  const opening = a.store.startCall('alpha');
  await delayStart.ready.promise;
  a.leave();
  a.closed();
  delayStart.wait.resolve();
  assert.equal(await opening, null);
  assert.equal(f.manager.getState().calls.length, 0);
  assert.equal(a.requests.filter(x => x.action === 'hangup').length, 1);
});

test('a lost hangup expires only the orphan, hidden tabs and legacy sessions survive', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const f = fixture(t), lost = f.tab({ dropHangup:true }), live = f.tab();
  await lost.store.startCall('alpha');
  const old = lost.store.state.call.callId;
  const signal = f.manager._sessions.get(old).abortController.signal;
  await live.store.startCall('alpha');
  const id = live.store.state.call.callId;
  const legacy = await f.manager.startCall({ botId:'headless' });
  lost.leave();
  lost.closed();
  await live.pulse(minute);
  await live.show(true);
  await f.manager.handleControl({ callId:id, action:'client_alive', seq:1, visibility:'visible' });
  t.mock.timers.tick(5 * minute - 1);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(signal.aborted, true);
  assert.equal(f.manager.getState().activeCall.callId, id);
  assert.equal(live.store.state.call.active, true);
  t.mock.timers.tick(22 * minute); // Background timer suspended by the OS.
  await live.pulse(5 * minute);
  t.mock.timers.tick(5 * minute);
  await live.show(false);
  await live.pulse(minute);
  assert.deepEqual(f.manager.getState().calls.map(c => c.callId), [id, legacy.callId]);
  await live.store.endCall();
  live.closed();
  assert.equal(f.unloads(), 0);
  await f.manager.endCall(legacy.callId);
  assert.equal(f.unloads(), 1);
});

test('a frozen tab that missed the end event closes locally on visibility restoration', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const f = fixture(t), a = f.tab({ skipEvents:true });
  await a.store.startCall('alpha');
  await a.show(true);
  t.mock.timers.tick(30 * minute);
  await tick();
  assert.equal(f.manager.getState().calls.length, 0);
  assert.equal(a.store.state.call.active, true);
  await a.show(false);
  a.closed();
  assert.equal(f.unloads(), 1);
});

for (const [action, field, wire] of [['mute','muted','muted'], ['hold','onHold','held']]) {
  test(action + ': reversed request delivery cannot open this input or change a second tab', async t => {
    const f = fixture(t), a = f.tab(), b = f.tab();
    await a.store.startCall('alpha');
    await b.store.startCall('alpha');
    const id = a.store.state.call.callId;
    const set = value => a.store.sendCallControl(action, { [wire]:value });
    await set(true);
    const original = a.store.fetchImpl;
    const wait = Promise.withResolvers(), late = Promise.withResolvers();
    a.store.fetchImpl = async (path, init) => {
      if (JSON.parse(init.body)[wire] === false) {
        await wait.promise;
        // An already-sent request may reach the server after local cancellation.
        const res = await original(path, { ...init, signal:undefined });
        late.resolve(await res.clone().json());
        return res;
      }
      return original(path, init);
    };
    const opening = set(false);
    assert.equal(a.store.state.call[field], true);
    assert.equal((await set(true))[wire], true);
    wait.resolve();
    assert.equal((await late.promise).stale, true);
    assert.equal(await opening, null);
    assert.equal(a.store.state.call[field], true);
    assert.equal(f.manager.getState(id)[wire], true);
    assert.equal(b.store.state.call[field], false);
    assert.equal(f.manager.getState(b.store.state.call.callId)[wire], false);
    a.store.fetchImpl = original;
    await set(false);
    assert.equal(a.store.state.call[field], false);
    assert.equal(f.manager.getState(id)[wire], false);
    await f.manager.handleControl({ callId:id, action, [wire]:true });
    await f.manager.handleControl({ callId:id, action, [wire]:false });
    // Another control surface may request silence, never reopen this mic.
    assert.equal(a.store.state.call[field], true);
    assert.equal(a.store.state.call[action + 'Control'].phase, 'failed');
    await set(false);
    assert.equal(a.store.state.call[field], false);
  });
}

test('a stuck unmute times out closed and its late answer cannot reopen the next call', async t => {
  const f = fixture(t), a = f.tab();
  await a.store.startCall('alpha');
  await a.store.sendCallControl('mute', { muted:true });
  const original = a.store.fetchImpl;
  const delayed = Promise.withResolvers();
  a.store.fetchImpl = () => delayed.promise;
  const unmute = a.store.sendCallControl('mute', { muted:false });
  await a.pulse(10_000);
  assert.equal(await unmute, null);
  assert.equal(a.store.state.call.muted, true);
  assert.equal(a.store.state.call.muteControl.phase, 'failed');
  a.store.fetchImpl = original;
  await a.store.endCall();
  await a.store.startCall('alpha');
  await a.store.sendCallControl('mute', { muted:true });
  delayed.resolve(Response.json({ ok:true, muted:false, inputSeq:2 }));
  await tick();
  assert.equal(a.store.state.call.muted, true);
  assert.equal(a.store.state.call.muteControl.phase, 'confirmed');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { client, renderer } from './voice-duplex-ui.mjs';

const tone = (i,hz) => Math.sin(2 * Math.PI * hz * i / 16000);
function packet(playbackSeq, options = {}) {
  const pcm = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) pcm.writeInt16LE(Math.round(6000 * tone((playbackSeq - 1) * 160 + i, 431)), 2 * i);
  return { engineId:'fixture', voiceEpoch:1, turnId:'answer', playbackSeq,
    sampleRate:16000, text:'A long sentence in progress.', audioBase64:pcm.toString('base64'), ...options };
}

function graph(t) {
  const timers = new Map(), sources = [], issues = [], transitions = [], reports = [];
  let now = 0, index = 0;
  const { CallPlaybackEngine } = client({
    performance:{ now:() => now },
    setTimeout(fn, duration) { timers.set(++index, { fn, at:now + duration }); return index; },
    clearTimeout(id) { timers.delete(id); },
  });
  const ctx = {
    state:'running', currentTime:0, destination:{},
    createBuffer(_n,len,rate) { return { duration:len/rate, getChannelData:() => new Float32Array(len) }; },
    createGain:() => ({ gain:{}, connect() {}, disconnect() {} }),
    createBufferSource:() => ({
      connect() {}, disconnect() {}, stop() { this.stopped = true; },
      start(at) { this.at = at; sources.push(this); },
    }),
  };
  const engine = new CallPlaybackEngine({
    onSpeakingChange:(...state) => transitions.push(state),
    onPlaybackIssue:issue => issues.push(issue), onVoiceOutput:info => reports.push(info),
  });
  engine.attachContext(ctx);
  t.after(() => engine.dispose());
  function tick(ms, live = true) {
    now += ms;
    if (live) ctx.currentTime += ms / 1000;
    for (const [id, { fn, at }] of [...timers]) {
      if (at <= now && timers.delete(id)) fn();
    }
  }
  return { engine, ctx, sources, timers, tick, issues, reports, transitions };
}

test('38 seconds prebuffered in tiny packets retain late echo detection without swallowing an interruption', t => {
  const { engine, sources } = graph(t);
  for (let i = 1; i <= 3800; i++) engine.enqueueChunk(packet(i));
  assert.equal(sources.length,3800);
  const late = 36 * 16000;
  const echo = Float32Array.from({ length:512 }, (_,i) => 0.1 * tone(i + late, 431));
  const mixed = echo.map((v,i) => v + 0.08 * tone(i, 160));
  const time = sources[0].at + 36 + 0.032 + 0.095;
  assert.ok(engine.echo.matches(echo,time));
  assert.equal(engine.echo.matches(mixed,time),false);
  engine.stopImmediate();
  assert.equal(engine.echo.matches(echo,time),false);
});

test('replayed or late PCM never repeats a clause or revives an interrupted speaker', t => {
  const { engine, sources } = graph(t);
  for (const seq of [1,1,2,2,1,3]) engine.enqueueChunk(packet(seq));
  assert.equal(sources.length,3);
  assert.ok(sources[1].at >= sources[0].at + 0.01);
  engine.stopImmediate();
  engine.enqueueChunk(packet(3));
  engine.enqueueChunk(packet(4,{ turnId:'next' }));
  assert.equal(sources.length,4);
  assert.ok(sources.slice(0,3).every(s => s.stopped));
  engine.enqueueChunk(packet(1,{ turnId:'changed', voiceEpoch:2 }));
  engine.enqueueChunk(packet(5,{ turnId:'late' }));
  assert.equal(sources.length,5);
});

test('a frozen PCM clock is stopped once, even after its first buffer started, and recovery plays only fresh audio', t => {
  const { engine, ctx, timers, reports, sources, issues, tick } = graph(t);
  engine.noteEndpoint('answer',0,448);
  engine.enqueueChunk(packet(1,{ measureOutput:true }));
  tick(18);
  assert.equal(reports.length,1);
  ctx.state = 'interrupted';
  for (let n = 2; n < 10; n++) {
    engine.enqueueChunk(packet(n));
    tick(500,false);
  }
  assert.equal(issues.length,1);
  assert.equal(issues[0].turnId,'answer');
  assert.equal(issues[0].voiceEpoch,1);
  assert.ok(sources.every(src => src.stopped));
  assert.equal(engine.isSpeaking,false);
  const count = sources.length;
  ctx.state = 'running';
  engine.enqueueChunk(packet(10));
  engine.enqueueChunk(packet(11,{ turnId:'fresh' }));
  assert.equal(sources.length,count + 1);
  tick(100);
  sources.at(-1).onended();
  engine.dispose();
  assert.equal(timers.size,0);
});

test('clock progress and short scheduling gaps cannot falsely flag a stalled voice', t => {
  const { engine, issues, sources, tick } = graph(t);
  for (let i = 1; i <= 25; i++) {
    engine.enqueueChunk(packet(i));
    tick(40);
    sources.at(-1).onended();
    tick(600,false);
  }
  assert.equal(issues.length,0);
});

test('overlay reports a playback fault once without a voice swap or sending the text or PCM', async t => {
  const ui = renderer();
  t.after(ui.close);
  ui.render();
  await new Promise(resolve => setImmediate(resolve));
  const graph = ui.contexts[0];
  graph.state = 'closed';
  ui.deliver(packet(17));
  ui.deliver(packet(18));
  const failures = ui.controls.filter(c => c.action === 'playback_ended');
  assert.equal(failures.length,1);
  assert.deepEqual({ ...failures[0].data }, { turnId:'answer', voiceEpoch:1, playbackSeq:17, failed:true });
  assert.equal(ui.controls.some(c => c.action === 'switch_voice' || c.action === 'retry_local_voice'),false);
  graph.state = 'suspended';
  graph.resume = async () => { graph.state = 'running'; };
  await ui.click('Enable sound');
  assert.equal(graph.state,'running');
  ui.deliver(packet(19));
  ui.deliver(packet(20,{ turnId:'new' }));
  assert.equal(ui.sources.length,1);
});

test('one stalled system utterance is actually canceled before its timeout drops the queue', t => {
  const timers = new Map(), pending = [], results = [];
  let tick = 0, canceled = 0;
  const { CallPlaybackEngine } = client({
    setTimeout(fn) { timers.set(++tick, fn); return tick; },
    clearTimeout(id) { timers.delete(id); },
    SpeechSynthesisUtterance:class {},
    speechSynthesis:{ speak:utt => pending.push(utt), cancel() { canceled++; } },
  });
  const playback = new CallPlaybackEngine({ onVoiceResult:result => results.push(result.ok) });
  t.after(() => playback.dispose());
  const first = { turnId:'answer', engineId:'browser-webspeech', text:'Test.', voiceEpoch:1 };
  playback.enqueueChunk(first);
  const late = pending[0].onend;
  for (const timeout of [...timers.values()]) timeout();
  assert.equal(canceled, 1);
  late();
  playback.enqueueChunk(first);
  assert.deepEqual(results, [false]);
  assert.equal(pending.length, 1);
  assert.equal(timers.size, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

const source = ['05x-dive.js', '05x-dive-live.js', '09-voice-call-overlay.js']
  .map(name => readFileSync(new URL('../client/src/' + name, import.meta.url), 'utf8')).join('\n');
const options = { ok:true, supported:true, localRoute:'Mac / Small', cloudRoute:'Cloud / Fast', localSpeech:false };
const start = 'Allow and choose one window';

// Run the real overlay, picker and minimized pill against owner controls.
// No media devices, screen picker, host bridge or real timers are available.
function mount(t, { lang = 'en', replies = {} } = {}) {
  const effects = new Map(), timers = new Set(), calls = [], played = [];
  let active, index, tts, disposed = false, visual = null;
  const renderable = new Set(['VoiceCallOverlay', 'DotsDiveShare', 'DotsDiveLiveSetup', 'DotsDiveLiveStatus']);
  const window = new EventTarget();
  const store = {
    state:{ bots:[{ id:'one', name:'One' }], call:{
      active:true, botId:'one', callId:'A', botName:'One', state:'listening', transcript:[],
      ttsEngineId:'test', engines:[{ id:'test', label:'Voice Provider' }],
    } },
    setState(change) { this.state = change(this.state); },
    setCallMinimized(minimized) { this.state.call = { ...this.state.call, minimized }; },
    onTtsChunk(fn) { tts = fn; return () => { tts = null; }; },
    onDeepCard:() => () => {}, selectBot() {}, showToast() {}, applyFrame() {},
    async api(path, {body}) {
      assert.equal(path, 'control');
      calls.push({ ...body, scoped:true });
      return { ok:true };
    },
    async sendCallControl(action, body) {
      calls.push({ callId:this.state.call.callId, action, ...structuredClone(body) });
      if (action in replies) return replies[action](body);
      if (action === 'window_options') return options;
      if (action === 'window_start') visual = { phase:'picking', count:0, mode:body.mode, route:body.route };
      if (action === 'window_start' || action === 'window_status') return { ok:true, visual };
      if (action === 'window_stop') visual = null;
      if (action === 'mute') this.state.call.muted = !this.state.call.muted;
      if (action === 'hold') this.state.call.onHold = !this.state.call.onHold;
      return { ok:true, delivered:true };
    },
    endCall() { calls.push({ action:'hangup' }); this.state.call = { active:false }; },
  };
  const ctx = {
    h:(type, props, ...children) => ({ type, props:props || {}, children }),
    window, API:{ CALL_CONTROL:'control' }, Fragment:'Fragment', SmallIcon:'SmallIcon', Badge:'Badge',
    BotMascotAvatar:'BotMascotAvatar', CallMicrophoneControl:'CallMicrophoneControl',
    resolveMascotConfig:() => ({ style:'whale', palette:{ id:'amber' } }),
    dotsText:(_, en, ru) => lang === 'ru' ? ru : en,
    resolveDotsTranslator:(_, tr) => tr, useDismissibleLayer() {}, applyDotsAppearanceStyle:() => ({}),
    formatDurationSec:() => '0:00', useStore:() => store.state,
    useState(initial) {
      const i = index++, ref = active;
      if (!(i in ref)) ref[i] = typeof initial === 'function' ? initial() : initial;
      return [ref[i], v => { ref[i] = typeof v === 'function' ? v(ref[i]) : v; }];
    },
    useRef(current) { return ctx.useState({ current })[0]; },
    useEffect(effect, deps) {
      const i = index++;
      if (active[i]?.deps.every((v,n) => v === deps[n])) return;
      active[i]?.cleanup?.();
      active[i] = { cleanup:effect(), deps };
    },
    setInterval(fn, ms) { assert.equal(ms, 1500); timers.add(fn); return fn; },
    clearInterval(fn) { timers.delete(fn); },
    CallPlaybackEngine:class {
      _waitingForVoices = [];
      enqueueChunk(chunk) { played.push(chunk.turnId); }
      stopImmediate() { played.push('stop'); return {}; }
      dispose() {}
    },
    CallAudioPipeline:class {
      segmenter = {};
      setMuted() {} setHold() {} async start() {} async dispose() {}
    },
  };
  runInNewContext(source, ctx);
  const cleanup = key => {
    effects.get(key)?.forEach(ref => ref?.cleanup?.());
    effects.delete(key);
  };
  function render() {
    const seen = new Set();
    function visit(node) {
      if (node == null || node === false) return [];
      if (renderable.has(node.type?.name)) {
        const key = node.type.name + (node.props.key || '');
        seen.add(key);
        if (!effects.has(key)) effects.set(key, []);
        active = effects.get(key);
        index = 0;
        return visit(node.type(node.props));
      }
      return [node, ...(node.children || []).flatMap(visit)];
    }
    const rows = disposed ? [] : visit(ctx.h(ctx.VoiceCallOverlay, { store, t:id => id }));
    for (const key of effects.keys()) if (!seen.has(key)) cleanup(key);
    return rows;
  }
  const settle = async () => { render(); await tick(); render(); };
  const field = (type, label) => {
    const node = render().find(n => n.type === type && (!label || n.children.includes(label) ||
      n.props.title === label || n.props.type === label || n.props['aria-label'] === label));
    assert.ok(node, 'Missing ' + type + ' ' + label);
    return node.props;
  };
  const click = async label => {
    const button = field('button', label);
    assert.ok(!button.disabled, 'Disabled ' + label);
    button.onClick({ detail:0 });
    await settle();
  };
  const open = async () => { await click('Window'); await click('Until paused'); };
  const choose = value => field('select').onChange({ target:{ value } });
  const close = () => { disposed = true; render(); };
  t.after(close);
  return {
    store, window, replies, played, calls, timers, click, field, choose, render, open, close, settle,
    text:() => render().filter(x => typeof x === 'string').join(' '),
    speech:turnId => tts({ visual:true, turnId, text:'Demo' }),
    status:async changes => {
      visual = { ...visual, ...changes };
      for (const timer of timers) void timer();
      await settle();
    },
  };
}

test('one shot stays the default, live guide only polls after consent and sends the exact exclusions', async t => {
  const ui = mount(t);
  await ui.click('Window');
  assert.match(ui.text(), /Share one window/);
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.calls.length, 0);
  await ui.click('Until paused');
  assert.match(ui.text(), /Text replies only/);
  assert.equal(ui.field('select').value, 'guide');
  assert.equal(ui.timers.size, 0);
  const filters = ui.render().find(n => n.type === 'input' && n.props.maxLength === 1000).props;
  filters.onChange({ target:{ value:'x'.repeat(61) } });
  assert.equal(ui.field('button', start).disabled, true);
  filters.onChange({ target:{ value:' Mail, , Payroll  ' } });
  const startButton = ui.field('button', start);
  startButton.onClick();
  startButton.onClick();
  await ui.settle();
  assert.deepEqual(ui.calls, [{ callId:'A', action:'window_options' }, {
    callId:'A', action:'window_start', mode:'guide', route:'', consent:true, cloudConsent:false,
    style:'whale', palette:'amber', exclusions:['Mail','Payroll'],
  }]);
  assert.equal(ui.timers.size, 1);
  assert.match(ui.text(), /Choose one window on your Mac/);
  ui.speech('early');
  assert.deepEqual(ui.played, ['early']);
  await ui.status({ phase:'reading', count:4 });
  assert.match(ui.text(), /Reading window.*4\/60/);
  await ui.click('call.minimize');
  assert.match(ui.text(), /Reading window/);
  await ui.click('Stop sharing');
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.calls.at(-1).action, 'window_stop');
  assert.match(ui.text(), /Window sharing ended/);
  ui.speech('late');
  assert.deepEqual(ui.played, ['early', 'stop']);
  assert.ok(!ui.calls.some(c => c.action === 'barge_in'));
});

test('named cloud model and speech provider require renewed consent after every change', async t => {
  const ui = mount(t);
  await ui.open();
  ui.choose('cloud');
  assert.match(ui.text(), /Cloud \/ Fast.*Voice Provider/);
  assert.equal(ui.field('button', start).disabled, true);
  const allow = () => ui.field('input', 'checkbox').onChange({ target:{ checked:true } });
  allow();
  ui.field('input').onChange({ target:{ value:'Mail' } });
  assert.equal(ui.field('button', start).disabled, true);
  allow();
  ui.choose('local');
  ui.choose('cloud');
  assert.equal(ui.field('button', start).disabled, true);
  allow();
  await ui.click(start);
  assert.equal(ui.calls.at(-1).cloudConsent, true);
  assert.equal(ui.calls.at(-1).route, options.cloudRoute);
  assert.match(ui.field('button', 'Stop sharing').className, /danger/);
  await ui.status({ phase:'ready', route:'New provider' });
  assert.match(ui.text(), /model changed/);
  assert.equal(ui.calls.at(-1).action, 'window_stop');
  assert.equal(ui.timers.size, 0);
});

test('Russian call shows local OCR access, local speech and a private-content stop', async t => {
  const ui = mount(t, { lang:'ru', replies:{ window_options:() => ({ ...options, localSpeech:true }) } });
  await ui.click('Окно');
  await ui.click('До паузы');
  ui.choose('local');
  assert.match(ui.text(), /36 распознанных строк.*3000 символов.*ваш текст.*Mac \/ Small.*локальная озвучка/);
  await ui.click('Разрешить и выбрать окно');
  assert.equal(ui.calls.at(-1).route, options.localRoute);
  assert.equal(ui.calls.at(-1).cloudConsent, false);
  await ui.status({ phase:'ready', count:1 });
  assert.match(ui.text(), /Показ одного окна.*На Mac.*1\/60/);
  ui.speech('one');
  await ui.status({ phase:'ended', reason:'private', note:'PRIVATE_LABEL' });
  assert.match(ui.text(), /личные данные/);
  assert.doesNotMatch(ui.text(), /PRIVATE_LABEL/);
  assert.equal(ui.timers.size, 0);
  assert.deepEqual(ui.played, ['one', 'stop']);
  await ui.click('Скрыть');
  assert.doesNotMatch(ui.text(), /личные данные/);
});

test('missing models are disabled and options are not polled if offline or unsupported', async t => {
  const ui = mount(t, { replies:{ window_options:() => null } });
  await ui.open();
  assert.match(ui.text(), /Could not check/);
  ui.replies.window_options = () => ({ ...options, supported:false });
  await ui.click('Retry');
  assert.match(ui.text(), /unavailable/);
  assert.equal(ui.timers.size, 0);
  await ui.click('Review one excerpt');
  ui.replies.window_options = () => ({ ...options, localRoute:null, cloudRoute:null });
  await ui.click('Until paused');
  assert.equal(ui.field('option', 'Detailed · no local model').disabled, true);
  assert.equal(ui.field('option', 'Cloud · no model').disabled, true);
  ui.choose('cloud');
  assert.equal(ui.field('button', start).disabled, true);
  ui.choose('local');
  assert.equal(ui.field('button', start).disabled, true);
  assert.deepEqual(ui.calls.map(c => c.action), Array(3).fill('window_options'));
});

for (const [label, action] of [['call.mute','mute'], ['call.hold','hold'], ['To chat','chat_handoff'], ['call.hangup','hangup']]) {
  test(label + ' releases the active window before changing call state', async t => {
    const ui = mount(t);
    await ui.open();
    await ui.click(start);
    await ui.status({ phase:'ready' });
    await ui.click(label);
    const actions = ui.calls.map(c => c.action);
    assert.ok(actions.indexOf('window_stop') > 0);
    assert.ok(actions.indexOf('window_stop') < actions.indexOf(action));
    assert.equal(ui.timers.size, 0);
    if (action === 'chat_handoff') {
      await ui.click('Resume call');
      assert.equal(ui.timers.size, 0);
      assert.equal(ui.calls.filter(c => c.action === 'window_start').length, 1);
    }
  });
}

test('replacing the call while the picker is pending releases only the original call', async t => {
  const pending = Promise.withResolvers();
  const ui = mount(t, { replies:{ window_start:() => pending.promise } });
  await ui.open();
  await ui.click(start);
  ui.store.state.call = { ...ui.store.state.call, callId:'B' };
  await ui.settle();
  assert.equal(ui.timers.size, 0);
  assert.deepEqual(ui.calls.at(-1), { scoped:true, action:'window_stop', callId:'A' });
  delete ui.replies.window_start;
  await ui.open();
  await ui.click(start);
  pending.resolve({ ok:true, visual:{ phase:'ready', mode:'guide', route:'', count:5 } });
  await ui.settle();
  assert.ok(!ui.calls.some(c => c.callId === 'B' && c.action === 'window_stop'));
  assert.doesNotMatch(ui.text(), /5\/60/);
  assert.equal(ui.timers.size, 1);
  ui.close();
  assert.deepEqual(ui.calls.at(-1), { action:'window_stop', callId:'B' });
  assert.equal(ui.timers.size, 0);
});

test('unmount during selection, stale picker and stale heartbeat cannot revive sharing', async t => {
  const startReply = Promise.withResolvers(), heartbeat = Promise.withResolvers();
  const ui = mount(t, { replies:{ window_start:() => startReply.promise, window_status:() => heartbeat.promise } });
  await ui.open();
  await ui.click(start);
  await ui.status({});
  await ui.status({});
  assert.equal(ui.calls.filter(c => c.action === 'window_status').length, 1);
  ui.close();
  assert.equal(ui.calls.at(-1).action, 'window_stop');
  const ready = { ok:true, visual:{ mode:'guide', route:'', phase:'ready', count:2 } };
  heartbeat.resolve(ready);
  startReply.resolve(ready);
  await tick();
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.calls.filter(c => c.action === 'window_stop').length, 2);
});

test('lost status attempts to stop, failed stop remains visible and can be retried', async t => {
  const ui = mount(t, { replies:{ window_stop:() => null, window_status:() => null } });
  await ui.open();
  await ui.click(start);
  await ui.status({});
  assert.equal(ui.calls.at(-1).action, 'window_stop');
  assert.match(ui.text(), /Stop not confirmed/);
  assert.equal(ui.timers.size, 1);
  ui.speech('stale');
  assert.equal(ui.played.length, 0);
  delete ui.replies.window_stop;
  await ui.click('Stop sharing');
  assert.equal(ui.timers.size, 0);
  assert.match(ui.text(), /Window sharing ended/);
});

test('a late availability answer after dismissal cannot open a native picker', async t => {
  const pending = Promise.withResolvers();
  const ui = mount(t, { replies:{ window_options:() => pending.promise } });
  await ui.open();
  assert.match(ui.text(), /Checking availability/);
  await ui.click('Window');
  pending.resolve(options);
  await ui.settle();
  assert.doesNotMatch(ui.text(), /choose one window/);
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.calls.length, 1);
});

test('pagehide requests a stop and does not resume a cached view', async t => {
  const ui = mount(t);
  await ui.open();
  await ui.click(start);
  ui.window.dispatchEvent(new Event('pagehide'));
  await ui.settle();
  assert.equal(ui.calls.at(-1).action, 'window_stop');
  assert.equal(ui.timers.size, 0);
  assert.match(ui.text(), /Window sharing ended/);
});

test('a stalled transport cannot keep Stop disabled indefinitely', async t => {
  const hung = Promise.withResolvers();
  const ui = mount(t, { replies:{ window_stop:() => hung.promise } });
  await ui.open();
  await ui.click(start);
  await ui.click('Stop sharing');
  assert.equal(ui.field('button', 'Stop sharing').disabled, true);
  for (let i = 0; i < 4; i++) await ui.status({});
  assert.match(ui.text(), /Stop not confirmed/);
  delete ui.replies.window_stop;
  await ui.click('Stop sharing');
  hung.resolve(null);
  await ui.settle();
  assert.equal(ui.timers.size, 0);
  assert.match(ui.text(), /Window sharing ended/);
});

test('guide can opt in to cloud speech independently of cloud analysis', async t => {
  const ui = mount(t, { lang:'ru' });
  await ui.click('Окно');
  await ui.click('До паузы');
  assert.match(ui.text(), /Озвучивать подсказки.*только стандартные названия кнопок и их расположение.*Voice Provider/);
  const allow = ui.field('input', 'checkbox');
  assert.equal(allow.checked, false);
  allow.onChange({ target:{ checked:true } });
  assert.doesNotMatch(ui.text(), /Ответы только текстом/);
  await ui.click('Разрешить и выбрать окно');
  const sent = ui.calls.at(-1);
  assert.equal(sent.mode, 'guide');
  assert.equal(sent.cloudConsent, false);
  assert.equal(sent.speechConsent, true);
});

test('cloud guide voice never follows a mode change into local OCR', async t => {
  const ui = mount(t);
  await ui.open();
  ui.field('input', 'checkbox').onChange({ target:{ checked:true } });
  ui.choose('cloud');
  assert.equal(ui.field('input', 'checkbox').checked, false);
  assert.equal(ui.field('button', start).disabled, true);
  ui.choose('guide');
  assert.equal(ui.field('input', 'checkbox').checked, false);
  ui.field('input', 'checkbox').onChange({ target:{ checked:true } });
  ui.choose('local');
  assert.match(ui.text(), /36 recognized lines.*3,000 characters.*Text replies only/);
  assert.ok(!ui.render().some(n => n.props?.type === 'checkbox'));
  await ui.click(start);
  const sent = ui.calls.at(-1);
  assert.equal(sent.mode, 'local');
  assert.equal(sent.cloudConsent, false);
  assert.ok(!('speechConsent' in sent));
});

test('a local voice never prompts for or sends cloud speech consent', async t => {
  const ui = mount(t, { replies:{ window_options:() => ({ ...options, localSpeech:true }) } });
  await ui.open();
  assert.ok(!ui.render().some(n => n.props?.type === 'checkbox'));
  await ui.click(start);
  assert.ok(!('speechConsent' in ui.calls.at(-1)));
});

test('a concurrent lesson blocks a second picker with an actionable hint, retry never grants consent', async t => {
  const ui = mount(t, { lang:'ru', replies:{ window_options:() => ({ ok:true, supported:true, sourceBusy:true }) } });
  await ui.click('Окно');
  await ui.click('До паузы');
  assert.match(ui.text(), /DeepDive занят.*сохраните или удалите/);
  assert.doesNotMatch(ui.text(), /Разрешить и выбрать окно|Связь прервалась/);
  ui.replies.window_options = () => options;
  await ui.click('Повторить');
  assert.match(ui.text(), /Разрешить и выбрать окно/);
  assert.deepEqual(ui.calls.map(c => c.action), ['window_options', 'window_options']);
  assert.equal(ui.timers.size, 0);
});

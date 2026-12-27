import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = (await Promise.all(['05x-call-review.js', '08-voice-call-audio.js', '08b-microphone.js', '09-voice-call-overlay.js']
  .map(file => readFile(new URL('../client/src/' + file, import.meta.url), 'utf8')))).join('\n');
export function client(extras = {}) {
  return runInNewContext(source + '\n({CallAudioPipeline, CallPlaybackEngine, VoiceCallOverlay, DotsVoiceFollowup, DotsCallReview})', {
    Float32Array, Uint8Array, DataView, Buffer, clearTimeout, setTimeout,
    dotsText: (_, en) => en, h: (type, props, ...children) => ({ type, props, children }),
    ...extras,
  });
}
// Exercise the actual overlay's effects, dependencies and event subscriptions
// without asking for browser permissions or contacting a model.
export function renderer({ review = false } = {}) {
  const slots = [], streams = [], sources = [], contexts = [], controls = [], selected = [], played = [], chunks = [];
  let cursor, effects, onTts, node;
  const dependencies = (fn, deps) => {
    const index = cursor++, prior = slots[index];
    if (!prior || deps.some((key, i) => key !== prior.deps[i])) {
      effects.push(() => { prior?.cleanup?.(); slots[index] = { deps, cleanup:fn() }; });
    }
  };
  const makeNode = () => ({ connect() {}, disconnect() {} });
  const window = new EventTarget(), preferences = new Map();
  const store = {
    state:{ bots:[], call:{ callId:'live', botId:'one', botName:'One', active:true, state:'listening', transcript:[] } },
    setState(fn) { this.state = fn(this.state); },
    applyFrame(event) {
      if (event.type === 'call.state') this.state.call.state = event.payload.state;
    },
    setCallLevels() {}, onTtsChunk(fn) { onTts = fn; return () => { onTts = null; }; },
    onDeepCard: () => () => {}, showToast() {}, selectBot: id => selected.push(id),
    async sendCallAudioChunk(payload) { chunks.push(payload); return { ok:true }; },
    async sendCallControl(action, data) {
      controls.push({ action, data });
      return { ok:true, delivered:true, voiceEpoch:1 };
    },
  };
  const { VoiceCallOverlay, DotsCallReview } = client({
    useRef(current) { return slots[cursor++] ??= { current }; },
    useState(initial) {
      const index = cursor++;
      const slot = slots[index] ??= { value:typeof initial === 'function' ? initial() : initial };
      return [slot.value, change => { slot.value = typeof change === 'function' ? change(slot.value) : change; }];
    },
    useEffect:dependencies, useStore: () => store.state, resolveDotsTranslator: (_, t) => t,
    useDismissibleLayer() {}, applyDotsAppearanceStyle: () => ({}), formatDurationSec: () => '0',
    DEFAULT_TTS_ENGINES:[], PRIME_BOT_ID:'prime', Badge() {}, SmallIcon() {}, BotMascotAvatar() {}, DotsDiveShare() {},
    window,
    localStorage:{
      getItem:key => preferences.get(key), setItem:(key, value) => preferences.set(key, value),
      removeItem:key => preferences.delete(key),
    },
    navigator:{ mediaDevices:{
      async enumerateDevices() {
        return ['internal', 'usb-fixture'].map(deviceId => ({ kind:'audioinput', deviceId, label:deviceId }));
      },
      async getUserMedia(options) {
        const deviceId = options.audio.deviceId?.exact || 'internal';
        const track = { label:deviceId, getSettings:() => ({ deviceId }), stop() { this.stopped = true; } };
        streams.push(track);
        return { getTracks: () => [track] };
      },
    } },
    AudioContext:class {
      constructor() { contexts.push(this); }
      sampleRate = 16000;
      currentTime = 0;
      state = 'running';
      createBuffer(_, length, rate) {
        const channel = new Float32Array(length);
        return { duration:length / rate, getChannelData:() => channel };
      }
      createBufferSource() {
        return { ...makeNode(), start(at) { this.at = at; sources.push(this); }, stop() { this.stopped = true; } };
      }
      createGain() { return { ...makeNode(), gain:{} }; }
      createMediaStreamSource = makeNode;
      createScriptProcessor() { return node = makeNode(); }
      async close() { this.state = 'closed'; }
    },
    SpeechSynthesisUtterance:class {},
    speechSynthesis:{ speak:utt => played.push(utt), cancel() {} },
  });
  const render = () => {
    cursor = 0;
    effects = [];
    const tree = review ? DotsCallReview({ store, call:store.state.call, t:id => id }) : VoiceCallOverlay({ store, t:id => id });
    effects.forEach(run => run());
    const visit = function*(el) {
      if (Array.isArray(el)) { for (const child of el) yield* visit(child); return; }
      if (!el?.type) return;
      yield el;
      for (const child of el.children) yield* visit(child);
    };
    return [...visit(tree)];
  };
  const click = label => render().find(el => el.type === 'button' && !el.props.disabled && el.children.includes(label)).props.onClick();
  return {
    store, streams, sources, contexts, controls, selected, played, chunks, render, click,
    deliver:packet => onTts?.(packet),
    frame:samples => node.onaudioprocess({ inputBuffer:{ getChannelData:() => samples } }),
    tts:(turnId, voiceEpoch = 0) => onTts?.({ turnId, voiceEpoch, engineId:'browser-webspeech', text:'Test.' }),
    speak(n, level) {
      for (let i = 0; i < n; i++) node.onaudioprocess({ inputBuffer:{ getChannelData:() => new Float32Array(512).fill(level) } });
    },
    close:() => slots.forEach(slot => slot.cleanup?.()),
  };
}

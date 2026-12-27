import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createDeepDiveRuntime } from '../index.js';

function createFakeBridge() {
  const ee = new EventEmitter();
  const calls = [];
  let frameSeq = 0;
  ee.capabilities = () => ({ supported: true, platform: 'darwin', backend: 'mock', features: { fullDisplayCapture: true } });
  ee.start = async () => ({ kind: 'ready', protocol: 2, permissions: { screenRecording: true, accessibility: true, microphone: true }, displays: [{ displayId: 1, name: 'Built-in', width: 1512, height: 982 }] });
  ee.stop = () => {};
  ee.call = async (cmd, payload = {}) => {
    calls.push({ cmd, payload });
    if (cmd === 'capture_frame') {
      frameSeq += 1;
      return { ok: true, frame: { frameSeq, jpegBase64: Buffer.from('fakejpeg').toString('base64'), dirtyRatio: 0.12 } };
    }
    if (cmd === 'ax_snapshot') {
      return { ok: true, app: 'Safari', bundleId: 'com.apple.Safari', windowTitle: 'Start Page', nodes: [{ id: 1, role: 'AXButton', title: 'Search', x: 0.2, y: 0.1, w: 0.1, h: 0.04, cx: 0.25, cy: 0.12 }] };
    }
    return { ok: true };
  };
  ee.calls = calls;
  return ee;
}

test('VisionAgent executes multi-step closed-loop Guide + Autonomous Drive and writes to DendrEM dotsMemory', async () => {
  const bridge = createFakeBridge();
  const memoryWrites = [];
  const fakeDotsMemory = {
    isAvailable: () => true,
    async recall({ query }) {
      return { memories: [{ layer: 'procedural_skill', title: 'Open search', content: 'Click Search' }], edges: [{ relation: 'prefers', summaryText: 'dark theme' }] };
    },
    async recordEpisode(ep) { memoryWrites.push({ kind: 'episode', ...ep }); },
    async recordSkill(sk) { memoryWrites.push({ kind: 'skill', ...sk }); },
    async recordReflexion(rx) { memoryWrites.push({ kind: 'reflexion', ...rx }); },
  };

  let turn = 0;
  const fakeLlm = {
    async listModels() {
      return [{ provider: 'openai', id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', inputModalities: ['text', 'image'] }];
    },
    async prepareCall() {
      return {
        async *stream() {
          turn += 1;
          const response = turn === 1
            ? {
                speak: 'Обвожу поиск и нажимаю.',
                overlay_theme: { color: '#10B981' },
                overlay: [{ op: 'upsert', id: 'c1', type: 'circle', anchor: { x: 0.2, y: 0.1, w: 0.1, h: 0.04 } }],
                actions: [{ op: 'click', x: 0.25, y: 0.12, label: 'Search' }],
                status: 'continue',
              }
            : {
                speak: 'Ввожу запрос и готово.',
                overlay: [{ op: 'upsert', id: 'l1', type: 'callout', anchor: { x: 0.2, y: 0.1, w: 0.1, h: 0.04 }, text: 'Готово!' }],
                actions: [{ op: 'type', text: 'DeepSeek' }],
                status: 'done',
              };
          yield { type: 'text-delta', text: JSON.stringify(response) };
        },
      };
    },
  };

  const runtime = createDeepDiveRuntime({}, {}, { bridge, llm: fakeLlm, dotsMemory: fakeDotsMemory });
  await runtime.startSession();
  runtime.worldState.patch({ mode: 'autonomous_drive' });

  const res = await runtime.visionAgent.handleCommand('Найди DeepSeek в Safari');
  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'completed');
  assert.equal(turn, 2);
  assert.equal(runtime.worldState.state.accentColor, '#10B981');
  assert.ok(bridge.calls.some(c => c.cmd === 'overlay.render'));
  assert.ok(bridge.calls.some(c => c.cmd === 'input.exec' && c.payload.op === 'click'));
  assert.ok(bridge.calls.some(c => c.cmd === 'input.exec' && c.payload.op === 'type'));
  assert.ok(memoryWrites.some(w => w.kind === 'episode' && w.outcome === 'completed'));
  assert.ok(memoryWrites.some(w => w.kind === 'skill' && w.steps.length === 2));

  runtime.dispose();
});

test('VoicePipeline transcribes synthetic PCM16 utterance via localVoice and cancels speech on barge-in', async () => {
  const bridge = createFakeBridge();
  const fakeVoice = {
    async transcribeCallChunk({ pcm16, sampleRate }) {
      assert.ok(Buffer.isBuffer(pcm16) && pcm16.length > 0);
      assert.equal(sampleRate, 16000);
      return { text: 'очисти экран' };
    },
  };
  const runtime = createDeepDiveRuntime({}, {}, { bridge, localVoice: fakeVoice });
  await runtime.startSession();

  // Trigger barge-in
  bridge.emit('audio.barge_in');
  assert.ok(bridge.calls.some(c => c.cmd === 'audio.stop_speaking'));

  // Emit synthetic 0.5s 16kHz PCM16 utterance
  const syntheticPcm = Buffer.alloc(16000);
  bridge.emit('audio.utterance', { pcm16Base64: syntheticPcm.toString('base64'), sampleRate: 16000 });
  await new Promise(r => setTimeout(r, 30));

  assert.ok(bridge.calls.some(c => c.cmd === 'overlay.clear'));
  assert.ok(bridge.calls.some(c => c.cmd === 'audio.speak'));
  runtime.dispose();
});

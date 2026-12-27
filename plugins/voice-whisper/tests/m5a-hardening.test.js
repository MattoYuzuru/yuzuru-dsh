import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CoreError,
  POST_PROCESS_BACKENDS,
  VocabularyStore,
  WhisperServerAdapter,
  HttpSidecarAdapter,
  TranscribeQueue,
  defaultModelCatalog,
  validateWav,
} from '../core/index.js';
import { registerChildGuard, killProcessGroup } from '../core/process-guard.js';
import { classifyCaptureError, encodeWave } from '../runtime/browser.js';
import { LocalLlmRuntime } from '../runtime/llm-runtime.js';
import { createVoiceService } from '../runtime/service.js';
import { createUiFixture, syntheticStatus, find, visibleText, tick } from './helpers-ui.js';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

function makeWavBytes(samples = 1600) {
  const f32 = new Float32Array(samples);
  for (let i = 0; i < samples; i++) f32[i] = Math.sin(i / 12) * 0.25;
  return encodeWave(f32, 16000);
}

function makeFakeChild(pid = 424242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stdout.resume = () => {};
  child.stderr = new EventEmitter();
  child.stderr.resume = () => {};
  child.killedWith = [];
  child.kill = sig => {
    child.killedWith.push(sig);
    return true;
  };
  return child;
}

test('M5a: process-guard spawns watchdog, cleans up on child exit, and WhisperServerAdapter uses detached spawn + unload', async () => {
  const watchdogCalls = [];
  const fakeChild = makeFakeChild(999991);
  const fakeWatchdog = makeFakeChild(999992);
  fakeWatchdog.unref = () => { fakeWatchdog.unrefCalled = true; };

  const cleanup = registerChildGuard(fakeChild, {
    spawnWatchdog: (cmd, args, opts) => {
      watchdogCalls.push({ cmd, args, opts });
      return fakeWatchdog;
    },
  });

  assert.equal(watchdogCalls.length, 1);
  assert.equal(watchdogCalls[0].args[2], String(process.pid));
  assert.equal(watchdogCalls[0].args[3], '999991');
  assert.equal(fakeWatchdog.unrefCalled, true);

  fakeChild.emit('close');
  assert.ok(fakeWatchdog.killedWith.includes('SIGKILL'));
  cleanup();

  const direct = makeFakeChild(999993);
  assert.equal(killProcessGroup(direct, 'SIGTERM'), true);
  assert.ok(direct.killedWith.includes('SIGTERM'));

  // WhisperServerAdapter uses detached spawn and kills process group + watchdog on unload()
  const whisperSpawns = [];
  const wChild = makeFakeChild(999994);
  const wWatchdog = makeFakeChild(999995);
  const modelDir = await fs.mkdtemp(join(tmpdir(), 'vw-m5a-ws-'));
  try {
    const modelPath = join(modelDir, 'model.bin');
    const serverPath = join(modelDir, 'whisper-server');
    await fs.writeFile(modelPath, 'dummy-model');
    await fs.writeFile(serverPath, '#!/bin/sh\n');
    await fs.chmod(serverPath, 0o755);

    const adapter = new WhisperServerAdapter({
      spawn: (cmd, args, opts) => {
        whisperSpawns.push({ cmd, args, opts });
        return wChild;
      },
      spawnWatchdog: () => wWatchdog,
      fetchImpl: async url => {
        if (String(url).endsWith('/health')) return new Response('ok', { status: 200 });
        return new Response(JSON.stringify({ text: 'hello world' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const model = {
      id: 'whisper-test',
      resolved: { modelPath, serverPath },
    };
    const wav = makeWavBytes(1600);
    const out = await adapter.transcribe({ bytes: wav, language: 'en' }, model);
    assert.equal(out.text, 'hello world');
    assert.equal(whisperSpawns.length, 1);
    assert.equal(whisperSpawns[0].opts.detached, process.platform !== 'win32');

    await adapter.unload();
    assert.ok(wChild.killedWith.includes('SIGTERM'));
    assert.ok(wWatchdog.killedWith.includes('SIGKILL'));
  } finally {
    await fs.rm(modelDir, { recursive: true, force: true });
  }
});

test('M5a: LocalLlmRuntime guards unloadLlama with generation token and routes dsh-llm cleanly', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'vw-m5a-llm-'));
  try {
    const ggufPath = join(dir, 'qwen.gguf');
    await fs.writeFile(ggufPath, 'gguf');

    const child1 = makeFakeChild(888801);
    const child2 = makeFakeChild(888802);
    let spawnCount = 0;

    const llm = new LocalLlmRuntime({
      llamaServerPath: '/usr/local/bin/llama-server',
      spawn: () => {
        spawnCount += 1;
        return spawnCount === 1 ? child1 : child2;
      },
      spawnWatchdog: () => makeFakeChild(888899),
      fetchImpl: async () => new Response('ok', { status: 200 }),
    });

    await llm._ensureLlamaServer(ggufPath);
    const gen1 = llm.llamaGen;
    assert.equal(llm.llamaProc, child1);

    // Simulate superseding with gen2
    llm.llamaGen += 1;
    llm.llamaProc = child2;

    // Stale timer callback passing gen1 MUST NOT kill child2!
    await llm.unloadLlama(gen1);
    assert.equal(llm.llamaProc, child2);
    assert.equal(child2.killedWith.length, 0);

    // Matching current gen DOES unload child2 cleanly
    await llm.unloadLlama(llm.llamaGen);
    assert.equal(llm.llamaProc, null);
    assert.ok(child2.killedWith.includes('SIGTERM'));

    // dsh-llm backend included in POST_PROCESS_BACKENDS
    assert.ok(POST_PROCESS_BACKENDS.includes('dsh-llm'));

    // dsh-llm polish works when dshLlmPolish is wired, and degrades cleanly when absent
    const polishedRuntime = new LocalLlmRuntime({
      dshLlmPolish: async ({ messages }) => {
        assert.ok(Array.isArray(messages) && messages.length >= 2);
        return { text: 'Привет, это чистый тестовый текст.', evalTokens: 9 };
      },
    });
    const stAvail = await polishedRuntime.status();
    assert.equal(stAvail.dshLlm.available, true);
    const res = await polishedRuntime.polish({
      text: 'эм привет это чистый тестовый текст',
      mode: 'clean',
      backend: 'dsh-llm',
    });
    assert.equal(res.text, 'Привет, это чистый тестовый текст.');
    assert.equal(res.applied, true);

    const missingRuntime = new LocalLlmRuntime({});
    const stMissing = await missingRuntime.status();
    assert.equal(stMissing.dshLlm.available, false);
    const degraded = await missingRuntime.polish({
      text: 'test message here',
      mode: 'clean',
      backend: 'dsh-llm',
    });
    assert.equal(degraded.text, 'test message here');
    assert.equal(degraded.applied, false);
    assert.equal(degraded.fallbackReason, 'dsh-llm-unavailable');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('M5a: service.finalizeTranscript applies hallucination filter + vocab normalization, globalPromptBundle memoizes per revision, and speechToText is optional in inject', async () => {
  const indexSrc = await fs.readFile(join(ROOT_DIR, 'index.js'), 'utf8');
  const injectMatch = /export const inject\s*=\s*(\[[^\]]*\])/.exec(indexSrc);
  assert.ok(injectMatch, 'index.js must export inject array');
  assert.equal(injectMatch[1].includes('speechToText'), false, 'speechToText must be optional via bindOptionalService');

  let vocabState = null;
  let settingsState = { revision: 0, providerId: 'whisper-local', language: 'ru', hotkey: 'option' };

  const svc = await createVoiceService(
    {
      logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
      getOptionalService: () => undefined,
    },
    {
      config: { maxAudioSeconds: 120 },
      loadState: async () => vocabState,
      saveState: async next => { vocabState = next; },
      loadSettings: async () => settingsState,
      saveSettings: async next => { settingsState = next; },
      loadLog: async () => ({ entries: [] }),
      saveLog: async () => {},
      loadAudits: async () => ({ audits: [] }),
      saveAudits: async () => {},
      engine: {
        ready: async () => {},
        status: async () => ({ ready: true }),
        transcribe: async () => ({ text: 'ok' }),
        dispose: async () => {},
      },
      llmRuntime: new LocalLlmRuntime({}),
    },
  );

  const controller = new AbortController();
  await svc.dispatch(
    'localVoice/dictionary',
    {
      operation: 'add',
      expectedRevision: 0,
      requestId: 'm5a-add-1',
      candidates: [{ canonical: 'DeepSeek Harness', aliases: ['дипсик харнес'], kind: 'correction' }],
      global: true,
    },
    controller.signal,
    { kind: 'ui' },
  );

  // Global prompt bundle memoizes across repeated calls for the same revision
  const b1 = await svc.globalPromptBundle();
  const b2 = await svc.globalPromptBundle();
  assert.equal(b1, b2, 'globalPromptBundle must return cached object for same vocabulary revision');
  assert.ok(b1.hints.includes('DeepSeek Harness'));
  assert.ok(b1.prompt.includes('DeepSeek Harness'));

  // Dictionary mutation bumps revision and invalidates memoized bundle
  await svc.dispatch(
    'localVoice/dictionary',
    {
      operation: 'add',
      expectedRevision: 1,
      requestId: 'm5a-add-2',
      candidates: [{ canonical: 'Cordis', aliases: ['кордис'], kind: 'correction' }],
      global: true,
    },
    controller.signal,
    { kind: 'ui' },
  );
  const b3 = await svc.globalPromptBundle();
  assert.notEqual(b3, b1);

  // finalizeTranscript filters Whisper hallucinations AND normalizes vocab aliases
  const hall = await svc.finalizeTranscript({ text: 'Спасибо за просмотр!', audioSeconds: 1.5 });
  assert.equal(hall.text, '');
  assert.ok(hall.filteredHallucination);

  const normalized = await svc.finalizeTranscript({ text: 'Мы запускаем дипсик харнес и кордис', audioSeconds: 2.5 });
  assert.equal(normalized.text, 'Мы запускаем DeepSeek Harness и Cordis');
  assert.ok(normalized.replacements.length >= 2);
});

test('M5a: VocabularyStore.snapshot returns cached deep-frozen snapshot without per-call structuredClone', async () => {
  let state = null;
  const store = new VocabularyStore({
    load: async () => state,
    save: async next => { state = next; },
  });
  const snap1 = await store.snapshot();
  const snap2 = await store.snapshot();
  assert.equal(snap1, snap2, 'Repeated snapshot() at same revision must return exact cached reference');
  assert.equal(Object.isFrozen(snap1), true);
  assert.equal(Object.isFrozen(snap1.entries), true);
  assert.throws(() => { snap1.entries.push({}); }, TypeError);

  await store.mutate('add', {
    requestId: 'snap-1',
    expectedRevision: 0,
  }, (draft, at) => {
    draft.entries.push({
      id: 'k1',
      canonical: 'Kubernetes',
      aliases: ['кубернетес'],
      kind: 'correction',
      contextIds: [],
      priority: 5,
      createdAt: at,
      updatedAt: at,
    });
  });

  const snap3 = await store.snapshot();
  assert.notEqual(snap3, snap1);
  assert.equal(snap3.revision, 1);
  assert.equal(Object.isFrozen(snap3.entries[0]), true);
});

test('M5a: validateWav performs O(1) canonical base64 check and HttpSidecarAdapter reuses canonical job.audioBase64', async () => {
  const wav = makeWavBytes(1600);
  const b64 = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString('base64');

  const ok = validateWav(b64);
  assert.equal(ok.canonicalBase64, b64);
  assert.equal(ok.bytes.byteLength, wav.byteLength);

  // Flip an unused canonical trailing bit in padded base64 ('AQ==' -> 'AR==')
  assert.throws(
    () => validateWav('AR==' + b64.slice(4)),
    err => err instanceof CoreError && err.code === 'INVALID_AUDIO',
  );

  // HttpSidecarAdapter reuses precomputed job.audioBase64 directly
  let postedBody = null;
  const sidecar = new HttpSidecarAdapter({
    id: 'parakeet-mlx',
    spawn: () => makeFakeChild(777701),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (u.endsWith('/load')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (u.endsWith('/transcribe')) {
        postedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ text: 'ok' }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    },
  });
  // Pre-seed warm process state matching model spec so transcribe exercises /transcribe payload directly
  const fakeModel = {
    id: 'parakeet-v3',
    family: 'parakeet',
    resolved: { scriptPath: '/tmp/server.py', pythonPath: '/usr/bin/python3', snapshotDir: '/tmp/fake-snap' },
    artifact: { hfRepo: 'mlx-community/parakeet-tdt-0.6b-v3' },
  };
  const { loadKey } = sidecar._buildLoadSpec(fakeModel, {});
  sidecar.proc = makeFakeChild(777702);
  sidecar.state = 'warm';
  sidecar.loadedKey = loadKey;

  const sentinelBase64 = 'PRECOMPUTED_CANONICAL_BASE64_SENTINEL';
  await sidecar.transcribe(
    { bytes: wav, audioBase64: sentinelBase64, audioSeconds: 0.1, language: 'ru' },
    fakeModel,
  );
  assert.equal(postedBody.audioBase64, sentinelBase64);

  // TranscribeQueue preserves canonical audioBase64 onto job
  let seenJobBase64 = null;
  const queue = new TranscribeQueue();
  await queue.enqueue({ audio: b64, language: 'ru' }, async job => {
    seenJobBase64 = job.audioBase64;
    return { text: 'done' };
  });
  assert.equal(seenJobBase64, b64);
});

test('M5a: NotAllowedError maps to localized micPermissionDenied in composer & locale bundles', async () => {
  assert.equal(classifyCaptureError({ name: 'NotAllowedError' }), 'micPermissionDenied');
  assert.equal(classifyCaptureError({ name: 'PermissionDeniedError' }), 'micPermissionDenied');
  assert.equal(classifyCaptureError({ name: 'NotFoundError' }), null);

  const en = JSON.parse(await fs.readFile(join(ROOT_DIR, 'locale', 'en.json'), 'utf8')).ui;
  const ru = JSON.parse(await fs.readFile(join(ROOT_DIR, 'locale', 'ru.json'), 'utf8')).ui;
  assert.match(en.micPermissionDenied, /System Settings|Microphone/i);
  assert.match(ru.micPermissionDenied, /Системных настройках|Микрофон/i);

  // Verify composer maps NotAllowedError thrown by capture.start() to micPermissionDenied key
  const f = await createUiFixture();
  try {
    const startGate = {
      promise: Promise.reject(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })),
    };
    startGate.promise.catch(() => {});
    const fDenied = await createUiFixture({ startGate });
    try {
      const activity = await fDenied.activity();
      await fDenied.click(activity, 'record');
      await tick();
      await activity.update();
      assert.ok(visibleText(activity.tree).includes('micPermissionDenied'), `Expected micPermissionDenied in: ${visibleText(activity.tree)}`);
    } finally {
      await fDenied.dispose();
    }
  } finally {
    await f.dispose();
  }
});

test('M5a: capture-phase hotkey listener unhooks when hotkey === "off" and rehooks dynamically; Settings CSS is lazy', async () => {
  const vmModule = await import('node:vm');
  const { fakeReact } = await import('./helpers-ui.js');
  const { React } = fakeReact();
  const activeListeners = new Map();
  const appendedHead = [];
  const win = {
    hidden: false,
    document: {
      head: {
        appendChild(el) { appendedHead.push(el); },
      },
      createElement(tag) {
        return { tag, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, remove() {} };
      },
      addEventListener() {},
      removeEventListener() {},
    },
    addEventListener(type, fn) {
      let set = activeListeners.get(type);
      if (!set) { set = new Set(); activeListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      activeListeners.get(type)?.delete(fn);
    },
  };
  const sandbox = vmModule.createContext({
    window: win,
    document: win.document,
    AbortController,
    AbortSignal,
    DOMException,
    setTimeout,
    clearTimeout,
    crypto: { randomUUID: () => 'm5a-id-1' },
  });
  const sources = [];
  for (const rel of ['ui/composer.js', 'ui/settings.js', 'ui/module.js']) {
    sources.push((await fs.readFile(join(ROOT_DIR, rel), 'utf8')).replace(/^export /gm, ''));
  }
  vmModule.runInContext(`${sources.join('\n')}\nglobalThis.makeClient = createClientPlugin;`, sandbox);
  const en = JSON.parse(await fs.readFile(join(ROOT_DIR, 'locale', 'en.json'), 'utf8')).ui;
  const ru = JSON.parse(await fs.readFile(join(ROOT_DIR, 'locale', 'ru.json'), 'utf8')).ui;
  const plugin = sandbox.makeClient(name => { assert.equal(name, 'react'); return React; }, { en, ru });

  const slots = [];
  const cleanups = [];
  let currentHotkey = 'off';
  plugin.apply({
    effect(fn) { cleanups.push(fn()); },
    locale: { register: () => () => {} },
    pluginNavigation: { openBundle() {} },
    connection: {
      rpc: {
        async call(_route, endpoint, payload) {
          if (endpoint === 'localVoice/status') {
            const st = syntheticStatus();
            return { ok: true, value: { ...st, settings: { ...st.settings, hotkey: currentHotkey } } };
          }
          if (endpoint === 'localVoice/settings') {
            currentHotkey = payload.hotkey ?? currentHotkey;
            return { ok: true, value: { ...syntheticStatus().settings, hotkey: currentHotkey, revision: 1 } };
          }
          return { ok: true, value: {} };
        },
      },
    },
    slots: {
      inject(_name, cb) { cb(); },
      register(spec, Component) { slots.push({ spec, Component }); return () => {}; },
    },
  });

  const activitySlot = slots.find(s => s.spec.name === 'conversation.input.activity');
  const settingsSlot = slots.find(s => s.spec.name === 'plugins.bundle.config');
  const api = activitySlot.spec.inject().api;

  // 1. Composer-only startup: Settings CSS must NOT be injected lazily yet
  assert.equal(appendedHead.some(el => el.attrs['data-lv-voice-settings-style']), false);

  // 2. Setting hotkey === 'off' must unhook capture-phase keydown/keyup listeners completely
  api.dictation.setHotkey('off');
  assert.equal(activeListeners.get('keydown')?.size ?? 0, 0, 'keydown capture listener must be detached when hotkey is off');
  assert.equal(activeListeners.get('keyup')?.size ?? 0, 0, 'keyup capture listener must be detached when hotkey is off');

  // 3. Switching hotkey to 'alt-space' re-attaches listeners; reverting to 'off' unhooks them again
  api.dictation.setHotkey('alt-space');
  assert.equal(activeListeners.get('keydown')?.size ?? 0, 1, 'keydown capture listener must attach when hotkey !== off');

  api.dictation.setHotkey('off');
  assert.equal(activeListeners.get('keydown')?.size ?? 0, 0, 'keydown capture listener must detach when hotkey returns to off');
  assert.ok(settingsSlot);

  for (const fn of cleanups.reverse()) await fn?.();
});

test('M5a: shipped files contain zero owner-specific strings, tools excluded from npm package, and model catalog uses localized recommendedForKey', async () => {
  const pkg = JSON.parse(await fs.readFile(join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal((pkg.files || []).includes('tools'), false, 'tools/ must be excluded from package.json:files');

  const en = JSON.parse(await fs.readFile(join(ROOT_DIR, 'locale', 'en.json'), 'utf8')).ui;
  const ru = JSON.parse(await fs.readFile(join(ROOT_DIR, 'locale', 'ru.json'), 'utf8')).ui;
  for (const model of defaultModelCatalog()) {
    assert.ok(typeof model.recommendedForKey === 'string' && model.recommendedForKey.length > 0, `${model.id} missing recommendedForKey`);
    assert.ok(typeof en[model.recommendedForKey] === 'string' && en[model.recommendedForKey].length > 0, `Missing en.ui.${model.recommendedForKey}`);
    assert.ok(typeof ru[model.recommendedForKey] === 'string' && ru[model.recommendedForKey].length > 0, `Missing ru.ui.${model.recommendedForKey}`);
  }

  const forbidden = [/superwhisper/i, /M5 Pro/i, /MacBook/i, /UniDraw/i, /\bOzon\b/i, /video-evidence/i, /asr-bench/i];
  const filesToScan = [
    'index.js',
    'package.json',
    'README.md',
    'README.ru.md',
    'ADAPTER_GUIDE.md',
    'docs/DETAIL.md',
    'docs/DETAIL.ru.md',
    'core/model-catalog.js',
    'core/presets.js',
    'core/post-processor.js',
    'core/vocabulary.js',
    'runtime/service.js',
    'runtime/llm-runtime.js',
    'runtime/browser.js',
    'ui/composer.js',
    'ui/settings.js',
    'ui/module.js',
    'locale/en.json',
    'locale/ru.json',
    'dev/e2e.mjs',
    'tools/full-benchmark.mjs',
  ];

  for (const rel of filesToScan) {
    const content = await fs.readFile(join(ROOT_DIR, rel), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(content), false, `Forbidden owner-specific pattern ${pattern} found in ${rel}`);
    }
  }
});

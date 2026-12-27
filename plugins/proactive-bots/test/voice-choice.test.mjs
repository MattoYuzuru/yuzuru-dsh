import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRouter } from '../core/execution/model-router.js';
import { CallSessionManager } from '../core/voice-call/call-session-manager.js';
import { TtsRouter } from '../core/voice-call/tts/tts-router.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { createPrimeToolHandlers } from '../core/prime/prime-tools.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { collectBotRuntimeSnapshot } from '../core/prime/self-runtime.js';

const web = 'browser-webspeech';
const qwen = 'local-qwen3-tts-0.6b';
const lite = 'gemini-3.8-flash-lite-tts';
const agent = { _callerContext: { kind: 'agent_tool', botId: 'beta' } };
async function setup(t) {
  const repository = new MemoryProactiveRepository();
  await repository.saveSettings({ defaultTtsEngineId: web, defaultTtsVoice: 'Yuri' });
  await repository.saveBot({ id: 'alpha', name: 'Alpha', slug: 'alpha' });
  await repository.saveBot({ id: 'beta', name: 'Beta', slug: 'beta',
    voiceConfig: { ttsEngineId: web, voice: 'Milena', sttModelId: 'gigaam-dev' } });
  const calls = [];
  const ramGuard = { check: async () => ({ allowed: true }) };
  const ttsRouter = new TtsRouter({ defaultEngineId: web, defaultVoice: 'Samantha', env: {}, ramGuard });
  ttsRouter.listEngines = async () => ({ engines: [] });
  const services = {
    repository, ramGuard, ttsRouter, eventBus: new ProactiveEventBus(), modelRouter: new ModelRouter(),
    auditLedger: { append: async () => {} },
  };
  const callManager = new CallSessionManager(services);
  services.callManager = callManager;
  const control = callManager.handleControl.bind(callManager);
  callManager.handleControl = args => { calls.push(args); return control(args); };
  t.after(() => callManager.dispose());
  const configure = createPrimeToolHandlers(services).bot_self_configure;
  return { services, callManager, repository, calls, ttsRouter, configure };
}

test('the Dot profile switches only that Dot once, even when it is the second call', async t => {
  const { callManager, repository, calls, ttsRouter, configure } = await setup(t);
  const a = await callManager.startCall({ botId: 'alpha' });
  const b = await callManager.startCall({ botId: 'beta' });
  assert.equal(a.tts.voice, 'Yuri');
  assert.equal(b.tts.voice, 'Milena');
  const revision = (await repository.getBot('beta')).revision;
  const res = await configure({ botId: 'beta', ttsEngineId: web, voice: 'Yuri' });
  assert.equal(res.liveSwitch, true);
  assert.equal(res.runtime.activeCallId, b.callId);
  assert.equal(res.runtime.tts.voice, 'Yuri');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].callId, b.callId);
  assert.equal(calls[0].persist, false);
  assert.equal((await repository.getBot('beta')).revision, revision + 1);
  assert.equal(callManager.getState(b.callId).tts.voice, 'Yuri');
  await configure({ botId: 'beta', ttsEngineId: web, voice: 'Samantha' });
  assert.equal(callManager.getState(a.callId).tts.voice, 'Yuri');
  assert.equal((await repository.getSettings()).defaultTtsVoice, 'Yuri');
  assert.equal(ttsRouter.getActiveConfig().voice, 'Samantha');
});

test('restore inheritance affects the next call, never switches an unrelated one', async t => {
  const { callManager, services, repository, calls, configure } = await setup(t);
  const a = await callManager.startCall({ botId: 'alpha' });
  const res = await configure({ botId: 'beta', inheritVoice: true });
  assert.equal(res.runtime.activeCallId, null);
  assert.equal(res.runtime.tts.voice, 'Yuri');
  assert.deepEqual(res.manifest.voiceConfig, { sttModelId: 'gigaam-dev' });
  const next = await repository.saveSettings({ defaultTtsVoice: 'Samantha' });
  assert.equal(next.defaultTtsVoice, 'Samantha');
  assert.equal(calls.length, 0);
  assert.equal((await callManager.startCall({ botId: 'beta' })).tts.voice, 'Samantha');
  const snap = await collectBotRuntimeSnapshot({ services, bot: await repository.getBot('alpha') });
  assert.equal(snap.activeCallId, a.callId);
  assert.equal(snap.tts.voice, 'Yuri');
});

test('an agent cannot restore, select a cloud engine, or change another Dot', async t => {
  const { calls, configure, repository } = await setup(t);
  const before = await repository.getBot('beta');
  for (const payload of [{ inheritVoice: true }, { ttsEngineId: lite }, { botId: 'alpha', ttsEngineId: web }]) {
    await assert.rejects(() => configure(payload, agent));
  }
  await assert.rejects(() => configure({ botId: 'beta', ttsEngineId: qwen, voice: 'Kore' }));
  assert.deepEqual(await repository.getBot('beta'), before);
  assert.equal(calls.length, 0);
});

test('a failed revision write does not touch the live call', async t => {
  const { repository, configure, callManager, calls } = await setup(t);
  const b = await callManager.startCall({ botId: 'beta' });
  repository.saveBot = async () => { throw new Error('conflict'); };
  await assert.rejects(() => configure({ botId: 'beta', ttsEngineId: web, voice: 'Yuri' }), /conflict/);
  assert.equal(calls.length, 0);
  assert.equal(callManager.getState(b.callId).tts.voice, 'Milena');
});

test('a rejected live switch honestly reports the deferred preference', async t => {
  const { callManager, configure, repository } = await setup(t);
  const b = await callManager.startCall({ botId: 'beta' });
  callManager.ramGuard = { check: async () => ({ allowed: false }) };
  const res = await configure({ botId: 'beta', ttsEngineId: qwen, voice: 'Ryan' });
  assert.equal(res.liveSwitch, false);
  assert.equal((await repository.getBot('beta')).voiceConfig.voice, 'Ryan');
  assert.equal(callManager.getState(b.callId).tts.voice, 'Milena');
});

test('a changed engine resets the old default at write time, including on an implicit patch', async t => {
  const { repository, configure } = await setup(t);
  assert.equal((await repository.saveSettings({ defaultTtsEngineId: lite })).defaultTtsVoice, '');
  assert.equal((await repository.saveSettings({ defaultTtsVoice: 'Kore' })).defaultTtsVoice, 'Kore');
  assert.equal((await repository.saveSettings({ defaultTtsEngineId: qwen, defaultTtsVoice: 'Ryan' })).defaultTtsVoice, 'Ryan');
  assert.equal((await repository.saveSettings({ defaultTtsVoice: 'a/b' })).defaultTtsVoice, '');
  await configure({ botId: 'beta', ttsEngineId: web, voice: 'Yuri', style: 'old' });
  const { manifest } = await configure({ botId: 'beta', ttsEngineId: lite });
  assert.equal(manifest.voiceConfig.voice, undefined);
  assert.equal(manifest.voiceConfig.style, undefined);
});

test('auto is local even with paid credentials available, and respects memory checks', async () => {
  const cloud = [];
  const provider = { isAvailable: async id => { cloud.push(id); return true; } };
  const router = new TtsRouter({
    defaultEngineId: lite, geminiProvider: provider, cloudProvider: provider,
    localProvider: { isAvailable: async id => id === qwen },
    ramGuard: { check: async () => ({ allowed: true }) },
  });
  assert.equal(await router.resolveBestAvailableEngine('auto'), qwen);
  router.ramGuard.check = async () => ({ allowed: false });
  assert.equal(await router.forCall().resolveBestAvailableEngine('auto'), web);
  assert.deepEqual(cloud, []);
  assert.equal(router.getActiveConfig().engineId, lite);
});

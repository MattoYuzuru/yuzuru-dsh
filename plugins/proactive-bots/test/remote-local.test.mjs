import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { createLocalAdapter } from '../core/remote/local.js';
import { extractFrames } from '../core/remote/shared/video-frames.js';
import { decoderPath } from '../core/remote/local-media.js';

const botId = 'bot_prime';
const channelId = 'pair_A';
const selected = { botId, channelId, modelId: 'zai/glm-5.3-flash', effort: 'high' };
const photo = { kind: 'photo', mime: 'image/png', duration: 0,
  bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') };
const ffmpeg = decoderPath();
const withDecoder = { skip: ffmpeg ? false : 'Optional FFmpeg decoder not installed' };

async function fixture(t, { ctx, respond, timeoutMs, env = {} } = {}) {
  const calls = [], workers = [];
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-telegram-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const models = [
    { id: 'glm-5.3-flash', inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
    { id: 'glm-5.3', inputModalities: ['text'], reasoning: { efforts: ['medium', 'high'] } },
  ];
  const runtime = await createProactiveBotsRuntime({
    llm: {
      listProviders: () => ['zai'],
      listModels: () => models,
      prepareCall(config, signal, tune) {
        const model = models.find(m => m.id === config.model);
        return {
          config: tune(config, model), inputModalities: model.inputModalities,
          async *stream(input) {
            calls.push(input);
            yield { type: 'text-delta', text: respond ? await respond(input) : 'Принято' };
          },
        };
      },
    },
    subagents: { startActivation(spec) { workers.push(spec); throw new Error('tools must stay off'); } },
    ...ctx,
  }, { dataDir }, { dbPath: ':memory:', forensicJsonlPath: null, env });
  t.after(() => runtime.dispose());
  return { runtime, dataDir, calls, workers, adapter: createLocalAdapter(runtime, { timeoutMs }) };
}

async function note(t, video = false, seconds = 1) {
  const dir = await mkdtemp(join(tmpdir(), 'dots-test-note-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, video ? 'test.mp4' : 'test.ogg');
  execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=250:d=' + seconds,
    ...(video ? ['-f', 'lavfi', '-i', 'testsrc=size=720x720:d=' + seconds, '-c:v', 'mpeg4', '-c:a', 'aac']
      : ['-c:a', 'libopus']), output,
  ], { env: {}, timeout: 15000 });
  return { kind: video ? 'video_note' : 'voice', duration: seconds, mime: video ? 'video/mp4' : 'audio/ogg', bytes: await readFile(output) };
}

test('the live catalog scopes model, effort and bot per turn without mutating Dots settings', async t => {
  const { runtime, adapter, calls, workers } = await fixture(t);
  const repo = runtime.repository;
  const prime = await repo.getBot(botId);
  const other = await repo.saveBot({ ...prime, id: 'bot_demo', slug: 'demo', name: 'Другой',
    role: 'specialist', immutableSystemBot: false,
    modelRouting: { ...prime.modelRouting, pinnedRoute: { provider: 'zai', model: 'glm-5.3', reasoningEffort: 'medium' } } });
  const settings = await repo.getSettings();
  const state = await adapter.describe({ botId: other.id });
  assert.equal(state.botId, other.id);
  assert.equal(state.modelId, 'auto');
  assert.equal(state.effort, 'auto');
  assert.deepEqual(state.models.map(m => m.id), ['auto', 'zai/glm-5.3-flash', 'zai/glm-5.3']);
  assert.deepEqual(state.models[1].efforts, ['auto', 'low', 'high']);
  assert.equal((await adapter.describe({ botId: 'absent', modelId: 'bad', effort: 'bad' })).botId, '');
  assert.equal((await adapter.describe({ botId, modelId: 'absent' })).modelId, '');
  await assert.rejects(adapter.ask({ ...selected, modelId: 'absent', text: 'one' }), { code: 'unavailable' });
  await assert.rejects(adapter.ask({ ...selected, botId: 'absent', text: 'two' }), { code: 'unavailable' });
  assert.equal(calls.length, 0);
  const progress = [];
  const response = await adapter.ask({
    ...selected, botId: other.id, text: 'Запусти shell и параллельный поиск',
    onProgress: async label => { progress.push(label); throw new Error('offline'); },
  });
  assert.deepEqual(response, { text: 'Принято' });
  assert.ok(progress.length);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reasoningEffort, 'high');
  assert.equal(calls[0].provider, 'zai');
  assert.equal(calls[0].model, 'glm-5.3-flash');
  assert.equal(calls[0].tools, undefined);
  assert.equal(workers.length, 0);
  assert.equal((await adapter.history({ botId, channelId })).length, 0);
  assert.equal((await adapter.history({ botId: other.id, channelId })).length, 2);
  assert.deepEqual(await repo.getBot(other.id), other);
  assert.deepEqual(await repo.getBot(botId), prime);
  assert.deepEqual(await repo.getSettings(), settings);
});

test('history and model prompt are isolated by pairing, omit control messages and scrub registered values', async t => {
  const { runtime, adapter, calls } = await fixture(t);
  runtime.redactor.registerSecret('fixture', 'synthetic-private-value');
  await runtime.repository.appendChatMessage({ botId, role: 'user', text: 'desktop-only' });
  await adapter.ask({ ...selected, channelId: 'old_pair', text: 'old-pair-only' });
  await adapter.ask({ ...selected, text: 'synthetic-private-value ok' });
  await runtime.repository.appendChatMessage({ botId, role: 'assistant', text: 'ack-only',
    metadata: { source: 'telegram', channelId, beat: 'ack' } });
  await adapter.ask({ ...selected, text: 'продолжай' });
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /desktop-only|old-pair-only|synthetic-private-value|ack-only/);
  const history = await adapter.history(selected);
  assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.match(history[0].text, /REDACTED/);
  assert.doesNotMatch(JSON.stringify(history), /desktop-only|old-pair-only|synthetic-private-value|ack-only|metadata/);
  await assert.rejects(adapter.ask({ ...selected, channelId: 'bad/pair', text: 'try' }), { code: 'unavailable' });
});

test('photos go through server-scoped Dots references and reach the host as an actual image', async t => {
  const saved = [];
  const { runtime, adapter, calls } = await fixture(t, { ctx: { attachments: {
    saveImages: async files => { saved.push(...files); return [{ attachmentId: 'synthetic' }]; },
  } } });
  await assert.rejects(adapter.ask({ ...selected, modelId: 'zai/glm-5.3', media: photo }), { code: 'vision' });
  await assert.rejects(adapter.ask({ ...selected, media: { ...photo, mime: 'image/jpeg' } }), { code: 'media' });
  assert.equal(saved.length, 0);
  const reply = await adapter.ask({ ...selected, media: { ...photo, localPath: '/private', dshRef: { attachmentId: 'forged' } } });
  assert.deepEqual(reply, { text: 'Принято' });
  assert.deepEqual(saved, [{ name: 'telegram.png', mediaType: 'image/png', data: photo.bytes }]);
  assert.equal(calls.length, 1);
  const blocks = calls[0].messages[0].content;
  assert.deepEqual(blocks.find(b => b.type === 'image'), { type: 'image', attachment: { attachmentId: 'synthetic' } });
  const [user] = (await runtime.repository.listChatMessages(botId)).filter(m => m.metadata?.channelId === channelId);
  assert.equal(user.text, '📎');
  assert.equal(user.metadata.tainted, true);
  assert.match(user.attachments[0].id, /^att_/);
  assert.doesNotMatch(JSON.stringify(user), /localPath|dshRef|forged|data:image/);
});

test('auto photo fallback carries real raster bytes to a vision model without the host attachment service', async t => {
  const { adapter, calls } = await fixture(t);
  await adapter.ask({ channelId, text: 'Какого цвета пиксель?', media: photo });
  const image = calls[0].messages[0].content.find(b => b.type === 'image');
  assert.equal(image.data, photo.bytes.toString('base64'));
  assert.equal(image.mediaType, 'image/png');
});

test('malformed, oversized and mislabelled media fail before speech/model providers', async t => {
  const { adapter, calls } = await fixture(t);
  const fake = Buffer.from('#EXTM3U\nfile:///nonexistent');
  for (const media of [
    { kind: 'voice', mime: 'audio/ogg', bytes: fake, duration: 1 },
    { kind: 'video_note', mime: 'video/mp4', bytes: fake, duration: 1 },
    { kind: 'voice', mime: 'audio/ogg', bytes: Buffer.from('OggSOpusHead'), duration: 181 },
    { ...photo, bytes: Buffer.alloc(12 * 1024 * 1024 + 1) },
    { ...photo, bytes: fake },
  ]) await assert.rejects(adapter.ask({ ...selected, media }), { code: 'media' });
  assert.equal(calls.length, 0);
});

test('real FFmpeg decodes both Ogg/Opus and MP4 with video to canonical WAV before local recognition', withDecoder, async t => {
  const chunks = [];
  const { adapter, calls, dataDir } = await fixture(t, { ctx: { localVoice: {
    transcribeCallChunk: async (req, signal) => {
      signal.throwIfAborted();
      chunks.push(Buffer.from(req.audio, 'base64'));
      return { text: 'Синтетическая фраза' };
    },
  } } });
  for (const video of [false, true]) {
    const media = await note(t, video);
    const reply = await adapter.ask({ ...selected, text: 'Подпись', media });
    assert.equal(reply.text, 'Принято');
    assert.equal(reply.transcript, 'Синтетическая фраза');
    if (video) assert.match(reply.mediaNote, /выключен/);
    assert.ok(!calls.at(-1).messages[0].content.some(b => b.type === 'image'));
    assert.match(calls.at(-1).messages[0].content[0].text, /Подпись\nСинтетическая фраза/);
  }
  assert.equal(chunks.length, 2);
  for (const bytes of chunks) {
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
    assert.equal(bytes.toString('ascii', 8, 16), 'WAVEfmt ');
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt32LE(24), 16000);
    assert.equal(bytes.readUInt16LE(34), 16);
    assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
    assert.ok(Math.abs((bytes.length - 44) / 32000 - 1) < 0.1);
    assert.ok(bytes.subarray(44).some(b => b !== 0));
  }
  assert.deepEqual((await readdir(dataDir)).filter(f => /\.(ogg|mp4|wav)$/i.test(f)), []);
});

test('long voice chunks stay bounded and duration lies cannot bypass the decoded limit', withDecoder, async t => {
  const received = [];
  const { adapter, calls } = await fixture(t, { env: { DSH_DOTS_TELEGRAM_STT_PROVIDER: 'configured' }, ctx: { speechToText: {
    listProviders: () => [{ id: 'other' }, { id: 'configured' }],
    resolve: req => ({ ...req, resolved: true }),
    transcribe: async req => { received.push(req); return { text: 'Фраза ' + received.length }; },
  } } });
  const long = await note(t, false, 121);
  const response = await adapter.ask({ ...selected, media: long });
  assert.equal(response.transcript, 'Фраза 1 Фраза 2');
  assert.equal(received.length, 2);
  assert.ok(received.every(req => req.providerId === 'configured' && req.resolved && req.audio.length <= 3840044));
  const excessive = await note(t, false, 181);
  await assert.rejects(adapter.ask({ ...selected, media: { ...excessive, duration: 1 } }), { code: 'media' });
  assert.equal(received.length, 2);
  assert.equal(calls.length, 1);
});

test('silent or failed local recognition never retries on another provider or triggers a model', withDecoder, async t => {
  let fallback = 0, n = 0;
  const { adapter, calls } = await fixture(t, { ctx: {
    localVoice: { transcribeCallChunk: () => {
      if (++n === 1) return { text: 'hallucination', filtered: true };
      throw new Error('sensitive backend details');
    } },
    speechToText: { listProviders() { fallback++; return [{ id: 'unwanted' }]; } },
  } });
  const media = await note(t);
  for (let i = 0; i < 2; i++) await assert.rejects(adapter.ask({ ...selected, media }), {
    code: 'transcription', message: 'transcription',
  });
  assert.equal(fallback, 0);
  assert.equal(calls.length, 0);
});

test('pause and billing restrictions cannot be bypassed by selecting a different model', async t => {
  const { runtime, adapter, calls } = await fixture(t);
  runtime.killSwitch.pausedBots.add(botId);
  assert.equal((await adapter.describe()).paused, true);
  await assert.rejects(adapter.ask({ ...selected, media: photo }), { code: 'paused' });
  runtime.killSwitch.pausedBots.clear();
  await runtime.repository.saveSettings({ billingPolicy: 'free_only' });
  assert.deepEqual((await adapter.describe()).models, []);
  await assert.rejects(adapter.ask({ ...selected, text: 'Запрос' }), { code: 'unavailable' });
  await assert.rejects(adapter.ask({ text: 'Запрос' }), { code: 'budget' });
  assert.equal(calls.length, 0);
});

test('cancel is scoped, interrupts a non-cooperative provider and prevents late success', async t => {
  const started = Promise.withResolvers(), end = Promise.withResolvers();
  const { adapter, runtime } = await fixture(t, { respond: input => { started.resolve(input.signal); return end.promise; } });
  const pending = adapter.ask({ ...selected, requestId: 'one', text: 'Привет' });
  const signal = await started.promise;
  await adapter.cancel({ botId: 'bot_other', requestId: 'one' });
  assert.equal(signal.aborted, false);
  await adapter.cancel({ botId, requestId: 'one' });
  await assert.rejects(pending, { code: 'timeout' });
  assert.equal(signal.aborted, true);
  end.resolve('late answer');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await runtime.repository.listChatMessages(botId)).some(m => m.text === 'late answer'), false);
});

test('a global pause while transcribing aborts STT and blocks a late model invocation', withDecoder, async t => {
  const started = Promise.withResolvers(), end = Promise.withResolvers();
  const { adapter, runtime, calls } = await fixture(t, { ctx: {
    localVoice: { transcribeCallChunk: (_, signal) => { started.resolve(signal); return end.promise; } },
  } });
  const pending = adapter.ask({ ...selected, media: await note(t) });
  const signal = await started.promise;
  const stopped = assert.rejects(pending, { code: 'paused' });
  await runtime.killSwitch.triggerGlobal();
  await stopped;
  assert.ok(signal.aborted);
  end.resolve({ text: 'late result' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
});

test('internal failures never expose provider messages to the transport', async t => {
  const { adapter } = await fixture(t, { respond: () => { throw new Error('private-provider-error'); } });
  await assert.rejects(adapter.ask({ ...selected, text: 'Привет' }), { code: 'unavailable', message: 'unavailable' });
  await assert.rejects(createLocalAdapter({}).describe(), { code: 'unavailable' });
});

test('auto preserves a configured pin, effort and vision boundary; stale pins never leak to a fallback provider', async t => {
  const { adapter, runtime, calls } = await fixture(t);
  const old = await runtime.repository.getBot(botId);
  const pin = async model => runtime.repository.saveBot({ ...old, modelRouting: {
    ...old.modelRouting, pinnedRoute: { provider: 'zai', model, reasoningEffort: 'medium' },
  } });
  await pin('glm-5.3');
  const auto = (await adapter.describe()).models[0];
  assert.match(auto.title, /glm-5\.3/);
  await adapter.ask({ botId, channelId, text: 'Привет' });
  assert.equal(calls[0].model, 'glm-5.3');
  assert.equal(calls[0].reasoningEffort, 'medium');
  await assert.rejects(adapter.ask({ botId, channelId, media: photo }), { code: 'vision' });
  await pin('retired-model');
  assert.equal((await adapter.describe()).modelId, '');
  await assert.rejects(adapter.ask({ botId, channelId, text: 'Привет' }), { code: 'unavailable' });
  assert.equal(calls.length, 1);
});

test('a chat selection cannot confer approval for metered models, even with an injected model identifier', async t => {
  const { adapter, runtime, calls } = await fixture(t);
  const router = runtime.modelRouter;
  router.models.push({ ...router.models[0], provider: 'openai', id: 'metered-example' });
  const modelId = 'openai/metered-example';
  assert.ok(!(await adapter.describe()).models.some(m => m.id === modelId));
  await assert.rejects(adapter.ask({ botId, channelId, modelId, text: 'Привет' }), { code: 'unavailable' });
  const bot = await runtime.repository.getBot(botId);
  await runtime.repository.saveBot({ ...bot, modelRouting: {
    ...bot.modelRouting, pinnedRoute: { provider: 'openai', model: 'metered-example' },
  } });
  const state = await adapter.describe();
  assert.match(state.models.find(m => m.id === modelId).title, /Платно/);
  assert.match(state.models[0].title, /Платно/);
  assert.equal(calls.length, 0);
});

test('a stored bot change in a slow progress callback forces reselection before a model sees the question', async t => {
  const { adapter, runtime, calls } = await fixture(t);
  const original = await runtime.repository.getBot(botId);
  await assert.rejects(adapter.ask({ ...selected, text: 'Привет', onProgress: async () => {
    await runtime.repository.saveBot({ ...original, status: 'paused' });
  } }), { code: 'paused' });
  assert.equal(calls.length, 0);
});

test('a registered STT provider is not automatic consent to disclose a Telegram voice note', withDecoder, async t => {
  let sent = 0;
  const { adapter, calls } = await fixture(t, { ctx: { speechToText: {
    listProviders: () => [{ id: 'unknown' }], transcribe: () => { sent++; return { text: 'Нельзя' }; },
  } } });
  await assert.rejects(adapter.ask({ ...selected, media: await note(t) }), { code: 'transcription' });
  assert.equal(sent, 0);
  assert.equal(calls.length, 0);
});

test('a missing DSH LLM service does not advertise an offline reference catalog', async t => {
  const { adapter } = await fixture(t, { ctx: { llm: null } });
  assert.equal((await adapter.describe()).modelId, '');
  await assert.rejects(adapter.ask({ ...selected, text: 'Привет' }), { code: 'unavailable' });
});

test('shared frame extractor emits only two small, distinct JPEGs from a real MP4', withDecoder, async t => {
  const { bytes, duration } = await note(t, true);
  const frames = await extractFrames({ bytes, duration, ffmpegPath: ffmpeg });
  assert.equal(frames.length, 2);
  assert.notDeepEqual(frames[0], frames[1]);
  for (const frame of frames) {
    assert.equal(frame.readUInt16BE(0), 0xffd8);
    assert.equal(frame.readUInt16BE(frame.length - 2), 0xffd9);
    assert.ok(frame.length <= 512 * 1024);
    const start = frame.indexOf(Buffer.from([0xff, 0xc0]));
    assert.ok(start > 0);
    assert.equal(frame.readUInt16BE(start + 5), 640);
    assert.equal(frame.readUInt16BE(start + 7), 640);
  }
  await assert.rejects(extractFrames({ bytes, ffmpegPath: ffmpeg, signal: AbortSignal.abort() }), { code: 'timeout' });
  await assert.rejects(extractFrames({ bytes: Buffer.from('#EXTM3U\nfile:///invalid'), ffmpegPath: ffmpeg }), { code: 'media' });
});

test('video frame consent is explicit, revocable and scoped to confirmed vision models', withDecoder, async t => {
  const saved = [];
  const { adapter, calls, runtime } = await fixture(t, { ctx: {
    localVoice: { transcribeCallChunk: () => ({ text: 'Покажи цвета' }) },
    attachments: { saveImages: async ([file]) => {
      saved.push(file);
      return [{ attachmentId: 'jpeg' + saved.length }];
    } },
  } });
  const media = await note(t, true);
  const request = { ...selected, media, videoFrames: true };
  const bot = await runtime.repository.getBot(botId);
  const reply = await adapter.ask(request);
  assert.match(reply.mediaNote, /два кадра/);
  assert.equal(reply.transcript, 'Покажи цвета');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].messages[0].content.filter(b => b.type === 'image').map(b => b.attachment.attachmentId),
    ['jpeg1', 'jpeg2']);
  assert.ok(saved.every(file => file.mediaType === 'image/jpeg' && file.data.length <= 512 * 1024));
  const history = await runtime.repository.listChatMessages(botId);
  assert.equal(history.find(m => m.role === 'user').attachments.length, 2);
  assert.doesNotMatch(JSON.stringify(history), /data:image|localPath|dshRef/);
  const noVision = await adapter.ask({ ...request, modelId: 'zai/glm-5.3' });
  assert.match(noVision.mediaNote, /Кадры пропущены/);
  assert.equal(noVision.transcript, 'Покажи цвета');
  assert.equal(calls[1].model, 'glm-5.3');
  assert.equal(calls[1].messages[0].content.length, 1);
  assert.equal(saved.length, 2);
  runtime.env.DSH_DOTS_TELEGRAM_VIDEO_FRAMES = '1';
  const disabled = await adapter.ask({ ...request, videoFrames: false });
  assert.match(disabled.mediaNote, /выключен/);
  assert.equal(saved.length, 2);
  const auto = await adapter.ask({ botId, channelId, media });
  assert.match(auto.mediaNote, /два кадра/);
  assert.equal(saved.length, 4);
  assert.deepEqual(await runtime.repository.getBot(botId), bot);
});

test('missing capability information and broken frame uploads keep a transcript, never a hidden model retry', withDecoder, async t => {
  let saves = 0;
  const { adapter, calls, runtime } = await fixture(t, { ctx: {
    localVoice: { transcribeCallChunk: () => ({ text: 'Пример' }) },
    attachments: { saveImages: () => { saves++; throw new Error('private storage message'); } },
  } });
  const request = { ...selected, media: await note(t, true), videoFrames: true };
  const failed = await adapter.ask(request);
  assert.match(failed.mediaNote, /Кадры пропущены/);
  assert.doesNotMatch(JSON.stringify(failed), /private storage/);
  assert.equal(saves, 1);
  delete runtime.modelRouter.findModel('zai', 'glm-5.3-flash').inputModalities;
  const unknown = await adapter.ask(request);
  assert.match(unknown.mediaNote, /Кадры пропущены/);
  assert.equal(saves, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.messages[0].content.length === 1));
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { ProactiveBotsHttpController } from '../core/transport/http-controller.js';
import { readActiveSttInfo } from '../core/prime/self-runtime.js';

function setup() {
  let selected = 'b';
  const audio = [];
  const ctx = { speechToText: {
    listProviders: () => [{ id: 'a', name: 'First' }, { id: 'b', name: 'Selected' }],
    snapshot: () => ({ selection: { providerId: selected } }),
    resolve: r => ({ provider: { info: { id: r.providerId } }, audio: r.audio }),
    transcribe: async (spec, signal) => {
      signal.throwIfAborted();
      audio.push(spec);
      return { text: 'Host result' };
    },
  } };
  const services = { ctx };
  const controller = new ProactiveBotsHttpController(services);
  const post = (body, signal) => controller.handleDictationTranscribe(new Request('http://dsh.internal/dictate', {
    method: 'POST', signal, body: JSON.stringify({ audioBase64:'AA==', previousText:'PRIVATE_DRAFT', ...body }),
  }));
  const probe = async () => (await controller.handleDictationStatus()).json();
  return { ctx, services, audio, post, probe, select: id => { selected = id; } };
}

const expected = { expectedProvider: 'speechToText', expectedProviderId: 'b' };

test('dictation reports the selected host, requires the pinned route and does not send the draft', async () => {
  const { probe, audio, post, select } = setup();
  const status = await probe();
  assert.equal(status.providerId, 'b');
  assert.equal(status.providerLabel, 'Selected');
  assert.equal((await post({})).status, 409);
  assert.equal((await post({ expectedProvider: 'speechToText' })).status, 409);
  assert.equal((await post({ ...expected, expectedProviderId: 'a' })).status, 409);
  assert.equal(audio.length, 0);
  assert.equal((await post(expected)).status, 200);
  assert.equal(audio.length, 1);
  assert.equal(audio[0].provider.info.id, 'b');
  assert.doesNotMatch(JSON.stringify(audio[0]), /PRIVATE_DRAFT/);
  select('a');
  assert.equal((await post(expected)).status, 409);
  select('removed');
  assert.equal((await probe()).available, false);
  assert.equal((await post(expected)).status, 409);
  assert.equal(audio.length, 1);
});

test('older hosts with two choices never authorize the first automatically', async () => {
  const { probe, ctx, post, audio } = setup();
  delete ctx.speechToText.snapshot;
  assert.equal((await probe()).available, false);
  assert.equal((await post(expected)).status, 409);
  ctx.speechToText.listProviders = () => [{ id: 'b' }];
  assert.equal((await probe()).providerId, 'b');
  ctx.speechToText.resolve = () => ({ provider:{ info:{ id:'a' } } });
  assert.equal((await post(expected)).status, 409);
  assert.equal(audio.length, 0);
});

test('cold Dots STT works locally and a change of destination never redispatches a recording', async () => {
  const { services, probe, ctx, audio, post } = setup();
  let n = 0;
  services.localVoice = {
    provider: 'dots-local-gigaam',
    status: () => ({ engine: { modelId: 'gigaam-v4', ready: false } }),
    transcribeCallChunk: async (r, signal) => {
      assert.equal(signal.aborted, false);
      n++;
      return { text:'Лёд', modelId:'gigaam-v4' };
    },
  };
  const s = await probe();
  assert.equal(s.available, true);
  assert.equal(s.engineWarm, false);
  assert.equal(s.providerId, services.localVoice.provider);
  assert.equal((await readActiveSttInfo(ctx, services.localVoice)).provider, s.providerId);
  assert.equal((await post(expected)).status, 409);
  const chosen = { expectedProvider: s.provider, expectedProviderId: s.providerId };
  assert.equal((await (await post(chosen)).json()).text, 'Лёд');
  assert.equal(n, 1);
  delete services.localVoice;
  assert.equal((await post(chosen)).status, 409);
  assert.equal(audio.length, 0);
  assert.equal((await readActiveSttInfo(ctx)).ready, false);
});

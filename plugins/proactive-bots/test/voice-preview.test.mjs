import test from 'node:test';
import assert from 'node:assert/strict';
import { CallHttpController } from '../core/voice-call/call-http-controller.js';
import { GeminiTtsProvider } from '../core/voice-call/tts/providers/gemini-tts.js';
import { getTtsEngineMeta } from '../core/voice-call/tts/tts-catalog.js';

test('voice previews use only shipped, named samples and never ask for keys or provider status', async () => {
  let inventories = 0;
  const controller = new CallHttpController({ async getEngines() { inventories++; return { engines: [] }; } });
  const get = suffix => controller.handleEngines({ url: '/api/proactive-bots/call/engines' + suffix });
  const { examples } = await (await get('?list=samples')).json();
  assert.ok(examples.length >= 7);
  const audios = new Set();
  for (const { id, engineId, voice } of examples) {
    assert.ok(getTtsEngineMeta(engineId).voices.includes(voice));
    const r = await get('?sample=' + id);
    assert.equal(r.status, 200);
    const v = await r.json();
    assert.equal(v.format, 'mp3');
    assert.equal(v.voice, voice);
    assert.equal(v.engineId, engineId);
    const bytes = Buffer.from(v.audioBase64, 'base64');
    assert.ok(bytes.length > 10_000 && bytes.length < 50_000);
    assert.ok(bytes.toString('ascii', 0, 3) === 'ID3' || bytes[0] === 255);
    audios.add(v.audioBase64);
  }
  assert.equal(audios.size, examples.length);
  for (const id of ['absent', '', '../example', '%2Ftmp%2Fexample', 'constructor', '__proto__']) {
    const r = await get('?sample=' + id);
    assert.ok(r.status >= 400 && r.status < 500);
    assert.ok(!(await r.text()).includes('audioBase64'));
  }
  assert.equal(inventories, 0);
  assert.equal((await get('')).status, 200);
  assert.equal(inventories, 1);
});

const gemini = fetchImpl => new GeminiTtsProvider({ env: { GEMINI_API_KEY: 'test-fixture' }, fetchImpl });

test('Kore RU uses a single-speaker cue and respects owner style, other voices and other languages', async () => {
  const requests = [];
  const g = gemini(async (url, opts) => {
    requests.push(JSON.parse(opts.body));
    return new Response('data: {"delta":{"type":"audio","data":"AAE="}}\n\n', { status: 200 });
  });
  const text = 'На дорогу уйдёт примерно сорок пять минут.';
  for (const item of [{}, { text: 'Ready.' }, { voice: 'Puck' }, { style: 'As directed' }, { style: '' }]) {
    const result = await Array.fromAsync(g.synthesizeStream({ text, voice: 'Kore', ...item }));
    assert.equal(result.length, 1);
  }
  const styles = requests.map(r => r.input[0].content[0].annotations?.[0]?.style);
  assert.match(styles[0], /One adult female speaker throughout. Native Russian/);
  assert.equal(requests[0].input[0].content[0].text, text);
  assert.equal(requests[0].generation_config.speech_config[0].voice, 'Kore');
  assert.equal(requests[2].generation_config.speech_config[0].voice, 'Puck');
  assert.doesNotMatch(styles[1], /female|Russian/);
  assert.equal(styles[2], styles[1]);
  assert.equal(styles[3], 'As directed');
  assert.equal(styles[4], undefined);
});

test('Gemini never reflects raw prompts or upstream error bodies in failures', async () => {
  const marker = 'private-test-utterance';
  const event = data => new Response('data: ' + JSON.stringify(data) + '\n\n');
  for (const [result, status] of [
    [() => new Response(marker, { status: 429 }), 429],
    [() => event({ error: { code: 503, message: marker } }), 503],
    [() => event({ error: { code: marker, message: marker } }), null],
    [() => { throw new Error(marker); }, null],
  ]) {
    const provider = gemini(result);
    await assert.rejects(() => Array.fromAsync(provider.synthesizeStream({ text: marker, allowModelFallback: false })), e => {
      assert.equal(e.code, 'TTS_GEMINI_ERROR');
      assert.equal(e.status, status);
      assert.ok(!String(e).includes(marker) && !JSON.stringify(e).includes(marker));
      return true;
    });
  }
});

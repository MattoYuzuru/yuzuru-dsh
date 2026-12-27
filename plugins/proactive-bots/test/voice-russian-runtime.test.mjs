import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getTtsEngineMeta } from '../core/voice-call/tts/tts-catalog.js';
import { TtsRouter } from '../core/voice-call/tts/tts-router.js';
import { RamGuard, LOCAL_TTS_RAM_MB } from '../core/voice-call/ram-guard.js';
import { TtsRuntimeManager } from '../core/voice-call/tts/tts-runtime-manager.js';

const cpu = 'local-silero-v5';
const qwen = 'local-qwen3-tts-0.6b';
test('concurrent memory estimates share one Ollama read, count CPU allocations once and use updated speaker budgets', async () => {
  let requests = 0;
  const guard = new RamGuard({
    osImpl:{ totalmem:() => 16 * 1024 ** 3, freemem:() => 6 * 1024 ** 3 },
    fetchImpl:async (url, opts) => {
      requests++;
      assert.equal(opts.redirect,'error');
      return Response.json({ models:requests === 1 ? [
        { size:2048 * 1024 ** 2, size_vram:0 },
        { size:1536 * 1024 ** 2, size_vram:512 * 1024 ** 2 },
      ] : [] });
    },
  });
  const result = await Promise.all([cpu,qwen,'local-voxcpm2'].map(ttsEngineId => guard.check({ttsEngineId})));
  assert.equal(requests, 1);
  assert.deepEqual(result.map(r => r.allowed), [true,false,false]);
  assert.equal(result[1].breakdown.ollamaMb,3584);
  assert.equal(result[1].breakdown.ttsMb,3328);
  assert.equal((await guard.check({ttsEngineId:qwen})).allowed,true);
  assert.equal(requests, 2);
  for (const [id,size] of Object.entries(LOCAL_TTS_RAM_MB)) {
    if (getTtsEngineMeta(id)) assert.equal(getTtsEngineMeta(id).ramMb,size,id);
  }
  assert.equal(guard.estimateTtsRamMb('local-voxcpm2'),6400);
});

test('only an explicitly installed CPU voice pack is preferred by auto for a Russian call', async () => {
  let installed = true, allowed = true;
  const router = new TtsRouter({
    localProvider:{ runtimeManager:{ health:async id => ({ ready:id === cpu, offlineRussianPack:installed }) },
      isAvailable:async id => id === qwen || id === cpu },
    ramGuard:{ check:async ({ttsEngineId}) => ({ allowed:allowed || ttsEngineId !== cpu }) },
  });
  const choose = language => router.resolveBestAvailableEngine('auto',{language});
  assert.equal(await choose('ru'),cpu);
  assert.equal(await choose('en'),qwen);
  assert.equal(await choose(undefined),qwen);
  assert.equal(await router.resolveBestAvailableEngine(qwen,{language:'ru'}),qwen);
  installed = false;
  assert.equal(await choose('ru'),qwen);
  installed = true;
  allowed = false;
  assert.equal(await choose('ru'),qwen);
});

test('a separate CPU Python does not override the MLX route and text is normalized only on Silero', async () => {
  const spoken = [];
  const runtime = new TtsRuntimeManager({
    fs:{ stat: async path => ({isFile:()=>true,mode:0o700,size:path.endsWith('v5_6_ru.pt') ? 147664410 : 8}) },
    pythonPath:'/mlx/python3',
    fetchImpl:async (url,options) => { spoken.push(JSON.parse(options.body)); return new Response(new Uint8Array(3000)); },
  });
  assert.match((await runtime.health(cpu)).pythonPath,/silero-ru-v5\.6\/venv\/bin\/python3$/);
  assert.equal((await runtime.health(qwen)).pythonPath,'/mlx/python3');
  runtime.prepare = async () => {};
  const text = 'На счету 84 рубля.';
  for (const engineId of [cpu,qwen]) for await (const frame of runtime.synthesizeStream({text,engineId})) {
    assert.equal(frame.engineId, engineId);
  }
  assert.deepEqual(spoken.map(r => r.text),['На счету восемьдесят четыре рубля.',text]);
  runtime.fetchImpl = async () => new Response('private prompt from local handler',{status:500});
  await assert.rejects(async () => { await runtime.synthesizeStream({text,engineId:cpu}).next(); },
    { message:'Local TTS synthesize HTTP 500' });
});

test('MLX allocator is bounded and offline Russian synthesis rejects a changed package and splits after number expansion', () => {
  execFileSync('python3',['-IBS','-c', [
    'import io, runpy, sys, types',
    'm=runpy.run_path(sys.argv[1])',
    'a=[]',
    'm["_bound_mlx_cache"](types.SimpleNamespace(set_cache_limit=a.append))',
    'm["_bound_mlx_cache"](types.SimpleNamespace(metal=types.SimpleNamespace(set_cache_limit=a.append)))',
    'assert a == [320 * 1024**2]*2',
    'try: m["_checked_silero"](io.BytesIO(b"wrong public artifact"))',
    'except RuntimeError: pass',
    'else: raise AssertionError("incorrect package accepted")',
    't=("Сумма — три тысячи шестьдесят два рубля. " * 85 + "Проверка завершена.")',
    'parts=list(m["_silero_parts"](t))',
    'assert len(parts)>4 and all(len(p)<=700 for p in parts) and " ".join(parts)==t',
    'try: list(m["_silero_parts"]("x"*701))',
    'except ValueError: pass',
    'else: raise AssertionError("silently clipped input")',
  ].join('\n'),fileURLToPath(new URL('../core/voice-call/tts/sidecars/mlx_tts_server.py',import.meta.url))],
  { timeout:8000 });
});

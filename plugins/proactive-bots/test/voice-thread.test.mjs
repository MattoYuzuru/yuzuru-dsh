import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
test('different HTTP threads use one MLX worker for loading, synthesis and unload',()=>{
 const path=fileURLToPath(new URL('../core/voice-call/tts/sidecars/mlx_tts_server.py',import.meta.url));
 const result=execFileSync('python3',['-B','-c',`
import importlib.util,sys,threading,concurrent.futures as cf
spec=importlib.util.spec_from_file_location('sidecar',sys.argv[1])
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
barrier=threading.Barrier(3)
seen=set()
callers=set()
class Request(mod.Handler):
 def __init__(self): pass
 def _check_auth(self): return True
 def _read_json(self):
  callers.add(threading.get_ident())
  barrier.wait(timeout=5)
  return {}
 def _post_on_model_thread(self,req): seen.add(threading.get_ident())
with cf.ThreadPoolExecutor(3) as pool:
 list(pool.map(lambda i:Request().do_POST(), range(3)))
mod.MODEL_WORKER.shutdown(wait=True)
assert len(callers)==3 and len(seen)==1 and seen.isdisjoint(callers)
print('ok')
`,path],{encoding:'utf8',timeout:12000});
 assert.equal(result.trim(),'ok');
});

test('VoxCPM2 uses only packaged synthetic reference clips, even for an unknown voice',()=>{
 const path=fileURLToPath(new URL('../core/voice-call/tts/sidecars/mlx_tts_server.py',import.meta.url));
 execFileSync('python3',['-B','-c',`
import importlib.util,sys,pathlib,wave
spec=importlib.util.spec_from_file_location('sidecar',sys.argv[1])
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
refs=[]
class FakeModel:
 def generate(self, *, text, ref_audio):
  refs.append(pathlib.Path(ref_audio))
  return []
mod.STATE.update(model=FakeModel(),backend='mlx-audio',model_id='local-voxcpm2')
for voice in ['studio_female','studio_male','../../outside']:
 list(mod.iter_synthesize_pcm16({'text':'test','voice':voice}))
folder=pathlib.Path(sys.argv[1]).parent
assert refs == [folder/'studio_female.wav',folder/'studio_male.wav',folder/'studio_female.wav']
for ref in set(refs):
 with wave.open(str(ref)) as w:
  assert (w.getnchannels(),w.getsampwidth(),w.getframerate()) == (1,2,24000)
  assert w.getnframes() > 24000
assert refs[0].read_bytes() != refs[1].read_bytes()
`,path],{encoding:'utf8',timeout:12000});
});

test('Qwen drops only leading quiet PCM and preserves consonants, pauses, silence boundaries and soft clips', () => {
  const path = fileURLToPath(new URL('../core/voice-call/tts/sidecars/mlx_tts_server.py', import.meta.url));
  execFileSync('python3', ['-I', '-B', '-S', '-c', `
import struct, runpy, sys
mod = runpy.run_path(sys.argv[1])
trim = mod['_without_qwen_lead']
def run(parts): return b''.join(trim(parts))
def sound(ms, level=0): return struct.pack('<h',level) * 24 * ms
prefix = sound(25,-14) + sound(55,20)
word = sound(20,1200) + sound(400) + sound(150,-840) + sound(60,8)
assert run([word]) == word
assert run([sound(35),word]) == sound(35)+word
assert run([sound(200),prefix,word]) == prefix + word
unaligned = run([sound(300),sound(430),prefix[:640],prefix[640:]+word])
assert unaligned.endswith(prefix + word) and len(unaligned) < len(sound(5)+prefix+word)
soft = struct.pack('<hh',-56,56)*2400
assert run([sound(420),sound(75),soft,word]).endswith(soft+word)
assert run([sound(460,-135),word]) == sound(80,-135) + word
assert run([sound(1400),word]) == sound(80) + word
assert run([sound(800),sound(90)]) == b''
assert run([sound(600,2),sound(600,2),word]) == sound(1200,2)+word
assert run([sound(120,-12)]) == sound(120,-12)
assert list(trim([b'',word,b'',sound(600),word])) == [word,b'',sound(600),word]

# The streaming endpoint bypasses trimming for unrelated providers.
class FakeModel:
 def generate(self, *, text, **kw):
  yield [0.0]*12000
  yield [-0.5]*240
mod['STATE'].update(model=FakeModel(),backend='mlx-audio')
for engine,expected in [('local-qwen3-tts-0.6b',1920+240),('cosy',12000+240)]:
 mod['STATE'].update(model_id=engine)
 data=b''.join(mod['iter_synthesize_pcm16']({'text':'Тест'}))
 assert len(data) == expected*2,(engine,len(data))
`,path], { encoding:'utf8',timeout:12000 });
});

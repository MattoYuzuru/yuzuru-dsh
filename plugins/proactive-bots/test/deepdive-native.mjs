// Explicit macOS integration check. Run manually on the intended Mac. The
// native exercise is separate from the cross-platform npm test entry point.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createFeature } from '../core/features/dive.js';
import { build, executable } from '../native/deepdive/build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'deepdive-test-'));
const run = (binary, args) => promisify(execFile)(binary, args, { timeout: 180000, cwd:root, env:{
  HOME:dir, PATH:'/usr/bin:/bin', TMPDIR:dir,
} });
try {
  assert.equal(process.platform, 'darwin');
  const app = join(dir, 'DeepDive.app');
  await build(app);
  const checks = JSON.parse((await run(join(app, executable), ['--self-test'])).stdout);
  assert.deepEqual(checks, { kind:'test', privacy:true, artwork:true, ocr:true, island:true });
  const test = join(dir, 'video-fixture');
  await run('/usr/bin/xcrun', [
    'swiftc', '-parse-as-library', '-O', '-swift-version', '5', '-target', (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx15.2',
    'native/deepdive/Capture.swift', 'native/deepdive/Recognition.swift', 'native/deepdive/VoiceWindow.swift', 'test/deepdive-native.swift', '-o', test,
  ]);
  const { frames, privateScreenBlocked, forbiddenCases, samplingMs, recoveredMs, cancelledMs } = JSON.parse((await run(test, [])).stdout);
  assert.equal(privateScreenBlocked,true);
  assert.equal(forbiddenCases,17);
  assert.equal(frames.length,8);
  assert.equal(frames.some(f => f.hasPhoto),false);
  let onMessage;
  const feature = createFeature({ dataDir:':memory:' }, {
    launchNative:async options => { onMessage = options.onMessage; return {send(){}, close(){}}; },
  });
  const botId = 'bot_fixture', post = body => feature.handle({ method:'POST', body:{ botId, ...body } });
  const { session:{id} } = await post({ action:'video', mode:'local', language:'ru' });
  onMessage({kind:'state', phase:'picking', source:'video'});
  onMessage({kind:'state', phase:'recording', source:'video'});
  for (const {atMs,labels} of frames) onMessage({ kind:'frame', atMs, app:'Video', labels });
  onMessage({kind:'state', phase:'review', source:'video'});
  const saved = await post({action:'save', id, selected:frames.map((_,i) => i)});
  assert.equal(saved.drafts,1);
  const { skills } = await feature.handle({ method:'GET', query:new URLSearchParams({skills:'1',botId}) });
  const skill = skills[0];
  const steps = skill.version.steps.map(s => s.text);
  const known = [/Найти/, /фильтр/, /Сверить/, /экспорт/];
  const inferred = known.filter((pattern,i) => pattern.test(steps[i])).length;
  console.log(JSON.stringify({ checks, privateScreenBlocked, forbiddenCases, samplingMs, recoveredMs, cancelledMs,
    frameDelaysMs:frames.map(f => f.durationMs), labels:frames.map(f => f.labels),
    steps, observations:skill.observations, identifiedActions:inferred }, null, 2));
  assert.equal(inferred,4);
  assert.equal(skill.observations,2);
  assert.equal(skill.approved,false);
  await feature.dispose();
} finally { await rm(dir, { recursive:true, force:true }); }

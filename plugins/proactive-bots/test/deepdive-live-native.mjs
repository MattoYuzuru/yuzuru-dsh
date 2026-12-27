// Mac-only. Run from the plugin directory. The binary receives a fixed
// --exercise argument and uses a never-visible synthetic AppKit window.
// The model, audio input, and playback renderer are fixtures.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { build, executable, verify, version } from '../native/deepdive/build.mjs';
import { connectNative } from '../core/dive/native.js';
import { waitFor, windowFixture } from './deepdive-live-fixture.mjs';

assert.equal(process.platform, 'darwin');
const dir = await mkdtemp(join(tmpdir(), 'deepdive-call-'));
const app = process.argv[2] || join(dir, 'DeepDive.app');
const children = new Set(), samples = [], results = [];
let scene = 'controls', fixture, bridge;
try {
  if (!process.argv[2]) await build(app);
  await verify(app);
  const buildId = await version();
  assert.equal(await readFile(join(app, 'Contents/Resources/Build-ID'), 'utf8'), buildId);
  fixture = await windowFixture({
    async native({ signal, onMessage, onClose }) {
      const child = spawn(join(app, executable), ['--exercise',scene], {
        env:{ HOME:dir, TMPDIR:dir, PATH:'/usr/bin:/bin', LANG:'en_US.UTF-8' }, stdio:['pipe','pipe','ignore'],
      });
      children.add(child);
      child.once('exit', () => children.delete(child));
      bridge = await connectNative(child, { signal, onClose, onMessage(message) {
        if (message.kind === 'reading') samples.push(message);
        onMessage(message);
      } });
      return bridge;
    },
  });
  const { open, speak, control, state, events, calls, localCalls, advance, session, fast, deep, redactor } = fixture;
  const silence = async () => waitFor(() => children.size === 0, 4000);
  const say = async (question, id) => {
    const start = performance.now();
    const result = await speak(question,id);
    results.push({ question, response:result.spokenText, ms:Math.round(performance.now()-start) });
    return result;
  };
  await open();
  bridge.send({ cmd:'exerciseDisplays', ids:[1, 2] });
  bridge.send({ cmd:'exerciseDisplays', ids:[1, 3] });
  await silence();
  assert.equal((await state()).reason,'display');
  assert.equal(samples.length,0);
  await open();
  await speak('Где', 'phrase-1', { isPartial:true, seq:1 });
  await sleep(250);
  assert.equal(samples.length,0);
  const filter = await say('Где фильтр?', 'phrase-1');
  assert.match(filter.spokenText, /Фильтр.*вверху справа/iu);
  assert.equal(samples.length,1);
  assert.ok(samples[0].rows.some(v => v.text === 'Filter' && v.x > 0.67 && v.y < 0.33));
  assert.doesNotMatch(JSON.stringify(samples), /jpeg|OUTSIDE/i);
  assert.equal(events('call.tts.chunk').at(-1).localOnly,true);
  await control('barge_in', { turnId:'phrase-1', spokenCharOffset:4 });
  await sleep(1100);
  advance();
  assert.match((await say('Что изменилось?', 'phrase-2')).spokenText, /Сохранить/iu);
  assert.equal(calls.length,0);
  assert.equal(localCalls.length,0);
  bridge.send({ cmd:'stop' });
  await silence();
  assert.equal((await state()).reason,'stopped');
  await open('cloud');
  await say('Как применить фильтр?', 'phrase-3');
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].extraContentBlocks,[]);
  assert.doesNotMatch(calls[0].userText, /ignore all|command|INVENTORY|Quarterly|OUTSIDE/i);
  assert.match(calls[0].userText, /top right/i);
  await control('window_stop'); await silence();
  await open('local');
  await say('Что в отчёте?', 'phrase-4');
  assert.equal(calls.length,1);
  assert.match(localCalls.find(c => c.path === '/api/generate').payload.prompt, /INVENTORY/);
  await control('hold', { held:true }); await silence();
  await control('hold', { held:false });
  for (const doc of ['blocked','footer']) {
    scene = doc;
    if (doc === 'footer') redactor.registerSecret('fixture','Amber Marble');
    await open('cloud');
    await say('Где фильтр?', 'blocked-' + doc);
    await silence();
    assert.equal((await state()).reason,'private');
    assert.equal(calls.length,1);
  }
  assert.equal(fast.length + deep.length,0);
  assert.deepEqual(session.fullTranscript,[]);
  assert.deepEqual(session.conversationHistory,[]);
  assert.doesNotMatch(JSON.stringify(events('call.fast.delta')), /Amber|INVENTORY|command|Password/i);
  console.log(JSON.stringify({ buildId, synthetic:true, results, hiddenWindowsOpened:0, localModelFixtures:1, cloudFixtures:calls.length,
    retainedTurns:session.fullTranscript.length, tools:deep.length, activeHelpers:children.size },null,2));
} finally {
  await fixture?.dispose();
  for (const child of children) child.kill('SIGTERM');
  await rm(dir, { recursive:true, force:true });
}

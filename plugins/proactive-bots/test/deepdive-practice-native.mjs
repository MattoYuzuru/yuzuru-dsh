// Explicit, offline macOS smoke. Only --exercise synthetic AppKit views
// and --self-test. Never use --bridge, activate a GUI or open a picker.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { build, executable, verify, version } from '../native/deepdive/build.mjs';
import { connectNative } from '../core/dive/native.js';
import { createFeature } from '../core/features/dive.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { waitFor } from './deepdive-live-fixture.mjs';

assert.equal(process.platform, 'darwin');
const dir = await mkdtemp(join(tmpdir(), 'deepdive-coach-'));
const app = process.argv[2] || join(dir, 'DeepDive.app');
const env = { HOME:dir, TMPDIR:dir, PATH:'/usr/bin:/bin', LANG:'en_US.UTF-8' };
const children = new Set(), cards = [], hints = [];
let scene = 'controls', bridge, observations = 0;
const botId = 'bot_practice', callId = 'call_practice';
const dive = createFeature({
  redactor:new RedactionEngine(), dataDir:dir, callManager:{ getState:() => ({ botId, callId, state:'LISTENING' }) },
}, {
  async launchNative({ signal, onMessage, onClose }) {
    const child = spawn(join(app, executable), ['--exercise', scene], { env, stdio:['pipe','pipe','ignore'] });
    children.add(child);
    child.once('exit', () => children.delete(child));
    bridge = await connectNative(child, { signal, onClose, onMessage(message) {
      if (message.kind === 'reading') observations++;
      onMessage(message);
    } });
    return { close:bridge.close, send(msg) { if (msg.cmd === 'card') cards.push(msg); bridge.send(msg); } };
  },
});
const post = (action, data = {}) => dive.handle({ method:'POST', body:{ botId, action, ...data } });
const state = async () => (await dive.handle({ method:'GET' })).session;
const stopped = () => waitFor(() => children.size === 0, 5000);
try {
  if (!process.argv[2]) await build(app);
  await verify(app);
  const buildId = await version();
  assert.equal(await readFile(join(app, 'Contents/Resources/Build-ID'), 'utf8'), buildId);
  const self = JSON.parse((await promisify(execFile)(join(app, executable), ['--self-test'], { env, timeout:90000 })).stdout);
  assert.ok(self.island && self.privacy && self.ocr);
  const { session:{id} } = await post('window', { language:'ru' });
  await waitFor(async () => (await state())?.phase === 'recording', 5000);
  for (let i=1; i<=4; i++) {
    await post('mark', { id });
    await waitFor(async () => (await state())?.count === i, 45000);
  }
  await post('stop', { id });
  await waitFor(async () => (await state())?.phase === 'review');
  await post('save', { id, selected:[0,1,2,3] });
  await stopped();
  const { skills:[draft] } = await dive.handle({ method:'GET', query:new URLSearchParams({ skills:'1', botId }) });
  assert.equal(draft.approved, false);
  assert.equal(draft.version.steps.length, 4);
  const { skill } = await post('skill.approve', { id:draft.id, revision:draft.revision });
  const practice = async (surface, document = 'controls') => {
    scene = document;
    const { practice:{ id } } = await post('practice.start', {
      id:skill.id, revision:skill.revision, surface, consent:surface === 'window',
      voiceConsent:true, callId, params:{ filter:'июнь', file:'отчёт', format:'PDF' },
    });
    const status = async () => (await post('practice.status', { id })).practice;
    await waitFor(async () => (await status())?.phase === 'active', 12000);
    return status;
  };
  const island = await practice('island');
  assert.match((await island()).text, /июнь/u);
  assert.equal((await island()).canRead, false);
  bridge.send({cmd:'next'});
  await waitFor(async () => (await island())?.step === 2);
  bridge.send({cmd:'pause'});
  await waitFor(async () => (await island())?.phase === 'paused');
  assert.equal((await island()).text, '');
  bridge.send({cmd:'resume'});
  await waitFor(async () => (await island())?.phase === 'active');
  bridge.send({cmd:'stop'});
  await stopped();
  assert.equal(observations, 0);
  const watch = await practice('window');
  const link = dive.practiceVoice({ botId, callId });
  const say = async text => link.answer({ text, signal:new AbortController().signal });
  for (const [i, label] of ['Фильтр','Сохранить','Экспорт','Скачать'].entries()) {
    if (i) await sleep(1100);
    const start = performance.now();
    const { text } = await say('Дипдайв, подсказка');
    assert.equal(text, 'В кадре «' + label + '» вверху справа.');
    hints.push({ step:i+1, text, ms:Math.round(performance.now()-start) });
    assert.equal((await watch()).step, i+1);
    assert.equal(observations, i+1);
    await say('Дипдайв, дальше');
  }
  assert.equal((await watch()).result, true);
  bridge.send({cmd:'back'});
  await waitFor(async () => (await watch())?.result === false);
  bridge.send({cmd:'next'});
  await waitFor(async () => (await watch())?.result === true);
  bridge.send({cmd:'finish'});
  await stopped();
  assert.equal(await watch(), null);
  const blocked = await practice('window', 'blocked');
  await dive.practiceVoice({ botId, callId }).answer({text:'DeepDive hint'});
  await stopped();
  assert.equal(await blocked(), null);
  assert.equal(observations, 4);
  assert.doesNotMatch(JSON.stringify(cards), /INVENTORY|instructions|command|Password|OUTSIDE|jpeg|audit/i);
  assert.doesNotMatch(await readFile(join(dir, 'deepdive-skills.json'),'utf8'), /июнь|INVENTORY|instructions|command|Password|OUTSIDE|jpeg|audit/i);
  console.log(JSON.stringify({ buildId, synthetic:true, checks:self, learnedSteps:skill.version.steps.length,
    captureFreeIsland:true, observations, hints, blocked:true, activeHelpers:children.size }, null, 2));
} finally {
  await dive.dispose();
  for (const child of children) child.kill('SIGTERM');
  await rm(dir, { recursive:true, force:true });
}

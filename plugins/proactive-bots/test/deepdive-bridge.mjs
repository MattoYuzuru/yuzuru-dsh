// Explicit Mac-only integration check. Exercise the signed app's production
// pipe and state machine. Pixels come from one never-shown AppKit document.
// No system picker, desktop, mic, credentials, ML provider or network access.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createFeature } from '../core/features/dive.js';
import { connectNative } from '../core/dive/native.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { build, executable, verify, version } from '../native/deepdive/build.mjs';

assert.equal(process.platform, 'darwin');
const dir = await mkdtemp(join(tmpdir(), 'deepdive-bridge-'));
const env = { HOME:dir, TMPDIR:dir, PATH:'/usr/bin:/bin', LANG:'en_US.UTF-8' };
const existing = process.argv.slice(2).find(arg => !arg.startsWith('--'));
const app = existing || join(dir, 'DeepDive.app');
const botId = 'bot_deepdive_qa';
const children = new Set(), calls = [], timings = [], frames = [];
let scene = 'workflow', peakKiB = 0, transport = 0, bridge, measuring = false;
const redactor = new RedactionEngine();
const services = {
  dataDir: dir, redactor,
  repository: { getBot:async id => ({ id, status:'active', modelRouting:{ billingPolicy:'subscription_first' } }) },
  botRunner:{ async _streamDirectLlm(options) {
    calls.push(options);
    return { text:'["Review the output"]' };
  } },
  modelRouter:{ resolveRoute:() => ({ selected:{ provider:'offline-fixture', model:'review', billingTier:'flat_subscription' } }) },
};
const feature = createFeature(services, {
  async launchNative({ signal, onMessage, onClose }) {
    const child = spawn(join(app, executable), ['--exercise', scene], { env, stdio:['pipe','pipe','ignore'] });
    children.add(child);
    child.once('exit', () => children.delete(child));
    bridge = await connectNative(child, { signal, onClose, onMessage(message) {
      if (message.kind === 'frame') {
        transport += Buffer.byteLength(JSON.stringify(message));
        // The stress harness must not keep an extra copy of every JPEG.
        // Session retention is verified separately through the review API.
        frames.push(measuring ? {
          memoryKiB:message.memoryKiB, retainedPriorImages:message.retainedPriorImages,
          hasPicture:'jpeg' in message || 'audit' in message,
          decoy:/outside/i.test(message.audit || ''),
        } : message);
      }
      onMessage(message);
    } });
    return bridge;
  },
});
const post = (action, opts = {}) => feature.handle({ method:'POST', body:{ botId, action, ...opts } });
const status = async () => (await feature.handle({ method:'GET' })).session;
async function until(description, predicate, limit = 60000) {
  const started = performance.now();
  do {
    if (await predicate()) return Math.round(performance.now() - started);
    await sleep(10);
  } while (performance.now() - started < limit);
  throw new Error(description + ' timed out');
}
const phase = target => until(target, async () => (await status())?.phase === target);
async function start(mode, document = 'workflow', options = {}, action = 'window') {
  scene = document;
  frames.length = 0;
  const { session:{id} } = await post(action, { language:'ru', mode, ...options });
  await phase(action === 'snapshot' ? 'review' : 'recording');
  return id;
}
// Inspect only this test's child. The process may exit after the final
// delivery, so absence is a missing sample, never zero resident memory.
const sampleMemory = () => {
  let sampled = null;
  for (const child of children) {
    if (!child.killed && child.exitCode === null) {
      let rss;
      try {
        rss = Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(child.pid)], { env, encoding:'utf8' }));
      } catch (error) {
        if (error.status === 1) continue;
        throw error;
      }
      if (!Number.isSafeInteger(rss) || rss <= 0) continue;
      sampled = Math.max(sampled ?? 0, rss);
      peakKiB = Math.max(peakKiB, rss);
    }
  }
  return sampled;
};
async function mark(id, count) {
  const start = performance.now();
  await post('mark', { id });
  await until('mark ' + count, async () => (await status())?.count === count);
  timings.push(Math.round(performance.now() - start));
  return sampleMemory();
}
async function review(id) {
  await post('stop', { id });
  await phase('review');
  return post('review', { id });
}
const library = async () => (await feature.handle({ method:'GET', query:new URLSearchParams({ botId, skills:'1' }) })).skills;
const operate = (skill, action, extra = {}) => post('skill.' + action, { id:skill.id, revision:skill.revision, ...extra });
const absence = async () => until('helper termination', () => children.size === 0, 4000);

try {
  if (!existing) await build(app);
  await verify(app);
  const buildId = await version();
  assert.equal(await readFile(join(app, 'Contents/Resources/Build-ID'), 'utf8'), buildId);
  const now = performance.now();
  const id = await start('local');
  const startupMs = Math.round(performance.now() - now);
  bridge.send({ cmd:'exerciseDisplays', ids:[1, 2] });
  bridge.send({ cmd:'exerciseDisplays', ids:[2, 1] });
  await mark(id, 1);
  bridge.send({ cmd:'exerciseDisplays', ids:[1] });
  await phase('paused');
  assert.equal((await status()).reason,'display');
  bridge.send({ cmd:'exerciseDisplays', ids:[1, 3] });
  await post('resume', { id });
  await phase('recording');
  assert.equal((await status()).reason,'');
  // Mark then pause in the same event-loop turn. No cancelled Vision result
  // can slip through once pause is acknowledged, even after a manual mark.
  await post('mark', { id });
  await post('pause', { id });
  await phase('paused');
  await post('mark', { id });
  await sleep(500);
  assert.equal((await status()).count, 1);
  await post('discard', { id });
  await absence();
  const local = await start('local');
  for (let n = 1; n <= 8; n++) await mark(local, n);
  const localReview = await review(local);
  assert.equal(localReview.route, null);
  assert.equal(localReview.events.length, 8);
  assert.equal(localReview.events.every(item => item.kind === 'mark' && item.app === 'Reports'), true);
  assert.doesNotMatch(JSON.stringify(frames), /jpeg|audit|outside/i);
  assert.equal(calls.length, 0);
  const learned = await post('save', { id:local, selected:localReview.events.map((_, i) => i) });
  await absence();
  assert.equal(learned.drafts, 1);
  const [draft] = await library();
  const steps = draft.version.steps.map(step => step.text);
  const inferred = [/Найти/, /фильтр/, /Сверить/, /экспорт/].filter((pattern, i) => pattern.test(steps[i])).length;
  assert.equal(inferred, 4);
  assert.equal(draft.observations, 2);
  assert.equal(draft.approved, false);
  assert.deepEqual(draft.version.params, ['query','filter','item','format']);
  const query = 'Reports';
  const recall = localOnly => feature.recall({ botId, query, localOnly });
  assert.equal(await recall(true), '');
  const empty = await operate(draft, 'trial');
  assert.deepEqual(empty.trial.missing, draft.version.params);
  const values = { query:'Quarterly sample', filter:'May sample', item:'Totals sample', format:'CSV sample' };
  const { trial } = await operate(draft, 'trial', { params:values });
  assert.equal(trial.dryRun, true);
  assert.deepEqual(trial.missing, []);
  assert.ok(Object.values(values).every((v, i) => trial.steps[i].text.includes(v)));
  const { skill:approved } = await operate(draft, 'approve');
  assert.match(await recall(true), /Reports/);
  assert.equal(await recall(false), '');
  const fresh = createFeature(services);
  assert.equal(await fresh.recall({ botId, query, localOnly:true }), await recall(true));
  await fresh.dispose();
  const { skill:edited } = await operate(approved, 'edit', { template:{ ...draft.version, title:'Reports checklist' } });
  assert.equal(edited.approved, false);
  assert.equal(await recall(true), '');
  const { skill:shared } = await operate(edited, 'approve', { cloud:true });
  assert.match(await recall(false), /Reports checklist/);
  const { skill:revoked } = await operate(shared, 'revoke');
  assert.equal(await recall(false), '');
  const libraryFile = join(dir, 'deepdive-skills.json');
  assert.equal((await stat(libraryFile)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(libraryFile, 'utf8'), /sample|jpeg|audit|Inventory|Quarterly|Regional|OUTSIDE/i);
  await operate(revoked, 'delete');
  await assert.rejects(stat(libraryFile), { code:'ENOENT' });

  const share = await start('local', 'workflow', {}, 'snapshot');
  const context = await post('review', { id:share });
  assert.doesNotMatch(JSON.stringify(context), /jpeg|audit|OUTSIDE/);
  const prompt = context.events[0].labels.join('\n');
  const { shareId } = await post('share', { id:share, destination:'chat', localOnly:true, prompt });
  const consume = () => feature.authorizeShare({ botId, body:{ shareId, prompt } });
  assert.deepEqual(consume(), { localOnly:true });
  assert.throws(consume);
  await absence();

  const hybrid = await start('hybrid', 'workflow', { continuous:true, consent:true });
  await until('continuous frame', async () => (await status()).count === 1);
  await post('pause', { id:hybrid });
  await phase('paused');
  await sleep(2200);
  assert.equal((await status()).count, 1);
  await post('resume', { id:hybrid });
  await until('continued automatic observations', async () => (await status()).count === 2);
  const text = await review(hybrid);
  assert.equal(text.events[1].labels.length, 1);
  assert.match(text.events[1].labels[0], /filter/i);
  assert.doesNotMatch(JSON.stringify(frames), /jpeg|audit|outside/i);
  assert.equal(calls.length, 0);
  await post('analyze', { id:hybrid, selected:[1], route:text.route, consent:true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].extraContentBlocks, []);
  assert.doesNotMatch(calls[0].userText, /Find report|Inventory/i);
  await post('discard', { id:hybrid });
  await absence();

  const cloud = await start('cloud');
  for (let n = 1; n <= 8; n++) await mark(cloud, n);
  const pictures = await review(cloud);
  const previews = pictures.events.filter(row => row.jpeg);
  assert.equal(previews.length, 6);
  assert.equal(frames.length, 8);
  assert.equal(frames.every(row => row.audit?.includes('Inventory') && !row.audit.includes('OUTSIDE')), true);
  assert.doesNotMatch(JSON.stringify(pictures), /"audit":/);
  const photoBytes = previews.reduce((n, item) => n + Buffer.byteLength(item.jpeg, 'base64'), 0);
  const selection = { id:cloud, selected:[0,7], route:pictures.route };
  await assert.rejects(post('analyze', selection), /denied/);
  assert.equal(calls.length, 1);
  await post('analyze', { ...selection, consent:true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].extraContentBlocks.map(pic => pic.data), selection.selected.map(i => pictures.events[i].jpeg));
  assert.doesNotMatch(calls[1].userText, /audit|Filter|Фильтр|OUTSIDE/);
  bridge.send({ cmd:'discard' });
  await until('native discard', async () => (await status()) === null);
  await absence();

  for (const [doc, exclusions] of [['blocked',[]], ['workflow',['Regional totals']], ['footer',[]]]) {
    if (doc === 'footer') redactor.registerSecret('fixture','Amber Marble');
    const blocked = await start('cloud', doc, { exclusions });
    await post('mark', { id:blocked });
    await phase('blocked');
    if (doc === 'footer') {
      assert.equal(frames[0].labels.length, 14);
      assert.equal(frames[0].labels.includes('Amber Marble'), false);
      assert.equal(frames[0].audit.includes('Amber Marble'), true);
    } else assert.equal(frames.length, 0);
    assert.equal((await status()).count, 0);
    assert.equal((await status()).pictureCount, 0);
    assert.equal(calls.length, 2);
    await post('discard', { id:blocked });
    await absence();
  }
  assert.deepEqual(await library(), []);
  let stress;
  if (process.argv.includes('--stress')) {
    const mode = process.argv.includes('--local-stress') ? 'local' : 'cloud';
    measuring = true;
    const run = await start(mode);
    const paced = process.argv.includes('--stress-paced');
    const before = performance.now(), offset = timings.length;
    const rssKiB = [], idleKiB = [];
    let waitMs = 0;
    for (let n = 1; n <= 120; n++) {
      rssKiB.push(await mark(run, n));
      if (n === 100 && process.argv.includes('--stress-idle')) {
        const idleAt = performance.now();
        for (let i = 0; i < 5; i++) { await sleep(1000); idleKiB.push(sampleMemory()); }
        waitMs += performance.now() - idleAt;
      }
      if (paced && n < 120) {
        const idleAt = performance.now();
        await sleep(1000);
        waitMs += performance.now() - idleAt;
      }
    }
    await phase('review');
    const full = await post('review', { id:run });
    assert.equal(full.session.reason, 'limit');
    assert.equal(full.events.length, 120);
    assert.equal(full.events.filter(row => row.jpeg).length, mode === 'cloud' ? 6 : 0);
    // Compare every OCR result with the eight-step reference, not just
    // overall counts. Recycled pixels must never bleed between frames.
    const expected = localReview.events.map(row => row.labels);
    for (const [i, event] of full.events.entries()) assert.deepEqual(event.labels, expected[i % expected.length]);
    assert.ok(frames.every(row => !row.decoy && row.hasPicture === (mode === 'cloud')));
    await assert.rejects(post('mark', { id:run }), /changed/);
    const sorted = timings.slice(offset).sort((a,b) => a - b);
    const trace = process.argv.includes('--rss');
    const chart = (values, name, highWater) => {
      const warm = values.slice(9, 19).filter(Number.isFinite).sort((a,b) => a - b);
      const after = values.slice(19).filter(Number.isFinite);
      assert.ok(warm.length >= 8 && after.length >= 90, 'Not enough helper samples for ' + name);
      const warmKiB = warm[Math.floor(warm.length / 2)];
      const sampledPeakKiB = Math.max(...values.filter(Number.isFinite));
      const growthKiB = Math.max(0, Math.max(...after) - warmKiB);
      return { warmKiB, sampledPeakKiB, peakKiB:highWater ?? sampledPeakKiB, peakGrowthKiB:growthKiB,
        everyTenKiB:values.filter((_,i) => i % 10 === 9), ...(trace ? { [name]:values } : {}) };
    };
    assert.equal(frames.length, 120);
    const retained = frames.map(row => row.retainedPriorImages);
    const physical = frames.map(row => row.memoryKiB?.footprint);
    const peaks = frames.map(row => row.memoryKiB?.peakFootprint);
    assert.ok(retained.every(n => Number.isSafeInteger(n) && n >= 0));
    assert.ok([...physical,...peaks].every(n => Number.isSafeInteger(n) && n > 0));
    const maxRetainedPriorImages = Math.max(...retained);
    // Allow overlap with the immediately preceding callback on another
    // scheduler. A queue of full-size source images is never acceptable.
    assert.ok(maxRetainedPriorImages <= 1, 'Prior CGImages accumulating');
    const footprint = chart(physical, 'footprintKiB', Math.max(...peaks));
    // Catch sustained growth equivalent to 24 uncompressed fixture images.
    // Avoid a device-specific absolute cap on the Vision model or on RSS.
    assert.ok(footprint.peakGrowthKiB < 24 * 1100 * 980 * 4 / 1024, 'Physical footprint growing after warm-up');
    stress = { mode, paced, maxRetainedPriorImages, frames:full.events.length, previews:full.session.pictureCount, stop:full.session.reason,
      elapsedMs:Math.round(performance.now()-before-waitMs), waitMs:Math.round(waitMs), medianMs:sorted[59], p95Ms:sorted[113], maxMs:sorted.at(-1),
      rss:{ ...chart(rssKiB, 'rssKiB'), afterPauseKiB:idleKiB }, footprint };
    await post('discard', { id:run });
    await absence();
  }
  console.log(JSON.stringify({ buildId, synthetic:true, startupMs, firstFrameMs:timings[0],
    localMarkMs:timings.slice(1,9), cloudMarkMs:timings.slice(9,17), stress, sampledHelperPeakKiB:peakKiB,
    totalFrameBytes:transport, retainedJpegBytes:photoBytes, retainedJpegs:previews.length,
    labels:localReview.events.map(row => row.labels[1]), inferred, occurrences:draft.observations, steps,
    trial:trial.steps, blocked:['Password','exclusion','registered footer omitted from summary'],
    stubbedRequests:calls.length, activeHelpers:children.size }, null, 2));
} finally {
  await feature.dispose();
  for (const child of children) child.kill('SIGTERM');
  await rm(dir, { recursive:true, force:true });
}

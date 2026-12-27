import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLearning, reportDemo } from '../core/dive/learning.js';
import { createFeature } from '../core/features/dive.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { ConflictError, NotFoundError, PolicyDeniedError, ValidationError } from '../core/shared/errors.js';

const botId = 'bot_practice';
const demo = { botId, source:'window', events:[
  { kind:'note', app:'Reports', note:'Find deliveries for {{period}}' },
  { kind:'mark', app:'Reports', labels:['Export', 'unrelated OCR row'] },
  { kind:'note', app:'Reports', note:'Review deliveries for {{period}}' },
] };
const edits = [{ step:2, text:'Check totals before export as {{format}}' },
  { step:3, text:'Reconcile deliveries for {{period}}' }];

async function fixture(t, cloud = true, input = demo) {
  const dataDir = await mkdtemp(join(tmpdir(), 'deepdive-corrections-'));
  const services = { dataDir, redactor:new RedactionEngine(), settings:{} };
  const learning = createLearning(services);
  const dive = createFeature(services, { learning, available:false });
  t.after(async () => { await dive.dispose(); await rm(dataDir, { recursive:true, force:true }); });
  const request = (action, data, signal) =>
    dive.handle({ method:'POST', body:{ botId, action, ...data }, signal });
  const post = ({ id, revision }, action, fields = {}, signal) =>
    request('skill.' + action, { id, revision, ...fields }, signal);
  const list = async () => (await dive.handle({ method:'GET', query:new URLSearchParams({ botId, skills:'1' }) })).skills;
  const recall = localOnly => createLearning(services).recall({ botId, query:'deliveries', localOnly });
  const contents = () => readFile(join(dataDir, 'deepdive-skills.json'), 'utf8');
  await learning.ingest(input);
  const [recording] = await list();
  const { skill } = await post(recording, 'approve', { cloud });
  return { services, dive, learning, skill, request, post, list, recall, contents };
}

test('only corrections of the verified demo inherit report labels, never defaults, consent or hints', async t => {
  const recording = { botId, source:'demo', events:reportDemo('en') };
  const { skill, post, list, services, contents, recall } = await fixture(t, true, recording);
  const correct = (current, n) => post(current, 'correct', {
    corrections:[{ step:2, text:'Check range ' + n + ' for {{value2}}' }], reportLabels:true,
    params:{value2:'private month'}, hint:'window hint', cloud:true,
  });
  let { skill:draft } = await correct(skill, 2);
  assert.equal(draft.version.reportLabels, true);
  assert.deepEqual(draft.version.params, ['value1','value2','value3']);
  assert.equal(draft.cloud, false);
  assert.doesNotMatch(await contents(), /private month|window hint|May|PDF/);
  // Reload a pre-marker correction, then retain the labels after v1 ages out.
  const saved = JSON.parse(await contents());
  delete saved.skills[0].versions[1].reportLabels;
  await writeFile(join(services.dataDir, 'deepdive-skills.json'), JSON.stringify(saved));
  assert.deepEqual(await list(), [draft]);
  for (let n=3; n<=8; n++) {
    const { skill:approved } = await post(draft, 'approve');
    assert.equal(approved.version.reportLabels, true);
    ({ skill:draft } = await correct(approved, n));
  }
  assert.equal(draft.version.reportLabels, true);
  assert.equal(draft.published.version.reportLabels, true);
  const history = (await post(draft, 'history')).versions;
  assert.equal(history.at(-1).number, 3);
  assert.ok(history.every(v => v.reportLabels));
  assert.doesNotMatch(await recall(true), /reportLabels|May|PDF/);
  const { skill:edited } = await post(draft, 'edit', { template:{ ...draft.version, reportLabels:true } });
  assert.equal(edited.version.reportLabels, undefined);
  const { skill:restored } = await post(edited, 'restore', { number:8 });
  assert.equal(restored.version.reportLabels, undefined);
  const { skill:approved } = await post(restored, 'approve');
  assert.equal((await correct(approved, 9)).skill.version.reportLabels, undefined);

  for (const other of [{ ...recording, source:'window' }, { ...recording, events:recording.events.slice(0, 3) },
    { ...recording, events:recording.events.map((e, i) => i === 2 ? { ...e, note:'Check something else' } : e) }]) {
    const f = await fixture(t, false, other);
    const { skill:copy } = await f.post(f.skill, 'correct', {
      corrections:[{ step:2, text:'Review {{value2}}' }], reportLabels:true,
    });
    assert.equal(copy.version.reportLabels, undefined);
  }
});

test('corrections rebuild only the named unexpanded steps and keep the original approval through further edits', async t => {
  const { skill, request, learning, post, list, recall, contents } = await fixture(t);
  const start = ({ id, revision }) => request('practice.start', { id, revision, params:{ period:'trial month' } });
  const first = (await start(skill)).practice;
  assert.match(first.text, /trial month/);
  await assert.rejects(post(skill, 'correct', { revision:skill.revision - 1, corrections:edits }), ConflictError);
  assert.equal((await request('practice.status', { id:first.id })).practice.id, first.id);
  const { skill:draft } = await post(skill, 'correct', {
    corrections:edits, cloud:true, approved:true, params:{ period:'trial month' },
    callId:'voice identifier', consent:true, voiceConsent:true, audit:'frame prose', jpeg:'frame payload',
    template:{ title:'injected title' },
  });
  assert.equal((await request('practice.status', { id:first.id })).reason, 'revoked');
  assert.equal(draft.approved, false);
  assert.equal(draft.cloud, false);
  assert.equal(draft.version.reason, 'correction');
  assert.deepEqual(draft.published, { version:skill.version, number:1, cloud:true });
  assert.deepEqual(draft.version.steps[0], skill.version.steps[0]);
  assert.deepEqual(draft.version.steps.slice(1).map(s => s.origin), ['edit','edit']);
  assert.deepEqual(draft.version.params, ['period','format']);
  assert.equal(draft.observations, skill.observations);
  assert.deepEqual(await list(), [draft]);
  assert.match(await recall(false), /Check export settings/);
  assert.doesNotMatch(await recall(true), /Check totals|Reconcile/);
  assert.match((await post(draft, 'trial')).trial.steps[1].text, /Check totals/);
  const second = (await start(draft)).practice;
  const next = await request('practice.next', { id:second.id, version:second.version });
  assert.equal(next.practice.text, skill.version.steps[1].text);
  await request('practice.stop', { id:second.id });
  assert.doesNotMatch(await contents(), /trial month|unrelated OCR row|frame payload|frame prose|consent|voice identifier|injected title/i);
  assert.equal((await learning.ingest(demo)).updated, 1);
  let [pending] = await list();
  for (let i=0; i<7; i++) {
    ({ skill:pending } = await post(pending, 'edit', { template:{ ...pending.version, title:'Delivery check ' + i } }));
  }
  const { versions } = await post(pending, 'history');
  assert.deepEqual(versions.map(v => v.number), [9,8,7,6,5,1]);
  assert.deepEqual(versions.at(-1), skill.version);
  assert.match(await recall(false), /Check export settings/);
  const restored = (await post(pending, 'restore', { number:7 })).skill;
  assert.deepEqual(restored.published, draft.published);
  await assert.rejects(post(pending, 'approve', { cloud:true }), ConflictError);
  const { skill:updated } = await post(restored, 'approve');
  assert.equal(updated.published, undefined);
  assert.equal(updated.approved, true);
  assert.equal(updated.cloud, false);
  assert.match(await recall(true), /Check totals/);
  assert.equal(await recall(false), '');
  const restarted = (await start(updated)).practice;
  const final = await request('practice.next', { id:restarted.id, version:restarted.version });
  assert.equal(final.practice.text, edits[0].text);
});

test('one writer wins, revoking the original cannot enable the draft or be undone by stale requests', async t => {
  const { skill, request, post, list, recall, services } = await fixture(t, false);
  const correct = s => post(s, 'correct', { corrections:edits, cloud:true });
  const [winner, loser] = await Promise.allSettled([correct(skill), correct(skill)]);
  assert.equal(winner.status, 'fulfilled');
  assert.ok(loser.reason instanceof ConflictError);
  const { skill:draft } = winner.value;
  assert.equal(draft.published.cloud, false);
  assert.equal(await recall(false), '');
  await assert.rejects(correct(draft), PolicyDeniedError);
  const { practice } = await request('practice.start', { id:draft.id, revision:draft.revision });
  const revoked = (await post(draft, 'revoke')).skill;
  assert.equal((await request('practice.status', { id:practice.id })).reason, 'revoked');
  assert.equal(revoked.published, undefined);
  assert.equal(revoked.approved, false);
  assert.equal(await recall(true), '');
  await assert.rejects(correct(revoked), PolicyDeniedError);
  await assert.rejects(post(draft, 'approve', { cloud:true }), ConflictError);
  await assert.rejects(request('practice.start', { id:revoked.id, revision:revoked.revision }), PolicyDeniedError);
  assert.deepEqual(await list(), [revoked]);
  await post(revoked, 'delete');
  assert.deepEqual(await readdir(services.dataDir), []);
});

test('malformed, sensitive, paused, cross-bot or cancelled corrections leave the library intact', async t => {
  const { services, skill, post, contents, recall } = await fixture(t);
  const before = await contents();
  services.redactor.registerSecret('fixture', 'synthetic purple');
  for (const corrections of [null, [], [null], [edits[0], edits[0]], [{ step:1, text:'  ' }],
    [{ step:'1', text:'Typed' }], [{ step:4, text:'Unknown' }], [{ step:0, text:'Unknown' }],
    [{ step:2, text:'synthetic purple' }], [{ step:2, text:'{{broken' }], [{ step:2, text:'a'.repeat(301) }],
    [{ step:2, text:'Example', origin:'mark' }], [{ step:2, text:'Example', labels:['label'] }],
    [{ step:1, text:skill.version.steps[0].text + ' ' }]]) {
    await assert.rejects(post(skill, 'correct', { corrections }), ValidationError);
  }
  await assert.rejects(post(skill, 'correct', { corrections:edits, botId:'bot_other' }), NotFoundError);
  await assert.rejects(post(skill, 'correct', { corrections:edits }, AbortSignal.abort()), { name:'AbortError' });
  services.settings.globalPaused = true;
  await assert.rejects(post(skill, 'correct', { corrections:edits }), PolicyDeniedError);
  services.settings.globalPaused = false;
  assert.equal(await contents(), before);
  assert.match(await recall(false), /Check export settings/);
});

test('a newly protected original is withheld, never substituted by the draft and still revocable', async t => {
  const { services, dive, skill, post, list, recall } = await fixture(t);
  const { skill:draft } = await post(skill, 'correct', { corrections:edits });
  services.redactor.registerSecret('fixture', 'Check export settings');
  const [entry] = await list();
  assert.ok(entry.published.withheld);
  assert.doesNotMatch(JSON.stringify(entry), /Check export settings/);
  assert.equal(await recall(true), '');
  await assert.rejects(createLearning(services).practice({ botId, id:draft.id, revision:draft.revision }), ValidationError);
  const { skill:revoked } = await post(entry, 'revoke');
  assert.equal(revoked.published, undefined);
  await dive.reset();
  assert.deepEqual(await list(), []);
});

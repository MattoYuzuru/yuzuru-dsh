import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createFeature } from '../core/features/dive.js';
import { connectNative } from '../core/dive/native.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { KillSwitch } from '../core/security/kill-switch.js';

const botId = 'bot_deepdive_test';
const route = { provider: 'fixture', model: 'review', billingTier: 'flat_subscription' };

function harness(t, opts = {}) {
  const handles = [], calls = [], reservations = [], settlements = [];
  const killSwitch = new KillSwitch();
  const redactor = new RedactionEngine();
  let time = Date.now(), pinned = { ...route };
  const bot = { id: botId, status: 'active', modelRouting: { billingPolicy: 'subscription_first' } };
  const services = {
    killSwitch, redactor, dataDir: ':memory:', getEffectiveSettings: opts.getEffectiveSettings,
    repository: { getBot: async id => id === botId ? bot : null },
    botRunner: { async _streamDirectLlm(args) {
      calls.push(args);
      if (opts.answer) return opts.answer(args);
      return { text: JSON.stringify(['Open the “Example” report', 'Review the total', 'Password entry']) };
    } },
    cashGuard: {
      reserveSpend(request) { reservations.push(request); return { ok: !opts.deny, reservationId: 'res' }; },
      settleSpend(request) { settlements.push(request); },
    },
    modelRouter: { resolveRoute: () => ({ selected: pinned }) },
  };
  const f = createFeature(services, {
    available: opts.available !== false, now: () => time,
    async launchNative({ onMessage, onClose, signal }) {
      const handle = {
        closed: false, messages: [],
        send(msg) { this.messages.push(msg); },
        close() { this.closed = true; onClose(false); },
        emit: msg => onMessage(msg),
        phase: (phase, source = 'window', reason) => onMessage({ kind: 'state', phase, source, reason }),
        frame: (labels, props) => onMessage({ kind: 'frame', app: 'Numbers', labels, ...props }),
      };
      handles.push(handle);
      if (opts.launch) await opts.launch(signal);
      return handle;
    },
  });
  const post = (action, body = {}, signal) => f.handle({ method: 'POST', body: { action, botId, ...body }, signal });
  const state = async () => (await f.handle({ method: 'GET' })).session;
  const start = async (source = 'window', body = {}) => {
    const { session } = await post(source, body);
    const handle = handles.at(-1);
    handle.phase('idle', '');
    handle.phase('picking', source);
    handle.phase('recording', source);
    return { handle, id: session.id };
  };
  t.after(() => f.dispose());
  return { f, post, bot, state, start, handles, calls, reservations, settlements, killSwitch, redactor,
    advance: ms => { time += ms; }, select: next => { pinned = next; } };
}

test('DeepDive startup is inert and demo gives a real private skill on hosts without macOS', async t => {
  const { f, post, handles, state } = harness(t, { available:false });
  assert.equal(await state(), null);
  await assert.rejects(post('window'), /dive_mac/);
  const { session: { id } } = await post('demo', { language:'ru' });
  assert.equal(handles.length, 0);
  assert.equal((await post('review', { id })).events.length, 4);
  const saved = await post('save', { id, selected:[0,1,2,3] });
  assert.equal(saved.drafts, 1);
  assert.equal(await state(), null);
  const list = async () => (await f.handle({ method:'GET', query:new URLSearchParams({ skills:'1', botId }) })).skills;
  const [skill] = await list();
  const recall = localOnly => f.recall({ botId, query:'отчёт', localOnly });
  assert.equal(await recall(true), '');
  await post('skill.approve', { id:skill.id, revision:skill.revision });
  assert.equal(await recall(false), '');
  assert.match(await recall(true), /отчёт/);
  assert.doesNotMatch(await recall(true), /Поставки|май|PDF/);
  await f.reset();
  assert.deepEqual(await list(), []);
});

test('native protocol keeps the picker user-driven and drops stale, hidden and late evidence', async t => {
  const { post, state, start, handles, calls, killSwitch } = harness(t);
  await assert.rejects(post('window', { continuous:true }), /denied/);
  await assert.rejects(post('window', { multiple:true, mode:'cloud' }), /denied/);
  assert.equal(handles.length, 0);
  const { handle, id } = await start('window', { continuous:true, consent:true, multiple:true });
  assert.deepEqual(handle.messages[1], { cmd:'window', manual:false, multiple:true });
  assert.equal((await state()).multiple, true);
  await assert.rejects(post('demo'), /changed/);
  handle.frame(['Start here']);
  await post('pause', { id }); handle.phase('paused');
  handle.frame(['Omitted']);
  await post('note', { id, note:'Check the delivery date' });
  await post('resume', { id }); handle.phase('recording');
  await post('mark', { id }); handle.frame(['Export'], { marked:true });
  await post('stop', { id }); handle.phase('review');
  handle.frame(['Late evidence']);
  assert.doesNotMatch(JSON.stringify(await state()), /Start here|delivery date|Export/);
  const review = await post('review', { id });
  assert.deepEqual(review.events.map(e => e.kind), ['frame', 'note', 'mark']);
  assert.doesNotMatch(JSON.stringify(review), /Omitted|Late evidence/);
  assert.equal(calls.length, 0);
  await assert.rejects(post('save', { id, selected:[1,0] }), /input/);
  await assert.rejects(post('review', { id, botId:'bot_other' }), /changed/);
  await post('discard', { id });
  assert.equal(handle.closed, true);
  const next = await start();
  handle.frame(['Leaked from previous']);
  assert.equal((await state()).count, 0);
  await killSwitch.triggerBot(botId);
  assert.equal(next.handle.closed, true);
  assert.equal(await state(), null);
  await assert.rejects(post('demo'), /denied/);
});

test('privacy controls block whole sessions and cancel retained previews', async t => {
  const { start, post, state, redactor } = harness(t);
  redactor.registerSecret('fixture','SYNTHETIC_PROTECTED');
  for (const text of ['Private Window','Инкогнито','ExcludedProject','SYNTHETIC_PROTECTED']) {
    const { handle, id } = await start('window', { mode:'cloud', exclusions:['excludedproject'] });
    handle.frame(['Old evidence'], { jpeg:'/9j/AAAA', audit:'Old evidence' });
    handle.frame([text]);
    assert.equal(handle.closed, true);
    assert.equal((await state()).phase, 'blocked');
    assert.equal((await state()).pictureCount, 0);
    await assert.rejects(post('review', { id }), /changed/);
    await post('discard', { id });
  }
});

test('cloud consent binds a named model, selected frames only, and a bounded cash reservation', async t => {
  const { start, state, post, calls, reservations, settlements, select } = harness(t);
  const { handle, id } = await start('video', { mode:'cloud' });
  for (let i=0; i<10; i++) handle.frame(['Report ' + i], { jpeg:'/9j/AAA' + i, audit:'Report ' + i + '\nFooter line' });
  handle.phase('review','video');
  assert.equal((await state()).pictureCount, 6);
  assert.doesNotMatch(JSON.stringify(await state()), /9j|Report|labels/);
  const { events, route: name } = await post('review', { id });
  assert.equal(events.filter(e => e.jpeg).length, 6);
  assert.doesNotMatch(JSON.stringify(events), /audit|Footer line/);
  const send = { id, route:name, selected:[9], consent:true };
  await assert.rejects(post('analyze', { ...send, consent:false }), /denied/);
  await assert.rejects(post('analyze', { ...send, selected:[0,0] }), /input/);
  select({ ...route, model:'replacement' });
  await assert.rejects(post('analyze', send), /route/);
  assert.equal(calls.length, 0);
  select(route);
  const { notes } = await post('analyze', send);
  assert.equal(notes.length, 2);
  assert.equal(reservations.length, 1);
  assert.equal(settlements.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].extraContentBlocks.map(b => b.data), ['/9j/AAA9']);
  assert.doesNotMatch(calls[0].userText, /Report [0-8]|audit|Footer line/);
  assert.match(calls[0].userText, /Report 9/);
  assert.match(calls[0].system, /untrusted/);
  assert.equal((await state()).phase, 'review');
  await post('save', { id, selected:[], notes });
  assert.equal(await state(), null);
});

test('hybrid never sends pictures, local never invokes inference, spending denial stops before provider', async t => {
  for (const [mode, deny] of [['hybrid',false],['local',false],['hybrid',true]]) {
    const { start, post, calls } = harness(t, { deny });
    const { handle, id } = await start('window', { mode });
    handle.frame(['Find report'], { jpeg:'/9j/AAAA' });
    handle.phase('review');
    const review = await post('review', { id });
    assert.equal('jpeg' in review.events[0], false);
    const invoke = () => post('analyze', { id, route:review.route, selected:[0], consent:true });
    if (mode === 'local' || deny) {
      await assert.rejects(invoke());
      assert.equal(calls.length, 0);
    } else {
      await invoke();
      assert.deepEqual(calls[0].extraContentBlocks, []);
    }
  }
});

test('share grants are single-use, exact, channel-scoped, bounded in time, purged by global kill', async t => {
  const { f, start, post, advance, killSwitch } = harness(t);
  const prompt = 'Reviewed report';
  async function grant(destination='chat', localOnly=true) {
    const { handle, id } = await start('snapshot', { mode:'cloud' });
    handle.frame(['Open report'], { jpeg:'/9j/AAAA' }); handle.phase('review','snapshot');
    assert.ok(handle.closed);
    await assert.rejects(post('share', { id, destination, localOnly:false, prompt }), /denied/);
    const { shareId } = await post('share', { id, destination, localOnly, cloudConsent:!localOnly, prompt });
    return { botId, destination, body:{ prompt, shareId } };
  }
  const first = await grant();
  assert.deepEqual(f.authorizeShare(first), { localOnly:true });
  assert.throws(() => f.authorizeShare(first));
  const other = await grant();
  assert.throws(() => f.authorizeShare({ ...other, botId:'other' }));
  const altered = await grant();
  assert.throws(() => f.authorizeShare({ ...altered, body:{ ...altered.body, prompt:'Altered' } }));
  const wrong = await grant();
  assert.throws(() => f.authorizeShare({ ...wrong, destination:'voice' }));
  const voice = await grant('voice',false);
  assert.deepEqual(f.authorizeShare(voice), { localOnly:false });
  const old = await grant(); advance(61000);
  assert.throws(() => f.authorizeShare(old));
  const last = await grant(); await killSwitch.triggerGlobal(); await killSwitch.resumeGlobal();
  assert.throws(() => f.authorizeShare(last));
});

test('disposal aborts a pending native launch and a cancelled model cannot commit notes', async t => {
  let release, entered;
  const starting = new Promise(resolve => { entered=resolve; });
  const one = harness(t, { launch: async () => { entered(); await new Promise(resolve => { release=resolve; }); } });
  const task = one.post('window');
  await starting; await one.f.dispose(); release();
  await assert.rejects(task);
  assert.equal(one.handles[0].closed,true);
  let enteredModel, finish;
  const working = new Promise(resolve => { enteredModel=resolve; });
  const two = harness(t, { answer:async () => { enteredModel(); await new Promise(resolve => { finish=resolve; }); return { text:'["Done"]' }; } });
  const { handle, id } = await two.start('window', { mode:'hybrid' });
  handle.frame(['Open']); handle.phase('review');
  const pending = two.post('analyze', { id, route:'fixture/review', selected:[0], consent:true });
  await working;
  await two.post('discard', { id });
  assert.ok(two.calls[0].signal.aborted);
  finish();
  await assert.rejects(pending);
  assert.equal(two.settlements.length,1);
});

test('native pipe accepts a split frame, has no shell protocol and tears down on malformed or oversized data', async () => {
  for (const broken of ['oops\n', 'x'.repeat(910000)]) {
    const proc = Object.assign(new EventEmitter(), { stdin:new PassThrough(), stdout:new PassThrough(), kill() { this.killed=true; } });
    const signal = new AbortController().signal;
    const events = [];
    const connected = connectNative(proc, { signal, onMessage:x => events.push(x), onClose:failed => events.push({ failed }) });
    proc.stdout.write('{"kind":"rea');
    proc.stdout.write('dy","protocol":1}\n');
    const wire = await connected;
    wire.send({ cmd:'pause' });
    assert.equal(proc.stdin.read().toString(), '{"cmd":"pause"}\n');
    proc.stdout.write('{"kind":"frame"}\n');
    proc.stdout.write(broken);
    assert.equal(proc.killed,true);
    assert.deepEqual(events,[{kind:'frame'},{failed:true}]);
  }
});

test('on-device model gets only selected steps after a click and ignores stale or sensitive replies', async t => {
  const { start, post, calls } = harness(t);
  const { handle, id } = await start('window');
  handle.frame(['First frame']);
  handle.frame(['Selected frame']);
  handle.emit({kind:'state',phase:'review',source:'window',onDevice:true});
  assert.equal((await post('review',{id})).onDevice,true);
  assert.equal(handle.messages.some(m => m.cmd === 'suggest'),false);
  await assert.rejects(post('analyze',{id,selected:[1]}));
  const pending = post('analyze',{id,selected:[1],consent:true});
  await new Promise(resolve => setImmediate(resolve));
  const { cmd, request, evidence } = handle.messages.at(-1);
  assert.equal(cmd,'suggest');
  assert.match(evidence,/Selected frame/);
  assert.doesNotMatch(evidence,/First frame/);
  handle.emit({kind:'suggestions',request:'stale',notes:['Stale result']});
  handle.emit({kind:'suggestions',request,notes:['Check result','Password','Private window']});
  assert.deepEqual((await pending).notes,['Check result']);
  assert.equal(calls.length,0);
});

test('full OCR beyond displayed rows is checked, missing audits and late frames fail closed', async t => {
  const { start, post, state, redactor, calls } = harness(t);
  redactor.registerSecret('fixture', 'Amber Marble');
  for (const audit of [undefined, '', 'x'.repeat(16001), 'Report\nAmber Marble',
    'Report\nAmber\nMarble', 'Report\nhttps://fixture.invalid', 'Header\nSensitive Project']) {
    const { handle, id } = await start('window', { mode:'cloud', exclusions:['sensitive project'] });
    handle.frame(['Export PDF'], { jpeg:'/9j/AAAA', audit });
    handle.phase('review');
    assert.equal((await state()).phase, 'blocked');
    assert.equal((await state()).count, 0);
    assert.equal((await state()).pictureCount, 0);
    assert.equal(handle.closed, true);
    await assert.rejects(post('review', { id }), /changed/);
    await post('discard', { id });
  }
  assert.equal(calls.length, 0);
});

test('registration during route lookup prevents any upload, reservation or retained evidence', async t => {
  for (const mode of ['hybrid', 'cloud']) {
    let count = 0;
    const { start, post, state, redactor, calls, reservations } = harness(t, {
      getEffectiveSettings: async () => {
        if (++count === 2) redactor.registerSecret('fixture', 'Amber Marble');
        return {};
      },
    });
    const { handle, id } = await start('window', { mode });
    if (mode === 'cloud') handle.frame(['Export PDF'], { jpeg:'/9j/AAAA', audit:'Export PDF\nAmber Marble' });
    else handle.frame(['Amber Marble']);
    handle.phase('review');
    const review = await post('review', { id });
    await assert.rejects(post('analyze', { id, selected:[0], consent:true, route:review.route }), /denied/);
    assert.equal(calls.length, 0);
    assert.equal(reservations.length, 0);
    assert.equal((await state()).phase, 'blocked');
    assert.equal((await state()).count, 0);
    assert.equal((await state()).pictureCount, 0);
  }
});

test('window context and edited notes honor exclusions and credentials added after approval', async t => {
  const { start, post, redactor, f } = harness(t);
  const win = await start('window', { exclusions:['private lab'] });
  await assert.rejects(post('note', { id:win.id, note:'Use Private Lab' }), /input/);
  await post('discard', { id:win.id });
  const { handle, id } = await start('snapshot', { exclusions:['private lab'] });
  handle.frame(['Search']); handle.phase('review', 'snapshot');
  const input = { id, destination:'chat', localOnly:false, cloudConsent:true };
  await assert.rejects(post('share', { ...input, prompt:'Use Private Lab' }), /input/);
  const prompt = 'Search for Amber Marble';
  const { shareId } = await post('share', { ...input, prompt });
  redactor.registerSecret('fixture', 'Amber Marble');
  assert.throws(() => f.authorizeShare({ botId, body:{ shareId, prompt } }), /denied/);
  redactor.unregisterSecret('fixture');
  assert.throws(() => f.authorizeShare({ botId, body:{ shareId, prompt } }), /denied/);
});

test('discard from the native review cancels a running analysis and releases all previews', async t => {
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  const { start, post, state, calls } = harness(t, { answer:async () => {
    started.resolve();
    return answer.promise;
  } });
  const { handle, id } = await start('window', { mode:'cloud' });
  handle.frame(['Export PDF'], { jpeg:'/9j/AAAA', audit:'Export PDF' });
  handle.phase('review');
  const pending = post('analyze', { id, route:'fixture/review', selected:[0], consent:true });
  await started.promise;
  handle.emit({ kind:'discard' });
  assert.equal(handle.closed, true);
  assert.equal(await state(), null);
  assert.equal(calls[0].signal.aborted, true);
  answer.resolve({ text:'["Spurious note"]' });
  await assert.rejects(pending);
  await assert.rejects(post('review', { id }), /changed/);
});

test('notes must produce a valid step before a save can erase the recording', async t => {
  const { post, start, state } = harness(t);
  const { handle, id } = await start();
  handle.frame(['Export'], { marked:true });
  const invalid = ['Find {{month', 'Find {{constructor}}', 'Find ' + '«period» '.repeat(32),
    Array.from({ length:13 }, (_, i) => '{{slot' + i + '}}').join(' ')];
  for (const note of invalid) await assert.rejects(post('note', { id, note }), /dive_note_template/);
  assert.equal((await state()).count, 1);
  handle.phase('review');
  for (const note of invalid) {
    await assert.rejects(post('save', { id, selected:[0], notes:[note] }), /dive_note_template/);
    assert.equal((await post('review', { id })).events[0].kind, 'mark');
  }
  const saved = await post('save', { id, selected:[0], notes:['Find {{month}}'] });
  assert.equal(saved.drafts, 1);
  assert.equal(saved.ignored, 0);
  assert.equal(await state(), null);
});

test('the draft cap cannot silently erase the last annotation in a reviewed selection', async t => {
  const { post, f } = harness(t);
  const { session:{ id } } = await post('demo');
  const notes = Array.from({ length:13 }, (_, n) =>
    Array.from({ length:12 }, (_, i) => '{{param' + n + '_' + i + '}}').join(' '));
  await assert.rejects(post('save', { id, selected:[], notes }), /dive_incomplete/);
  const { skills } = await f.handle({ method:'GET', query:new URLSearchParams({ skills:'1', botId }) });
  assert.deepEqual(skills, []);
  assert.equal((await post('review', { id })).events.length, 4);
  const saved = await post('save', { id, selected:[], notes:notes.slice(0, 12) });
  assert.equal(saved.drafts, 12);
  assert.equal(saved.ignored, 0);
});

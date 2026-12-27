import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function fixture(t) {
  let plugin;
  let now = 5000;
  let timer;
  const setTimeout = (fn, delay) => (timer = { fn, at: now + delay });
  const clearTimeout = id => { if (id === timer) timer = null; };
  const loader = { load(spec) { plugin = spec.factory(() => ({})); } };
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: loader }, File, Blob, URL, btoa, setTimeout, clearTimeout,
    Date: class extends Date { static now() { return now; } },
  });
  const store = new plugin.DotsClientStore({ fetchImpl: async () => { throw Error('local only'); } });
  t.after(() => store.dispose());
  return { store, drafts: store.surfaceDrafts, timer: () => timer, advance(ms) {
    now += ms;
    if (timer && timer.at <= now) {
      const current = timer;
      timer = null;
      current.fn();
    }
  }};
}

test('replies are tab-local, isolated by bot, message and exact price and availability, expire when idle and never enter store state', t => {
  const { store, drafts, advance, timer } = fixture(t);
  const a = { phase: 'review', draft: { seats: ['B4'], note: 'local note 873' } };
  drafts.save('a', 'm1', 'B4 750', a);
  assert.equal(drafts.read('a','m1','B4 750').draft.note, a.draft.note);
  assert.equal(drafts.read('b','m1','B4 750'), null);
  assert.equal(drafts.read('a','m2','B4 750'), null);
  assert.equal(drafts.read('a','m1','B4 950'), null);
  assert.equal(drafts.read('a','m1','B4 taken'), null);
  assert.doesNotMatch(JSON.stringify(store.state), /local note 873/);
  const first = timer();
  advance(12000);
  drafts.save('a', 'm2', 'B4 750', a);
  assert.equal(timer(), first);
  advance(20*60*1000 - 12000);
  assert.equal(drafts.read('a','m1','B4 750'), null);
  assert.equal(drafts.items.size, 1);
  assert.equal(drafts.read('a','m2','B4 750').phase, 'review');
  advance(12000);
  assert.equal(drafts.items.size, 0);
  assert.equal(timer(), null);
});

test('the cache is bounded and explicitly dropped at archive, reset and dispose', t => {
  const { store, drafts, timer } = fixture(t);
  const note = { phase: 'edit', draft: { city: 'Oslo' } };
  for (let i=0;i<35;i++) drafts.save('a', 'q'+i,'shape',note);
  assert.equal(drafts.items.size, 20);
  assert.equal(drafts.read('a','q14','shape'), null);
  assert.equal(drafts.read('a','q34','shape').draft.city,'Oslo');
  drafts.save('b','q34','shape',note);
  store.applyFrame({ type: 'bot.archived', payload:{ botId:'a' } });
  assert.equal(drafts.items.size,1);
  assert.equal(drafts.read('b','q34','shape').draft.city,'Oslo');
  store.applyFrame({ type:'onboarding.reset' });
  assert.equal(drafts.items.size,0);
  drafts.save('b','q34','shape',note);
  store.dispose();
  assert.equal(drafts.items.size,0);
  assert.equal(timer(),null);
});

test('late completion cannot repopulate a reset panel, replace a newer card or retain a forbidden reply', async t => {
  const { store, drafts } = fixture(t);
  for (const outcome of [{sent:true},{status:403},{status:404},{status:409},{status:503}]) {
    const {promise,resolve}=Promise.withResolvers();
    drafts.save('a','q','s',{ phase:'sending', pending:promise, draft:{city:'London'} });
    assert.equal(drafts.read('a','q','s').pending,promise);
    resolve(outcome);
    await promise;
    const saved=drafts.read('a','q','s');
    if (outcome.status!==503) assert.equal(saved,null);
    else {
      assert.equal(saved.status,503);
      assert.equal(saved.phase,'failed');
      assert.equal(saved.pending,undefined);
    }
  }
  for(const action of ['replace','reset']) {
    const {promise,resolve}=Promise.withResolvers();
    drafts.save('a','q','s',{phase:'sending',pending:promise,draft:{}});
    if(action==='replace') drafts.save('a','q','new',{phase:'review',draft:{city:'Lyon'}});
    else store.applyFrame({type:'onboarding.reset'});
    resolve({status:503});
    await promise;
    assert.equal(drafts.read('a','q','s'),null);
    if(action==='replace')assert.equal(drafts.read('a','q','new').draft.city,'Lyon');
  }
});

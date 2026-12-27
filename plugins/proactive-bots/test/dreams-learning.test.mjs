import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDreams } from '../core/autonomy/dreams.js';
import { dreamCohort } from '../core/memory/dream-patterns.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';

const DAY = 86_400_000;
const responses = ({ role, evidence }) => ({
  modelKey: 'fixture-' + role,
  text: JSON.stringify(evidence.map(({ code, days, distinctRequests }) => ({
    code, days, distinctRequests, limitation: 'narrow_sample',
    reason: role === 'analyst' ? 'distinct_requests' : 'bounded_reversible',
  }))),
});

function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dots-dream-'));
  let time = Date.parse('2026-03-26T01:00Z'), counter = 0;
  const clock = () => new Date(time);
  const bot = { id: 'dot-a', status: 'active', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'] } };
  const ctx = { bot, clock, advance: ms => { time += ms; }, calls: [], config: { defaultTimezone: 'UTC' } };
  function open() {
    ctx.dreams?.dispose();
    ctx.store?.close();
    const store = new SqliteDendremStore({ dbPath: join(dir, 'memory.sqlite'), clock });
    const dendrem = new DendremService(store, { clock });
    const botMemory = new BotMemoryService(store, { clock });
    const ingestor = new AutoMemoryIngestor({ sqliteStore: store, dendrem, botMemory, clock });
    const services = {
      repository: {
        getBot: async id => id === bot.id ? bot : id === 'dot-b' ? { ...bot, id } : null,
        getSettings: async () => ctx.config,
      },
      sqliteStore: store, killSwitch: new KillSwitch({ clock }),
      reviewEvidence: async args => {
        ctx.calls.push(args);
        return (ctx.reviewer || responses)(args);
      },
    };
    const dreams = createDreams(services, {
      setInterval: fn => { ctx.tick = fn; return 123; },
      clearInterval: id => { assert.equal(id, 123); ctx.tick = null; },
    });
    Object.assign(ctx, { store, services, ingestor, botMemory, dendrem, dreams });
  }
  open();
  t.after(() => {
    ctx.dreams.dispose();
    ctx.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (action, rest = {}, signal) => ctx.dreams.handle({
    method: 'POST', body: { area: 'dreams', action, botId: bot.id, ...rest }, signal,
  });
  const say = (userText, opts = {}) => ctx.ingestor.ingestTurn({
    bot, runId: 'run' + ++counter, source: 'user_chat', trustedUserText: true, userText, ...opts,
  });
  return Object.assign(ctx, {
    open, post, say,
    get: () => ctx.dreams.handle({ method: 'GET', query: new URLSearchParams({ botId: bot.id }) }),
    enable: (opts = {}) => post('configure', { dailyTime: '03:15', enabled: true, localOnly: false, ...opts }),
    learn: async (prefix = 'Сравни в таблице') => {
      const first = await say(prefix + ' вариант Orchid');
      await say(prefix + ' вариант Cedar');
      time += DAY;
      await say(prefix + ' вариант Maple');
      return first.episodicId;
    },
    recall: (queryText, opts = {}) => ctx.ingestor.buildPromptMemoryBlock({ bot, queryText, ...opts }),
  });
}

test('Dreams never enroll past turns, forged tags, model prose, private, tainted or non-owner turns', async t => {
  const f = harness(t);
  await f.learn();
  assert.equal((await f.get()).enabled, false);
  await assert.rejects(f.post('run'), { status: 403 });
  await f.enable();
  await f.say('Compare hotels', { trustedUserText: false });
  await f.say('Compare trains', { trustedUserText: undefined });
  await f.say('Compare schools', { tainted: true });
  await f.say('Compare cars', { source: 'proactive_tick' });
  await f.say('Compare plans', { runId: null });
  await f.say('Compare days off the record');
  await f.say('Tell me more', { assistantText: 'Compare tables' });
  await f.say('Compare prices', { bot: { ...f.bot, id: 'dot-b' } });
  f.botMemory.upsert({ botId: f.bot.id, layer: 'episodic_run', tags: ['conversation_turn', 'user_chat'],
    title: 'Compare options', content: 'User: Compare options', sourceRunId: 'fake' });
  assert.equal((await f.post('run')).digest.scanned, 0);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.enable({ dailyTime: '24:05' }), { status: 400 });
  await assert.rejects(f.post('run', { botId: 'other' }), { status: 404 });
  await assert.rejects(f.post('modify-policy'), { status: 400 });
});

test('Two isolated reviews, adaptive DendrEM hints, unchanged sources, deduplication, scoped owner veto', async t => {
  const f = harness(t);
  await f.enable();
  await f.learn();
  await f.say('Сравни в таблице вариант Maple!!!');
  const before = f.store.listBotMemoriesRaw();
  const view = await f.post('run');
  assert.equal(view.digest.applied, 2);
  assert.equal(view.digest.duplicates, 1);
  assert.equal(view.digest.proposals, 2);
  assert.deepEqual(view.history[0].proof, { distinctRequests: 3, days: 2 });
  assert.deepEqual(f.store.listBotMemoriesRaw(), before);
  assert.deepEqual(f.calls.map(c => c.role), ['analyst', 'skeptic']);
  assert.deepEqual(f.calls[1].preferOtherModels, ['fixture-analyst']);
  assert.deepEqual(f.calls[1].evidence, [...f.calls[0].evidence].reverse());
  assert.doesNotMatch(JSON.stringify(f.calls.map(c => [c.evidence, c.task])), /Maple|Orchid|Cedar|dot-a|run1/);
  assert.doesNotMatch(JSON.stringify(view), /Maple|Orchid|Cedar|fixture/);
  assert.equal((await f.post('run')).digest.proposals, 0);
  assert.equal(f.calls.length, 2);
  f.open();
  const answer = await f.recall('Сравни эти билеты');
  assert.equal(answer.proceduralCount, 1);
  assert.equal(answer.semanticCount, 1);
  assert.match(answer.markdown, /tentative format preference/);
  assert.equal((await f.recall('Не сравнивай билеты')).markdown, '');
  assert.equal((await f.recall('Сравни варианты', { maxTokens: 1 })).markdown, '');
  assert.equal((await f.recall('Сравни билеты', { bot: { ...f.bot, id: 'dot-b' } })).markdown, '');
  assert.equal((await f.recall('What is physics?')).markdown, '');
  const reviewId = view.history.find(row => row.code === 'table').id;
  await assert.rejects(f.post('undo', { botId: 'dot-b', reviewId }), { status: 409 });
  await f.post('undo', { reviewId });
  await f.say('Сравни в таблице эти варианты');
  assert.equal((await f.post('run')).digest.applied, 0);
  assert.equal((await f.recall('Compare choices')).semanticCount, 0);
  await f.enable({ enabled: false });
  assert.equal((await f.recall('Compare choices')).proceduralCount, 0);
});

test('Scheduling respects timezone, pauses and durable once-per-day claims across restarts', async t => {
  const f = harness(t);
  f.config.defaultTimezone = 'Europe/Berlin';
  await f.enable({ dailyTime: '03:15' });
  await f.learn();
  await f.dreams.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.get()).digest, null);
  f.advance(75 * 60_000);
  f.config.dotsEnabled = false;
  await f.tick();
  assert.equal((await f.get()).digest, null);
  f.config.dotsEnabled = true;
  f.services.killSwitch.pausedBots.add(f.bot.id);
  await f.tick();
  assert.equal((await f.get()).digest, null);
  f.services.killSwitch.pausedBots.clear();
  await Promise.all([f.tick(), f.tick()]);
  const { digest } = await f.get();
  assert.equal(digest.trigger, 'daily');
  assert.equal(digest.applied, 2);
  f.open();
  f.advance(60_000);
  await f.dreams.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await f.get()).digest, digest);
  f.advance(DAY);
  await f.tick();
  assert.notEqual((await f.get()).digest.at, digest.at);
  f.dreams.dispose();
  assert.equal(f.tick, null);
  await assert.rejects(f.get(), { status: 503 });
});

test('Stale evidence, correction, hard forget and expiry never leave active hints', async t => {
  const f = harness(t);
  await f.enable();
  const id = await f.learn();
  await f.post('run');
  await f.say('Больше не используй таблицы');
  assert.equal((await f.recall('Сравни билеты')).semanticCount, 0);
  assert.equal((await f.get()).history.find(r => r.code === 'table').state, 'corrected');
  f.dendrem.hardForget(id, { botId: f.bot.id });
  assert.ok((await f.get()).history.every(r => r.state === 'retired' && !r.code && !r.proof));
  assert.equal((await f.recall('Сравни билеты')).proceduralCount, 0);
  await f.learn('Summarize briefly');
  assert.equal((await f.post('run')).digest.applied, 1);
  assert.equal((await f.recall('Summarize lessons')).semanticCount, 1);
  assert.equal((await f.recall('Summarize lessons in depth')).semanticCount, 0);
  f.advance(30 * DAY);
  assert.equal((await f.recall('Summarize lessons')).semanticCount, 0);
  assert.equal((await f.get()).history[0].state, 'expired');
});

test('Veto and invalid responses cannot inject notes, disclose provider text or create infinite review loops', async t => {
  const f = harness(t);
  await f.enable();
  await f.learn('Найди источники');
  f.reviewer = () => { throw new Error('fixture diagnostic'); };
  assert.equal((await f.post('run')).digest.state, 'unavailable');
  f.reviewer = args => {
    const result = responses(args);
    const votes = JSON.parse(result.text);
    votes[0].effect = 'fixture command';
    return { ...result, text: JSON.stringify(votes) };
  };
  assert.equal((await f.post('run')).digest.state, 'invalid');
  f.reviewer = args => {
    const result = responses(args);
    return { ...result, modelKey: 'same', text: result.text.replace('bounded_reversible', 'overgeneralization') };
  };
  const rejected = await f.post('run');
  assert.equal(rejected.history[0].state, 'rejected');
  assert.equal(rejected.history[0].votes.sameModel, true);
  assert.equal((await f.post('run')).digest.proposals, 0);
  assert.doesNotMatch(JSON.stringify(rejected), /fixture/);
  assert.equal((await f.recall('Find research')).semanticCount, 0);
});

test('Only fresh support qualifies. Local-only evidence remains local after a setting change', async t => {
  const f = harness(t);
  await f.enable({ localOnly: true });
  await f.say('Как собрать шкаф по шагам');
  await f.say('Как покрасить дверь по шагам');
  await f.say('Как собрать полку по шагам');
  assert.equal(dreamCohort(f.store, f.bot.id, f.clock()).candidates.length, 0);
  f.advance(DAY);
  await f.enable({ localOnly: false });
  await f.say('Как сложить стеллаж по шагам');
  const result = await f.post('run');
  assert.equal(result.history[0].code, 'steps');
  assert.ok(f.calls.every(c => c.localOnly));
  assert.equal((await f.recall('Как собрать стол')).semanticCount, 0);
  assert.equal((await f.recall('Как собрать стол', { route: { provider: 'ollama' } })).semanticCount, 1);
  f.bot.memoryScope.allowedCompartments = [];
  assert.equal((await f.recall('Как собрать стол', { route: { provider: 'ollama' } })).semanticCount, 0);
  await assert.rejects(f.post('run'), { status: 403 });
  await f.dreams.reset();
  assert.equal((await f.get()).enabled, false);
  assert.equal((await f.get()).history.length, 0);
});

test('Forget while a reviewer is running cancels the proposal and concurrent runs are fenced', async t => {
  const f = harness(t);
  await f.enable();
  const target = await f.learn();
  let resolve;
  f.reviewer = args => new Promise(done => { resolve = () => done(responses(args)); });
  const pending = f.post('run');
  await new Promise(done => setImmediate(done));
  await assert.rejects(f.post('run'), { status: 409 });
  f.dendrem.hardForget(target, { botId: f.bot.id });
  resolve();
  assert.equal((await pending).digest.state, 'changed');
  assert.equal((await f.get()).history.length, 0);
});

test('Disable, abort, reset and dispose fence delayed model responses even if cancellation is ignored', async t => {
  for (const action of ['disable', 'abort', 'reset', 'dispose']) {
    const f = harness(t);
    await f.enable();
    await f.learn();
    let resolve;
    f.reviewer = args => new Promise(done => { resolve = () => done(responses(args)); });
    const controller = new AbortController();
    const pending = f.post('run', {}, controller.signal);
    await new Promise(done => setImmediate(done));
    if (action === 'disable') await f.enable({ enabled: false });
    if (action === 'abort') controller.abort();
    if (action === 'reset') f.dreams.reset();
    if (action === 'dispose') f.dreams.dispose();
    assert.equal(f.calls[0].signal.aborted, true);
    resolve();
    await assert.rejects(pending);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM dream_reviews').get().n, 0);
  }
});

test('No storage or reviewer is safe, and the host may attach a reviewer after startup', async t => {
  const absent = createDreams({});
  await absent.start();
  await assert.rejects(absent.handle({ method: 'GET' }), { status: 403 });
  absent.reset();
  absent.dispose();
  const f = harness(t);
  delete f.services.reviewEvidence;
  await f.enable();
  await f.learn();
  assert.equal((await f.post('run')).digest.state, 'unavailable');
  f.services.reviewEvidence = responses;
  assert.equal((await f.post('run')).digest.applied, 2);
});

test('Atomic review cannot partially apply a batch. Suppression and factory wipe retire all linked state', async t => {
  const f = harness(t);
  await f.enable();
  await f.learn();
  f.store.db.exec(`CREATE TRIGGER reject_test BEFORE INSERT ON dream_reviews WHEN new.rule='table'
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
  await assert.rejects(f.post('run'), /fixture failure/);
  assert.equal((await f.get()).history.length, 0);
  assert.equal(f.store.listForensicEvents({ eventType: 'dreams.review' }).length, 0);
  f.store.db.exec('DROP TRIGGER reject_test');
  await f.post('run');
  f.store.suppressHistory(f.bot.id, 'run1');
  assert.equal((await f.recall('Compare items')).proceduralCount, 0);
  f.store.wipeAll();
  for (const table of ['dream_links', 'dream_inputs', 'dream_reviews', 'dream_schedules']) {
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
  }
  assert.deepEqual(f.store.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('Generic presets can learn explicit formats without reading the private memory table or widening a grant', async t => {
  const f = harness(t);
  f.bot.memoryScope.allowedCompartments = ['PUBLIC', 'INTERNAL'];
  const originalScope = structuredClone(f.bot.memoryScope);
  assert.equal((await f.get()).formatOnly, true);
  await assert.rejects(f.enable(), { status: 403 });
  await assert.rejects(f.enable({ formatOnly: false }), { status: 403 });
  await f.enable({ formatOnly: true });
  const first = await f.learn();
  await f.learn('Weather forecast for');
  await f.learn('Как сделать по шагам');
  await f.learn('Summarize briefly');
  await f.learn('Find sources for');
  const db = f.store.db, prepare = db.prepare;
  const inputs = db.prepare('SELECT * FROM dream_inputs').all();
  assert.equal(inputs.length, 12);
  assert.doesNotMatch(JSON.stringify(inputs), /Orchid|Cedar|Maple|comparison|weather|agenda/);
  const sql = [];
  db.prepare = function(statement) {
    sql.push(statement);
    return prepare.call(this, statement);
  };
  const reviewed = await f.post('run');
  db.prepare = prepare;
  assert.ok(sql.length > 10);
  assert.doesNotMatch(sql.join('\n'), /bot_memory_records|life_edges|life_entities|bot_memory_fts/);
  assert.deepEqual(reviewed.history.map(r => r.code).sort(), ['concise', 'sources', 'steps', 'table']);
  assert.doesNotMatch(JSON.stringify(f.calls.map(c => c.evidence)), /Orchid|Cedar|Maple|weather|agenda/);
  assert.deepEqual(f.bot.memoryScope, originalScope);
  const answer = await f.recall('Compare desks');
  assert.equal(answer.semanticCount, 1);
  assert.equal(answer.proceduralCount, 0);
  assert.equal(answer.episodicCount, 0);
  assert.equal((await f.recall('Weather tomorrow')).markdown, '');
  f.dendrem.hardForget(first, { botId: f.bot.id });
  assert.equal((await f.recall('Compare desks')).semanticCount, 0);
  assert.equal((await f.recall('Explain how to paint')).semanticCount, 1);
  f.open();
  f.bot.memoryScope.allowedCompartments.push('PERSONAL_PRIVATE');
  assert.equal((await f.get()).formatOnly, true);
  await assert.rejects(f.enable(), { status: 403 });
  f.dreams.reset();
  for (const table of ['dream_modes', 'dream_observations']) {
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
  }
});

test('Restricting a bot does not silently convert full-scope evidence to format consent', async t => {
  const f = harness(t);
  await f.enable();
  await f.learn();
  await f.post('run');
  f.bot.memoryScope.allowedCompartments = ['PUBLIC', 'INTERNAL'];
  assert.equal((await f.recall('Compare desks')).markdown, '');
  await assert.rejects(f.post('run'), { status: 403 });
  await f.enable({ enabled: false });
  await f.enable({ formatOnly: true });
  assert.equal((await f.post('run')).digest.scanned, 0);
  assert.equal((await f.recall('Compare desks')).markdown, '');
  assert.ok((await f.get()).history.every(r => r.scopePaused));
  await f.learn('Compare in a table');
  assert.equal((await f.post('run')).digest.applied, 1);
  const approved = (await f.get()).history.find(r => !r.scopePaused);
  await f.post('undo', { reviewId: approved.id });
  f.bot.memoryScope.allowedCompartments = ['PERSONAL_PRIVATE'];
  await f.enable({ formatOnly: false });
  assert.equal((await f.recall('Compare desks')).semanticCount, 0);
});

test('Bilingual owner panel routes format consent, live review and undo to the selected Dot', async t => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const f = harness(t);
  f.bot.memoryScope.allowedCompartments = ['PUBLIC', 'INTERNAL'];
  const source = readFileSync(new URL('../client/src/05x-autonomy-dreams.js', import.meta.url), 'utf8');
  const hooks = [];
  let index, first = true;
  const panel = vm.runInNewContext(source + '\nDotsDreamPanel', {
    dotsText: (language, en, ru) => language === 'ru' ? ru : en,
    h: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const i = index++;
      if (first) hooks[i] = initial;
      return [hooks[i], value => { hooks[i] = value; }];
    },
    useRef(initial) {
      const i = index++;
      return hooks[i] ??= { current: initial };
    },
    useEffect(effect) { if (first) effect(); },
  });
  const api = async (path, opts = {}) => {
    const url = new URL(path, 'http://localhost');
    assert.equal(url.pathname, '/api/proactive-bots/autonomy');
    assert.equal(opts.body?.area ?? url.searchParams.get('area'), 'dreams');
    return f.dreams.handle({ method: opts.method ?? 'GET', body: opts.body, query: url.searchParams });
  };
  function render(lang) {
    index = 0;
    const tree = panel({ store: { api }, botId: f.bot.id, t: lang });
    first = false;
    function walk(node) { return [node, ...(node?.children || []).flatMap(walk)]; }
    return walk(tree);
  }
  async function press(label, lang = 'ru') {
    const button = render(lang).find(n => n?.type === 'button' && n.children.includes(label));
    assert.ok(button, label);
    assert.equal(Boolean(button.props.disabled), false);
    button.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
  }
  render('ru');
  await new Promise(resolve => setImmediate(resolve));
  await press('Запоминать только формат');
  assert.equal((await f.get()).enabled, true);
  await f.learn();
  await press('Review now', 'en');
  assert.equal((await f.get()).digest.applied, 1);
  assert.ok(render('ru').some(n => typeof n === 'string' && n.includes('Показывать сравнения в таблице')));
  await press('Отменить и больше не предлагать');
  assert.equal((await f.get()).history[0].state, 'undone');
  await press('Turn off', 'en');
  assert.equal((await f.get()).enabled, false);
  assert.equal(render('ru').find(n => n?.type === 'select'), undefined);
  f.bot.memoryScope.allowedCompartments.push('PERSONAL_PRIVATE');
  await press('Обновить');
  const scope = render('ru').find(n => n?.type === 'select');
  assert.equal(scope.props.value, 'format');
  scope.props.onChange({ target: { value: 'full' } });
  assert.equal((await f.get()).formatOnly, true);
  await press('Включить сны');
  assert.equal((await f.get()).formatOnly, false);
  render('ru').find(n => n?.type === 'select').props.onChange({ target: { value: 'format' } });
  assert.equal((await f.get()).formatOnly, false);
  await press('Сохранить');
  assert.equal((await f.get()).formatOnly, true);
});

test('clock rollback cannot apply a review before the recorded decision', async t => {
  const f = harness(t);
  await f.enable();
  await f.learn();
  await f.post('run');
  const query = 'Сравни пеший и велосипедный маршрут';
  assert.match((await f.recall(query)).markdown, /Tentative pattern/);
  f.advance(-1000);
  f.open();
  assert.doesNotMatch((await f.recall(query)).markdown, /Tentative pattern/);
  assert.ok((await f.get()).history.every(r => r.scopePaused));
  f.advance(1000);
  assert.match((await f.recall(query)).markdown, /Tentative pattern/);
});

test('one slow nightly reviewer cannot make a different bot miss the last minute of its local day', async t => {
  const f = harness(t);
  const second = { ...f.bot, id: 'dot-b' };
  const state = () => f.dreams.handle({ method: 'GET', query: new URLSearchParams({ botId: second.id }) });
  f.config.defaultTimezone = 'Asia/Kathmandu';
  for (const bot of [f.bot, second]) {
    await f.enable({ botId: bot.id, dailyTime: '23:59' });
    await f.say('Compare desks in a table', { bot });
    await f.say('Compare lamps in a table', { bot });
  }
  f.advance(DAY);
  for (const bot of [f.bot, second]) await f.say('Compare chairs in a table', { bot });
  const held = Promise.withResolvers();
  f.reviewer = async args => {
    if (args.botId === f.bot.id && args.role === 'analyst') await held.promise;
    return responses(args);
  };
  f.advance(Date.parse('2026-03-27T18:14:55Z') - +f.clock());
  await f.dreams.start();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.get()).busy, true);
    assert.equal((await state()).digest?.applied, 2);
    assert.equal((await state()).digest?.trigger, 'daily');
  } finally {
    f.advance(10_000);
    held.resolve();
    await new Promise(resolve => setImmediate(resolve));
  }
  await f.tick();
  assert.equal((await f.get()).digest.applied, 2);
  assert.equal(f.calls.length, 4);
  assert.equal((await state()).history.length, 2);
});

test('one daily review across the autumn fold, first valid minute after the spring gap, no catch-up on pause', async t => {
  for (const [first, next, other] of [
    ['2026-03-29T00:59:00Z', '2026-03-29T01:00:00Z', '2026-03-29T01:30:00Z'],
    ['2026-10-25T00:29:00Z', '2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z'],
  ]) {
    const f = harness(t);
    f.config.defaultTimezone = 'Europe/Berlin';
    f.advance(Date.parse(first) - +f.clock() - DAY);
    await f.enable({ dailyTime: '02:30' });
    await f.learn();
    await f.dreams.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.get()).digest, null);
    f.advance(Date.parse(next) - +f.clock());
    await f.tick();
    const view = await f.get();
    assert.equal(view.digest.applied, 2);
    f.advance(Date.parse(other) - +f.clock());
    f.open();
    await f.dreams.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual((await f.get()).digest, view.digest);
    assert.equal(f.calls.length, 2);
    f.config.globalPaused = true;
    f.advance(3 * DAY);
    await f.tick();
    assert.deepEqual((await f.get()).digest, view.digest);
    f.config.globalPaused = false;
    await f.tick();
    const now = await f.get();
    assert.equal(now.digest.at, f.clock().toISOString());
    assert.equal(now.digest.state, 'empty');
    assert.equal(f.calls.length, 2);
  }
});

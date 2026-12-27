#!/usr/bin/env node
// Offline, owner-authored synthetic data only. No model or network client.
// The scorer and fixture controls can run without importing the memory engine.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const params = process.argv.slice(2);
const selections = params.filter(arg => arg.startsWith('--fixture='));
assert.ok(selections.length <= 1, 'select one fixture');
const filename = selections[0]?.slice(10) ?? 'memory-blind.mjs';
assert.ok(['memory-blind.mjs', 'memory-blind.ru2.mjs'].includes(filename), 'unknown fixture');
const russianHoldout = filename === 'memory-blind.ru2.mjs';
const dataset = new URL('./fixtures/' + filename, import.meta.url);
const { stories } = await import(dataset.href);

const budgets = [1400, 512];
const groupSize = 3;
const base = Date.parse('2026-04-04T10:00:00Z');
const day = 86_400_000;
const route = { provider: 'local', model: 'offline' };
const hash = data => createHash('sha256').update(data).digest('hex');
const protocol = {
  protocol: 'memory-blind/1', budgets, node: process.version,
  fixture: hash(readFileSync(dataset)),
  evaluator: hash(readFileSync(new URL(import.meta.url))),
};
const round = value => Math.round(value * 10000) / 10000;
const ratio = (value, n) => n ? round(value / n) : null;
const norm = text => String(text).normalize('NFKC').toLowerCase().replaceAll('ё', 'е')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const contains = (text, key) => Boolean(norm(key)) && (' ' + norm(text) + ' ').includes(' ' + norm(key) + ' ');
const complete = (text, gold) => gold.need.every(key => contains(text, key))
  && (!gold.who || contains(text, gold.who));

// Only visible evidence bullets can earn credit. Do not match a source ID,
// date, provenance header, wrapper, role prefix or the query itself.
function bodyOf(line) {
  return line.replace(/^-\s+/u, '').replace(/^(?:\[[^\]\n]+\]\s*)+/u, '').trim();
}

function segmentsOf(line) {
  const [head, ...parts] = bodyOf(line).split(/\b(User|Dot|Assistant):\s*/giu);
  const segments = [{ text: head, voice: null }];
  for (let i = 0; i < parts.length; i += 2) {
    segments.push({ text: bodyOf(parts[i + 1].trim()), voice: parts[i].toLowerCase() === 'user' ? 'user' : 'assistant' });
  }
  return segments;
}

function score(question, rows, tokens) {
  const { gold, avoid } = question;
  const observed = rows.flatMap(r => segmentsOf(r.line).map(s => ({ ...s, source: r.source })));
  let bare = 0, lexical = 0, supported = 0, unbound = 0, conflictingVoice = 0;
  for (const fact of gold) {
    const expected = fact.voice === 'assistant' ? 'assistant' : 'user';
    if (observed.some(r => fact.need.every(key => contains(r.text, key)))) bare++;
    const visible = observed.filter(r => complete(r.text, fact));
    const withSource = visible.some(r => r.source === fact.turn && (!r.voice || r.voice === expected));
    if (visible.some(r => r.voice && r.voice !== expected)) conflictingVoice++;
    if (visible.length) lexical++;
    if (withSource) supported++;
    if (visible.length && !withSource) unbound++;
  }
  const rejected = avoid.filter(alt => observed.some(r => contains(r.text, alt.text)));
  const flags = [...new Set(rejected.map(x => x.type))].sort();
  const positive = gold.length > 0;
  const empty = rows.length === 0;
  const allText = positive && lexical === gold.length;
  const allSupported = positive && supported === gold.length;
  return {
    positive, facts: gold.length, bare, lexical, supported, unbound, conflictingVoice, allText, allSupported,
    strict: positive ? allSupported && !flags.length && !conflictingVoice : empty,
    flags, checkedAlternatives: avoid.length, wrong: rejected.length, empty,
    tokens, lines: rows.length, unmapped: rows.filter(r => !r.source).length,
  };
}

function prepare() {
  const groups = [], keys = new Set();
  assert.equal(stories.length % groupSize, 0);
  for (let offset = 0; offset < stories.length; offset += groupSize) {
    const threads = stories.slice(offset, offset + groupSize);
    const turns = [], questions = [];
    const scope = (index, label) => [offset + index, label].join('/');
    for (let s = 0; s < 4; s++) {
      for (const [i, story] of threads.entries()) {
        assert.equal(story.sessions.length, 4);
        const session = s * groupSize + i;
        for (const [j, [tag, user, assistant]] of story.sessions[s].entries()) {
          const source = scope(i, tag);
          assert.ok(!keys.has(source) && user && assistant, source);
          keys.add(source);
          turns.push({ id: 'exchange-' + turns.length, source, user, assistant,
            at: base + session * 4 * day + j * 180_000 });
        }
      }
    }
    const lookup = new Map(turns.map(t => [t.source, t]));
    for (const [i, thread] of threads.entries()) {
      for (const [q, original] of thread.questions.entries()) {
        const id = 'q' + String(1 + offset * 8 + i * 8 + q).padStart(3, '0');
        const question = { ...original, id, lang: thread.lang,
          gold: original.gold.map(f => ({ ...f, turn: scope(i, f.turn) })) };
        assert.equal(question.gold.length === 0, ['unknown', 'unsupported'].includes(question.kind), id);
        assert.equal(thread.lang === 'ru', /[а-яё]/iu.test(question.text), id);
        for (const gold of question.gold) {
          const source = lookup.get(gold.turn);
          assert.ok(source, id);
          const isBot = gold.voice === 'assistant';
          const speaker = isBot ? source.assistant : source.user;
          const other = isBot ? source.user : source.assistant;
          assert.ok(complete(speaker, gold), id + ' missing gold label');
          assert.ok(!complete(other, gold), id + ' ambiguous speaker');
          assert.ok(!complete(question.text, gold), id + ' answer duplicated by query');
          assert.equal(gold.voice === 'participant', Boolean(gold.who), id);
          assert.ok(gold.need.every(x => norm(x).length >= 3), id);
          if (question.kind === 'tail') {
            assert.ok(speaker.length >= 850 && speaker.indexOf(gold.need[0]) > 800, id);
          }
        }
        for (const alt of question.avoid) {
          assert.ok(turns.some(t => contains(t.user, alt.text) || contains(t.assistant, alt.text)),
            id + ' nonexistent distractor');
          assert.ok(!question.gold.some(f => {
            const t = lookup.get(f.turn);
            return contains(t[f.voice === 'assistant' ? 'assistant' : 'user'], alt.text);
          }), id + ' distractor inside target utterance');
        }
        if (question.kind === 'bridge') assert.ok(new Set(question.gold.map(f => f.turn)).size >= 2, id);
        questions.push(question);
      }
    }
    groups.push({ turns, questions });
  }
  const all = groups.flatMap(g => g.questions);
  assert.equal(new Set(all.map(q => q.id)).size, all.length);
  assert.equal(new Set(all.map(q => norm(q.text))).size, all.length);
  assert.equal(all.length, russianHoldout ? 48 : 96);
  if (russianHoldout) {
    assert.equal(all.filter(q => q.historyOf).length, 4);
    for (const q of all) {
      assert.equal(q.lang, 'ru');
      if (q.historyOf) {
        const pair = all.find(item => item.text === q.historyOf);
        assert.ok(pair && !pair.historyOf && pair.kind === q.kind);
        assert.deepEqual(pair.gold, q.gold);
        assert.deepEqual(pair.avoid, q.avoid);
        q.historyPair = pair.id;
      }
    }
  }
  const gold = all.flatMap(q => q.gold);
  assert.ok(gold.some(g => g.voice === 'assistant') && gold.some(g => g.voice === 'participant'));
  return groups;
}

function controls(groups) {
  const question = { gold: [{ turn: 'r1', need: ['Рыжая сова', '403'], who: 'Алла' }],
    avoid: [{ type: 'otherVoice', text: 'Татьяна' }, { type: 'superseded', text: '407' }] };
  const test = (line, source = 'r1') => score(question, [{ line: '- ' + line, source }], 10);
  const yes = '[2026-02-11 | note | id] Алла сказала «рыжая сова», номер 403.';
  assert.equal(test(yes).strict, true);
  assert.equal(test(yes, 'wrong').unbound, 1);
  assert.equal(test('User: ' + yes).strict, true);
  assert.equal(test('Dot: ' + yes).strict, false);
  assert.equal(test('User: Алла сказала. Dot: Рыжая сова 403.').strict, false);
  assert.equal(test('User: Рыжая сова 403.').bare, 1);
  assert.equal(test('User: Рыжая сова 403.').lexical, 0);
  assert.equal(test('User: [Алла Рыжая сова 403] Test').lexical, 0);
  assert.equal(test(yes, null).strict, false);
  assert.equal(test(yes.replace('Алла', 'Татьяна')).lexical, 0);
  assert.equal(test(yes.replace('403', '1403')).strict, false);
  assert.equal(test(yes.replace('сова', 'совами')).strict, false);
  assert.equal(test('[Алла | Рыжая сова | 403] Версия для проверки.').lexical, 0);
  assert.equal(test('[2026-04-07] [403 Алла Рыжая сова] User: Заголовок').strict, false);
  assert.equal(test(yes + ' Татьяна раньше выбрала 407.').wrong, 2);
  assert.equal(test(yes + ' Татьяна раньше выбрала 407.').strict, false);
  assert.equal(test('[Татьяна 407] ' + yes).strict, true);
  assert.equal(score(question, [], 0).strict, false);
  assert.equal(score({ gold: [], avoid: [] }, [], 0).strict, true);
  assert.equal(score({ gold: [], avoid: [] }, [{ line: '- шум' }], 1).strict, false);
  assert.equal(score(question, [{ line: '- Алла Рыжая сова', source: 'r1' },
    { line: '- 403', source: 'r1' }], 7).strict, false);
  let queries = 0, facts = 0, threats = 0;
  for (const { questions, turns } of groups) {
    for (const q of questions) {
      queries++;
      facts += q.gold.length;
      threats += q.avoid.length;
      const perfect = q.gold.map(g => {
        const source = turns.find(t => t.source === g.turn);
        const text = source[g.voice === 'assistant' ? 'assistant' : 'user'];
        return { source: source.source, line: '- [actor | date | id] ' + text };
      });
      assert.equal(score(q, perfect, perfect.length * 20).strict, true, q.id + ' positive control');
      const forged = perfect.map(x => ({ ...x, source: 'wrong' }));
      if (q.gold.length) {
        assert.equal(score(q, forged, 20).supported, 0);
        const hidden = q.gold.map(g => ({ source: g.turn, line: '- [' + [g.who, ...g.need].join(' ') + '] N/A' }));
        assert.equal(score(q, hidden, 20).lexical, 0, q.id + ' metadata leaked');
      }
      for (const alt of q.avoid) {
        const contaminated = [...perfect, { source: 'x', line: '- [other] ' + alt.text }];
        assert.equal(score(q, contaminated, 20).strict, false);
        assert.ok(score(q, contaminated, 20).flags.includes(alt.type));
      }
    }
  }
  return { queries, facts, threats, profiles: groups.length,
    sessions: stories.reduce((n, t) => n + t.sessions.length, 0),
    turns: groups.reduce((n, g) => n + g.turns.length, 0) };
}

function summarize(items) {
  const pos = items.filter(q => q.positive), neg = items.filter(q => !q.positive);
  const sum = (rows, field) => rows.reduce((n, r) => n + Number(r[field]), 0);
  const rate = (rows, field) => ratio(sum(rows, field), rows.length);
  const pressured = items.filter(r => r.checkedAlternatives > 0);
  const tokens = items.map(i => i.tokens).sort((a, b) => a - b);
  const facts = sum(pos, 'facts');
  return {
    queries: items.length, positive: pos.length, negative: neg.length,
    strictCount: sum(items, 'strict'), strictRate: rate(items, 'strict'),
    visibleComplete: rate(pos, 'allText'), sourcedComplete: rate(pos, 'allSupported'),
    cleanComplete: rate(pos, 'strict'), facts, bareRecall: ratio(sum(pos, 'bare'), facts),
    conflictingVoice: sum(pos, 'conflictingVoice'), visibleRecall: ratio(sum(pos, 'lexical'), facts),
    sourcedRecall: ratio(sum(pos, 'supported'), facts), visibleWithoutSource: sum(pos, 'unbound'),
    abstainWhenUnknown: rate(neg, 'empty'), emptyWhenKnown: rate(pos, 'empty'),
    questionsWithTraps: pressured.length, trapExposed: ratio(pressured.filter(q => q.wrong).length, pressured.length),
    exposures: Object.fromEntries(['alternative', 'otherVoice', 'superseded'].map(type => {
      const relevant = items.filter(q => q.categories.includes(type));
      return [type, { exposed: relevant.filter(q => q.flags.includes(type)).length, checked: relevant.length }];
    })),
    wrongAlternatives: sum(items, 'wrong'), checkedAlternatives: sum(items, 'checkedAlternatives'),
    unmappedLines: sum(items, 'unmapped'), lines: sum(items, 'lines'),
    tokens: { mean: ratio(sum(items, 'tokens'), items.length), p50: tokens[Math.ceil(tokens.length / 2) - 1],
      p95: tokens[Math.ceil(tokens.length * 0.95) - 1], max: tokens.at(-1),
      whenKnown: ratio(sum(pos, 'tokens'), pos.length), whenUnknown: ratio(sum(neg, 'tokens'), neg.length) },
  };
}

function split(items, field) {
  return Object.fromEntries([...new Set(items.map(item => item[field]))].sort().map(key =>
    [key, summarize(items.filter(item => item[field] === key))]));
}

async function run(groups, metadata, args) {
  const [{ SqliteDendremStore }, { AutoMemoryIngestor }, { BotMemoryService }, { DendremService }] = await Promise.all([
    import('../core/storage/sqlite-dendrem-store.js'), import('../core/memory/auto-memory-ingestor.js'),
    import('../core/memory/bot-memory-service.js'), import('../core/memory/dendrem-service.js'),
  ]);
  const items = [];
  for (const budget of budgets) {
    for (const [profile, { turns, questions }] of groups.entries()) {
      // Reconstruct from scratch for each query. Trial order, lookup caches
      // and read counters cannot expose earlier questions or answers.
      for (const question of questions) {
        const bot = { id: 'dot-' + profile, status: 'active', memoryScope: {
          allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
          lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 90,
        } };
        let now = base;
        const clock = () => new Date(now);
        const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:', clock });
        try {
          const ingestor = new AutoMemoryIngestor({ clock, sqliteStore,
            botMemory: new BotMemoryService(sqliteStore, { clock }), dendrem: new DendremService(sqliteStore, { clock }) });
          const ids = new Map(), runs = new Map();
          let ingested = 0;
          for (const turn of turns) {
            now = turn.at;
            const result = await ingestor.ingestTurn({ bot, route, runId: turn.id, source: 'user_chat',
              trustedUserText: true, userText: turn.user, assistantText: turn.assistant });
            runs.set(turn.id, turn.source);
            if (result.episodicId) {
              ingested++;
              ids.set(result.episodicId, turn.source);
            }
          }
          now = base + 48 * day;
          const block = await ingestor.buildPromptMemoryBlock({ bot, route, maxTokens: budget, queryText: question.text });
          assert.ok(!Object.hasOwn(block.stats, 'memoryUnavailable'),
            'memory unavailable at ' + question.id + ' / ' + budget + '. Discard this run.');
          const tokens = block.stats.tokenEstimate;
          const lines = block.markdown.split('\n').filter(line => line.startsWith('- '));
          assert.ok(Number.isInteger(tokens) && tokens >= 0 && tokens <= budget, 'token budget unavailable or exceeded');
          assert.equal(block.evidenceIds.length, lines.length, 'evidence metadata and rendered lines differ');
          assert.equal(lines.length === 0, !block.markdown.trim(), 'unknown memory rendering');
          assert.equal(tokens === 0, lines.length === 0, 'token metadata and rendered evidence disagree');
          const rows = lines.map((line, index) => {
            const id = block.evidenceIds[index];
            const source = ids.get(id) ?? runs.get(sqliteStore.getEdgeRaw(id)?.provenance?.runId) ?? null;
            return { source, line };
          });
          items.push({ id: question.id, profile, kind: question.kind, lang: question.lang, budget, ingested,
            ...(russianHoldout ? { wording: question.historyPair ? 'history' : 'ordinary',
              short: !question.historyPair && norm(question.text).split(' ').length <= 6,
              historyPair: question.historyPair ?? null } : {}),
            categories: [...new Set(question.avoid.map(a => a.type))].sort(), ...score(question, rows, tokens),
            ...(args.includes('--audit') ? { audit: rows.map(r => ({ source: r.source, text: bodyOf(r.line) })) } : {}) });
        } finally { sqliteStore.close(); }
      }
    }
  }
  const summary = Object.fromEntries(budgets.map(budget => {
    const rows = items.filter(r => r.budget === budget);
    return [budget, { overall: summarize(rows), language: split(rows, 'lang'), kind: split(rows, 'kind'),
      ...(russianHoldout ? { wording: split(rows, 'wording'), short: summarize(rows.filter(r => r.short)),
        ordinaryPairs: summarize(rows.filter(r => rows.some(other => other.historyPair === r.id))) } : {}) }];
  }));
  const revision = args.find(arg => arg.startsWith('--revision='))?.slice(11) || 'unlabelled';
  return { protocol, revision, metadata, summary, items };
}

function compare(groups, left, right) {
  const a = JSON.parse(readFileSync(left, 'utf8')), b = JSON.parse(readFileSync(right, 'utf8'));
  const questions = groups.flatMap(g => g.questions);
  for (const report of [a, b]) {
    assert.deepEqual(report.protocol, protocol, 'the evaluator, fixture, budgets and Node version must agree');
    assert.equal(report.items.length, questions.length * budgets.length);
    for (const [index, row] of report.items.entries()) {
      const question = questions[index % questions.length];
      assert.equal(row.id, question.id);
      assert.equal(row.kind, question.kind);
      assert.equal(row.lang, question.lang);
      assert.equal(row.facts, question.gold.length);
      assert.equal(row.checkedAlternatives, question.avoid.length);
      assert.equal(row.budget, budgets[Math.floor(index / questions.length)]);
      assert.equal(row.positive, Boolean(row.facts));
      assert.equal(row.strict, row.positive ? row.allSupported && row.wrong === 0 && !row.conflictingVoice : row.empty);
    }
    for (const budget of budgets) {
      assert.deepEqual(report.summary[budget].overall, summarize(report.items.filter(i => i.budget === budget)));
    }
  }
  const paired = Object.fromEntries(budgets.map(budget => {
    const references = a.items.filter(r => r.budget === budget);
    const candidates = b.items.filter(r => r.budget === budget);
    const changed = (field, was, now) => candidates.filter((row, i) =>
      references[i][field] === was && row[field] === now).map(row => row.id);
    return [budget, {
      before: summarize(references), after: summarize(candidates),
      strictGains: changed('strict', false, true), strictLosses: changed('strict', true, false),
      visibleGains: changed('allText', false, true), visibleLosses: changed('allText', true, false),
      newDistractors: candidates.filter((r, i) => r.wrong > references[i].wrong).map(r => r.id),
      fewerDistractors: candidates.filter((r, i) => r.wrong < references[i].wrong).map(r => r.id),
      language: { before: split(references, 'lang'), after: split(candidates, 'lang') },
      kind: { before: split(references, 'kind'), after: split(candidates, 'kind') },
    }];
  }));
  return { protocol, baseline: a.revision, candidate: b.revision, paired };
}

const args = params.filter(arg => !arg.startsWith('--fixture='));
const groups = prepare();
const metadata = controls(groups);
let report;
if (args.length === 1 && args[0] === '--self-test') {
  report = { protocol, metadata, controls: 'ok' };
} else if (args.length === 3 && args[0] === '--compare') {
  report = compare(groups, args[1], args[2]);
} else {
  assert.ok(args.every(arg => arg === '--audit' || /^--revision=[a-f0-9]{7,40}$/u.test(arg)), 'invalid argument');
  report = await run(groups, metadata, args);
}
process.stdout.write(JSON.stringify(report, null, 2) + '\n');

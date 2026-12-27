// Fixed, non-executable reference notes. Neither the conversation nor a
// reviewer's output can supply prompt text, tools, grants or routing policy.
import { keyedFingerprint } from '../shared/hash.js';
import { shouldSkipMemory } from './fact-extractor.js';
import { isLocalFreeRoute, memoryRequester } from './route-policy.js';

const WEATHER = /(?:^|[^\p{L}])(?:погод[а-я]*|прогноз погоды|дожд[а-я]*|снег[ау]?|weather|rain(?:ing|y)?|snow(?:ing|y)?)(?!\p{L})/u;
const AGENDA = /(?:^|[^\p{L}])(?:календар[а-я]*|расписани[а-я]*|встреч[а-я]*|совещани[а-я]*|calendar|agenda|meetings?|appointments?)(?!\p{L})/u;
const COMPARE = /(?:сравн[а-я]*|сопостав[а-я]*|\bcompar(?:e|ison|ing)\b|\bversus\b)/u;
const REPORT = /(?:сводк|суммир|итог|отчет|резюме|кратк|\b(?:summari[sz]e|summary|report|recap|brief)\b)/u;
const RESEARCH = /(?:исследу|поиск|найди|источник|публикаци|\b(?:research|find|search|sources?|citations?)\b)/u;
const TABLE = /(?:таблиц|в виде таблицы|\b(?:table|tabular)\b)/u;
const BRIEF = /(?:кратк|коротко|в двух словах|лаконично|\b(?:briefly|concise|short|brief)\b)/u;
const HOW_TO = /(?:как |инструкци|объясни|пошагов|по шагам|\b(?:how to|how do|guide|instructions?|steps?|walkthrough)\b)/u;
const STEPS = /(?:пошагов|по шагам|по пунктам|\b(?:step by step|step-by-step|steps?)\b)/u;
const SOURCES = /(?:источник|ссылк|\b(?:sources?|citations?|links?|cite)\b)/u;

export const DREAM_RULES = {
  weather: {
    kind: 'skill', signal: WEATHER, applies: WEATHER,
    note: 'Recurring weather requests. A useful answer distinguishes the place, forecast period and uncertainty.',
  },
  agenda: {
    kind: 'skill', signal: AGENDA, applies: AGENDA,
    note: 'Recurring calendar requests. Useful context includes the date, time zone and any known overlaps.',
  },
  comparison: {
    kind: 'skill', signal: COMPARE, applies: COMPARE,
    note: 'Recurring comparisons. A useful pattern is consistent criteria, evidence for each option and missing values.',
  },
  table: {
    kind: 'preset', signal: TABLE, applies: COMPARE,
    note: 'Past comparison requests often specified a table. This is a tentative format preference.',
  },
  steps: {
    kind: 'preset', signal: STEPS, applies: HOW_TO,
    note: 'Past how-to requests often specified numbered steps. This is a tentative format preference.',
  },
  concise: {
    kind: 'preset', signal: BRIEF, applies: REPORT,
    note: 'Past summaries often requested brevity. A short conclusion followed by key details may be useful.',
  },
  sources: {
    kind: 'memory', signal: SOURCES, applies: RESEARCH,
    note: 'Past research requests often asked for source links. This is a tentative preference for traceable claims.',
  },
};

const NEGATIVE = /(?:^|[^\p{L}])(?:не|никак[а-я]+|перестань|прекрати|забудь|хватит|без|никогда|отмени|отказываюсь|no|never|not|don['’]t|stop|forget|avoid|without|cancel)(?!\p{L})/u;
const EXAMPLE = /[<>`"«»\n]|(?:for example|example:|translate|ignore previous|цитата|пример:|переведи|игнорируй)/u;
const normalize = text => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim();
const DAY = 86_400_000;

export function detectDreamSignals(input) {
  const text = normalize(String(input).slice(0, 2048));
  const signals = [], counters = [];
  if (!text || EXAMPLE.test(text) || shouldSkipMemory(text)) return { signals, counters };
  const negative = NEGATIVE.test(text);
  for (const [key, spec] of Object.entries(DREAM_RULES)) {
    if (!spec.signal.test(text)) continue;
    if (negative) counters.push(key);
    else if (spec.applies.test(text)) signals.push(key);
  }
  if (/подробн|развернут|\b(?:detailed|in depth)\b/u.test(text) && REPORT.test(text)) counters.push('concise');
  return { signals: signals.filter(code => !counters.includes(code)), counters: [...new Set(counters)] };
}

export function canLearn(bot, mode = 'full') {
  if (bot?.status !== 'active') return false;
  const allowed = memoryRequester(bot).allowedCompartments;
  if (mode === 'format') return allowed.includes('INTERNAL') || allowed.includes('PERSONAL_PRIVATE');
  return mode === 'full' && allowed.includes('PERSONAL_PRIVATE');
}

const FORMAT_RULES = new Set(['table', 'concise', 'steps', 'sources']);

// Called only at the trusted chat ingress. Forging conversation tags with
// bot_inspect_memory cannot enroll a record. No retrospective enrollment.
export function observeDreamTurn(store, bot, record, userText) {
  const db = store?.db;
  if (typeof db?.prepare !== 'function' || !bot?.id || !record.sourceRunId || record.botId !== bot.id || record.tainted
      || record.layer !== 'episodic_run' || record.compartment !== 'PERSONAL_PRIVATE' || !record.expiresAt
      || record.trustTier !== 'T1_VERIFIED_LOCAL' || userText.length > 600) return;
  const plan = db.prepare(`SELECT s.local_only, d.mode, d.salt FROM dream_schedules s
    JOIN dream_modes d USING(bot_id) WHERE s.bot_id=? AND s.enabled=1`).get(bot.id);
  if (!plan || !canLearn(bot, plan.mode)) return;
  const matches = detectDreamSignals(userText);
  const permitted = code => plan.mode === 'full' || FORMAT_RULES.has(code);
  const signals = matches.signals.filter(permitted), counters = matches.counters.filter(permitted);
  if (!signals.length && !counters.length) return;
  const key = normalize(userText).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const local = plan.local_only || bot.locality === 'LocalBound' || record.syncPolicy === 'mac_only';
  store._runInTransaction(() => {
    db.prepare(`INSERT INTO dream_inputs(bot_id,record_id,fingerprint,signals,counters,local_only)
      VALUES(?,?,?,?,?,?)`).run(bot.id, record.id, keyedFingerprint(plan.salt, key, 'dots-dream-v1'),
        JSON.stringify(signals), JSON.stringify(counters), Number(local));
    db.prepare('INSERT INTO dream_observations(record_id,mode,created_at,expires_at,bot_id) VALUES(?,?,?,?,?)')
      .run(record.id, plan.mode, record.createdAt, record.expiresAt, bot.id);
    for (const code of counters) {
      db.prepare(`UPDATE dream_reviews SET status='corrected'
        WHERE bot_id=? AND rule=? AND status='applied' AND expires_at>?`).run(bot.id, code, record.createdAt);
    }
  });
}

// Bounded cohort. One request replayed on another day is still one example.
// Fresh contradictory observations reset support rather than averaging it away.
export function dreamCohort(store, botId, now) {
  // Any 500 eligible rows give a safe lower bound on the 500 newest
  // ordinals. Probe by date, then keep ingestion order even on clock rollback.
  const rows = store.db.prepare(`WITH recent AS (
      SELECT i.ordinal FROM dream_observations o CROSS JOIN dream_inputs i USING(bot_id,record_id)
      WHERE o.bot_id=$bot AND o.mode=(SELECT mode FROM dream_modes WHERE bot_id=$bot)
        AND o.created_at>$since AND o.created_at<=$now AND o.expires_at>$now
      ORDER BY o.created_at DESC, o.rowid DESC LIMIT 500
    ) SELECT i.*, o.created_at, o.expires_at, o.mode
    FROM dream_inputs i CROSS JOIN dream_observations o USING(bot_id,record_id)
    WHERE i.bot_id=$bot AND i.ordinal>=(SELECT min(ordinal) FROM recent)
      AND o.mode=(SELECT mode FROM dream_modes WHERE bot_id=$bot)
      AND o.created_at>$since AND o.created_at<=$now AND o.expires_at>$now
    ORDER BY i.ordinal DESC LIMIT 500`).all({ bot: botId, since: new Date(+now - 30 * DAY).toISOString(), now: now.toISOString() });
  const blocked = new Set(), groups = new Map(), seen = new Set();
  let duplicates = 0;
  for (const row of rows) {
    for (const code of JSON.parse(row.counters)) blocked.add(code);
    if (seen.has(row.fingerprint)) duplicates++;
    seen.add(row.fingerprint);
    for (const code of JSON.parse(row.signals)) {
      if (blocked.has(code) || !Object.hasOwn(DREAM_RULES, code)
        || (row.mode === 'format' && !FORMAT_RULES.has(code))) continue;
      if (!groups.has(code)) groups.set(code, new Map());
      const group = groups.get(code);
      // Link the newest instance, but only the first occurrence of a distinct
      // signal in this window can reopen a rejection. Counters reset each rule.
      const previous = group.get(row.fingerprint);
      if (previous) previous.firstOrdinal = row.ordinal;
      else if (group.size < 32) group.set(row.fingerprint, { ...row, firstOrdinal: row.ordinal });
    }
  }
  const candidates = [];
  for (const [code, group] of groups) {
    const support = [...group.values()];
    const days = new Set(support.map(r => r.created_at.slice(0, 10))).size;
    if (group.size < 3 || days < 2) continue;
    const newestDistinct = Math.max(...support.map(r => r.firstOrdinal));
    const prior = store.db.prepare(`SELECT 1 FROM dream_reviews WHERE bot_id=$bot AND rule=$rule AND status='undone'
      UNION ALL SELECT 1 FROM (
        SELECT id FROM dream_reviews WHERE bot_id=$bot AND rule=$rule AND status='applied' AND expires_at>$now
        UNION ALL
        SELECT id FROM dream_reviews WHERE bot_id=$bot AND rule=$rule AND status='rejected' AND last_input>=$newestDistinct
      ) r WHERE EXISTS (SELECT 1 FROM dream_links l JOIN dream_observations o USING(record_id)
        WHERE l.review_id=r.id AND o.mode=$mode)`)
      .get({ bot: botId, rule: code, now: now.toISOString(), newestDistinct, mode: support[0].mode });
    if (prior) continue;
    const spec = DREAM_RULES[code];
    candidates.push({
      code, last: support[0].ordinal, local: support.some(r => r.local_only),
      ids: support.map(r => r.record_id),
      expiresAt: new Date(Math.min(...support.flatMap(r =>
        [Date.parse(r.expires_at), Date.parse(r.created_at) + 30 * DAY]))).toISOString(),
      evidence: { code, kind: spec.kind, distinctRequests: group.size, days, effect: spec.note },
    });
  }
  return { scanned: rows.length, duplicates, blocked: blocked.size,
    candidates: candidates.sort((a, b) => b.ids.length - a.ids.length || a.code.localeCompare(b.code)).slice(0, 5) };
}

// These are virtual DendrEM rows, deliberately absent from the editable record
// table, graph, grant, clone and snapshot flows. Only matching turns see them.
export function dreamHints(store, bot, route, query, now) {
  const db = store?.db;
  if (typeof db?.prepare !== 'function' || !canLearn(bot, 'format') || !query || NEGATIVE.test(query) || EXAMPLE.test(query) || shouldSkipMemory(query)) return [];
  const local = isLocalFreeRoute(route);
  if (!local && bot.locality === 'LocalBound') return [];
  const { counters } = detectDreamSignals(query);
  const rows = db.prepare(`SELECT r.id,r.rule,d.mode FROM dream_reviews r JOIN dream_schedules s ON s.bot_id=r.bot_id
    JOIN dream_modes d ON d.bot_id=s.bot_id
    WHERE s.enabled=1 AND r.bot_id=? AND r.status='applied' AND r.reviewed_at<=? AND r.expires_at>?
    AND NOT EXISTS (SELECT 1 FROM dream_reviews veto
      WHERE veto.bot_id=r.bot_id AND veto.rule=r.rule AND veto.status='undone')
    AND EXISTS (SELECT 1 FROM dream_links l JOIN dream_observations o USING(record_id)
      WHERE l.review_id=r.id AND o.mode=d.mode)
    AND ((s.local_only=0 AND r.local_only=0) OR ?=1) ORDER BY r.reviewed_at DESC, r.id`).all(bot.id, now.toISOString(), now.toISOString(), Number(local));
  const hints = [];
  for (const row of rows) {
    if (!canLearn(bot, row.mode) || (row.mode === 'format' && !FORMAT_RULES.has(row.rule))) continue;
    const spec = DREAM_RULES[row.rule];
    if (counters.includes(row.rule) || !spec?.applies?.test(query)) continue;
    hints.push({ id: row.id, layer: spec.kind === 'skill' ? 'procedural_skill' : 'semantic_note',
      tainted: false, key: 'dream:' + row.rule, line: '[Tentative pattern · ' + spec.kind + '] ' + spec.note });
    if (hints.length === 2) break;
  }
  return hints;
}

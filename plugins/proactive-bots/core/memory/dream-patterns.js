// Fixed, non-executable reference notes. Neither the conversation nor a
// reviewer's output can supply prompt text, tools, grants or routing policy.
import { sha256Hex } from '../shared/hash.js';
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

export function canLearn(bot) {
  return bot?.status === 'active' && memoryRequester(bot).allowedCompartments.includes('PERSONAL_PRIVATE');
}

// Called only at the trusted chat ingress. Forging conversation tags with
// bot_inspect_memory cannot enroll a record. No retrospective enrollment.
export function observeDreamTurn(store, bot, record, userText) {
  const db = store?.db;
  if (typeof db?.prepare !== 'function' || !canLearn(bot) || !record.sourceRunId || record.botId !== bot.id || record.tainted
      || record.trustTier !== 'T1_VERIFIED_LOCAL' || userText.length > 600) return;
  const plan = db.prepare('SELECT local_only FROM dream_schedules WHERE bot_id=? AND enabled=1').get(bot.id);
  if (!plan) return;
  const { signals, counters } = detectDreamSignals(userText);
  if (!signals.length && !counters.length) return;
  const key = normalize(userText).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  db.prepare(`INSERT INTO dream_inputs(bot_id,record_id,fingerprint,signals,counters,local_only)
    VALUES(?,?,?,?,?,?)`).run(bot.id, record.id, sha256Hex([bot.id, key]), JSON.stringify(signals),
      JSON.stringify(counters), Number(plan.local_only || bot.locality === 'LocalBound'));
  for (const code of counters) {
    db.prepare(`UPDATE dream_reviews SET status='corrected'
      WHERE bot_id=? AND rule=? AND status='applied'`).run(bot.id, code);
  }
}

// Bounded cohort. One request replayed on another day is still one example.
// Fresh contradictory observations reset support rather than averaging it away.
export function dreamCohort(store, botId, now) {
  const rows = store.db.prepare(`SELECT i.*, m.created_at, m.expires_at, m.source_run_id, m.sync_policy
    FROM dream_inputs i JOIN bot_memory_records m ON m.id=i.record_id AND m.bot_id=i.bot_id
    WHERE i.bot_id=? AND m.created_at>? AND m.created_at<=? AND m.expires_at>?
    AND m.layer='episodic_run' AND m.trust_tier='T1_VERIFIED_LOCAL' AND m.tainted=0
    AND m.compartment='PERSONAL_PRIVATE'
    AND NOT EXISTS (SELECT 1 FROM memory_suppressions s WHERE s.kind='record' AND s.target_id=m.id)
    ORDER BY i.ordinal DESC LIMIT 500`).all(botId, new Date(+now - 30 * DAY).toISOString(),
      now.toISOString(), now.toISOString());
  const blocked = new Set(), groups = new Map(), seen = new Set();
  let duplicates = 0;
  for (const row of rows) {
    for (const code of JSON.parse(row.counters)) blocked.add(code);
    if (seen.has(row.fingerprint)) duplicates++;
    seen.add(row.fingerprint);
    for (const code of JSON.parse(row.signals)) {
      if (blocked.has(code) || !Object.hasOwn(DREAM_RULES, code)) continue;
      if (!groups.has(code)) groups.set(code, new Map());
      const group = groups.get(code);
      if (group.size < 32 && !group.has(row.fingerprint)) group.set(row.fingerprint, row);
    }
  }
  const candidates = [];
  for (const [code, group] of groups) {
    const support = [...group.values()];
    const days = new Set(support.map(r => r.created_at.slice(0, 10))).size;
    if (group.size < 3 || days < 2) continue;
    const last = support[0].ordinal;
    const prior = store.db.prepare(`SELECT 1 FROM dream_reviews WHERE bot_id=? AND rule=?
      AND (status='undone' OR (status='applied' AND expires_at>?) OR (status='rejected' AND last_input>=?))`)
      .get(botId, code, now.toISOString(), last);
    if (prior) continue;
    const spec = DREAM_RULES[code];
    candidates.push({
      code, last, local: support.some(r => r.local_only || r.sync_policy === 'mac_only'),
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
  if (typeof db?.prepare !== 'function' || !canLearn(bot) || !query || NEGATIVE.test(query) || EXAMPLE.test(query) || shouldSkipMemory(query)) return [];
  const local = isLocalFreeRoute(route);
  if (!local && bot.locality === 'LocalBound') return [];
  const { counters } = detectDreamSignals(query);
  const rows = db.prepare(`SELECT r.id,r.rule FROM dream_reviews r JOIN dream_schedules s ON s.bot_id=r.bot_id
    WHERE s.enabled=1 AND r.bot_id=? AND r.status='applied' AND r.expires_at>?
    AND ((s.local_only=0 AND r.local_only=0) OR ?=1) ORDER BY r.reviewed_at DESC, r.id`).all(bot.id, now.toISOString(), Number(local));
  const hints = [];
  for (const row of rows) {
    const spec = DREAM_RULES[row.rule];
    if (counters.includes(row.rule) || !spec?.applies?.test(query)) continue;
    hints.push({ id: row.id, layer: spec.kind === 'skill' ? 'procedural_skill' : 'semantic_note',
      tainted: false, key: 'dream:' + row.rule, line: '[Tentative pattern · ' + spec.kind + '] ' + spec.note });
    if (hints.length === 2) break;
  }
  return hints;
}

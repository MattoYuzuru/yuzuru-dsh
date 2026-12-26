/**
 * Select prompt evidence before rendering it. Search scores nominate candidates,
 * but a vector collision, recency or importance alone cannot establish relevance.
 */
import { dreamHints } from './dream-patterns.js';
import { shouldBypassMemory } from './fact-extractor.js';
import { deadlineSlot, requestedDeadline } from './named-deadline.js';
import { aboutOwner, ownerObservations, contextualQuestion, rankEvidence } from './recall-policy.js';
import { estimateTokens } from '../shared/hash.js';
import { propagateTaint, visibleInPrompt } from './dendrem-service.js';
import { buildInjectPlan, formatRecallBlock, needsPersonalMemory } from './inject-plan.js';
import { isLocalFreeRoute, memoryRequester } from './route-policy.js';

const MAX_RECORDS = 8;
const DAY_MS = 86_400_000;
const GREETING = /^(?:hi|hey|hello|привет|здравствуй(?:те)?)[\s!.,?]*$/u;
const CONTINUATION = /(?:this topic|our current project|текущ[а-я]* проект|этой теме|продолжим|продолжай)/u;
const HISTORY = /(?:обсужда|разговарива|говорили|решили|в прошлый раз|переписк|вчера|на прошлой неделе|discuss|talked|said|yesterday|last (?:time|week)|conversation|ты (?:советовал|предлагал|рекомендовал)|\byou (?:recommended|suggested|told me|gave me|advised)\b)/u;
const MEAL = /(?:^|[^\p{L}])(?:ужин|обед|завтрак|поесть|приготовить|блюд|\b(?:dinner|lunch|breakfast|meal|cook)\b)/u;
const FOOD_PREFERENCE = /(?:не ем|веган|вегетариан|диет|питан|кухн|мяс|рыб|морепродукт|молочн|глютен|лактоз|арахис|\b(?:eat|food|cuisine|vegetarian|vegan|diet|meat|fish|seafood|dairy|gluten|lactose|peanuts?)\b)/u;
const PROFILE = /(?:обо мне|про меня|about me|кто я|who am i)/u;
const STOP_WORDS = new Set((`
  i me mine my our ours us we you your what s whats who which whose when where how why that this these it the a an
  did do does have had is am are was were been be to at of from in on for by and about with can could would please
  tell show give check update remind recall remember know earlier last time week day today yesterday before talked
  talk said discuss discussed conversation decided previously recently current currently recent again there don not
  я у меня мне мой моя мою мои моих моим моими моего моей моем мое моему мной мы наш наши наша наше нашу нашем
  наших нашего нас нам ты тебе что чему о об обо чем кто как какой какая какие какое какую где когда это этот
  этого по из про с со для или и на не то же в за к ли было был были есть там сейчас еще пожалуйста расскажи
  знаешь напомни вспомни помнишь покажи проверь обнови вчера позавчера сегодня раньше недавно последний прошлый
  раз прошлой неделе говорили говорил говорила разговаривали обсуждали обсуждение решили текущий текущему текущем
`).trim().split(/\s+/));

// Keep structural attributes separate from named topics. In "my project Aurora",
// a project alone is not evidence about Aurora. Prefixes also drive FTS recall.
const ATTRIBUTES = {
  name_is: ['зовут', 'имя', 'имени', 'name'],
  works_on: ['проект', 'project'],
  works_at: ['работаю', 'работаешь', 'работодатель', 'employer', 'workplace', 'work'],
  studies_at: ['учусь', 'учеб', 'универ', 'вуз', 'study', 'studies', 'university', 'college'],
  lives_in: ['живу', 'жительств', 'прожива', 'live', 'reside', 'hometown'],
  timezone_is: ['часовой', 'пояс', 'timezone'],
  relationship: ['девушк', 'парень', 'жену', 'жена', 'муж', 'girlfriend', 'boyfriend', 'wife', 'husband'],
  prefers: ['предпоч', 'любим', 'люблю', 'нравится', 'prefer', 'like', 'favorite', 'favourite'],
  dislikes: ['ненавиж', 'dislike', 'hate'],
  academic_event: ['экзамен', 'дедлайн', 'зачет', 'оценк', 'exam', 'grade', 'deadline'],
  commitment: ['обеща', 'обязательств', 'напоминан', 'забыть', 'commitment', 'promise', 'reminder', 'forget'],
  diet_is: ['диет', 'diet'],
};

function normalize(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
}

function words(text) {
  return normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

function stem(word) {
  if (word.startsWith('вотчлист')) return 'watchlist';
  // Nouns ending in a vowel + й change that й in oblique cases
  // (чай/чая, музей/музея). Match the nominative rather than a 2-letter prefix.
  const oblique = /^([а-я]+[аеоу])(?:я|ю|ем)$/u.exec(word);
  if (oblique && oblique[1].length >= 2) return oblique[1] + 'й';
  const base = word.replace(/(?:иями|ами|ями|ыми|ого|ому|ой|ах|ях|ов|ей|ом|ем|ам|ям|ую|ая|ия|а|е|у|ы|и|ю)$/u, '');
  return base.length >= 4 ? base : word;
}

function timeWindow(query, now, zone) {
  const explicit = query.match(/\d{4}-\d{2}-\d{2}/u)?.[0];
  const lastWeek = /last week|на прошлой неделе/u.test(query);
  const offset = /позавчера|day before yesterday/u.test(query) ? 2 : /вчера|yesterday/u.test(query) ? 1 : 0;
  if (!explicit && !lastWeek && !offset && !(/today|сегодня/u.test(query) && HISTORY.test(query))) return null;

  // Resolve local midnights independently so a DST day can span 23 or 25 hours.
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const wallTime = date => {
    const parts = Object.fromEntries(formatter.formatToParts(date).map(p => [p.type, Number(p.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  };
  const midnight = day => {
    let ms = day;
    for (let i = 0; i < 2; i++) ms += day - wallTime(ms);
    return new Date(ms).toISOString();
  };
  let start = explicit ? Date.parse(explicit) : Math.floor(wallTime(now) / DAY_MS) * DAY_MS - offset * DAY_MS;
  if (!Number.isFinite(start)) return null;
  if (lastWeek) start -= (7 + (new Date(start).getUTCDay() + 6) % 7) * DAY_MS;
  const end = start + (lastWeek ? 7 : 1) * DAY_MS;
  return {
    createdFrom: midnight(start), createdBefore: midnight(end),
    firstDay: new Date(start).toISOString().slice(0, 10), endDay: new Date(end).toISOString().slice(0, 10),
  };
}

function analyze(query, now, zone, raw) {
  const deadlineKey = requestedDeadline(query);
  if (deadlineKey) {
    // Product names often differ by just one digit. Match the complete label
    // before top-k truncation instead of guessing from shared words.
    return { deadlineKey, topics: new Set(), attributes: new Set(['academic_event']),
      terms: ['deadline', 'дедлайн'], pins: false, history: false };
  }
  if (GREETING.test(query)) {
    return { topics: new Set(), attributes: new Set(), terms: [], pins: true };
  }
  const window = timeWindow(query, now, zone);
  const history = Boolean(window || HISTORY.test(query) || /what did i promise|что я обещал|(?:did you|you previously) (?:say|recommend|suggest|tell|give)|ты (?:посоветовал|сказал|дал|предложил)/u.test(query));
  const pendingReminders = !history && /напоминани|reminders?|pending|активн/u.test(query);
  const attributes = new Set();
  const topics = new Set();
  for (const word of words(query.replace(/\d{4}-\d{2}-\d{2}/gu, ' '))) {
    if (STOP_WORDS.has(word) || word.length < 2) continue;
    const attr = Object.keys(ATTRIBUTES).find(key => ATTRIBUTES[key].some(prefix => word.startsWith(prefix)));
    if (attr) attributes.add(attr);
    else topics.add(stem(word));
    if (topics.size >= 12) break;
  }
  if (/не люблю|не нравится|don['’]t like|do not like/u.test(query)) {
    attributes.delete('prefers');
    attributes.add('dislikes');
  }
  if (topics.size > 1 && (attributes.has('prefers') || attributes.has('dislikes'))) {
    for (const descriptor of ['сорт', 'марка', 'тип', 'вид', 'brand', 'type', 'kind']) topics.delete(descriptor);
  }
  if (attributes.has('commitment')) {
    for (const word of topics) if (/^(?:активн|незакрыт|открыт|остал|pending|active|outstanding)/u.test(word)) topics.delete(word);
  }
  if (attributes.has('relationship')) attributes.delete('name_is');
  const profile = PROFILE.test(query);
  const meal = !history && MEAL.test(query);
  if (meal) {
    // Mealtime preferences are useful even when the dish and the dietary
    // restriction share no keywords. Do not recall unrelated likes or dislikes.
    return { topics: new Set(), attributes: new Set(['diet_is', 'prefers', 'dislikes']),
      terms: [], pins: false, profile: false, history, window, meal };
  }
  const pins = CONTINUATION.test(query) || (profile && !topics.size);
  const terms = topics.size ? [...topics] : [...attributes].flatMap(a => ATTRIBUTES[a]);
  if (topics.has('watchlist')) terms.push('вотчлист');
  // A named topic in a direct question should not silently match a different
  // one just because the two share a generic word. Ignore sentence initials.
  const names = new Set();
  for (const match of raw.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!/^\p{Lu}/u.test(match[0]) || !match.index || /[.!?]\s*$/u.test(raw.slice(0, match.index))) continue;
    const token = stem(normalize(match[0]));
    if (topics.has(token) && token.length > 1) names.add(token);
  }
  return { topics, names, attributes, terms, profile, pins, history, window, pendingReminders,
    owner: !history && aboutOwner(query) };
}

function permitted(item, requester, local, now) {
  if (!visibleInPrompt(item) || item.status === 'disputed' || item.expiredAt) return false;
  if (item.createdAt && Date.parse(item.createdAt) > now.getTime()) return false;
  if (item.expiresAt && Date.parse(item.expiresAt) <= now.getTime()) return false;
  if (item.validFrom && Date.parse(item.validFrom) > now.getTime()) return false;
  if (!requester.allowedCompartments.includes(item.compartment)) return false;
  return local || (item.syncPolicy !== 'mac_only' && item.compartment !== 'CONFIDENTIAL_NDA');
}

function clip(value, maxLength) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  return text.length <= maxLength ? text : text.slice(0, maxLength - 1).trimEnd() + '…';
}

function excerpt(text, matches, size = 360) {
  const clean = String(text).replace(/\s+/gu, ' ').trim();
  if (clean.length <= size || !matches.length) return clip(clean, size);
  const normalized = normalize(clean);
  const positions = matches.map(term => normalized.indexOf(term)).filter(pos => pos >= 0);
  const start = positions.length ? Math.max(0, Math.min(...positions) - Math.floor(size / 3)) : 0;
  return clip((start ? '…' : '') + clean.slice(start), size);
}

// Do not lose the facts preceding a follow-up question in the same user
// message. A request by itself, or a quote inside a question, proves nothing.
function observations(text) {
  if (!text || !text.includes('?')) return text;
  return text.split(/(?<=[.!?])\s+/u)
    .filter(part => !part.includes('?') && !/[«»"“”]/u.test(part)
      && !/^(?:what|when|who|why|where|how|if|suppose|представь|если|что|как|где|когда)\s/iu.test(part))
    .join(' ');
}

function evidence(item, intent, summaryDay = null) {
  const layer = item.layer ?? 'life_graph';
  const graph = layer === 'life_graph';
  const episode = layer === 'episodic_run';
  const at = summaryDay ?? item.createdAt ?? item.provenance?.observedAt ?? item.updatedAt;
  const tags = item.tags ?? [];
  if (tags.includes('auto_digest') || tags.includes('rolling_context') || item.id.startsWith('mem_digest_')) return;
  if (tags.includes('rem_postcard')) return;
  if (intent.window) {
    const { createdFrom, createdBefore, firstDay, endDay } = intent.window;
    if (summaryDay ? at < firstDay || at >= endDay : at < createdFrom || at >= createdBefore) return;
  }
  if (tags.includes('contextual_commitment') && !intent.history) return;
  if (item.relation === 'commitment' && !intent.attributes.has('commitment')) return;
  if (graph && !intent.history && !intent.topics.size && (intent.attributes.has(item.relation) || intent.profile)
      && !['ent_user_self', 'ent_user', 'owner', 'user'].includes(item.fromEntityId)) return;

  const tainted = propagateTaint([item]);
  if (intent.meal && (!graph || tainted || item.trustTier !== 'T0_USER_EXPLICIT'
      || !intent.attributes.has(item.relation)
      || (item.relation !== 'diet_is' && !FOOD_PREFERENCE.test(normalize(item.summaryText))))) return;
  let content = item.summaryText ?? item.content;
  // Generated episodes contain both sides of a turn. An assistant answer or a
  // question about a fact is not evidence that the user asserted that fact.
  const chat = episode && /^\[[^\]]+\] \(([^)]+)\)\n/u.exec(content);
  // Keep the distinction after reload, also for older tainted turns with
  // no speaker metadata. Voice transcription is not proof of authorship.
  if (!intent.history && tainted && (chat || summaryDay || tags.includes('conversation_turn')
      || tags.includes('voice_call'))) return;
  let mixedQuestion = false;
  let context;
  const user = chat && content.match(/^User: (.+)$/mu)?.[1];
  const assistant = chat && content.match(/^Dot: (.+)$/mu)?.[1];
  if (chat && !intent.history) {
    // A previous assertion in the transcript can outlive a retracted graph fact.
    if (intent.attributes.size || chat[1] !== 'user_chat') return;
    mixedQuestion = Boolean(user?.includes('?'));
    const asserted = observations(user);
    if (!asserted) return;
    content = intent.owner ? ownerObservations(asserted) : asserted;
    if (!content) return;
    if (content === asserted && !tainted && mixedQuestion && contextualQuestion(user)) {
      context = 'User statement and follow-up (question is not evidence): ' + user;
    }
  } else if (chat && intent.history) {
    // Match on what the speakers actually said, not the timestamp or role
    // labels that also appear in the rendered transcript.
    content = [user, assistant].filter(Boolean).join(' ');
  }
  const title = chat ? '' : item.title;
  const text = [title, content, ...(chat ? [] : tags)].filter(Boolean).join(' ');
  const tokens = words(text);
  const stems = new Set(tokens.map(stem));
  const matches = [...intent.topics].filter(t => stems.has(t));
  const titleOnly = title && matches.length && !words(content).some(word => intent.topics.has(stem(word)));
  const attribute = graph && Object.hasOwn(ATTRIBUTES, item.relation)
    ? intent.attributes.has(item.relation)
    : [...intent.attributes].some(a => ATTRIBUTES[a].some(prefix => tokens.some(token => token.startsWith(prefix))));
  const pin = intent.pins && layer === 'working_core' && item.pinned;
  if (!pin) {
    if (intent.topics.size && !matches.length) return;
    if (!intent.topics.size && intent.attributes.size && !attribute) return;
    if (!intent.meal && !intent.terms.length && !(intent.history && (episode || summaryDay))
        && !(intent.profile && graph && item.trustTier === 'T0_USER_EXPLICIT')) return;
    if (tainted && !matches.length) return;
  }

  const score = matches.length * 10 + Number(attribute) * 4 + Number(intent.history && episode) * 3
    + Number(item.trustTier === 'T0_USER_EXPLICIT') * 2 + Number(graph) + Number(item.pinned) * 0.5
    - Number(tainted) * 4 - Number(mixedQuestion);
  const label = graph ? item.relation : layer;
  const source = summaryDay ? 'nrem_summary' : item.provenance?.sourceKind ?? (episode && tags[0]);
  // Denote the UTC instant near day boundaries rather than presenting it as
  // the user's local date. Compacted summaries carry day-level provenance.
  const observed = (intent.window || (chat && intent.history)) && !summaryDay ? at : at?.slice(0, 10);
  const provenance = [observed, label, source, item.trustTier, tainted && 'TAINTED', item.id]
    .filter(Boolean).map(s => clip(s, 48)).join(' | ');
  let value = excerpt(content, matches);
  if (chat && intent.history) {
    const speaker = tainted ? 'Unverified speaker: ' : 'User: ';
    const lines = (a, b) => [a && speaker + a, b && 'Dot: ' + b].filter(Boolean).join(' ');
    const share = user && assistant ? Math.min(150, user.length) : 360;
    value = lines(user && excerpt(user, matches, share),
      assistant && excerpt(assistant, matches, user ? 360 - share : 360));
    if (!tainted) context = lines(user, assistant);
  } else if (chat && !tainted && content.length > 360) {
    context ??= content;
  }
  const prefix = '[' + provenance + '] ' + (title ? clip(title, 82) + ': ' : '');
  return {
    layer, score, at, tainted, id: item.id, relation: item.relation, mixedQuestion, matches, titleOnly, pin,
    key: normalize(value), line: prefix + value,
    expanded: context && context.length > value.length && context.length <= 1220 ? prefix + context : undefined,
  };
}

function candidates(ingestor, requester, local, intent, now) {
  const { botId, allowedCompartments } = requester;
  const options = { promptOnly: true, isLocalRoute: local, allowedCompartments };
  const rows = new Map();
  function load(filter, summariesOnly = false) {
    const records = ingestor.sqliteStore
      ? ingestor.sqliteStore.listBotMemoriesRaw(botId, { ...options, ...filter })
      : ingestor.botMemory?.list(botId, { ...options, ...filter }) ?? [];
    for (const item of records) {
      if (item.botId !== botId || !permitted(item, requester, local, now)) continue;
      if (item.tags?.includes('nrem_summary') || item.id.startsWith('mem_nrem_')) {
        // A nightly summary may span unrelated topics and days. The per-line
        // date is the observation day. The row timestamp is the compaction day.
        if (!intent.terms.length && !intent.window) continue;
        for (const [index, line] of item.content.split('\n').entries()) {
          const match = /^- \[(\d{4}-\d{2}-\d{2})\] (.+)$/u.exec(line);
          if (!match) continue;
          const row = evidence({ ...item, title: '', pinned: false, content: match[2] }, intent, match[1]);
          if (row) rows.set(item.id + ':' + index, row);
        }
      } else if (!summariesOnly) {
        const row = evidence(item, intent);
        if (row) rows.set(item.id, row);
      }
    }
  }
  if (intent.pins) load({ layer: 'working_core', pinnedOnly: true, limit: 12 });
  if (!intent.deadlineKey && (intent.terms.length || intent.history)) {
    load({ recallTerms: intent.terms, ...intent.window, limit: 128,
      ...(!intent.terms.length ? { layer: 'episodic_run' } : {}) });
  }
  if (intent.window) {
    load({ layer: 'working_core', recallTerms: intent.terms.length ? intent.terms : ['nrem'], limit: 32 }, true);
  }
  if (ingestor.dendrem && (intent.terms.length || intent.profile || intent.meal)) {
    const automatic = { ...requester, automaticRecall: true };
    const graphQuery = intent.topics.size ? intent.terms : [...intent.attributes, ...intent.terms];
    let hits = [];
    try {
      hits = ingestor.dendrem.search(automatic, graphQuery.join(' '), {
        limit: 32, promptOnly: true, isLocalRoute: local, now, exclusivityKey: intent.deadlineKey,
      });
      if (intent.deadlineKey && !hits.length) {
        // Older profiles lack slot keys. Keep the same access checks, avoid
        // mutating the profile and never guess between competing old dates.
        const older = ingestor.dendrem.search(automatic, graphQuery.join(' '), {
          limit: 100, promptOnly: true, isLocalRoute: local, now,
        }).filter(({ edge }) => !edge.exclusivityKey && edge.relation === 'academic_event'
          && edge.trustTier === 'T0_USER_EXPLICIT' && deadlineSlot(edge.summaryText) === intent.deadlineKey);
        if (older.length === 1) hits = older;
      }
    } catch (error) {
      // Keep separately authorized bot records if the graph index is unavailable.
      if (error.code !== 'ERR_SQLITE_ERROR') throw error;
    }
    // A user asking for pending reminders should not be shown a cancelled,
    // completed or expired intention merely because its original fact still exists.
    const activeCommitments = intent.pendingReminders && intent.attributes.has('commitment') && ingestor.sqliteStore
      ? new Set(ingestor.sqliteStore.listArmedProspectiveTriggers({ botId })
        .filter(t => t.payload?.kind === 'contextual_reminder' && (!t.expiresAt || Date.parse(t.expiresAt) > now.getTime()))
        .flatMap(t => t.linkedEdgeIds)) : null;
    for (const { edge } of hits) {
      // Automatic personal recall is narrower than the shared graph API.
      // Without a matching source bot, private chat facts stay out of prompts.
      const source = edge.provenance;
      if (!['PUBLIC', 'INTERNAL'].includes(edge.compartment)
          && (!source?.sourceKind || ['user_chat', 'voice_call_user', 'model_proposal'].includes(source.sourceKind))
          && (!source?.botId || source.botId !== botId)) continue;
      if (edge.relation === 'commitment' && activeCommitments && !activeCommitments.has(edge.id)) continue;
      if (!permitted(edge, requester, local, now) || !ingestor.dendrem.canRead(requester, edge)) continue;
      if (requester.lifeGraphReadSlices?.length === 0 && edge.compartment !== 'PUBLIC') continue;
      const row = evidence(edge, intent);
      if (row) rows.set('edge:' + edge.id, row);
    }
  }
  const ranked = [...rows.values()];
  // A current, confirmed graph answer takes precedence over older copies in
  // notes or episodes. Explicit history questions still show dated evidence.
  const current = ranked.filter(r => !r.tainted && intent.attributes.has(r.relation));
  const direct = !intent.history && !intent.topics.size && current.length;
  return rankEvidence(direct ? current : ranked, intent);
}

function prospectiveRows(cues) {
  return cues.filter(cue => cue?.edgeId && cue.summaryText && visibleInPrompt(cue)).slice(0, 3).map(cue => ({
    layer: 'prospective', id: cue.edgeId, tainted: propagateTaint([cue]),
    key: normalize(clip(cue.summaryText, 360)),
    line: `[Reminder | ${clip(cue.ceilingLevel, 16)} | ${clip(cue.edgeId, 48)}] ${clip(cue.cueSignature, 80)} — ${clip(cue.summaryText, 360)}`,
  }));
}

export async function buildRecallBlock(ingestor, {
  bot, queryText = '', route = null, maxTokens = 1400, botSoul = null, activePlan = '', prospectiveCues = [],
} = {}) {
  const requester = memoryRequester(bot);
  const now = ingestor.clock?.() ?? new Date();
  const query = normalize(String(queryText).slice(0, 4096)).trim();
  const budget = Math.max(0, Math.floor(Number(maxTokens) || 0));
  const used = [];
  if (budget && requester.allowedCompartments.length && !shouldBypassMemory(queryText)) {
    // Cue selection, including its route and slice checks, is done by the ingestor.
    const rows = prospectiveRows(prospectiveCues);
    if (needsPersonalMemory(query) || GREETING.test(query)) {
      const intent = analyze(query, now, bot?.initiative?.quietHours?.timezone ?? 'UTC',
        String(queryText).slice(0, 4096).trim());
      rows.push(...candidates(ingestor, requester, isLocalFreeRoute(route), intent, now));
    }
    rows.push(...dreamHints(ingestor.sqliteStore, bot, route, query, now));
    for (const row of rows) {
      if (used.some(r => r.key === row.key || (r.layer === 'prospective' && r.id === row.id))) continue;
      row.line = ingestor._scrub?.(row.line) ?? row.line;
      const block = formatRecallBlock([...used.map(r => r.line), row.line]);
      if (estimateTokens(block) <= budget) used.push(row);
      if (used.length >= MAX_RECORDS) break;
    }
  }

  const rankedRecallLines = used.map(r => r.line);
  // Allocate breadth first. A longer source is worthwhile only when it
  // displaces neither a reminder nor another already admitted record.
  for (const [index, row] of used.entries()) {
    if (!row.expanded) continue;
    rankedRecallLines[index] = ingestor._scrub?.(row.expanded) ?? row.expanded;
    if (estimateTokens(formatRecallBlock(rankedRecallLines)) > budget) rankedRecallLines[index] = row.line;
  }
  const markdown = formatRecallBlock(rankedRecallLines);
  const injectPlan = markdown ? buildInjectPlan({
    botSoul, activePlan, userQuery: query, forcePersonalRecall: true, rankedRecallLines,
  }) : null;
  const count = layer => used.filter(r => r.layer === layer).length;
  const stats = {
    workingCoreCount: count('working_core'), episodicCount: count('episodic_run'),
    lifeGraphCount: count('life_graph'), semanticCount: count('semantic_note'),
    proceduralCount: count('procedural_skill'), prospectiveCount: count('prospective'),
    evidenceIds: used.map(r => r.id),
    prospectiveEdgeIds: used.filter(r => r.layer === 'prospective').map(r => r.id),
    tainted: propagateTaint(used), tokenEstimate: estimateTokens(markdown),
  };
  return { markdown, markdownBlock: markdown, text: markdown, injectPlan, ...stats, stats };
}

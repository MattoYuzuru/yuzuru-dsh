/**
 * Select prompt evidence before rendering it. Search scores nominate candidates,
 * but a vector collision, recency or importance alone cannot establish relevance.
 */
import { historySlice } from './history-slice.js';
import { relatedTurns } from './history-support.js';
import { enrichHistory } from './history-context.js';
import { historyIntent } from './history-intent.js';
import { semanticEligible } from './semantic-ranker.js';
import { dreamHints } from './dream-patterns.js';
import { hasBorrowedSpeech, disownedRevision } from './attribution.js';
import { shouldBypassMemory } from './fact-extractor.js';
import { deadlineSlot, requestedDeadline } from './named-deadline.js';
import { aboutOwner, ownerObservations, contextualQuestion, rankEvidence, recallsAdvice, priorSpeech,
  requestsHistoryDetail } from './recall-policy.js';
import { estimateTokens, sha256Hex } from '../shared/hash.js';
import { propagateTaint, visibleInPrompt } from './dendrem-service.js';
import { buildInjectPlan, formatRecallBlock, needsPersonalMemory } from './inject-plan.js';
import { isLocalFreeRoute, memoryRequester, ownMemoryRequester } from './route-policy.js';
import { exactClaim, refreshClaim, statedChange, selectRevisions, updateIntent } from './recall-updates.js';
import { savedStatement } from './saved-withdrawal.js';
import { localReminderEdge } from '../governor/contextual-reminders.js';
import { normalizeCyrillicText, ruStem, RU_IRREGULAR_LEMMAS } from './cyrillic-fold.js';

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
  did do does have has had is am are was were been be to at of from in on for by and about with can could would please
  tell show give check update remind recall remember know earlier last time week day today yesterday before talked
  talk said discuss discussed conversation decided previously recently current currently recent again there don not
  я у меня мне мой моя мою мои моих моим моими моего моей моем мое моему мной мы наш наши наша наше нашу нашем
  наших нашего нас нам ты тебе что чему о об обо чем кто как какой какая какие какое какую где когда это этот
  этого по из про с со для или и на не то же в за к ли было была был были есть там сейчас еще пожалуйста расскажи
  знаешь напомни вспомни помнишь покажи проверь обнови вчера позавчера сегодня раньше недавно последний прошлый
  раз прошлой неделе говорили говорил говорила разговаривали обсуждали обсуждение решили текущий текущему текущем
  тогда ранее точно именно ведь уже какого котором которой каких каким снова теперь также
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
  return normalizeCyrillicText(text);
}

function words(text) {
  return normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

function attributeWord(word, prefix) {
  if (prefix === 'work') return /^(?:work|works|worked|working)$/u.test(word);
  return word.startsWith(prefix);
}

function stem(word) {
  return ruStem(word);
}

function timeWindow(query, now, zone, historyRequest) {
  const explicit = query.match(/\d{4}-\d{2}-\d{2}/u)?.[0];
  const lastWeek = /last week|на прошлой неделе/u.test(query);
  const offset = /позавчера|day before yesterday/u.test(query) ? 2 : /вчера|yesterday/u.test(query) ? 1 : 0;
  if (!explicit && !lastWeek && !offset && !(/today|сегодня/u.test(query) && historyRequest)) return null;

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

function analyze(query, now, zone, raw, reading) {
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
  const advice = recallsAdvice(query);
  const speech = !advice && priorSpeech(query);
  const request = historyIntent(raw);
  const search = request.kind === 'search';
  const historyRequest = search || HISTORY.test(query);
  // A relative date that anchors an interval ("next appointment after
  // today") does not restrict the lookup to messages written on that day.
  const dated = reading && search ? query.replace(
    /(^|[^\p{L}])(?:после|до|раньше|позже|от|считая с|начиная с|по состоянию на|(?<!day )before|after|from|as of) (?:сегодняшн[а-я]+|вчерашн[а-я]+|сегодня|вчера|today|yesterday)(?!\p{L})/gu,
    '$1',
  ) : query;
  const window = timeWindow(dated, now, zone, historyRequest);
  const history = Boolean(window || historyRequest || advice || speech || /what did i promise|что я обещал/u.test(query));
  const pendingReminders = !history && /напоминани|reminders?|pending|активн/u.test(query);
  const attributes = new Set();
  const topics = new Set();
  const literalTerms = [];
  const topic = search ? request.topic : query;
  for (const word of words(topic.replace(/\d{4}-\d{2}-\d{2}/gu, ' '))) {
    if (STOP_WORDS.has(word) || word.length < 2) continue;
    if (advice && /^(?:recommend|suggest|advise|advice|mention|say|give|send|ответ|совет|рекоменд|посовет|предлож|предлага|сказа|упомина|дал|присла|раньше|тогда)/u.test(word)) continue;
    if (speech && /^(?:ask|write|wrote|told|mention|say|describe|спраш|спрос|проси|расска|сказал|писал|упомина|сообщал|написал)/u.test(word)) continue;
    const attr = Object.keys(ATTRIBUTES).find(key => ATTRIBUTES[key].some(prefix => attributeWord(word, prefix)));
    if (attr) attributes.add(attr);
    else {
      const term = stem(word);
      // Enable literalTerms across ALL personal memory queries so oblique Russian
      // stems (чай/чая, день/дня, отчет/отчёта) always reach FTS5.
      if (!word.startsWith(term) && !topics.has(term) && !literalTerms.includes(word)) {
        literalTerms.push(word);
      }
      const lemma = RU_IRREGULAR_LEMMAS.get(word);
      if (lemma && lemma !== term && !literalTerms.includes(lemma)) {
        literalTerms.push(lemma);
      }
      topics.add(term);
    }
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
  // "My tutor's name" and "notes for my project" are scoped questions about
  // another noun. A general profile slot alone cannot establish their answer.
  const thirdPartyName = attributes.has('name_is') && topics.size > 0
    && /(?:как зовут (?:моего|мою|нашего|нашу)|имя (?:моего|моей|нашего|нашей)|name of (?:my|our)|(?:my|our) [\p{L}-]+['’]s name)/u.test(query);
  if (thirdPartyName) attributes.delete('name_is');
  if (attributes.has('works_on') && topics.size > 1
      && /(?:по проекту |для проекта |в проекте |(?:for|in) (?:my |our )?project )/u.test(query)) {
    attributes.delete('works_on');
  }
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
  const owner = !thirdPartyName && aboutOwner(query);
  return { topics, names, attributes, terms, profile, pins, history, window, pendingReminders, advice, speech,
    historyTopic: request.topic, explicitSearch: search, literalTerms,
    historyDetail: history && !speech && !advice && (search || requestsHistoryDetail(query)),
    updates: topics.size ? updateIntent(query, owner) : null, owner: !history && owner };
}

export function permitted(item, requester, local, now) {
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
  // Prefer a passage with multiple distinct anchors over an isolated early
  // mention in an introduction. On ties keep the later statement so a
  // correction at the end can survive even a small prompt.
  const positions = [], counts = new Map();
  let left = 0, start = 0, best = 0;
  for (const token of clean.matchAll(/[\p{L}\p{N}]+/gu)) {
    const term = stem(normalize(token[0]));
    if (!matches.includes(term)) continue;
    positions.push({ index: token.index, term });
    counts.set(term, (counts.get(term) ?? 0) + 1);
    const end = token.index + token[0].length;
    while (left < positions.length - 1 && (end - positions[left].index > size - 20
        || counts.get(positions[left].term) > 1)) {
      const { term: old } = positions[left++];
      if (counts.get(old) === 1) counts.delete(old);
      else counts.set(old, counts.get(old) - 1);
    }
    if (counts.size < best) continue;
    best = counts.size;
    start = Math.max(0, end - size + 8, positions[left].index - Math.floor(size / 3));
  }
  start = Math.min(start, Math.max(0, clean.length - size + 1));
  if (start && /[\uDC00-\uDFFF]/u.test(clean[start])) start--;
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

// A secret known to the redactor can straddle the edge of an excerpt.
// Sanitize the complete authorized field before shortening it, as well as
// the resulting prompt line. Never fall back to raw input on service failure.
function scrub(ingestor, text) {
  if (text == null) return text;
  const clean = ingestor._scrub ? ingestor._scrub(text) : text;
  if (typeof clean !== 'string' || (text && !clean.trim())) throw new Error('Memory redaction unavailable');
  return clean;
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
  if (graph && !intent.history && (!intent.topics.size || intent.owner) && (intent.attributes.has(item.relation) || intent.profile)
      && !['ent_user_self', 'ent_user', 'owner', 'user'].includes(item.fromEntityId)) return;
  // A chat turn about a friend may also have an authorized relationship
  // edge. Filtering only the episode would still attribute that friend's
  // observation to the owner via the graph.
  if (graph && intent.owner && !intent.profile && item.relation === 'relationship'
      && !intent.attributes.has('relationship')) return;

  const tainted = propagateTaint([item]);
  if (intent.meal && (!graph || tainted || item.trustTier !== 'T0_USER_EXPLICIT'
      || !intent.attributes.has(item.relation)
      || (item.relation !== 'diet_is' && !FOOD_PREFERENCE.test(normalize(item.summaryText))))) return;
  let content = item.summaryText ?? item.content;
  if (graph && intent.owner && item.relation === 'stated_fact'
      && (!['ent_user_self', 'ent_user', 'owner', 'user'].includes(item.fromEntityId)
        || hasBorrowedSpeech(content) || !ownerObservations(content))) return;
  // Generated episodes contain both sides of a turn. An assistant answer or a
  // question about a fact is not evidence that the user asserted that fact.
  const chat = episode && /^\[[^\]]+\] \(([^)]+)\)\n/u.exec(content);
  if (!chat && episode && tags.includes('conversation_turn') && !intent.history) return;
  // Keep the distinction after reload, also for older tainted turns with
  // no speaker metadata. Voice transcription is not proof of authorship.
  if (!intent.history && tainted && (chat || summaryDay || (intent.owner && episode) || tags.includes('conversation_turn')
      || tags.includes('voice_call'))) return;
  let mixedQuestion = false;
  let context;
  let user = chat && content.match(/^User: (.+)$/mu)?.[1];
  const assistant = !intent.speech && chat && content.match(/^Dot: (.+)$/mu)?.[1];
  // Old chat records can predate speaker validation. An embedded transcript
  // is history only, never an assertion or a correction by the owner.
  const pasted = user && hasBorrowedSpeech(user);
  if (pasted && (!intent.history || intent.speech)) return;
  if (!intent.history && (tags.includes('disowned_revision') || (user && disownedRevision(user)))) return;
  if (intent.advice && (chat ? !assistant || chat[1] !== 'user_chat' : tainted || !episode)) return;
  if (intent.speech) {
    if (!user || chat[1] !== 'user_chat' || tainted) return;
    user = intent.speech === 'question'
      ? user.split(/(?<=[.!?])\s+/u).filter(part => part.includes('?')).join(' ')
      : observations(user);
    if (!user) return;
  }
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
  const speaker = episode && title && /^\p{Lu}[\p{L}'’-]{1,39}$/u.test(title)
    ? stem(normalize(title)) : undefined;
  const firstPerson = Boolean(speaker && /(?:^|[^\p{L}])(?:i|me|my|we|our|я|мы|мне|меня|мой|моя|наш)(?!\p{L})/iu.test(content));
  const text = [title, content, ...(chat ? [] : tags)].filter(Boolean).join(' ');
  const tokens = words(text);
  const stems = new Set(tokens.map(stem));
  const matches = [...intent.topics].filter(t => stems.has(t));
  const titleOnly = title && matches.length && !words(content).some(word => intent.topics.has(stem(word)));
  const attribute = graph && Object.hasOwn(ATTRIBUTES, item.relation)
    ? intent.attributes.has(item.relation)
    : [...intent.attributes].some(a => ATTRIBUTES[a].some(prefix => tokens.some(token => attributeWord(token, prefix))));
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
  const label = graph ? item.relation : item.profileNote ? 'Saved profile note' : layer;
  const source = summaryDay ? 'nrem_summary' : item.provenance?.sourceKind ?? (episode && tags[0]);
  // Denote the UTC instant near day boundaries rather than presenting it as
  // the user's local date. Compacted summaries carry day-level provenance.
  const typed = user && chat[1] === 'user_chat' && tags.includes('conversation_turn')
    && item.sourceRunId && item.trustTier === 'T1_VERIFIED_LOCAL';
  // An explicit correction may also have an authorized graph copy from
  // which the prefix was removed. It must not reintroduce the old value.
  const stated = graph && item.relation === 'stated_fact' && item.fromEntityId === 'ent_user_self'
    && item.trustTier === 'T0_USER_EXPLICIT' && source === 'user_chat';
  const userObservation = Boolean(!tainted && !pasted && (typed || stated));
  const change = userObservation && intent.updates ? statedChange(typed ? user : content) : null;
  let claim;
  if (intent.owner && userObservation && (intent.updates?.current || intent.updates?.present || intent.updates?.exactOnly)) {
    const assertion = exactClaim(typed ? user : content);
    const author = typed ? item.botId : item.provenance?.botId;
    if (author && assertion && ownerObservations(assertion.text) === assertion.text
        && aboutOwner(normalize(assertion.text))
        && words(assertion.slot.split('|')[0]).some(w => intent.topics.has(stem(w)))) {
      claim = { ...assertion, typed: Boolean(typed), scope: JSON.stringify([author, item.compartment]) };
    }
  }
  let ownerTerms;
  if (userObservation && matches.length >= 2 && (intent.updates?.current || intent.updates?.present)) {
    const self = ownerObservations(observations(typed ? user : content))
      .split(/(?<=[.!?;])\s+/u).filter(s => aboutOwner(normalize(s))).join(' ');
    const asserted = new Set(words(self).map(stem));
    ownerTerms = matches.filter(term => asserted.has(term) && !/^(?:от|для|около|под|подо|возле|при|перед|позади)$/u.test(term));
  }
  const precise = intent.window || (chat && intent.history) || change || claim || ownerTerms?.length >= 2
    || (userObservation && intent.updates?.current);
  const observed = precise && !summaryDay ? at : at?.slice(0, 10);
  const provenance = [observed, label, source, item.trustTier, tainted && 'TAINTED', item.id]
    .filter(Boolean).map(s => clip(s, 48)).join(' | ');
  const width = intent.narrow && chat ? 208 : 360;
  let passage;
  let value = excerpt(content, matches, width);
  if (chat && intent.history) {
    const role = tainted || pasted ? 'Unverified speaker: ' : 'User: ';
    const lines = (a, b) => [a && role + a, b && 'Dot: ' + b].filter(Boolean).join(' ');
    const portions = (total, initial) => {
      const question = user && assistant ? Math.min(user.length, Math.max(initial, total - assistant.length))
        : user ? total : 0;
      return [user && excerpt(user, matches, question),
        assistant && excerpt(assistant, matches, total - question)];
    };
    const initial = portions(width, intent.narrow ? 88 : 150);
    value = lines(...initial);
    if (!tainted) {
      // On an explicit request for advice allow up to a full stored reply.
      // In an ordinary history question share excess space between speakers.
      const detail = intent.advice ? portions(1780, 180)
        : intent.historyDetail ? portions(1200, 600) : portions(760, 380);
      context = lines(...detail);
      if (intent.explicitSearch && typed && !pasted && !tags.includes('disowned_revision') && !disownedRevision(user)) {
        passage = { user, reply: assistant, initial, detail };
      }
    }
  } else if (chat && !tainted && content.length > width) {
    context ??= content;
  }
  const header = '[' + provenance + '] ';
  const prefix = header + (title ? clip(title, 82) + ': ' : '');
  if (claim) claim.line = prefix + claim.text;
  // Only rank the scrubbed words of the verified participant. In history
  // mode, the assistant can share the rendered row but cannot earn a bonus.
  const semantic = intent.semanticQuery && userObservation && typed && !change && !claim
    && !tags.includes('disowned_revision') && !disownedRevision(user)
    ? { text: intent.history ? user : content, at, compartment: item.compartment, syncPolicy: item.syncPolicy }
    : undefined;
  return {
    layer, score, at, tainted, id: item.id, relation: item.relation,
    compartment: item.compartment ?? 'INTERNAL',
    syncPolicy: item.syncPolicy ?? 'cloud_mirror',
    localReminder: tags.includes('local_reminder') || item.localReminder === true || intent.reminderRuns?.has(item.sourceRunId),
    mixedQuestion, matches, titleOnly, pin,
    ...(intent.explicitSearch && { header, observed, sourceRunId: item.sourceRunId ?? item.provenance?.runId }),
    speaker, firstPerson, question: Boolean(speaker && content.includes('?')), reply: Boolean(assistant),
    change, claim, userObservation, ownerTerms, semantic,
    ...(passage && { scope: JSON.stringify([item.botId, item.compartment, item.syncPolicy]),
      passage: { ...passage, prefix } }),
    requireOverlap: intent.history && !intent.speech && !intent.advice && !intent.historyDetail,
    key: (speaker && intent.history ? speaker + '|' : '') + normalize(value), line: prefix + value,
    expanded: context && context.length > value.length && context.length <= (intent.advice ? 1800 : 1220)
      ? prefix + context : undefined,
  };
}

function candidates(ingestor, requester, local, intent, now, claims, reading, notes) {
  const { botId, allowedCompartments } = requester;
  const personalNotesOnly = notes.scopedPersonal === true;
  const options = { promptOnly: true, isLocalRoute: local, allowedCompartments: notes.allowedCompartments, personalNotesOnly };
  const rows = new Map();
  function load(filter, summariesOnly = false) {
    const records = ingestor.sqliteStore
      ? ingestor.sqliteStore.listBotMemoriesRaw(botId, { ...options, ...filter })
      : ingestor.botMemory?.list(botId, { ...options, ...filter }) ?? [];
    for (const record of records) {
      if (record.botId !== botId || !permitted(record, notes, local, now)) continue;
      // "Can we discuss travel?" also matches the broad history heuristic.
      // Only a deliberate owner history read can retrieve a local command.
      if (!reading && (record.tags?.includes('local_reminder') || intent.reminderRuns?.has(record.sourceRunId))) continue;
      if (personalNotesOnly && record.compartment === 'PERSONAL_PRIVATE' &&
        (record.trustTier !== 'T0_USER_EXPLICIT' || record.sourceRunId || propagateTaint([record]))) continue;
      if (record.sourceRunId && (reading || savedStatement(record) || record.tags?.includes('superseded_observation')) &&
          ingestor.isHistorySuppressed?.(botId, record.sourceRunId, { history: intent.history || intent.updates?.past })) continue;
      const item = { ...record, content: scrub(ingestor, record.content), title: scrub(ingestor, record.title) };
      if (item.tags?.includes('nrem_summary') || item.id.startsWith('mem_nrem_')) {
        if (personalNotesOnly && item.compartment === 'PERSONAL_PRIVATE') continue;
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
        const profileNote = personalNotesOnly && item.compartment === 'PERSONAL_PRIVATE';
        const row = evidence({ ...item, profileNote }, intent);
        if (row && profileNote) {
          row.privateNote = sha256Hex([item.id, item.createdAt, item.updatedAt,
            item.title, item.content, item.syncPolicy, item.pinned]);
        }
        if (row) rows.set(item.id, row);
      }
    }
  }
  if (intent.pins) load({ layer: 'working_core', pinnedOnly: true, limit: 12 });
  if (!intent.deadlineKey && (intent.terms.length || intent.history)) {
    const recallTerms = intent.literalTerms?.length ? [...intent.terms, ...intent.literalTerms] : intent.terms;
    load({ recallTerms, ...intent.window, limit: 128,
      ...(!intent.terms.length ? { layer: 'episodic_run' } : {}) });
  }
  if (intent.window) {
    load({ layer: 'working_core', recallTerms: intent.terms.length ? intent.terms : ['nrem'], limit: 32 }, true);
  }
  if (ingestor.dendrem && (intent.terms.length || intent.profile || intent.meal)) {
    const automatic = { ...requester, automaticRecall: true };
    const graphTerms = intent.literalTerms?.length
      ? [...new Set([...intent.terms, ...intent.literalTerms])]
      : intent.terms;
    const graphQuery = intent.topics.size ? graphTerms : [...intent.attributes, ...graphTerms];
    let hits = ingestor.dendrem.search(automatic, graphQuery.join(' '), {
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
    // A user asking for pending reminders should not be shown a cancelled,
    // completed or expired intention merely because its original fact still exists.
    const activeCommitments = intent.pendingReminders && intent.attributes.has('commitment') && ingestor.sqliteStore
      ? new Set(ingestor.sqliteStore.listArmedProspectiveTriggers({ botId })
        .filter(t => t.payload?.kind === 'contextual_reminder' && (!t.expiresAt || Date.parse(t.expiresAt) > now.getTime()))
        .flatMap(t => t.linkedEdgeIds)) : null;
    for (const { edge, rrfScore = 0 } of hits) {
      // Automatic personal recall is narrower than the shared graph API.
      // Without a matching source bot, private chat facts stay out of prompts.
      const source = edge.provenance;
      if (reading && source?.runId && ingestor.isHistorySuppressed?.(source.botId ?? botId, source.runId)) continue;
      if (!['PUBLIC', 'INTERNAL'].includes(edge.compartment)
          && (!source?.sourceKind || ['user_chat', 'voice_call_user', 'model_proposal'].includes(source.sourceKind))
          && (!source?.botId || source.botId !== botId)) continue;
      if (edge.relation === 'commitment' && activeCommitments && !activeCommitments.has(edge.id)) continue;
      const localReminder = edge.relation === 'commitment' && (localReminderEdge(ingestor.sqliteStore, botId, edge.id)
        || intent.reminderRuns?.has(source?.runId));
      if (localReminder && !reading && !(intent.ownerReminders && activeCommitments?.has(edge.id))) continue;
      if (!permitted(edge, requester, local, now) || !ingestor.dendrem.canRead(requester, edge)) continue;
      if (requester.lifeGraphReadSlices?.length === 0 && edge.compartment !== 'PUBLIC') continue;
      // Older versions could extract a middle sentence of a pasted dialogue.
      // A linked chat must not lend that third party the owner's authority.
      // The independent lifetime of a graph fact can exceed chat retention.
      if (source?.sourceKind === 'user_chat' && source.botId === botId && source.episodicId) {
        const origin = ingestor.sqliteStore?.getBotMemoryRaw?.(source.episodicId, { botId });
        // A trusted owner statement can be paired with an untrusted reply.
        // Only the independently confirmed edge can survive that pairing.
        const assertion = origin?.content?.match(/^User: (.+)$/mu)?.[1];
        if (origin && (origin.botId !== botId || origin.sourceRunId !== source.runId
            || (propagateTaint([origin]) && !(edge.trustTier === 'T0_USER_EXPLICIT' && origin.tags?.includes('verified_user_input')))
            || (!local && (origin.syncPolicy === 'mac_only' || origin.compartment === 'CONFIDENTIAL_NDA'))
            || !allowedCompartments.includes(origin.compartment)
            || hasBorrowedSpeech(assertion) || disownedRevision(assertion))) continue;
      }
      const row = evidence({ ...edge, localReminder, summaryText: scrub(ingestor, edge.summaryText) }, intent);
      if (row) {
        if (rrfScore > 0) row.score += 1.5 * rrfScore;
        rows.set('edge:' + edge.id, row);
      }
    }
  }
  const ranked = [...rows.values()];
  // A current, confirmed graph answer takes precedence over older copies in
  // notes or episodes. Explicit history questions still show dated evidence.
  const current = ranked.filter(r => !r.tainted && intent.attributes.has(r.relation));
  const direct = !intent.history && !intent.topics.size && current.length;
  if (!direct) claims.push(...ranked.filter(row => row.claim));
  const ordered = rankEvidence(direct ? current : ranked, intent);
  if (intent.semanticQuery) {
    try { return { ordered: ingestor.semanticRanker.rank(intent.semanticQuery, ordered), initial: ranked }; }
    catch { /* use the lexical order */ }
  }
  return { ordered, initial: ranked };
}

// Support is strictly additive. Wait until ranking, corrections, dates and
// sentence completion have finished. The second pass can spend at most a
// quarter of the original allowance, never displacing a primary excerpt.
function appendRelated(ingestor, requester, local, now, budget, intent, initial, used, lines) {
  const before = estimateTokens(formatRecallBlock(lines));
  if (used.length >= MAX_RECORDS || before + 40 > budget) return;
  const { botId, allowedCompartments } = requester;
  const more = relatedTurns(used, initial, intent, {
    terms: text => words(text).filter(w => !STOP_WORDS.has(w)).map(stem),
    lookup(hints) {
      const records = ingestor.sqliteStore?.listBotMemoriesRaw?.(botId, {
        promptOnly: true, isLocalRoute: local, allowedCompartments, ...intent.window,
        layer: 'episodic_run', recallTerms: hints, limit: 32,
      }) ?? [];
      const extended = { ...intent, topics: new Set(hints), semanticQuery: null };
      const extra = [];
      const known = new Set(initial.map(row => row.id));
      for (const record of records) {
        if (record.botId !== botId || known.has(record.id) || !permitted(record, requester, local, now)) continue;
        if (record.sourceRunId && ingestor.isHistorySuppressed?.(botId, record.sourceRunId, { history: true })) continue;
        const item = { ...record, content: scrub(ingestor, record.content), title: scrub(ingestor, record.title) };
        const row = evidence(item, extended);
        if (row?.passage?.user && row.userObservation) extra.push(row);
      }
      return extra;
    },
  });
  const cap = Math.min(before + Math.ceil(budget / 4), budget);
  for (const row of more) {
    if (used.length >= MAX_RECORDS) break;
    if (used.some(r => r.key === row.key || r.sourceRunId === row.sourceRunId)) continue;
    const line = scrub(ingestor, row.line);
    if (estimateTokens(formatRecallBlock([...lines, line])) > cap) continue;
    lines.push(line);
    used.push(row);
  }
}

function prospectiveRows(cues, ingestor) {
  return cues.filter(cue => cue?.edgeId && cue.summaryText && visibleInPrompt(cue)).slice(0, 3).map(cue => ({
    layer: 'prospective', id: cue.edgeId, tainted: propagateTaint([cue]),
    compartment: cue.compartment ?? 'INTERNAL',
    syncPolicy: cue.syncPolicy ?? 'cloud_mirror',
    key: normalize(clip(scrub(ingestor, cue.summaryText), 360)),
    line: `[Reminder | ${clip(cue.ceilingLevel, 16)} | ${clip(cue.edgeId, 48)}] ${clip(scrub(ingestor, cue.cueSignature), 80)} — ${clip(scrub(ingestor, cue.summaryText), 360)}`,
  }));
}

export async function buildRecallBlock(ingestor, {
  bot, queryText = '', route = null, maxTokens = 1400, botSoul = null, activePlan = '', prospectiveCues = [], historyOnly = false,
  ownerNotes = false, ownerReminders = false, reminderRuns,
  selfAwareness = '', workingCoreRecords = [], branchSummaries = [], appendOnlyLog = [],
  episodicRecords = [], smallCorpusPassthrough = false, returnInjectPlan = false,
} = {}) {
  const requester = memoryRequester(bot);
  const notes = ownerNotes === true ? ownMemoryRequester(bot, requester) : requester;
  const now = ingestor.clock?.() ?? new Date();
  const query = normalize(String(queryText).slice(0, 4096)).trim();
  const budget = Math.max(0, Math.floor(Number(maxTokens) || 0));
  let used = [], intent, support;
  if (budget && notes.allowedCompartments.length && !shouldBypassMemory(queryText)) {
    // Cue selection, including its route and slice checks, is done by the ingestor.
    const rows = historyOnly ? [] : prospectiveRows(prospectiveCues, ingestor);
    const claims = [];
    if (needsPersonalMemory(query) || GREETING.test(query)) {
      intent = analyze(query, now, bot?.initiative?.quietHours?.timezone ?? 'UTC',
        String(queryText).slice(0, 4096).trim(), historyOnly);
      intent.narrow = budget <= 300;
      intent.ownerReminders = ownerReminders === true;
      if (reminderRuns && (intent.history || intent.attributes.has('commitment'))) intent.reminderRuns = await reminderRuns();
      if (ingestor.semanticRanker?.enabled && semanticEligible(intent) && String(queryText).length <= 512) {
        intent.semanticQuery = scrub(ingestor, intent.historyTopic ?? String(queryText));
      }
      const { ordered, initial } = candidates(ingestor, requester, isLocalFreeRoute(route), intent, now, claims, historyOnly, notes);
      rows.push(...ordered);
      if (historyOnly && intent.explicitSearch && !intent.narrow && intent.topics.size &&
          !intent.pins && !intent.profile && !intent.advice && !intent.speech && !intent.deadlineKey) support = initial;
    }
    if (!historyOnly) rows.push(...dreamHints(ingestor.sqliteStore, bot, route, query, now));
    for (const row of rows) {
      if (used.some(r => r.key === row.key || (r.layer === 'prospective' && r.id === row.id))) continue;
      row.line = scrub(ingestor, row.line);
      const block = formatRecallBlock([...used.map(r => r.line), row.line]);
      if (estimateTokens(block) <= budget) used.push(row);
      if (used.length >= MAX_RECORDS) break;
    }
    used = refreshClaim(used, claims, {
      scrub: line => scrub(ingestor, line),
      fits: next => estimateTokens(formatRecallBlock(next.map(r => r.line))) <= budget,
    });
    used = selectRevisions(used, intent);
  }

  const rankedRecallLines = used.map(r => r.line);
  // Allocate breadth first. A longer source is worthwhile only when it
  // displaces neither a reminder nor another already admitted record.
  for (const [index, row] of used.entries()) {
    if (!row.expanded) continue;
    if (row.requireOverlap && index > 0 && !row.matches.some(term => used[0].matches?.includes(term))) continue;
    rankedRecallLines[index] = scrub(ingestor, row.expanded);
    if (estimateTokens(formatRecallBlock(rankedRecallLines)) > budget) rankedRecallLines[index] = row.line;
  }
  if (intent?.explicitSearch) enrichHistory(rankedRecallLines, used, {
    budget, now, intent, scrub: line => scrub(ingestor, line),
    zone: isLocalFreeRoute(route) ? bot?.initiative?.quietHours?.timezone : null,
  });
  if (support) {
    appendRelated(ingestor, requester, isLocalFreeRoute(route), now, budget, intent, support, used, rankedRecallLines);
  }
  const markdown = formatRecallBlock(rankedRecallLines);
  const shouldBuildPlan = Boolean(markdown)
    || returnInjectPlan === true
    || Boolean(smallCorpusPassthrough && episodicRecords.length)
    || Boolean(selfAwareness && String(selfAwareness).trim());
  const injectPlan = shouldBuildPlan ? buildInjectPlan({
    botSoul, activePlan, selfAwareness, workingCoreRecords, branchSummaries, appendOnlyLog,
    episodicRecords, userQuery: query, forcePersonalRecall: Boolean(markdown) || smallCorpusPassthrough,
    preferSmallCorpus: smallCorpusPassthrough, rankedRecallLines,
  }) : null;
  const result = recallResult(used, markdown, injectPlan);
  if (used.some(row => row.localReminder)) result.localReminderRead = true;
  // A prior answer can carry the note verbatim. It may follow its evidence
  // only if this turn independently selected the same notes under the same grant.
  const bound = used.map(row => row.privateNote).filter(Boolean).sort();
  if (bound.length) {
    result.noteScope = sha256Hex(['dots:note:v1', bot.id, bot.createdAt, bot.ownMemoryGrant, bound]);
    result.profileNotesOnly = bound.length === used.length;
  }
  if (historyOnly && intent?.explicitSearch) {
    result.historySlices = used.map((row, i) => historySlice(row, rankedRecallLines[i]));
  }
  return result;
}

export function unavailableRecall() {
  return recallResult([], '', null, true);
}

function recallResult(used, markdown, injectPlan, unavailable = false) {
  const count = layer => used.filter(r => r.layer === layer).length;
  const hasMacOnly = used.some(r => r.syncPolicy === 'mac_only');
  const hasNda = used.some(r => r.compartment === 'CONFIDENTIAL_NDA');
  const localOnly = hasMacOnly || hasNda;
  const compartments = [...new Set(used.map(r => r.compartment).filter(Boolean))];
  const stats = {
    ...(unavailable ? { memoryUnavailable: true } : {}),
    workingCoreCount: count('working_core'), episodicCount: count('episodic_run'),
    lifeGraphCount: count('life_graph'), semanticCount: count('semantic_note'),
    proceduralCount: count('procedural_skill'), prospectiveCount: count('prospective'),
    evidenceIds: used.map(r => r.id),
    prospectiveEdgeIds: used.filter(r => r.layer === 'prospective').map(r => r.id),
    tainted: propagateTaint(used), tokenEstimate: estimateTokens(markdown),
    hasMacOnly, hasNda, hasConfidentialNda: hasNda,
    maxSyncPolicy: localOnly ? 'mac_only' : 'cloud_mirror',
    localOnly, usedLocalOnly: localOnly, compartments,
  };
  return { markdown, markdownBlock: markdown, text: markdown, injectPlan, ...stats, stats };
}

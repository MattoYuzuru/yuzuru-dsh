/**
 * One-shot reminders in a future chat response. The trigger stores a reference
 * only. Topic and task are derived from the live user fact after access checks.
 * Nothing here schedules a job, invokes a model, or authorizes an action.
 */
import { visibleInPrompt } from '../memory/dendrem-service.js';
import { isLocalFreeRoute, memoryRequester } from '../memory/route-policy.js';
import { sha256Hex } from '../shared/hash.js';
import { ProspectiveMatcher } from './prospective-matcher.js';

const DAY_MS = 86_400_000;
const LIMIT = 2;
const KIND = 'contextual_reminder';
const triggerId = (botId, edgeId) => 'ctx_' + sha256Hex([botId, edgeId]);
const TOPIC_RU = /^(?:в следующий раз[, ]+)?(?:когда|если|как только)\s+(?:(?:мы|я|ты|снова|опять|будем|буду|будешь|в следующий раз)\s+)*(?:обсудим|обсужда(?:ть|ем)|говори(?:ть|м)|разговаривать|поговорим|заговорим|заговорю|вспомним|вспомню|спрошу|упомяну|упомянем|вернемся|речь зайдет|зайдет речь)\s+(?:(?:о|об|про|к|ко|на тему)\s+)?(.+)$/iu;
const TOPIC_EN = /^(?:when(?:ever)?|if|(?:the )?next time)\s+(?:we|i|you)\s+(?:(?:are|start|next|again)\s+)*(?:discuss(?:ing)?|talk(?:ing)? about|chat about|ask about|speak about|mention|bring up|return to|revisit|go back to)\s+(.+)$/iu;
const REMIND = /(?:^|[\s,;:—–-]+)(?:пожалуйста[, ]+|please )?(?:напомни(?: мне)?|remind me(?: to)?)[, :—–-]+/iu;
const COMMITMENT = /^(?:(?:мне )?(?:нужно|надо) не забыть|не забыть|(?:я )?обещаю|(?:мне )?надо сделать|мне (?:нужно|надо|предстоит)|(?:i (?:need|have|promised)|don['’]t forget) to|my commitment is(?: to)?)\s+(.+)$/iu;
const STOP_WORDS = new Set((
  'the and for with from our your this that about next today tomorrow please need again before after then you them myself everything ' +
  'week month morning tonight later monday tuesday wednesday thursday friday saturday sunday ' +
  'мне для это этот про при как или над под что еще нам уже снова потом мой моя мои наш наша тебя тебе него меня теме тему ' +
  'сегодня завтра послезавтра утром вечером позже через перед после надо нужно неделю недели месяц ' +
  'понедельник вторник среду четверг пятницу субботу воскресенье'
).split(' '));
const ACRONYMS = new Set(['ai', 'ml', 'ui', 'ux', 'pr', 'qa', 'cv', 'дз', 'цу']);
const GENERIC = /^(?:project|projects|проект[а-я]*|задач[а-я]*|task|thing|something|дел[аоу]?)$/u;

function clean(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function words(value) {
  return clean(value).toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
}

// Compare whole words and common case endings. Never use arbitrary substring
// matches (e.g. "art" must not activate on "cart").
function stem(word) {
  if (/^[а-я]{5,}$/u.test(word)) {
    const base = word.replace(/(?:иями|ами|ями|ому|ему|ого|его|иях|ах|ях|ой|ей|ом|ем|ам|ям|ов|ев|ий|ая|ую|ые|ый|а|е|у|ы|я|и|ю|ь)$/u, '');
    if (base.length >= 4) return base;
  }
  return word;
}

function anchors(source, inferObject = false) {
  const tokens = words(source);
  // "send my passport" -> "passport", "сдать отчёт по DRIP" -> "отчёт", "DRIP".
  if (inferObject && tokens.length > 1 && /(?:ть(?:ся)?|ти|чь)$|^[a-z]+$/u.test(tokens[0])) tokens.shift();
  const specific = tokens.filter(t => ACRONYMS.has(t)
    || (t.length >= 3 && !STOP_WORDS.has(t) && !GENERIC.test(t) && /\p{L}/u.test(t)));
  return [...new Set(specific.map(stem))];
}

function reminderTopic(clause) {
  const normalized = clause.toLowerCase().replaceAll('ё', 'е');
  return (TOPIC_RU.exec(normalized) ?? TOPIC_EN.exec(normalized))?.[1];
}

export function parseReminder(text) {
  const summary = clean(text).replace(/[.!]+$/u, '').replace(/^(?:запомни(?:,? что)?|remember(?: that)?|исправление|поправка|correction)[,: ]+/iu, '');
  if (!summary || summary.length > 260 || /[?<>]/u.test(summary)) return null;
  const marker = REMIND.exec(summary);
  let topic;
  let task;
  if (marker) {
    let clause = summary.slice(0, marker.index);
    task = summary.slice(marker.index + marker[0].length);
    if (!clause && reminderTopic(task)) {
      // "Напомни, когда снова заговорим о поездке, проверить паспорт."
      const embedded = /^([^,]+),\s*(?:to\s+)?(.+)$/iu.exec(task);
      if (!embedded) return null;
      [, clause, task] = embedded;
    } else if (!clause) {
      // "Remind me to check the visa when we talk about Tokyo."
      const split = /[, ]+(?=(?:when(?:ever)?|if|next time|когда|если|как только)\s)/iu.exec(task);
      if (!split) return null; // No calendar or time-based reminder promises.
      clause = task.slice(split.index + split[0].length);
      task = task.slice(0, split.index);
    }
    topic = reminderTopic(clause);
    if (!topic) return null;
    // “Напомни Маше проверить паспорт” addresses somebody else. It must
    // not become a reminder for the owner even on the ordinary chat path.
    if (/напомни/iu.test(marker[0]) && (/^(?:ему|ей|нам|им|себе|другим)(?: |$)/iu.test(task)
      || /^[а-яё]+[уеюям] (?:[а-яё]+ )?(?:об?|про|что|как|[а-яё]+(?:ть|ться|ти|чь))(?: |$)/iu.test(task)
      || topic.includes(',') && /^[а-яё]+[уеюям]$/iu.test(task))) return null;
  } else {
    task = COMMITMENT.exec(summary)?.[1];
    if (!task || /^(?:know|understand|ask you|знать|понять|ли|чтобы|не)\s/iu.test(task)) return null;
  }
  const action = anchors(task, true);
  const keywords = topic ? anchors(topic) : action;
  if (task.length < 3 || !keywords.length || (!topic && words(task).length < 2)) return null;
  return { summary, task, topic, action, keywords, explicit: Boolean(topic) };
}

// Unlike the topic matcher this retains every qualifier and word order.
export function reminderPhrase(text) {
  return words(text).map(stem).join(' ');
}

// Do not treat quoted examples, code snippets or translation tasks as live
// instructions from the owner.
function userStatements(text) {
  const input = String(text ?? '').slice(0, 8000).trim();
  if (/^(?:translate|define|what is|переведи|что такое|дай определение)(?:[\s:,.]|$)/iu.test(input)) return '';
  return input
    .replace(/`{3}[\s\S]*?(?:`{3}|$)/gu, ' ')
    .replace(/^[ \t]*>.*$|`[^`\n]*`/gmu, ' ')
    .replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu, quoted => words(quoted).length > 1 ? ' ' : quoted)
    .trim();
}

export function extractReminderFacts(userText) {
  const facts = [];
  for (const sentence of userStatements(userText).split(/(?<=[.!?])\s+|[\n;]+/u)) {
    const reminder = parseReminder(sentence);
    if (!reminder) continue;
    facts.push({
      relation: 'commitment', kind: 'commitment',
      canonicalName: ('Commitment: ' + reminder.summary).slice(0, 120),
      summaryText: reminder.summary,
      domainSlice: 'personal', decayClass: 'Semantic', polarity: 'positive',
    });
    if (facts.length >= 4) break;
  }
  return facts;
}

function eligible(edge, requester, dendrem, now) {
  return edge?.provenance?.sourceKind === 'user_chat' && edge.provenance.botId === requester.botId
    && edge.trustTier === 'T0_USER_EXPLICIT' && !edge.tainted && edge.status === 'confirmed'
    && edge.polarity === 'positive' && !edge.expiredAt && Date.parse(edge.validFrom) <= now.getTime()
    && ['commitment', 'academic_event', 'stated_fact'].includes(edge.relation)
    && visibleInPrompt(edge) && dendrem.canRead(requester, edge)
    && (edge.compartment === 'PUBLIC' || requester.lifeGraphReadSlices?.length !== 0);
}

const CANCEL = /(?:^| )(?:cancel(?:led|ed)?|stop reminding me|don t remind me|do not remind me|no longer need|no need to remind|forget (?:the |my )?reminder|не напоминай|не надо напоминать|больше не нужно|больше не надо|отмени(?:л[аи]?)?|отменен[аоы]?|забудь (?:про |об? )?напоминание|сними напоминание)(?: |$)/u;
const DONE = /(?:^| )(?:done|completed|finished|готов[аоы]?|завершен[аоы]?|выполнен[аоы]?|сделан[аоы]?|сделал[аи]?|выполнил[аи]?|завершил[аи]?)(?: |$)/u;
const UNCERTAIN = /(?:^| )(?:not|never|haven t|didn t|isn t|wasn t|won t|if|when|will|если|когда|пока не|не)(?: |$)/u;
const IRREGULAR = new Map([
  ['send', 'sent'], ['pay', 'paid'], ['buy', 'bought'], ['write', 'wrote'],
  ['submit', 'submitted'], ['get', 'got'], ['make', 'made'], ['do', 'did'],
]);

function matches(query, keys) {
  return keys.length > 0 && keys.every(k => query.has(k));
}

function completed(tokens, reminder) {
  // "checked the passport" is not "renewed the passport". Only accept an
  // explicit status or an action inflection belonging to the original task.
  const [verb] = words(reminder.task);
  if (!verb) return false;
  if (/(?:ть|ться)$/u.test(verb)) {
    const past = verb.replace(/(?:ть|ться)$/u, 'л');
    return tokens.some(t => t === past || t === past + 'а' || t === past + 'и');
  }
  if (!/^[a-z]+$/u.test(verb)) return false;
  const regular = verb.endsWith('e') ? verb + 'd' : verb + 'ed';
  return tokens.includes(IRREGULAR.get(verb) ?? regular);
}

// Owner UI projection. No prompts, cookies, unfiltered graph payloads or internal flags.
export function listContextualReminders({ store, dendrem, bot, now = new Date() }) {
  if (!bot?.id || !store?.listArmedProspectiveTriggers || !dendrem) return [];
  const requester = memoryRequester(bot);
  const items = [];
  for (const trigger of store.listArmedProspectiveTriggers({ botId: bot.id })) {
    if (trigger.payload?.kind !== KIND || trigger.linkedEdgeIds?.length !== 1
        || !(Date.parse(trigger.expiresAt) > now.getTime())) continue;
    const edge = store.getEdgeRaw(trigger.linkedEdgeIds[0]);
    if (!eligible(edge, requester, dendrem, now) || edge.revokedBy || Date.parse(edge.validTo) <= now.getTime()) continue;
    const parsed = parseReminder(edge.summaryText);
    if (!parsed) continue;
    items.push({ id: trigger.id, expiresAt: trigger.expiresAt, explicit: parsed.explicit, text: parsed.summary });
  }
  return items.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
}

function classify(text) {
  const input = userStatements(text);
  const clauses = input.split(/(?<=[.!?])\s+|[\n;]+/u).map(clause => {
    const tokens = words(clause);
    const normalized = tokens.join(' ');
    const cancel = CANCEL.test(normalized);
    const uncertain = clause.includes('?') || UNCERTAIN.test(normalized.replace(CANCEL, ' '));
    const plural = /(?:^| )(?:reminders|напоминания|напоминаний)(?: |$)/u.test(normalized);
    return { keys: new Set(tokens.map(stem)), tokens, cancel, done: DONE.test(normalized), uncertain, plural };
  });
  const suppress = clauses.some(c => c.cancel || c.done)
    || extractReminderFacts(input).length > 0
    || /^(?:i (?:have |already )?[a-z]+ed |я (?:уже )?[а-яё]+л[аи]? )/iu.test(input);
  return { clauses, suppress };
}

function evaluate(clause, reminder) {
  const topic = matches(clause.keys, reminder.keywords);
  const task = matches(clause.keys, reminder.action);
  const completion = task && (clause.done || completed(clause.tokens, reminder));
  const resolve = !clause.uncertain && ((clause.cancel && (task || topic)) || completion);
  const specificity = resolve ? new Set([...(topic ? reminder.keywords : []), ...(task ? reminder.action : [])]).size : 0;
  return { topic, completion, resolve, specificity };
}

function candidates({ store, dendrem, bot, route, now }, text, commit = false) {
  if (!store?.listArmedProspectiveTriggers || !dendrem?.canRead || !bot?.id || !text?.trim()) return [];
  const armed = store.listArmedProspectiveTriggers({ botId: bot.id })
    .filter(t => t.payload?.kind === KIND && t.linkedEdgeIds.length === 1);
  if (!armed.length) return [];
  const requester = memoryRequester(bot);
  const query = classify(text);
  const local = isLocalFreeRoute(route);
  const matcher = new ProspectiveMatcher(store);
  const results = [];
  const resolutions = new Map();
  for (const trigger of armed) {
    if (matcher.checkCancellation(trigger, {}, now).cancelled) continue;
    const edge = store.getEdgeRaw(trigger.linkedEdgeIds[0]);
    if (!eligible(edge, requester, dendrem, now)) continue;
    const reminder = parseReminder(edge.summaryText);
    if (!reminder) continue;
    let relevant = false;
    let suppress = query.suppress;
    for (const clause of query.clauses) {
      const match = evaluate(clause, reminder);
      if (match.topic) relevant = true;
      if (match.completion) suppress = true;
      if (commit && match.resolve) {
        const options = resolutions.get(clause) ?? [];
        options.push({ id: trigger.id, specificity: match.specificity });
        resolutions.set(clause, options);
      }
    }
    if (suppress || !relevant) continue;
    if (!local && (edge.syncPolicy === 'mac_only' || edge.compartment === 'CONFIDENTIAL_NDA')) continue;
    results.push({ trigger, edge, reminder });
  }
  // Prefer an explicitly named action over another reminder sharing only the
  // project. A tie is ambiguous unless the owner explicitly used the plural.
  for (const [clause, options] of resolutions) {
    const best = Math.max(...options.map(o => o.specificity));
    const hits = options.filter(o => o.specificity === best);
    if (hits.length === 1 || clause.plural) {
      for (const hit of hits) matcher.cancel(hit.id);
    }
  }
  return results.sort((a, b) => Number(b.reminder.explicit) - Number(a.reminder.explicit)
    || b.trigger.createdAt.localeCompare(a.trigger.createdAt)).slice(0, LIMIT);
}

// Closed triggers retain their scope, so their original graph fact cannot
// become an automatic prompt hint after delivery or cancellation.
export function localReminderEdge(store, botId, edgeId) {
  return store?.getProspectiveTrigger?.(triggerId(botId, edgeId))?.payload?.localOnly === true;
}

/** Prompt preparation may be retried. Never consume a match here. */
export function recallCommitments({ store, dendrem, bot, queryText, route, now = new Date(), reminderRuns }) {
  return candidates({ store, dendrem, bot, route, now }, queryText).map(({ edge, reminder, trigger }) => ({
    cueSignature: reminder.task, ceilingLevel: 'I1', summaryText: reminder.summary, edgeId: edge.id,
    ...((trigger.payload.localOnly || reminderRuns?.has(edge.provenance.runId)) && { localOnly: true }),
  }));
}

// Compare the entire action in one visible clause. A topic hit or even the
// right object with a different verb is not evidence that the task was shown.
function mentionsTask(text, task) {
  const normalize = value => words(value).filter(t => !['my', 'your', 'the'].includes(t));
  const [verb, ...rest] = normalize(task);
  const visible = text.replace(/<!--[\s\S]*?(?:-->|$)|\]\([^)\n]*\)/gu, ' ');
  if (!verb || !rest.length) {
    // A one-word task needs an explicit reminder label on its own line.
    return visible.split('\n').some(line => {
      const body = /^(?:напоминание|напоминаю|reminder)\s*:\s*(.+)$/iu.exec(line.trim())?.[1];
      return body && words(body).join(' ') === words(task).join(' ');
    });
  }
  const verbs = new Set([verb]);
  // Common Russian infinitive -> imperative pairs, including polite forms.
  const base = verb.match(/^(.+)[ие]ть$/u)?.[1];
  if (base) for (const suffix of ['ь', 'ьте', 'и', 'ите']) verbs.add(base + suffix);
  if (/[ая]ть$/u.test(verb)) {
    verbs.add(verb.slice(0, -2) + 'й');
    verbs.add(verb.slice(0, -2) + 'йте');
  }
  if (verb === 'взять') { verbs.add('возьми'); verbs.add('возьмите'); }
  return visible.split(/[\n.!?;]/u).some(clause => {
    const tokens = normalize(clause);
    return tokens.some((t, i) => verbs.has(t) && rest.every((word, j) => tokens[i + j + 1] === word)
      && !/(?:^| )(?:не|не нужно|не надо|не стоит|not|don t|never)$/u.test(tokens.slice(Math.max(0, i - 2), i).join(' ')));
  });
}

// Keep machine-readable replies and exact-output requests intact. A future
// ordinary turn can still deliver these cues.
const STRICT = /\b(?:json|yaml|csv|xml|(?:reply|respond|return|output|answer|give|provide)(?: with)? only|(?:code|number|word|text) only|exactly|strictly|one word|one sentence|no explanation)\b|(?:^|\s)(?:только|ровно|строго|одним словом|одним предложением|без пояснений|без комментариев)(?!\p{L})/iu;

/** Re-read only cues prepared for local delivery or admitted to the final
 * prompt. Never manufacture an action from a quote or a generated answer. */
export function planReminderReply({
  store, dendrem, bot, route, now = new Date(), userText, assistantText, preparedEdgeIds = [], signatures, localIds = [],
}) {
  if (!assistantText?.trim() || STRICT.test(clean(userText)) || /^\s*[[{<]|[\x60~]{3}|<!--(?![\s\S]*-->)/u.test(assistantText)) return;
  const label = /[а-яё]/iu.test(userText) ? 'Напоминание' : 'Reminder';
  const shown = [];
  const mentioned = [];
  let text = assistantText;
  for (const { edge, reminder, trigger } of candidates({ store, dendrem, bot, route, now }, userText)) {
    if (!preparedEdgeIds.includes(edge.id) || (signatures && signatures.get(edge.id) !== sha256Hex(reminder.summary))) continue;
    if (!mentionsTask(text, reminder.task)) {
      if (!reminder.explicit) continue;
      // The owner's task is literal text, never an image, link or control.
      const literal = reminder.task.replace(/[\\[\]_*~|\x60]/gu, '\\$&');
      text += '\n\n' + label + ': ' + literal + '.';
    } else if (trigger.payload.localOnly || localIds.includes(edge.id)) mentioned.push(edge.id);
    shown.push(trigger);
  }
  if (shown.length) return { text, shown, mentioned };
}

/** Only the final, persisted owner chat reply acknowledges a delivery. */
export function confirmReminderReply({ store, botId, runId, message, plan, now }) {
  if (!message?.id || message.botId !== botId || !runId || message.runId !== runId
    || message.role !== 'assistant' || message.text !== plan.text || message.dryRun
    || message.partial || message.streaming || message.metadata?.error || message.metadata?.partial
    || message.metadata?.streaming || message.metadata?.source || message.metadata?.channelId
    || !['direct', 'deep', 'single'].includes(message.metadata?.beat)) return;
  const matcher = new ProspectiveMatcher(store);
  for (const trigger of plan.shown) {
    if (trigger.botId === botId && store.getProspectiveTrigger(trigger.id)?.status === 'armed'
      && !matcher.checkCancellation(trigger, {}, now).cancelled) {
      store.updateProspectiveTriggerStatus(trigger.id, 'fired', now.toISOString());
    }
  }
}

/** Ingestion can arm a request or record the owner's cancellation/completion.
 * A prompt selection or an assistant draft alone cannot consume a reminder. */
export function trackCommitments({ store, dendrem, bot, edges = [], userText, route, localReminder = false, now = new Date() }) {
  if (!store?.listArmedProspectiveTriggers || !dendrem?.canRead || !bot?.id || !userText?.trim()) return;
  candidates({ store, dendrem, bot, route, now }, userText, true);

  if (!edges.length) return;
  const requester = memoryRequester(bot);
  const matcher = new ProspectiveMatcher(store, { clock: () => now });
  const targets = new Set(extractReminderFacts(userText).map(f => f.summaryText.toLowerCase()));
  if (!targets.size) return;
  const { clauses } = classify(userText);
  // The same sentence can also match an academic or generic fact pattern.
  // Prefer the dedicated commitment when present and register only once.
  const ordered = [...edges].sort((a, b) => Number(b.relation === 'commitment') - Number(a.relation === 'commitment'));
  for (const edge of ordered) {
    if (!eligible(edge, requester, dendrem, now)) continue;
    const reminder = parseReminder(edge.summaryText);
    if (!reminder || !targets.delete(reminder.summary.toLowerCase())) continue;
    if (clauses.some(clause => evaluate(clause, reminder).resolve)) continue;
    matcher.register({
      id: triggerId(bot.id, edge.id),
      botId: bot.id, linkedEdgeIds: [edge.id], compartment: edge.compartment,
      cueSignature: KIND, ceilingLevel: 'I1', payload: { kind: KIND, ...(localReminder && { localOnly: true }) },
      expiresAt: new Date(now.getTime() + (reminder.explicit ? 30 : 7) * DAY_MS).toISOString(),
    });
  }
}

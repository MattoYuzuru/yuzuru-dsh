// The graph owns actual revisions. This module only uses candidates from
// the current authorized search. It never reads or writes the store.
const AMENDMENT = /^(?:correction|update|corrected|поправка|исправление|уточнение|обновление)(?:\s*[:,—-]\s*|\s+)/u;
const CHANGE = /^(?:i (?:have |just |now |recently )*(?:moved|rescheduled|switched|changed|updated|replaced|revised|cancelled|canceled)|я (?:(?:теперь|недавно|уже) )*(?:переехал|перенес|перенесл|изменил|поменял|обновил|заменил|отменил)а?)(?!\p{L})/u;
const ASSIGNMENT = /^((?:my|our|мой|моя|мое|мои|наш|наше|наша|наши) [\p{L}\d'-]+(?: [\p{L}\d'-]+){0,6}?) (is now|are now|now costs|now is|changed to|is|are|costs|теперь составляет|теперь стоит|теперь|сейчас|составляет|стоит|—|-) (.+)$/u;
const UNCERTAIN = /[?«»"“”<>\x60;…]|(?:^|[^\p{L}])(?:maybe|perhaps|probably|likely|possibly|tentatively|if|might|could|or|not|instead|previously|before|если|вдруг|возможно|наверное|вероятно|предположительно|кажется|может|или|ли|не|вместо|раньше)(?!\p{L})/u;
const WITHDRAWN = /^((?:my|our|мой|моя|мое|мои|наш|наше|наша|наши) [\p{L}\d'-]+(?: [\p{L}\d'-]+){0,6}?) (?:is (?:no longer valid|invalid|cancelled|canceled|withdrawn)|no longer applies|больше не действует|недействителен|недействительна|отменен[ао]?|отозван[ао]?)$/u;

export function updateIntent(query, owner) {
  const past = /(?:^|[^\p{L}])(?:past|before|original(?:ly)?|earlier|prior|previous(?:ly)?|first|used to|was|were|all|both|compare|list|был[оаи]?|изначально|первоначально|раньше|ранее|прежн[а-я]*|предыдущ[а-я]*|перв[а-я]*|впервые|все|сравни|перечисли)(?!\p{L})/u.test(query);
  const current = /(?:^|[^\p{L}])(?:current(?:ly)?|now|most recent|latest|updated|сейчас|теперь|актуальн[а-я]*|текущ[а-я]*|последн[а-я]*)(?!\p{L})/u.test(query);
  const present = owner && /(?:^|[^\p{L}])(?:what|where|when|who|which|how)(?:['’]s|(?: [\p{L}'’-]+){0,3} (?:is|are|do|does))\b|(?:^|[^\p{L}])(?:какой|какая|какое|какие|где|что|сколько|когда|чем|кто)(?!\p{L})/u.test(query);
  // An oblique question can be about a different object of the same verb.
  // Permit exact keyed corrections without promoting a merely similar story.
  const exactOnly = owner && /(?:^|[^\p{L}])как(?:ую|ого|ому|ом|им|их|ими)?(?!\p{L})/u.test(query);
  return { past, current: current && !past, present: Boolean(present && !past), exactOnly: Boolean(exactOnly && !past) };
}

// Unlike a ranking hint, retiring a saved statement must be justified by
// the whole turn. A sentence inside an example or a question is not enough.
export function withdrawalSlot(text) {
  if (!text || text.length > 240) return null;
  const plain = text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim().replace(/[.!]$/u, '');
  const subject = WITHDRAWN.exec(plain)?.[1];
  if (!subject || !/^(?:my|мой|моя|мое) /u.test(subject)
      || / (?:и|или|ли|and|or|maybe|perhaps|вероятно|возможно|наверное|кажется)(?: |$)/u.test(subject)) return null;
  return subject + '|value';
}

// Exact repeated subjects only. Similarity and chronology alone cannot prove
// the newer message invalidates an earlier one. Reject uncertain, quoted,
// partial or multi-clause messages instead of guessing at their scope.
export function statedChange(text) {
  const statement = text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim().replace(/[.!]+$/u, '');
  if (!statement || statement.length > 360 || UNCERTAIN.test(statement) || /[.!]\s/u.test(statement)) return null;
  const subject = statement.replace(AMENDMENT, '');
  const pair = ASSIGNMENT.exec(subject);
  const amended = subject !== statement || CHANGE.test(subject)
    || Boolean(pair && /now|changed|теперь|сейчас/u.test(pair[2]));
  const slot = pair && !/,|(?:^| )(?:and|but|и|но|а)(?: |$)/u.test(subject)
    ? pair[1] + (/costs|стоит/u.test(pair[2]) ? '|price' : '|value') : null;
  if (!amended && !slot) return null;
  return { slot, amended };
}

// Inspect complete sentences from one verified speaker, before clipping. A
// free-standing correction label belongs to its next sentence only. Never
// combine a subject in one source with a new value from a different source.
export function exactClaim(text) {
  if (!text || text.length > 1600 || /[«»"“”<>\x60;…]/u.test(text)) return null;
  const sentences = text.trim().split(/(?<=[.!?])\s+/u);
  let claim, prefix;
  for (const sentence of sentences) {
    if (/^(?:correction|update|поправка|исправление|уточнение|обновление)[.!]$/iu.test(sentence)) {
      prefix = sentence;
      continue;
    }
    const raw = prefix ? prefix + ' ' + sentence : sentence;
    const separateLabel = Boolean(prefix);
    prefix = null;
    const plain = sentence.normalize('NFKC').toLowerCase().replaceAll('ё', 'е')
      .replace(/[.!]+$/u, '').replace(AMENDMENT, '');
    const withdrawn = WITHDRAWN.exec(plain);
    const change = withdrawn ? { slot: withdrawn[1] + '|value', amended: true } : statedChange(sentence);
    if (!change?.slot) continue;
    if (claim || raw.length > 360 || /(?:^| )(?:was|were|будет|был[аои]?|может|или|не|or|and|и)(?: |$)/u.test(change.slot.split('|')[0])) return null;
    claim = { slot: change.slot, amended: separateLabel || change.amended, text: raw };
  }
  return claim ?? null;
}

// At most one slot may exchange an admitted reference for a newer, complete
// correction. Never add a new subject, cross bot/compartment boundaries or
// displace an unrelated source. A correction that cannot fit still prevents
// the superseded value from being presented on its own.
export function refreshClaim(used, available, { scrub, fits }) {
  for (const anchor of used) {
    if (!anchor.claim) continue;
    const same = row => row.claim?.slot === anchor.claim.slot && row.claim.scope === anchor.claim.scope;
    const matches = available.filter(same).sort((a, b) => b.at.localeCompare(a.at));
    const latest = matches.find(row => row.claim.typed);
    if (!latest?.claim.amended || latest.at <= anchor.at
        || matches.some(r => r.at > latest.at || (r.at === latest.at && r.claim.typed && r.id !== latest.id))) continue;
    const updated = { ...latest, line: scrub(latest.claim.line), expanded: undefined, change: latest.claim };
    const keep = row => !same(row) || row.at > latest.at;
    const others = used.filter(keep);
    const at = used.findIndex(row => !keep(row));
    const next = [...others.slice(0, at), updated, ...others.slice(at)];
    return fits(next) ? next : others;
  }
  return used;
}

export function selectRevisions(admitted, intent) {
  if (!intent?.updates || intent.updates.past || intent.advice || intent.speech || intent.window
      || (intent.history && !intent.updates.current && !intent.updates.present)) return admitted;
  const active = admitted.slice();
  // Process in ascending observation order so a later return to an earlier
  // value can move ahead of an intermediate correction, even if unmarked.
  const latest = intent.updates.current || intent.updates.present;
  const revisions = admitted.filter(r => r.change?.amended || (latest && (r.change?.slot || r.ownerTerms?.length >= 2)))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  for (const change of revisions) {
    let index = active.indexOf(change);
    if (index < 0) continue;
    for (const older of active.slice()) {
      if (!older.userObservation || !(older.at < change.at)) continue;
      const same = change.change?.slot && change.change.slot === older.change?.slot;
      if (same && change.change.amended && !intent.history) {
        active.splice(active.indexOf(older), 1);
        index = active.indexOf(change);
        continue;
      }
      // Chronology can break a near tie on a present-tense question. Only
      // count words in the owner's own assertions, never a reply or question.
      // Inexact overlap permits reordering but never removes a source.
      if (!same && !(latest && change.ownerTerms?.filter(term => older.ownerTerms?.includes(term)).length >= 2
          && (change.change?.amended || change.ownerTerms.length >= older.ownerTerms.length - 1))) continue;
      const earlier = active.indexOf(older);
      if (earlier < index) {
        active.splice(index, 1);
        active.splice(earlier, 0, change);
        index = earlier;
      }
    }
  }
  return active;
}

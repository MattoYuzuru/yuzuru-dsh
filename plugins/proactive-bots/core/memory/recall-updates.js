// The graph owns actual revisions. This module only rearranges references
// already selected for the current prompt. It never writes to the store.
const AMENDMENT = /^(?:correction|update|corrected|поправка|исправление|уточнение|обновление)(?:\s*[:,—-]\s*|\s+)/u;
const CHANGE = /^(?:i (?:have |just |now |recently )*(?:moved|rescheduled|switched|changed|updated|replaced|revised|cancelled|canceled)|я (?:(?:теперь|недавно|уже) )*(?:переехал|перенес|перенесл|изменил|поменял|обновил|заменил|отменил)а?)(?!\p{L})/u;
const ASSIGNMENT = /^((?:my|our|мой|моя|мое|мои|наш|наше|наша|наши) [\p{L}\d'-]+(?: [\p{L}\d'-]+){0,6}?) (is now|are now|now costs|now is|changed to|is|are|costs|теперь составляет|теперь стоит|теперь|сейчас|составляет|стоит|—|-) (.+)$/u;
const UNCERTAIN = /[?«»"“”<>\x60;…]|(?:^|[^\p{L}])(?:maybe|perhaps|if|might|could|or|not|instead|previously|before|если|вдруг|возможно|наверное|может|или|ли|не|вместо|раньше)(?!\p{L})/u;

export function updateIntent(query, owner) {
  const past = /(?:^|[^\p{L}])(?:past|before|original(?:ly)?|earlier|prior|previous(?:ly)?|first|used to|was|were|all|both|compare|list|был[оаи]?|изначально|первоначально|раньше|ранее|прежн[а-я]*|предыдущ[а-я]*|перв[а-я]*|впервые|все|сравни|перечисли)(?!\p{L})/u.test(query);
  const current = /(?:^|[^\p{L}])(?:current(?:ly)?|now|most recent|latest|updated|сейчас|теперь|актуальн[а-я]*|текущ[а-я]*|последн[а-я]*)(?!\p{L})/u.test(query);
  const present = owner && /(?:^|[^\p{L}])(?:what|where|when|who|which|how)(?:['’]s|(?: [\p{L}'’-]+){0,3} (?:is|are|do|does))\b|(?:^|[^\p{L}])(?:како[ейяю]|какие|где|что|сколько|когда|чем|кто)(?!\p{L})/u.test(query);
  return { past, current: current && !past, present: Boolean(present && !past) };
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

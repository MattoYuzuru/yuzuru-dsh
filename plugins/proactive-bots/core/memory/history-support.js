// Optional supporting dialogue for an explicit, direct history read. Never
// change the order, text budget or contents of already admitted excerpts.
//
// A short answer to a multi-message question may mention only one noun
// ("there were 42 postcards"). A common term in a focused conversation can
// therefore be precisely the clue needed to recover an operand. Don't do
// this for attributes like price, date or size alone.
const generic = new Set((
  'дела нужно раньш потом теперь дальше уже конец перв втор последн како каки котор когд сколько скольк завтра сегодня вчера ' +
  'день дней время времен месяц года утром вечер минут часа часов цена стоимост размер сумм номер цвет ' +
  'много больш маленьк лучш всего хочу хотел могут могу могла пришл остал назван нравит люблю давай будет быть тоже ' +
  'ничего только чтобы потому также свой нашей показ обмен сказал решил сделал после посл очень весь этот этом моем ' +
  'first other about their there earlier since year month week want going time thing like that people should could ' +
  'name size price color number kind total hour minute today tomorrow yesterday'
).split(' '));
const useful = term => /^[a-zа-я]{4,30}$/u.test(term) && !generic.has(term);
const eligible = row => row.userObservation && !!row.passage?.user && !!row.sourceRunId && !!row.scope
  && !row.tainted && !row.pin && !/(?:^|\s)(?:User|Dot|Unverified speaker):/u.test(row.passage.user);

function relatedSpellings(term) {
  // A fleeting vowel in the Russian genitive plural may disappear in
  // the singular and other cases (e.g. коробка — коробок).
  const plural = /^([а-я]{3,}[^аеиоуыэюяй])[ео]к$/u.exec(term);
  if (plural) return [plural[1] + 'к'];
  const singular = /^([а-я]{3,}[^аеиоуыэюяй])к$/u.exec(term);
  return singular ? [singular[1] + 'ок', singular[1] + 'ек'] : [];
}

export function relatedTurns(primary, initial, intent, { terms, lookup }) {
  const subjects = [...intent.topics].filter(useful);
  if (!subjects.length) return [];
  const anchors = primary.filter(a => eligible(a) && a.passage.user.length <= 600).slice(0, 3);
  const owners = anchors.map(a => ({ scope: a.scope, terms: new Set(terms(a.passage.user).filter(useful)) }));
  const taken = new Set(primary.map(row => row.id));
  const result = [];
  const alternates = [...new Set(subjects.flatMap(relatedSpellings))].slice(0, 6);
  // One bounded hop only. Both words must occur together on the verified
  // user side of a single anchor that itself mentions the requested topic.
  const bridges = owners.filter(a => subjects.some(t => a.terms.has(t)))
    .map(a => ({ scope: a.scope, words: [...a.terms].filter(t => !intent.topics.has(t)).slice(0, 10) }))
    .filter(a => a.words.length >= 2);
  const hints = [...new Set([...alternates, ...bridges.flatMap(a => a.words)])].slice(0, 12);
  const rows = hints.length ? [...initial, ...lookup(hints)] : initial;
  const verified = rows.filter(eligible).map(row => ({ row, terms: new Set(terms(row.passage.user).filter(useful)) }));
  const seen = new Map();
  for (const { row, terms: found } of verified) {
    for (const term of subjects) {
      if (!found.has(term)) continue;
      const key = row.scope + '|' + term;
      if (!seen.has(key)) seen.set(key, new Set());
      seen.get(key).add(row.sourceRunId);
    }
  }
  for (const { row, terms: found } of verified) {
    if (taken.has(row.id)) continue;
    const variant = alternates.some(t => found.has(t));
    const repeated = subjects.some(t => found.has(t) && seen.get(row.scope + '|' + t)?.size >= 2);
    const linked = bridges.some(g => g.scope === row.scope && g.words.filter(t => found.has(t)).length >= 2);
    if (!variant && !repeated && !linked) continue;
    result.push({ row, priority: linked ? 3 : variant ? 2 : 1 });
  }
  return result.sort((a, b) => b.priority - a.priority || String(b.row.at).localeCompare(String(a.row.at))
    || a.row.id.localeCompare(b.row.id)).slice(0, 2).map(i => i.row);
}

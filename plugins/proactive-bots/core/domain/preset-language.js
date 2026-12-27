// The text shown in the preset editor is the single source of truth.
// When a user edits it, do not resurrect a removed dropdown preference.
export const PRESET_REPLIES = Object.freeze({
  ru: Object.freeze({
    en: 'Отвечай на английском, если пользователь не попросил иначе.',
    ru: 'Отвечай на русском, если пользователь не попросил иначе.',
  }),
  en: Object.freeze({
    en: 'Use English unless requested otherwise.',
    ru: 'Use Russian unless requested otherwise.',
  }),
});

export function presetLanguage(text) {
  if (!text) return '';
  // Only the canonical selection in the generated Response section counts.
  // Never infer a setting from a question, a quote, or the owner's example.
  let found = '', section = null, fence = '';
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && marker === line.trim()) fence = '';
      continue;
    }
    if (marker) { fence = marker; continue; }
    if (/^## (Что важно учитывать|Owner preferences)\s*$/.test(line)) break;
    if (/^#{1,6}\s/.test(line)) {
      section = line.trimEnd() === '## Как отвечать' ? 'ru' : line.trimEnd() === '## Response' ? 'en' : null;
      continue;
    }
    if (!section) continue;
    for (const lang of ['ru', 'en']) {
      if (line.trimEnd() !== PRESET_REPLIES[section][lang]) continue;
      if (found && found !== lang) return '';
      found = lang;
    }
  }
  return found;
}

export function presetReplyRule(text) {
  const language = presetLanguage(text);
  if (!language) return '';
  const name = language === 'ru' ? 'Russian' : 'English';
  return 'The owner explicitly selected ' + name + ' for replies. Write the answer entirely in ' + name +
    ', even when the question is in another language. Preserve required output formats, quotations and translations. ' +
    'Switch only for an explicit request in the current turn.';
}

/** A short, fixed cue for models that prefer the question's language. No profile text. */
export function presetQuestion(text, lang) {
  if (lang === 'ru') return 'Ответь полностью на русском, включая сам текст письма или заметки. Если в задании явно указан другой язык, выбери его. Соблюдай ограничения из настроек ответа. Сохрани нужные цитаты, команды и переводы.\n\nЗадание\n' + text;
  if (lang === 'en') return 'Write your entire answer in English, including any drafted or rewritten text, unless the task explicitly requests another language. Follow the output preferences from the profile. Preserve required quotes, code and translations.\n\nTask\n' + text;
  return text;
}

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

function savedPreference(text, automatic = false) {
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
      section = line.trimEnd() === '## Как отвечать' ? 'ru' : line.trimEnd() === '## Response' ? 'en'
        : automatic && ['## Стиль общения', '## Tone & Voice'].includes(line.trimEnd()) ? 'auto' : null;
      continue;
    }
    if (!section) continue;
    if (section === 'auto') {
      if (line.endsWith(' Отвечай на языке пользователя, русском или английском.')
          || line.endsWith(" Bilingual RU/EN matching the user's language.")) {
        if (found && found !== 'auto') return '';
        found = 'auto';
      }
      continue;
    }
    for (const lang of ['ru', 'en']) {
      if (line.trimEnd() !== PRESET_REPLIES[section][lang]) continue;
      if (found && found !== lang) return '';
      found = lang;
    }
  }
  return found;
}

export function presetLanguage(text) {
  return savedPreference(text);
}

export function presetReplyRule(text) {
  const language = savedPreference(text, true);
  // One stable string across mixed-language turns. Do not copy any owner
  // content into a control message or guess a profile from the UI locale.
  if (language === 'auto') {
    return 'Use the language of the current user request for the entire answer. Answer an English question in English and a Russian question in Russian. Do not follow the language of onboarding, system text, earlier messages or recalled facts. Respect an explicit target language, quotations and code.';
  }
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

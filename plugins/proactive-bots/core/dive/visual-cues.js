// The only screen data allowed out of this module is a closed vocabulary.
// A row must match a whole UI label. Never tokenize prose for action words,
// infer a successful click, retain phrases, or interpolate the owner's question.
const controls = new Map();
const labels = new Map();
const intents = new Map();
const positions = new Map([
  ['top left', ['at the top left', 'вверху слева']],
  ['top center', ['at the top center', 'вверху по центру']],
  ['top right', ['at the top right', 'вверху справа']],
  ['middle left', ['on the left', 'слева посередине']],
  ['center', ['in the center', 'в центре']],
  ['middle right', ['on the right', 'справа посередине']],
  ['bottom left', ['at the bottom left', 'внизу слева']],
  ['bottom center', ['at the bottom center', 'внизу по центру']],
  ['bottom right', ['at the bottom right', 'внизу справа']],
]);
const zones = [...positions.keys()];
const fold = text => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/ +/gu, ' ').trim();

function control(id, en, ru, aliases = '', requests = '') {
  controls.set(id, [en, ru]);
  for (const word of [id, en, ru, ...aliases.split('|')].filter(Boolean)) {
    labels.set(fold(word), { control: id, state: 'visible' });
    intents.set(fold(word), id);
  }
  for (const word of requests.split('|').filter(Boolean)) intents.set(fold(word), id);
}

// Additional request forms are for understanding speech, never for recognizing
// screen content. Keep labels short enough for a spoken answer.
control('search', 'Search', 'Поиск', 'Find|Find report|Search mail|Search files|Найти|Найти отчёт|Поиск по документам', 'поиска|найти строку поиска|search bar');
control('filter', 'Filter', 'Фильтр', 'Filters|Filter by|Filter records|Filter by date|Фильтр по дате|Фильтры|Фильтрация|Фильтр по месяцу|Отфильтровать', 'фильтра|фильтром|фильтровать|фильтрах|фильтров|фильтры');
control('sort', 'Sort', 'Сортировка', 'Sort by|Сортировать|Упорядочить', 'отсортировать|сортировки');
control('apply', 'Apply', 'Применить', 'Apply filters|Apply filter|Применить фильтры|Применить фильтр');
control('reset', 'Reset', 'Сбросить', 'Reset filters|Clear filters|Очистить фильтры|Сбросить фильтры', 'сбросить фильтр|сброс|clear filter');
control('export', 'Export', 'Экспорт', 'Export PDF|Export to PDF|Export as PDF|Export CSV|Export as CSV|Export to CSV|Экспорт в PDF|Экспорт в CSV|Экспортировать|Выгрузить', 'экспорта|экспорту|выгрузка|выгрузки|экспортировать файл');
control('import', 'Import', 'Импорт', 'Import CSV|Import file|Импортировать|Импорт данных', 'импорта');
control('save', 'Save', 'Сохранить', 'Save changes|Save file|Сохранить изменения|Сохранить файл', 'сохранения|сохранять|сохраняется|сохранилось|сохранено|сохранился|сохранение|saved|saving');
control('save as', 'Save As', 'Сохранить как', 'Save a copy|Сохранить копию');
control('download', 'Download', 'Скачать', 'Download file|Download PDF|Скачать файл|Скачать PDF', 'скачать файл|скачивания|скачано');
control('upload', 'Upload', 'Загрузить', 'Upload file|Upload files|Загрузить файл|Загрузить файлы', 'загрузить файл|загрузки|загрузка');
control('attach', 'Attach', 'Прикрепить', 'Attach file|Attachment|Прикрепить файл|Вложение', 'добавить вложение|вложений|вложения');
control('preview', 'Preview', 'Предпросмотр', 'Quick Look|Review|Review result|Предварительный просмотр|Просмотр|Проверить итог', 'предпросмотра');
control('print', 'Print', 'Печать', 'Распечатать', 'печати');
control('copy', 'Copy', 'Копировать', 'Copy link|Скопировать|Копировать ссылку', 'копирования');
control('paste', 'Paste', 'Вставить', 'Paste values|Вставить значения', 'вставка');
control('create', 'Create', 'Создать', 'New|New file|New folder|New message|New document|Новый файл|Новая папка|Новое письмо|Новый документ', 'создания');
control('open', 'Open', 'Открыть', 'Open file|Открыть файл');
control('edit', 'Edit', 'Изменить', 'Редактировать|Правка', 'редактирование|правки');
control('undo', 'Undo', 'Отменить действие', 'Отменить последнее действие', 'вернуть назад');
control('redo', 'Redo', 'Повторить действие');
control('file', 'File', 'Файл', 'File menu|Меню файл');
control('menu', 'Menu', 'Меню', 'Main menu|Главное меню');
control('more', 'More', 'Ещё', 'More options|More actions|Дополнительно|Другие действия');
control('settings', 'Settings', 'Настройки', 'Preferences|Параметры|Настройка', 'настройках|настроек|настройку|настроить');
control('help', 'Help', 'Справка', 'Помощь');
control('next', 'Next', 'Далее', 'Next step|Дальше|Вперёд|Следующий шаг', 'продолжение');
control('previous', 'Back', 'Назад', 'Previous step|Предыдущий шаг');
control('continue', 'Continue', 'Продолжить');
control('done', 'Done', 'Готово', 'Finish|Завершить');
control('confirm', 'Confirm', 'Подтвердить', 'OK|ОК', 'подтверждения');
control('cancel', 'Cancel', 'Отмена', 'Отменить', 'отмены');
control('close', 'Close', 'Закрыть');
control('retry', 'Retry', 'Повторить', 'Try again|Попробовать снова|Повторить попытку', 'попробовать ещё раз');
control('refresh', 'Refresh', 'Обновить', 'Reload|Перезагрузить');
control('send', 'Send', 'Отправить', 'Send message|Отправить сообщение', 'отправки|отправка|отправлено|отправилось|sent');
control('share', 'Share', 'Поделиться', 'Общий доступ', 'доступа');
control('publish', 'Publish', 'Опубликовать', '', 'публикация|публикации');
control('delete', 'Delete', 'Удалить', 'Remove|Move to Trash|В корзину|Переместить в корзину', 'удаления');
control('play', 'Play', 'Воспроизвести', 'Воспроизведение');
control('pause', 'Pause', 'Пауза', 'Приостановить');
control('stop', 'Stop', 'Остановить', 'Стоп');
control('mute', 'Mute', 'Выключить звук', 'Mute microphone|Отключить микрофон', 'выключить микрофон');
control('unmute', 'Unmute', 'Включить звук', 'Unmute microphone|Включить микрофон');
control('camera', 'Camera', 'Камера', 'Video|Видео', 'камеру|камеры');
control('comments', 'Comments', 'Комментарии', 'Comment|Комментарий', 'комментариев');

const plain = new Set(controls.keys());
const outcomes = new Map();
function status(id, state, en, ru, aliases = '') {
  if (!controls.has(id)) controls.set(id, [en, ru]);
  outcomes.set(id + '/' + state, [en, ru]);
  for (const word of [en, ru, ...aliases.split('|')].filter(Boolean)) {
    labels.set(fold(word), { control: id, state });
    if (!intents.has(fold(word))) intents.set(fold(word), id);
  }
}
status('error', 'error', 'Error', 'Ошибка', 'Something went wrong|An error occurred|Произошла ошибка|Что-то пошло не так');
status('warning', 'warning', 'Warning', 'Предупреждение', 'Attention|Внимание');
status('offline', 'warning', 'Offline', 'Нет подключения', 'No connection|No internet connection|Нет сети|Нет интернета');
status('loading', 'loading', 'Loading', 'Загрузка', 'Please wait|Подождите|Идёт загрузка');
status('empty', 'warning', 'No results', 'Ничего не найдено', 'No results found|Нет результатов|Нет совпадений');
status('read only', 'warning', 'Read only', 'Только чтение', 'Read-only|View only|Только просмотр|Только для чтения');
status('unsaved', 'warning', 'Unsaved changes', 'Несохранённые изменения', 'Changes not saved|Изменения не сохранены');
status('save', 'loading', 'Saving', 'Сохранение', 'Saving changes|Сохранение изменений');
status('save', 'success', 'Saved', 'Сохранено', 'Changes saved|All changes saved|File saved|Файл сохранён|Изменения сохранены|Все изменения сохранены');
status('save', 'error', 'Save failed', 'Ошибка сохранения', 'Could not save|Failed to save|Не удалось сохранить');
status('send', 'loading', 'Sending', 'Отправка');
status('send', 'success', 'Sent', 'Отправлено', 'Message sent|Сообщение отправлено');
status('send', 'error', 'Send failed', 'Ошибка отправки', 'Failed to send|Не удалось отправить');
status('export', 'loading', 'Exporting', 'Идёт экспорт');
status('export', 'success', 'Export complete', 'Экспорт завершён', 'Exported|Экспортировано');
status('export', 'error', 'Export failed', 'Ошибка экспорта');
status('upload', 'loading', 'Uploading', 'Идёт загрузка файла');
status('upload', 'success', 'Upload complete', 'Загрузка завершена', 'Uploaded|Загружено');
status('upload', 'error', 'Upload failed', 'Ошибка загрузки');
status('filter', 'success', 'Filter applied', 'Фильтр применён', 'Filters applied|Фильтры применены');
status('copy', 'success', 'Copied', 'Скопировано', 'Copied to clipboard|Скопировано в буфер обмена');
status('success', 'success', 'Success', 'Успешно', 'Completed|Выполнено');

for (const [id, words] of [
  ['error', ['ошибку', 'ошибки', 'ошибкой', 'errors']],
  ['warning', ['предупреждения', 'предупреждением', 'warnings']],
  ['offline', ['подключение', 'интернет', 'connection']],
  ['loading', ['загрузка', 'загружается', 'грузится']],
  ['send', ['отправкой', 'отправился', 'отправилась', 'отправляется']],
  ['save', ['сохранением', 'сохранилась', 'сохранил', 'сохраняется']],
]) {
  for (const word of words) intents.set(word, id);
}

const flags = new Map([
  ['disabled', ['disabled', 'недоступно']], ['enabled', ['enabled', 'доступно']], ['selected', ['selected', 'выбрано']],
]);
const flagWords = new Map([
  ['disabled', 'disabled'], ['unavailable', 'disabled'], ['недоступно', 'disabled'], ['отключено', 'disabled'],
  ['enabled', 'enabled'], ['доступно', 'enabled'], ['включено', 'enabled'],
  ['недоступен', 'disabled'], ['недоступна', 'disabled'], ['отключен', 'disabled'], ['отключена', 'disabled'],
  ['доступен', 'enabled'], ['доступна', 'enabled'], ['включен', 'enabled'], ['включена', 'enabled'],
  ['selected', 'selected'], ['выбрано', 'selected'], ['выбран', 'selected'], ['выбрана', 'selected'],
]);

// Only normalize OCR confusables if the result is still an exact dictionary
// lookup. In particular do not look for keywords inside longer strings.
const latin = { а: 'a', с: 'c', е: 'e', і: 'i', к: 'k', о: 'o', р: 'p', ѕ: 's', х: 'x', у: 'y', '0': 'o' };
const cyrillic = { a: 'а', c: 'с', e: 'е', k: 'к', o: 'о', p: 'р', x: 'х', y: 'у', '0': 'о' };
function recognize(raw) {
  if (typeof raw !== 'string' || raw.length > 80 || /\p{C}/u.test(raw)) return;
  const text = fold(raw.replace(/([a-z])I(?=[a-z])/gu, '$1l'))
    .replace(/ *[⌘⇧⌥⌃]+[a-z]$/u, '').replace(/ *\.{3}$/u, '').trim();
  const qualified = /^(.+?)(?: \((\p{L}+)\)| \[(\p{L}+)\]| *(?:—|–|:|-) *(\p{L}+)| (\p{L}+))$/u.exec(text);
  const flag = qualified && flagWords.get(qualified.slice(2).find(Boolean));
  const name = flag ? qualified[1] : text;
  if (/^(?:←|<|‹) *(?:back|previous|назад)$/u.test(name)) return { control: 'previous', state: flag || 'visible' };
  if (/^(?:next|далее|дальше) *(?:→|>|›)$/u.test(name)) return { control: 'next', state: flag || 'visible' };
  const word = name.replace(/[\p{L}0]+/gu, token => {
    const table = (token.match(/[а-яё]/gu)?.length ?? 0) > token.length / 2 ? cyrillic : latin;
    return Array.from(token, c => table[c] ?? c).join('');
  });
  const compact = /^(?:\p{L} ){2,}\p{L}$/u.test(word) ? word.replaceAll(' ', '') : word;
  const match = labels.get(compact);
  if (!match) return;
  if (!flag) return match;
  if (match.state === 'visible') return { control: match.control, state: flag };
}

const priority = new Map(['error', 'warning', 'disabled', 'success', 'loading', 'selected', 'enabled', 'visible'].map((s, i) => [s, i]));
const rank = (a, b) => priority.get(a.state) - priority.get(b.state)
  || zones.indexOf(a.position) - zones.indexOf(b.position)
  || (a.control > b.control ? 1 : a.control < b.control ? -1 : 0);
const identifier = row => [row.control, row.position, row.state].join('/');

export function visualCues(rows) {
  if (!Array.isArray(rows)) return [];
  const found = new Map();
  for (const row of rows.slice(0, 256)) {
    const { text, x, y } = row ?? {};
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1 || y > 1) continue;
    const label = recognize(text);
    if (!label) continue;
    const zone = n => n < 1 / 3 ? 0 : n < 2 / 3 ? 1 : 2;
    const cue = { ...label, position: zones[zone(y) * 3 + zone(x)] };
    found.set(identifier(cue), cue);
  }
  return consolidate(found.values()).slice(0, 32);
}

// Revalidate both sides of the comparison. The guide also accepts serialized
// cues, so even these inputs are untrusted. Never use raw text as a fallback.
function checked(rows) {
  const clean = new Map();
  if (!Array.isArray(rows)) return [];
  for (const row of rows.slice(0, 32)) {
    const { control, state, position } = row ?? {};
    if (!controls.has(control) || !positions.has(position) || !priority.has(state)) continue;
    if (!outcomes.has(control + '/' + state) && !(plain.has(control) && (state === 'visible' || flags.has(state)))) continue;
    const cue = { control, state, position };
    clean.set(identifier(cue), cue);
  }
  return consolidate(clean.values());
}

// A step is tied to one label. Do not substitute nearby controls or infer
// that an operation succeeded from a visible button or a result message.
export function practiceHint(cues, target, language) {
  const ru = language === 'ru';
  const local = pair => pair[ru ? 1 : 0];
  const matches = checked(cues).filter(row => row.control === target);
  if (!matches.length) return ru ? 'Не различаю нужную подпись.' : 'I can’t see the expected label.';
  const status = matches.filter(row => outcomes.has(row.control + '/' + row.state));
  if (status.length > 1 || (!status.length && matches.length > 1))
    return ru ? 'Несколько совпадений. Сверьте вручную.' : 'Multiple matches. Check manually.';
  const row = status[0] ?? matches[0];
  const label = local(outcomes.get(row.control + '/' + row.state) ?? controls.get(row.control));
  return (ru ? 'В кадре «' + label + '» ' : 'Frame shows “' + label + '” ') + local(positions.get(row.position))
    + (flags.has(row.state) ? ' (' + local(flags.get(row.state)) + ')' : '') + '.';
}

// Conflicting state qualifiers in the same coarse cell do not establish
// availability. Retain the label only. Separate status messages may coexist.
function consolidate(items) {
  const ordinary = new Map(), statuses = [];
  for (const cue of items) {
    if (outcomes.has(cue.control + '/' + cue.state)) { statuses.push(cue); continue; }
    const key = cue.control + '/' + cue.position;
    const group = ordinary.get(key) ?? { cue, states: new Set() };
    if (cue.state !== 'visible') group.states.add(cue.state);
    ordinary.set(key, group);
  }
  for (const { cue, states } of ordinary.values()) {
    statuses.push({ ...cue, state: states.size === 1 ? states.values().next().value : 'visible' });
  }
  return statuses.sort(rank);
}

const supportingWords = new Set(['open', 'file', 'search', 'menu', 'help', 'next']);
function requestedControl(text) {
  const haystack = ' ' + text + ' ';
  let chosen, best = -1;
  for (const [phrase, id] of intents) {
    const index = haystack.lastIndexOf(' ' + phrase + ' ');
    if (index < 0) continue;
    // In "where do I find Save As?" find is not the target. Prefer specific
    // phrases, then the last named control over generic words like file.
    const score = (supportingWords.has(id) ? 0 : 20) + (phrase.includes(' ') ? 10 : 0) + index / 1000;
    if (score > best) { chosen = id; best = score; }
  }
  return chosen;
}

const related = new Map([
  ['save', ['save as', 'read only', 'unsaved', 'file']],
  ['save as', ['file', 'save']], ['export', ['file', 'more']], ['import', ['file', 'more']],
  ['filter', ['search', 'more']], ['settings', ['menu', 'more']],
  ['next', ['continue', 'done']], ['continue', ['next']], ['open', ['file']],
]);
const sensitiveAction = new Set(['delete', 'share', 'publish', 'send', 'confirm']);
const suggestions = ['retry', 'next', 'continue', 'apply', 'save', 'search', 'filter', 'export', 'save as', 'settings'];
function useful(a, b) {
  const order = row => sensitiveAction.has(row.control) ? 20
    : suggestions.includes(row.control) ? suggestions.indexOf(row.control) : 15;
  return priority.get(a.state) - priority.get(b.state) || order(a) - order(b) || rank(a, b);
}

// A document can have a recognizable toolbar even when none of its prose
// is in the cue vocabulary. Do not answer a reading request with that toolbar.
function asksForContent(query) {
  if (/(?:^| )(?:прочитай|прочтите|прочти|зачитай|перескажи|перескажите|что написано|что здесь написано|что тут написано|какая сумма|какой код|read aloud|read out|read the text|what does it say|what does this say|what is the code)(?: |$)/u.test(query)) return true;
  const ruDocument = /(?:^| )(?:отчет|документ|файл|таблиц|график|письм|текст|сообщени|ячейк|страниц|счет|диаграмм)[а-я]*(?: |$)/u;
  if (ruDocument.test(query) && /(?:^| )(?:что (?:там |здесь |тут |у нас )?(?:в|на|сказано|говорится|написано)|о чем|какая сумма|сколько|содержание|содержимое)(?: |$)/u.test(query)) return true;
  const enDocument = /(?:^| )(?:report|document|file|table|chart|email|message|invoice|cell|text|page|spreadsheet|pdf)(?: |$)/u;
  return enDocument.test(query) && /(?:^| )(?:what (?:s|is) (?:in|on|inside)|what (?:s|is) .{1,60} about|what does .{1,60} (?:say|contain|mean)|read(?! only)|summari[sz]e|contents of|how much)(?: |$)/u.test(query);
}

export function guideReply({ cues, previous, question, language } = {}) {
  const query = typeof question === 'string' ? fold(question.slice(0, 640)).replace(/[^\p{L}]+/gu, ' ').trim() : '';
  const ru = typeof language === 'string' && /^(?:ru|en)(?:-|$)/iu.test(language)
    ? /^ru/iu.test(language) : /[а-я]/u.test(query);
  const local = pair => pair[ru ? 1 : 0];
  const say = (en, russian) => ru ? russian : en;
  const quote = value => ru ? '«' + value + '»' : '“' + value + '”';
  const fallback = say('I can’t identify that here. You can show a one-time excerpt after reviewing it.',
    'Сейчас не могу это различить. Можно разово показать заранее проверенный фрагмент.');
  const current = checked(cues), before = checked(previous);
  if (asksForContent(query)) return say(
    'I can locate common controls and report their state. For the text, share a one-time excerpt after reviewing it.',
    'Вижу типовые кнопки, их расположение и состояние. Для разбора текста разово покажите заранее проверенный фрагмент.');
  if (!current.length) return fallback;
  const caption = cue => quote(local(outcomes.get(cue.control + '/' + cue.state) ?? controls.get(cue.control)));
  const describe = cue => caption(cue) + ' ' + local(positions.get(cue.position))
    + (flags.has(cue.state) ? ' (' + local(flags.get(cue.state)) + ')' : '');
  function show(items, n = 3) {
    return say('I see ', 'Вижу ') + items.slice(0, n).map(describe).join(', ') + '.';
  }

  const followup = /^(?:а |и )?(?:теперь|сейчас|что дальше|дальше|и что теперь|что теперь|а что теперь|так|what now|now|and now|what next|what s next|what about now|how about now)$/u.test(query);
  const compare = followup || /что (?:изменил|поменял|появил|исчезло|нового)|что стало|какие изменени|what (?:has )?changed|what s (?:changed|new|different)|any changes|difference/u.test(query);
  const target = followup ? undefined : requestedControl(query.replace(/\bwhat s new\b/gu, ''));
  const relevant = row => !target || row.control === target || row.state === target;
  const matching = current.filter(relevant);
  const earlier = before.filter(relevant);
  if (compare && before.length) {
    const was = new Set(earlier.map(identifier)), now = new Set(matching.map(identifier));
    const added = matching.filter(cue => !was.has(identifier(cue))).sort(useful);
    const missing = earlier.filter(cue => !now.has(identifier(cue)) && !added.some(c => c.control === cue.control));
    if (added.length || missing.length) {
      const first = added.length ? say('Now I see ', 'Теперь вижу ') + added.slice(0, 2).map(describe).join(', ') + '.' : '';
      if (added.length === 1 && !missing.length) {
        const prior = earlier.filter(c => c.control === added[0].control && !now.has(identifier(c)));
        if (prior.length === 1) return first + say(' Previously I saw ', ' Раньше было ') + describe(prior[0]) + '.';
      }
      const gone = missing.length ? say('I no longer see ', 'Больше не различаю ') + describe(missing[0]) + '.' : '';
      return [first, gone].filter(Boolean).join(' ');
    }
    if (!matching.length) return fallback;
    return say('No change in the labels I recognize. ', 'В знакомых подписях изменений не вижу. ') + show(matching.sort(useful), 1);
  }
  if (target) {
    const resultQuestion = /сохранил|сохранено|отправил|отправлено|получилось|заверш|почему|не работает|ошиб|did |has |saved|sent|fail|why|working/u.test(query);
    if (matching.length) {
      const items = matching.sort((a, b) => {
        const outcome = c => Number(outcomes.has(c.control + '/' + c.state));
        const statusFirst = resultQuestion ? -1 : 1;
        return statusFirst * (outcome(a) - outcome(b)) || rank(a, b);
      });
      const lead = items[0];
      if (resultQuestion && !outcomes.has(lead.control + '/' + lead.state)) {
        const warning = current.find(c => ['error', 'warning'].includes(c.state));
        return show(warning ? [lead, warning] : [lead]) + say(' I can’t confirm the result.', ' Подтвердить результат не могу.');
      }
      return show(items, 2);
    }
    const last = earlier[0];
    if (last) return say('I used to see ', 'Раньше видел ') + describe(last) + say(', not in the current view.', '. Сейчас эту подпись не различаю.');
    const alternative = related.get(target)?.map(id => current.find(c => c.control === id && c.state !== 'disabled')).find(Boolean);
    if (alternative) {
      const name = quote(local(controls.get(target)));
      return say('I don’t see ', 'Не вижу ') + name + '. ' + show([alternative]);
    }
    return fallback;
  }
  // An unsupported specific request should not receive unrelated directions.
  if (!compare && /^(?:где|куда|как |почему|which |where |how |why )/u.test(query)) return fallback;
  const lead = compare && !before.length ? say('No earlier view to compare. ', 'Предыдущего кадра для сравнения нет. ') : '';
  return lead + show(current.sort(useful), 3);
}

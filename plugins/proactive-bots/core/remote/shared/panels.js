// Telegram HTML comes exclusively from these templates. Provider/user values
// are escaped before formatting. Buttons carry opaque capabilities, never IDs.
import { sourceLink } from './public-web.js';
import { withoutGeneratedLinks } from './answer-links.js';

export function html(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function clip(text, max = 72) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export const privateScope = { type: 'all_private_chats' };

export function commands(mode, { legacy = false, tasks = false, watches = false, projects = false, carry = true, newChat = true, browse = false, readback = false } = {}) {
  return [
    ['start', 'Главное меню'],
    ['bots', 'Выбрать собеседника'],
    ['model', 'Модель ответа'],
    ['effort', 'Глубина рассуждения'],
    ...(!legacy && carry ? [['carry', 'Перенести диалог']] : []),
    ...(legacy ? [] : [['search', 'Найти в интернете'], ['read', 'Прочитать открытую страницу']]),
    ...(mode === 'cloud' && !legacy && browse ? [['browse', 'Открыть страницу в облачном браузере']] : []),
    ...(mode === 'cloud' && tasks ? [['tasks', 'Личные задачи'], ['remind', 'Напомнить в нужное время'],
      ...(watches ? [['watch', 'Следить за открытой страницей']] : []),
      ...(projects ? [['project', 'Проект с планом и проверкой']] : [])] : []),
    ...(mode === 'cloud' && !legacy && readback ? [['listen', 'Озвучить последний ответ · Listen']] : []),
    ['status', mode === 'cloud' ? 'Состояние Dots Cloud' : 'Состояние Dots на компьютере'],
    ['history', 'Последние сообщения из Telegram'],
    ...(mode === 'cloud' && !legacy && carry && newChat ? [['new', 'Начать заново с этим собеседником']] : []),
    ['cancel', 'Остановить ответ'],
    ['help', 'Как пользоваться Dots'],
    ['disconnect', 'Отключить Telegram'],
  ].map(([command, description]) => ({ command, description }));
}

const errors = {
  plan_text: 'В этом режиме ChatGPT принимает только текст. Выберите другую модель через /model.',
  plan_limit: 'Лимит Dots или плана ChatGPT недоступен. Проверьте расходы в ChatGPT или выберите другую модель.',
  plan_login: 'Требуется новый вход в ChatGPT на сервере Dots. Можно выбрать другую модель через /model.',
  plan_permission: 'Аккаунт не разрешил использование плана ChatGPT для Dots.',
  paused: 'Сейчас пауза. Проверьте настройки Dots или выберите другого собеседника.',
  transcription: 'Не удалось распознать речь. Проверьте настройки распознавания или пришлите текст.',
  decoder: 'Для этой записи нужен FFmpeg. На сервере нет подходящей сборки. Запись не отправлена на распознавание. Пришлите текст или короткое голосовое до двух минут.',
  speech_timeout: 'Распознавание заняло слишком много времени. Отправьте короткую запись или попробуйте ещё раз.',
  vision: 'Эта модель не может прочитать фото. Выберите модель с поддержкой изображений.',
  media: 'Пришлите фото до 4 МБ, голосовое или кружок до 12 МБ и до 3 минут.',
  budget: 'Лимит расходов исчерпан. Проверьте бюджет Dots или выберите другую модель.',
  rate: 'Telegram временно ограничил частоту запросов. Попробуйте позже.',
  timeout: 'Ответ занял слишком много времени. Попробуйте сократить вопрос.',
  incomplete: 'Модель не завершила ответ. Попробуйте уточнить вопрос или попросить короткий ответ.',
  web_input: 'После /search напишите запрос до 512 символов. После /read укажите одну открытую ссылку HTTPS без ключей и паролей.',
  web_unsupported: 'Для этого собеседника или модели доступ к интернету не настроен.',
  web: 'Не удалось получить открытые источники. Проверьте ссылку или уточните запрос.',
  browser_input: 'Отправьте /browse и одну открытую ссылку HTTPS. Вопрос до 384 знаков можно добавить через « | ». Без других ссылок, вложений и данных для входа.',
  browser_disabled: 'Для облачного браузера нужен разрешённый сайт, активный собеседник Dots Cloud и модель DeepSeek. Проверьте /bots и /model.',
  browser_denied: 'Не удалось подтвердить доступ к этой странице. Проверьте адрес и список разрешённых сайтов в /help.',
  browser_busy: 'Облачный браузер занят. Повторите команду немного позже.',
  browser_read_failed: 'Не удалось прочитать страницу. Проверьте, открывается ли она без входа. Модель не вызывалась.',
  browser_timeout: 'Страница не успела открыться. Модель не вызывалась.',
  browser_failed: 'Не удалось получить краткое содержание. Запрос мог быть оплачен. Автоматического повтора не будет.',
  unavailable: 'Сейчас нет доступной модели или собеседника. Проверьте настройки Dots.',
  busy: 'Сначала дождитесь ответа или остановите его.',
  choice: 'Этот вариант уже недоступен. Выберите заново.',
  unsupported: 'Могу принять текст, фото, голосовое или кружок.',
  cancelled: 'Ответ остановлен.',
  failed: 'Не удалось получить ответ. Проверьте подключение и модель в Dots.',
};

export function problem(code) {
  return Object.hasOwn(errors, code) ? errors[code] : errors.failed;
}

const levels = {
  auto: 'Авто', off: 'Выключено', minimal: 'Минимальная', low: 'Низкая', medium: 'Средняя',
  high: 'Высокая', xhigh: 'Очень высокая', max: 'Максимальная', none: 'Без рассуждения',
};
function level(id) {
  return Object.hasOwn(levels, id) ? levels[id] : id;
}

export function titleFor(entries, id, fallback) {
  return clip(entries?.find(e => e.id === id)?.title || id || fallback);
}

export function panel({ action, page = 0, view, mode, job, queued, button, notice, history, tasks, watches, projects, readback, naturalHelp }) {
  const { bots, botId, models, modelId, effort, paused } = view;
  const current = models.find(m => m.id === modelId);
  const name = html(titleFor(bots, botId, 'Собеседник не выбран'));
  const model = html(titleFor(models, modelId, 'Нет доступной модели'));
  const where = mode === 'cloud' ? 'Dots Cloud' : 'Dots · компьютер';
  const lines = [];
  const rows = [];
  const go = (label, action, style) => button(label, { action }, style);
  const back = () => rows.push([go('‹ В меню', 'status')]);
  const stop = () => job && rows.push([button(queued ? 'Остановить всё' : 'Остановить ответ', { action: 'cancel', job: job.id }, 'danger')]);

  if (notice) lines.push(html(notice), '');
  if (action === 'disconnect') {
    const clearTasks = mode === 'cloud' && tasks;
    lines.push('<b>Отключить Telegram?</b>', '', 'Текущий ответ остановится. История переписки останется.');
    if (clearTasks) {
      lines.push('', '<b>На сервере удалятся все напоминания и наблюдения этого подключения.</b>');
      if (projects) lines.push('Активный проект остановится. Все его материалы удалятся, включая непрочитанные страницы.');
      lines.push('Уже отправленные запросы могут быть оплачены.');
    }
    if (mode === 'cloud') lines.push('', 'Чтобы отвязать только компьютер, отправьте /desktop стоп.');
    lines.push('', 'Для повторного подключения понадобится настройка в Dots.');
    if (clearTasks) rows.push([go('Оставить', 'status')], [go('Отключить и удалить задачи', 'unlink', 'danger')]);
    else rows.push([go('Оставить', 'status'), go('Отключить', 'unlink', 'danger')]);
  } else if (['model', 'bots', 'effort'].includes(action)) {
    const choices = action === 'model' ? models : action === 'bots' ? bots
      : (current?.efforts || []).map(id => ({ id, title: level(id) }));
    const heading = { bots: 'Кому написать', model: 'Модель ответа', effort: 'Глубина рассуждения' }[action];
    lines.push('<b>' + heading + '</b>', '', action === 'effort' ? model : name);
    if (!choices.length) lines.push(action === 'effort' ? 'У этой модели нет выбора глубины.' : 'Список пуст. Проверьте настройки Dots.');
    const pages = Math.ceil(choices.length / 6);
    page = Math.max(0, Math.min(page, pages - 1));
    for (const item of choices.slice(page * 6, page * 6 + 6)) {
      const current = item.id === ({ model: modelId, bots: botId, effort })[action];
      const label = (current ? '✓ ' : '') + clip(item.title || item.id, 48) + (item.paused ? ' · пауза' : '');
      rows.push([button(label, { action, choice: item.id, botId, modelId }, current ? 'success' : undefined)]);
    }
    const nav = [];
    if (page > 0) nav.push(button('‹ Назад', { action, page: page - 1 }));
    if (page + 1 < pages) nav.push(button('Дальше ›', { action, page: page + 1 }));
    if (nav.length) {
      lines.push(`${page + 1} из ${pages}`);
      rows.push(nav);
    }
    back();
  } else if (action === 'history') {
    lines.push(`<b>Telegram · ${name}</b>`);
    for (const turn of (history || []).slice(-6)) {
      const heading = turn.role === 'user' ? 'Вы' : name;
      lines.push('', `<b>${heading}</b>\n${html(clip(turn.text, 390))}`);
    }
    if (!history?.length) lines.push('', 'Здесь появятся последние сообщения из этого подключения.');
    if (mode === 'cloud' && history?.length && modelId) {
      rows.push([button('Начать заново', { action: 'new', botId, modelId })]);
    }
    back();
  } else if (action === 'help') {
    lines.push('<b>Как написать в Dots</b>', '',
      'Отправьте вопрос или фото с подписью. Голосовые и кружки я сначала расшифрую.',
      ...(readback ? [
        '/listen или /голос · последний обычный ответ на русском, один раз за 5 минут. До 1 200 знаков. Остановить — /stop.',
        'Use /listen once within 5 minutes for the latest Russian reply. Up to 1,200 characters. Cancel with /stop.',
      ] : []),
      ...(tasks ? ['', '<b>Личные задачи</b>   /tasks',
        ...(naturalHelp || []),
        'Напишите <code>/remind 10м Перезвонить</code> или <code>/remind ежедневно 09:00 Почта</code> и подтвердите создание.',
        ...(watches ? ['<code>/watch https://example.org/</code> · проверка страницы каждые 6 часов.'] : []),
        ...(projects ? ['<code>/project Проверь смету на 20 комплектов по 350 ₽ с доставкой 900 ₽</code>',
          'До запуска покажу план и предел расходов. Ход работы — /project, остановка — /project стоп.'] : []),
        'Команда /cancel останавливает ответы. Для отмены напоминаний откройте /tasks.'] : []),
      '', '<b>Выбор</b>   /bots · /model · /effort',
      '', '<b>Карточки без вызова модели</b>',
      '<code>/choose Когда встретимся? | Сегодня | Завтра</code> · также /опрос или /poll',
      '/hall или /зал — выберите места на схеме и посмотрите сумму. Пример без бронирования.',
      '<code>/widget Когда встретимся? | Сегодня | Завтра</code> — выбор прямо в сообщении.',
      'Если виджет не открылся, используйте кнопки. Для зала — /seats или /места, для списка — /choose.',
      'Модель получит выбор только по кнопке «Обсудить с моделью».',
      '<b>Диалог</b>   /history · /cancel',
      'Продолжить на другом устройстве — /carry. Вы сами выбираете текст. Завершить временный диалог — /carry стоп.',
      'Можно отправить ещё три сообщения подряд. Команды /cancel и /stop остановят ответ и очистят очередь.',
      ...(mode === 'cloud' ? ['', '<b>Приватность</b>',
        '«Без памяти» исключит прошлые сообщения и не сохранит текущие в Dots. Можно сказать в начале голосового или кружка.',
        '«Не запоминай» разрешает учитывать историю. В Telegram сообщения останутся.',
        'Начать заново — /new. Перед сбросом контекста покажу собеседника и число реплик.'] : []),
      '', '<b>Интернет</b>',
      '/search запрос   ·   /read https://example.org',
      'Можно написать «Найди в интернете…». На поиск уйдёт только ваш запрос. Для чтения нужна открытая страница.',
      ...(view.web?.search || view.web?.read
        ? [mode === 'cloud' ? 'Поиск и чтение через DeepSeek расходуют дневной бюджет.' : 'Доступ зависит от разрешений собеседника.']
        : ['Включите доступ в настройках собеседника или Dots Cloud.']), '',
      ...(mode === 'cloud' && view.web?.browse ? [
        '<b>Облачный браузер</b>   /browse',
        'Для страниц с JavaScript отправьте /browse и ссылку HTTPS. Без входа и без сохранения в истории Dots.',
        'Вопрос по странице — поставьте после ссылки <code> | </code> и напишите вопрос. Можно начать с новой строки. Вопрос получит модель, сайт получит только адрес.',
        'DeepSeek получит открытый текст страницы. Пересказ расходует дневной бюджет. Остановка — /stop.',
        'Разрешены · ' + html(clip(view.browseDomains.join(', '), 250)), '',
      ] : []),
      '<b>Доступ</b>   /status · /disconnect', '',
      'Фото до 4 МБ. Голосовые и кружки до 12 МБ и 3 минут. Для медиа нужны настроенные модели.', '',
      'Не отправляйте пароли или ключи. Сообщения проходят через Telegram и выбранные сервисы Dots.');
    back();
  } else {
    const state = paused ? 'Пауза' : job ? 'Отвечаю…' : 'На связи';
    lines.push(`<b>${where}</b>  ·  ${state}`, '', `<b>${name}</b>`,
      model + (effort && effort !== 'auto' ? '  ·  ' + html(level(effort)) : ''));
    if (view.detail) lines.push(html(clip(view.detail, 290)));
    if (mode === 'cloud' && view.web?.browse) lines.push('Облачный браузер · /browse со ссылкой HTTPS · условия в /help');
    if (readback) lines.push('/listen · Озвучить последний ответ · Listen in Russian');
    if (queued) lines.push('В очереди · ' + queued + ' из 3');
    if (action === 'start') lines.push('', 'Напишите вопрос, пришлите фото, голосовое или кружок.');
    stop();
    rows.push([go('Собеседник', 'bots', 'primary'), go('Модель', 'model')]);
    if (current?.efforts?.length > 1) rows.push([go('Глубина рассуждения', 'effort')]);
    rows.push([go('История', 'history'), go('Помощь', 'help')], [go('Перенести диалог', 'carry')]);
    if (tasks) rows.push([go('Личные задачи', 'tasks'), ...(projects ? [go('Проект', 'project')] : [])]);
  }
  return { text: lines.join('\n'), rows };
}

// Break on paragraph or word boundaries, never between a surrogate pair.
// The 4096 limit applies after Telegram has parsed HTML.
export function answers({ title, text, transcript, mediaNote, sources }) {
  const links = [];
  for (const [index, source] of (Array.isArray(sources) ? sources.slice(0, 5) : []).entries()) {
    const url = sourceLink(source?.url);
    if (!url) continue;
    const host = clip(url.hostname, 44);
    const label = clip(source.title || host, 66).replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
    const suffix = label === host ? '' : ' · ' + html(host);
    links.push(`[${index + 1}] <a href="${html(url.href)}">${html(label)}</a>${suffix}`);
  }
  const raw = String(text ?? '').trim().toWellFormed();
  const body = sources ? withoutGeneratedLinks(raw) || 'Ссылки на найденные материалы приведены ниже.' : raw;
  // Telegram HTML should never interpret Markdown punctuation in JSON values.
  let literal = false;
  if (/^[\[{"\d-]/.test(body)) {
    try { JSON.parse(body); literal = true; } catch {}
  }
  const output = [];
  let remaining = body;
  while (remaining && output.length < 12) {
    const max = links.length ? (transcript ? 2280 : 3000) : output.length ? 3600 : 2840;
    let end = max;
    if (remaining.length > max) {
      const boundary = Math.max(remaining.lastIndexOf('\n', max), remaining.lastIndexOf(' ', max));
      if (boundary > max * 0.6) end = boundary;
      if (/[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
    }
    const part = remaining.slice(0, end);
    remaining = literal ? remaining.slice(end) : remaining.slice(end).trimStart();
    let prefix = '';
    if (!output.length) {
      prefix = `<b>${html(clip(title))}</b>\n\n`;
      if (mediaNote) prefix += `<i>${html(clip(mediaNote, 145))}</i>\n`;
      if (transcript) prefix += `<blockquote expandable>${html(clip(transcript, 800))}</blockquote>\n\n`;
    }
    const formatted = literal ? html(part) : html(part).replace(/```(?:\w+)?\n([\s\S]*?)```|`([^`\n]+)`|\*\*([^*\n]+)\*\*/g,
      (_, pre, code, bold) => pre !== undefined ? `<pre>${pre}</pre>` : code ? `<code>${code}</code>` : `<b>${bold}</b>`);
    output.push(prefix + formatted);
  }
  if (remaining) output[output.length - 1] += '\n\n<i>Ответ сокращён. Попросите продолжить.</i>';
  if (links.length && output.length) output[output.length - 1] += '\n\n<b>Источники</b>\n' + links.join('\n');
  return output;
}

import { createHash, randomUUID } from 'node:crypto';
import { html, problem } from './panels.js';
import { carryFailure, carryText, temporaryThread, transferText } from './carry.js';

export const isCarryExit = value => typeof value === 'string' && /^(?:стоп|stop|конец|удалить)$/iu.test(value.trim());

function excerptLabel(value) {
  const text = value.replace(/\s+/gu, ' ').trim();
  const characters = Array.from(text);
  if (characters.length <= 31) return text;
  return characters.slice(0, 12).join('').trimEnd() + '…' + characters.slice(-18).join('').trimStart();
}

// No message content, prompt or Telegram file references in persisted state
// or callback commands. The single non-sensitive flag prevents an accidental
// fallback to regular chat after restarting, loss of a draft or expiry.
export function telegramCarry({ adapter, scrub, now, channelId, locked, lock, button }) {
  let thread, accepted = false, picker, fromProject = false;
  const go = (text, action, attrs = {}, style) => button(text, { action: 'carry_' + action, ...attrs }, style);
  const own = (text, action, style) => go(text, action, { id: thread?.id }, style);
  const live = () => {
    if (thread && !thread.live()) clear();
    return Boolean(thread && accepted);
  };
  function clear() {
    thread?.clear();
    thread = picker = undefined;
    accepted = false;
    fromProject = false;
  }
  function card(note) {
    const active = live();
    const lines = [...(note ? [html(note), ''] : [])], rows = [];
    if (!thread) {
      if (locked()) {
        lines.push('<b>Временный диалог закрыт</b>', '',
          'Текст больше не хранится в Dots. Для обычной переписки подтвердите выход или пришлите новый фрагмент через /carry.');
        rows.push([go('Вернуться в обычный чат', 'end')]);
      } else {
        lines.push('<b>Продолжить на другом устройстве</b>', '',
          'На компьютере откройте «…» → «Перенести диалог». Скопируйте выбранные реплики и вставьте команду сюда.',
          '', 'Можно прислать свой текст. Например, <code>/carry У нас 12 участников и две команды</code>.',
          '', 'Чтобы продолжить на компьютере, выберите реплики ниже. История не синхронизируется автоматически.');
        lines.push('', 'Среди старых реплик могут быть расшифровки голосовых. Проверьте текст перед копированием.');
        rows.push([go('Выбрать для компьютера', 'pick', {}, 'primary')], [button('‹ В меню', { action: 'status' })]);
      }
    } else {
      lines.push(active ? '<b>Временный диалог</b>' : '<b>Продолжить здесь?</b>', '',
        html(thread.route.label) + (thread.route.paid ? ' · платный API' : ' · действующий план или локальная модель'),
        ...(thread.route.rates ? ['Ориентир за 1 млн токенов · вход ' + thread.route.rates[0].toLocaleString('ru-RU', { maximumFractionDigits: 5 })
          + ' $, выход ' + thread.route.rates[1].toLocaleString('ru-RU', { maximumFractionDigits: 5 }) + ' $'] : []),
        '', '<blockquote expandable>' + html(thread.rows()[0].text) + '</blockquote>', '',
        active ? 'Пришлите вопрос текстом. Следующие сообщения продолжат этот диалог.'
          : 'Проверьте текст. Модель получит его только с первым вопросом после подтверждения.',
        ...(fromProject ? ['', 'Только показанная часть итога. Вопросы расходуют дневной бюджет отдельно от проекта.',
          'До 20 минут или до истечения срока проекта. Для приёмки вернитесь через /carry стоп и /project.'] : ['', 'До 20 минут.']),
        'Без инструментов и памяти Dots. Сообщения останутся в Telegram.',
        'Остановить ответ — /stop. Выйти и выбрать другую модель — /carry стоп.');
      if (active) rows.push([own('Перенести на компьютер', 'pick')]);
      else rows.push([own('Продолжить здесь', 'accept', 'success')]);
      rows.push([own(active ? 'Удалить и выйти' : 'Отмена', 'end', 'danger')]);
    }
    return { text: lines.join('\n'), rows };
  }
  const keyOf = rows => createHash('sha256').update(JSON.stringify(rows)).digest('base64url');
  async function pick(cmd, view, signal) {
    const active = live();
    if (locked() && !active) return card();
    if (!view.botId || view.paused) return card(problem('paused'));
    const selection = { botId: view.botId, modelId: view.modelId, effort: view.effort, revision: view.revision };
    const previous = thread;
    if (active) await thread.revalidate();
    const source = active ? thread.rows() : await adapter.carryHistory({ ...selection, channelId });
    signal.throwIfAborted();
    if (previous !== thread || locked() !== active) return card();
    const rows = source.filter(row => carryText(row.text, scrub) && ['user', 'assistant', 'context'].includes(row.role)).slice(-8);
    if (!rows.length) return card('Нет подходящих реплик. Доступны короткие текстовые сообщения без ссылок и секретов.');
    const key = keyOf([selection, previous?.id, rows]);
    if (cmd.action === 'carry_pick') {
      picker = { id: randomUUID(), key, chosen: [], expires: now() + 180_000 };
    } else if (!picker || picker.id !== cmd.id || picker.key !== key || now() >= picker.expires) {
      picker = null;
      return card('Сообщения изменились. Выберите заново.');
    }
    const selected = picker.chosen;
    const multiple = (n) => selected.includes(n);
    let warning = '';
    if (cmd.action === 'carry_toggle' && rows[cmd.index]) {
      if (multiple(cmd.index)) selected.splice(selected.indexOf(cmd.index), 1);
      else if (selected.length >= 6) warning = 'До шести реплик.';
      else selected.push(cmd.index);
    }
    const body = transferText(rows.filter((_, n) => multiple(n)), scrub);
    const back = own('‹ Назад', 'home');
    if (cmd.action === 'carry_copy' && body) {
      picker = null;
      return {
        // A whole-message copy on a phone must work as well as a tap on
        // the code block. Keep directions in the protected preview only.
        text: '<pre>' + html('/carry\n' + body) + '</pre>',
        rows: [], copyable: true,
      };
    }
    const controls = rows.map((row, index) => {
      const who = row.role === 'user' ? 'Вы' : row.role === 'context' ? 'Контекст' : 'Dots';
      return [go((multiple(index) ? '✓ ' : '') + (index + 1) + '. ' + who + ' · ' + excerptLabel(row.text),
        'toggle', { id: picker.id, index })];
    });
    controls.push([back, ...(body ? [go('Готово для копирования', 'copy', { id: picker.id }, 'success')] : [])]);
    const preview = !selected.length ? 'Отметьте до шести реплик. Перед копированием покажу точный текст.' +
      (active ? '' : ' В старой истории возможны расшифровки голосовых.')
      : body ? '<blockquote expandable>' + html(body) + '</blockquote>' : 'Слишком большой фрагмент. Оставьте до 2 800 знаков.';
    return { text: ['<b>На компьютер</b>  ·  Выбрано ' + selected.length, warning, preview,
      ...(body ? ['', 'Скопируйте следующее сообщение целиком и вставьте в чат Dots на компьютере.',
        'Его можно переслать. Текст останется в Telegram и в буфере обмена.'] : [])].join('\n'), rows: controls };
  }
  async function handle(cmd, view, signal) {
    live();
    if (cmd.action === 'carry_end' || (cmd.action === 'carry' && !cmd.projectUntil && isCarryExit(cmd.choice))) {
      if (cmd.action === 'carry_end' && thread?.id !== cmd.id) return card('Кнопка устарела.');
      clear();
      if (!locked()) return { text: 'Временный диалог не открыт. Обычная переписка продолжается.', rows: [] };
      lock(false);
      return { text: 'Временный диалог удалён из Dots. Теперь открыт обычный чат. Сообщения Telegram останутся.',
        rows: [[button('В меню', { action: 'status' }), button('Модель', { action: 'model' })]] };
    }
    if (cmd.action === 'carry' && cmd.choice) {
      if (thread) return card('Сначала завершите текущий перенос.');
      lock(true);
      const context = carryText(cmd.choice, scrub);
      if (!context) return card('Проверьте длину до 2 800 знаков. Уберите ссылки, секреты и служебные данные.');
      if (view.paused || !view.botId || !view.modelId) return card(problem('unavailable'));
      const selection = { botId: view.botId, modelId: view.modelId, effort: view.effort, revision: view.revision };
      let route;
      try { route = await adapter.carryRoute(selection); }
      catch { return card('Выберите текстовую модель через /model. Внешние агенты здесь недоступны.'); }
      signal.throwIfAborted();
      picker = null;
      thread = temporaryThread({ adapter, scrub, now, route, context, selection, until: cmd.projectUntil });
      fromProject = Boolean(cmd.projectUntil);
      return card();
    }
    if (cmd.action === 'carry_accept' && thread && thread.id === cmd.id && !accepted) {
      if (view.paused || (await adapter.carryRoute(view)).key !== thread.route.key) return card(problem('choice'));
      signal.throwIfAborted();
      accepted = true;
      return card();
    }
    if (['carry_pick', 'carry_toggle', 'carry_copy'].includes(cmd.action)) return pick(cmd, view, signal);
    return card(cmd.action === 'model' ? 'Для смены модели сначала выйдите через /carry стоп.' : cmd.notice);
  }
  function ask(text, signal) {
    if (!live()) throw carryFailure('expired');
    return thread.ask(text, signal);
  }
  // The owner confirmed the exact excerpt, first question and route on the
  // review card. Keep the same protected, no-history channel for follow-ups.
  function openChoice({ route, selection, context, until }) {
    if (thread || !locked() || !(until > now()) || !carryText(context, scrub)) throw carryFailure('expired');
    picker = undefined;
    thread = temporaryThread({ adapter, scrub, now, route, context, selection });
    accepted = true;
  }
  return { live, clear, handle, ask, card, openChoice, get signal() { return thread?.signal; },
    endProject() { if (fromProject) clear(); } };
}

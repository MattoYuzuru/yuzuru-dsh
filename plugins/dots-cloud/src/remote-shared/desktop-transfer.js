// The computer is a sender only. The existing cloud poller handles a signed
// button from its own protected message. A stale sender can only deliver an
// opaque attachment. Opening it also requires a live grant on the server.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { carryText, readProjectCommand } from './carry.js';
import { failure } from './bot-api.js';

const invite = 'Подключить компьютер к Dots Cloud?\n\nПодтвердите, только если сами начали привязку в Dots. ' +
  'Компьютер сможет присылать выбранные фрагменты в этот чат. Кнопка действует 5 минут.';
const caption = 'Защищённый перенос из Dots. Скачивать файл не нужно. ' +
  'Откройте в течение 10 минут. Модель получит текст только после вашей проверки.';
const anchor = 'Компьютер подключён к Dots Cloud.';
const action = { p: 'Подтвердить привязку', c: 'Открыть диалог', j: 'Открыть план проекта' };
const invalid = () => { throw failure('pair'); };
export const isDesktopButton = data => typeof data === 'string' && data.startsWith('dt1.');
export const pairMs = 300_000;

function payloadType(command, scrub) {
  if (readProjectCommand(command, scrub)) return 'j';
  if (command.startsWith('/carry\n')) {
    const text = command.slice(7);
    if (text && carryText(text, scrub) === text && !/^(?:стоп|stop|конец|удалить)$/iu.test(text)) return 'c';
  }
  invalid();
}

export function desktopProtocol(token, owner) {
  const mac = (domain, ...values) => createHmac('sha256', token)
    .update(JSON.stringify(['dots-desktop-v1', domain, String(owner), ...values])).digest();
  const tag = (head, binding) => mac('button', head, binding).subarray(0, 16).toString('base64url');
  const code = (device, messageId) => String(mac('pair', device, messageId).readUInt32BE() % 100_000_000).padStart(8, '0');
  function button(kind, now, binding = '') {
    const id = randomBytes(12).toString('base64url');
    const head = ['dt1', kind, now.toString(36), id].join('.');
    const data = head + '.' + tag(head, binding);
    return { id, data, markup: { inline_keyboard: [[{ text: action[kind], callback_data: data }]] } };
  }
  function invitation(now) {
    const { id, markup } = button('p', now);
    return { id, body: { chat_id: owner, text: invite, protect_content: true, reply_markup: markup } };
  }
  function document(command, binding, now, scrub) {
    const kind = payloadType(command, scrub);
    const { data, markup } = button(kind, now, binding.id);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', mac('file', binding.id), iv);
    cipher.setAAD(Buffer.from(data));
    const bytes = Buffer.concat([iv, cipher.update(command, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    if (bytes.length > 9000) invalid();
    const form = new FormData();
    form.set('chat_id', String(owner));
    form.set('caption', caption);
    form.set('protect_content', 'true');
    form.set('disable_content_type_detection', 'true');
    form.set('reply_markup', JSON.stringify(markup));
    // A revoked or deleted pairing message cannot be silently bypassed.
    form.set('reply_parameters', JSON.stringify({ message_id: binding.messageId,
      quote: anchor, allow_sending_without_reply: false }));
    form.set('document', new Blob([bytes], { type: 'application/octet-stream' }), 'Dots.bin');
    return form;
  }

  // Called after the private owner/chat/bot checks and before committing the
  // update offset. Store opaque IDs and expiry only, never the payload or PIN.
  function admit({ cb, msg }, state, now) {
    const data = cb.data;
    const match = /^dt1\.([pcj])\.([a-z0-9]{1,10})\.([\w-]{16})\.([\w-]{22})$/.exec(data);
    const buttons = msg.reply_markup?.inline_keyboard;
    if (!match || msg.has_protected_content !== true || cb.inline_message_id || !Number.isSafeInteger(msg.date) ||
        !Array.isArray(buttons) || !buttons.some(row => Array.isArray(row) && row.some(b => b?.callback_data === data))) return;
    const [, kind, ts, id, proof] = match, issued = parseInt(ts, 36);
    const until = issued + (kind === 'p' ? pairMs : 600_000);
    if (issued > now + 60_000 || now >= until || Math.abs(msg.date * 1000 - issued) > 60_000 ||
        !(msg.message_id > (state?.floor ?? 0))) return;
    const binding = kind === 'p' ? '' : state?.id;
    if (binding == null || !timingSafeEqual(Buffer.from(proof), Buffer.from(tag(data.slice(0, -23), binding)))) return;
    if (kind === 'p') {
      if (state?.id || msg.text !== invite || msg.document) return;
      return { kind, until, desktop: { id, messageId: msg.message_id, floor: msg.message_id, used: [] } };
    }
    if (msg.caption !== caption || !msg.document || !Array.isArray(state.used) ||
        (msg.reply_to_message && msg.reply_to_message.message_id !== state.messageId)) return;
    const used = state.used.filter(entry => entry.until > now);
    if (used.length >= 64 || used.some(entry => entry.id === id)) return;
    return { kind, until, data, desktop: { ...state, used: [...used, { id, until }] } };
  }

  function open(event, bytes, scrub) {
    const decipher = createDecipheriv('aes-256-gcm', mac('file', event.desktop.id), bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(event.data));
    decipher.setAuthTag(bytes.subarray(-16));
    const command = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
    if (payloadType(command, scrub) !== event.kind) invalid();
    return command;
  }
  return { invitation, document, admit, open, code, confirmation: state =>
    anchor + '\n\nВведите код в окне Dots на компьютере в течение пяти минут.\n\n<code>' +
    code(state.id, state.messageId) + '</code>\n\nНе удаляйте это сообщение, пока нужна связь. Отозвать её — /desktop стоп.' };
}

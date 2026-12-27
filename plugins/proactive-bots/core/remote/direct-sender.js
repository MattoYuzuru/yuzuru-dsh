// Outbound-only role. No updates, bot settings, menu, generic file API,
// user-selectable recipient at send time, or network activity on startup.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { BotApi, failure, validUserId } from './shared/bot-api.js';
import { desktopProtocol, pairMs } from './shared/desktop-transfer.js';
import { RemoteStore } from './remote-store.js';

const secret = 'dots-telegram-sender';
const digest = value => createHash('sha256').update(value).digest();
const fail = code => { throw failure(code); };
const username = value => typeof value === 'string' && /^[a-zA-Z0-9_]{3,64}$/.test(value);
const receipt = (message, api, owner) => message?.chat?.type === 'private' && String(message.chat.id) === owner &&
  String(message.from?.id) === api.id && message.from?.is_bot === true && message.has_protected_content === true &&
  Number.isSafeInteger(message.message_id) && message.message_id > 0;

export function createDirectSender({ dir, now, life, redactor, fetchImpl, maxWaitMs }) {
  const store = new RemoteStore(dir, { sender: true });
  const previews = new Map();
  let link, pending, timer, sending, epoch = new AbortController();
  const bot = token => new BotApi({ token, fetchImpl, maxWaitMs });
  const scrub = value => redactor?.scrubString?.(value) ?? value;
  function drop() {
    epoch.abort();
    epoch = new AbortController();
    clearTimeout(timer);
    pending = link = null;
    previews.clear();
    redactor?.unregisterSecret?.(secret);
  }
  function start() {
    const saved = store.read();
    if (!saved) return;
    if (!validUserId(saved.ownerId) || !username(saved.username) || !/^[\w-]{16}$/.test(saved.id) ||
        !Number.isSafeInteger(saved.messageId) || saved.messageId < 1) fail('storage');
    bot(saved.token);
    redactor?.registerSecret?.(secret, saved.token);
    link = saved;
  }
  function status() {
    if (pending && (pending.expiresAt <= now() || pending.issued > now())) drop();
    const record = link || pending;
    return record ? { linked: Boolean(link), ownerId: record.ownerId, username: record.username,
      ...(pending && { expiresAt: pending.expiresAt }) } : null;
  }
  async function identity(api, signal) {
    const me = await api.call('getMe', {}, signal);
    if (me?.is_bot !== true || String(me.id) !== api.id || !username(me.username)) fail('token');
    return me.username;
  }
  async function begin(body, signal) {
    if (status()) fail('busy');
    const ownerId = String(body.ownerId ?? '').trim();
    if (!validUserId(ownerId)) fail('owner');
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const api = bot(token);
    const guard = AbortSignal.any([signal, life.signal, epoch.signal].filter(Boolean));
    const name = await identity(api, guard);
    const issued = now(), expiresAt = issued + pairMs;
    const { id, body: invitation } = desktopProtocol(token, ownerId).invitation(issued);
    const sent = await api.call('sendMessage', invitation, guard);
    guard.throwIfAborted();
    if (!receipt(sent, api, ownerId) || sent.text !== invitation.text || now() >= expiresAt) fail('pair');
    redactor?.registerSecret?.(secret, token);
    pending = { id, ownerId, token, username: name, messageId: sent.message_id, issued, expiresAt, attempts: 0 };
    timer = setTimeout(drop, Math.max(1, expiresAt - now()));
    timer.unref?.();
  }
  function confirm(code) {
    if (!status() || !pending) fail('pair');
    const { token, ownerId, id, messageId, username } = pending;
    const pin = desktopProtocol(token, ownerId).code(id, messageId);
    if (typeof code !== 'string' || !/^\d{8}$/.test(code) || !timingSafeEqual(Buffer.from(pin), Buffer.from(code))) {
      if (++pending.attempts >= 3) { drop(); fail('expired'); }
      fail('pair');
    }
    const record = { token, ownerId, id, messageId, username };
    try { store.write(record); } catch { fail('storage'); }
    clearTimeout(timer);
    pending = null;
    link = record;
  }
  function preview(botId, op, command) {
    if (!link || life.signal.aborted) return;
    const ticket = randomUUID(), issued = now();
    previews.set(ticket, { botId, op, issued, hash: digest(command) });
    while (previews.size > 24) previews.delete(previews.keys().next().value);
    return { ticket, username: link.username, ownerId: link.ownerId, expiresAt: issued + 180_000 };
  }
  async function send({ botId, ticket, op, signal, rebuild }) {
    const record = link, preview = previews.get(ticket);
    previews.delete(ticket); // consume before any await, including ambiguous delivery
    if (sending) fail('busy');
    const valid = () => record && record === link && preview && preview.botId === botId && preview.op === op &&
      preview.issued <= now() && now() < preview.issued + 180_000;
    if (!valid()) fail('selection');
    const guard = AbortSignal.any([signal, life.signal, epoch.signal]);
    sending = true;
    try {
      const { token, ownerId } = record;
      const api = bot(token);
      const current = await identity(api, guard).catch(() => fail('destination'));
      if (current !== record.username || !valid()) fail('destination');
      // Re-read the live, eligible rows or temporary turns at the last
      // possible moment. The API does not accept a prebuilt command.
      const { command } = await rebuild();
      guard.throwIfAborted();
      if (!valid() || !timingSafeEqual(preview.hash, digest(command))) fail('selection');
      const form = desktopProtocol(token, ownerId).document(command, record, now(), scrub);
      try {
        const sent = await api.call('sendDocument', form, guard);
        if (!receipt(sent, api, ownerId) || !sent.document || sent.caption !== form.get('caption')) fail('delivery');
      } catch (error) {
        fail(['request', 'blocked', 'token'].includes(error?.code) ? 'destination' : 'delivery');
      }
      return { delivered: true };
    } finally { sending = false; }
  }
  return { start, status, begin, confirm, preview, send,
    disconnect() { drop(); try { store.clear(); } catch { fail('storage'); } },
    close() { drop(); store.close(); },
  };
}

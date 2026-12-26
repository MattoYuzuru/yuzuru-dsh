// Same source in both packages. No dependency on DSH, a public HTTP listener,
// the user's Telegram session, or a bridge to another machine.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BotApi, failure, validUserId } from './bot-api.js';
import { answers, clip, commands, html, panel, privateScope, problem, titleFor } from './panels.js';

const fatal = new Set(['conflict', 'webhook', 'menu', 'token', 'storage', 'revoked']);
const safeErrors = new Set([...fatal, 'request', 'blocked', 'rate', 'timeout', 'network']);
const safeCode = error => safeErrors.has(error?.code) ? error.code : 'unavailable';
const errCode = error => typeof error?.code === 'string' ? error.code : 'failed';
const now = () => Date.now();
const emptyView = { bots: [], models: [], paused: true };
const selection = view => ({ botId: view.botId, modelId: view.modelId, effort: view.effort });
const sameCommands = (a, b) => Array.isArray(a) && a.length === b.length
  && a.every((row, i) => row.command === b[i].command && row.description === b[i].description);

export class TelegramRemote {
  #api;
  #state;
  #record;
  #life = new AbortController();
  #running;
  #job;
  #buttons = new Map();
  #verified = false;
  #connected = false;
  #error = null;
  #lastPoll = 0;
  #lastContact = 0;

  constructor(options) {
    const { token, mode, ownerId, adapter, state, initialBotId, onPair, onRevoke, scrub,
      fetchImpl, nowFn = now, claimDelayMs = 900, taskTimeoutMs = 180_000 } = options;
    this.#api = new BotApi({ token, fetchImpl });
    if (!['local', 'cloud'].includes(mode)) throw failure('request');
    if (!validUserId(ownerId) && !(mode === 'local' && !ownerId && onPair)) throw failure('owner');
    this.ownerId = ownerId ? String(ownerId) : '';
    this.mode = mode;
    this.adapter = adapter;
    this.now = nowFn;
    this.claimDelayMs = claimDelayMs;
    this.taskTimeoutMs = taskTimeoutMs;
    this.onPair = onPair;
    this.onRevoke = onRevoke;
    this.videoFrames = options.videoFrames;
    this.scrub = text => this.#api.scrub(scrub ? scrub(String(text ?? '')) : text);
    this.#state = state;
    const saved = state.read();
    const identity = createHash('sha256').update([token, mode, this.ownerId].join('\0')).digest('hex');
    this.#record = saved?.identity === identity ? { ...saved } : {
      identity, channelId: randomUUID(), selection: { botId: initialBotId || undefined },
      offset: options.initialOffset || 0, lastUpdate: this.now(), after: Math.floor(this.now() / 1000),
    };
    if (this.#record.revoked) this.#error = 'revoked';
    this.username = this.#record.username || null;
  }

  status() {
    return {
      enabled: !this.#record.revoked, connected: this.#connected, mode: this.mode,
      ownerId: this.ownerId || null, username: this.username, error: this.#error,
      running: Boolean(this.#job), lastPollAt: this.#lastPoll || null,
      lastContactAt: this.#lastContact || this.#record.contact || null,
      interrupted: Boolean(this.#record.inFlight && !this.#job),
      ...selection(this.#record.selection),
    };
  }

  #save(changes) {
    const next = { ...this.#record, ...changes };
    try { this.#state.write(next); } catch { throw failure('storage'); }
    this.#record = next;
  }

  #call(method, params = {}, signal = this.#life.signal) {
    return this.#api.call(method, params, signal);
  }

  async #menu({ allowEmpty = false, signal } = {}) {
    const list = await this.#call('getMyCommands', { scope: privateScope }, signal);
    if (allowEmpty && Array.isArray(list) && !list.length) return false;
    if (sameCommands(list, commands(this.mode))) return true;
    if (sameCommands(list, commands(this.mode === 'local' ? 'cloud' : 'local'))) throw failure('conflict');
    throw failure('menu');
  }

  async verify(signal) {
    if (this.#record.revoked) throw failure('revoked');
    const me = await this.#call('getMe', {}, signal);
    if (String(me?.id) !== this.#api.id || !me?.is_bot || !/^[a-zA-Z0-9_]{3,64}$/.test(me.username)) throw failure('token');
    const info = await this.#call('getWebhookInfo', {}, signal);
    if (info?.url !== '') throw failure('webhook');
    await this.#menu({ allowEmpty: true, signal });
    this.username = me.username;
    this.#verified = true;
  }

  async #open() {
    if (!this.#verified) await this.verify(this.#life.signal);
    if (!await this.#menu({ allowEmpty: true })) {
      await this.#call('setMyCommands', { scope: privateScope, commands: commands(this.mode) });
      // If two installations boot at once, re-read before accepting work.
      await sleep(this.claimDelayMs, undefined, { signal: this.#life.signal });
      await this.#menu();
    }
    this.#save({ username: this.username });
    this.#connected = true;
    this.#error = null;
  }

  async start() {
    if (this.#running || this.#life.signal.aborted || this.#record.revoked) return;
    this.#running = this.#poll();
  }

  async #poll() {
    const { signal } = this.#life;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        if (!this.#connected) await this.#open();
        // Telegram may choose a new random update_id after a week of inactivity.
        const stale = this.now() - (this.#record.lastUpdate || 0) > 6 * 86400_000;
        const offset = stale ? 0 : this.#record.offset;
        const updates = await this.#call('getUpdates', {
          offset, timeout: 24, limit: 25, allowed_updates: ['message', 'callback_query'],
        });
        if (!Array.isArray(updates)) throw failure('network');
        this.#lastPoll = this.now();
        this.#error = null;
        backoff = 1000;
        if (updates.length) await this.#menu();
        let cursor = offset;
        for (const update of updates) {
          if (signal.aborted) return;
          const id = update?.update_id;
          if (!Number.isSafeInteger(id) || id < cursor) continue;
          cursor = id + 1;
          // Commit first: replay after a crash must never spend twice.
          this.#save({ offset: cursor, lastUpdate: this.now() });
          await this.#dispatch(update);
        }
        if (!updates.length) await sleep(120, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        this.#connected = false;
        this.#error = safeCode(error);
        if (fatal.has(this.#error)) {
          this.#abortJob();
          return;
        }
        this.#verified = false;
        await sleep(error?.retrySeconds * 1000 || backoff, undefined, { signal }).catch(() => {});
        backoff = Math.min(60_000, backoff * 2);
      }
    }
  }

  #abortJob() {
    const job = this.#job;
    if (!job || job.controller.signal.aborted) return;
    job.controller.abort();
    void Promise.resolve().then(() => this.adapter.cancel?.({ requestId: job.id, botId: job.botId })).catch(() => {});
  }

  async dispose() {
    this.#life.abort();
    this.#abortJob();
    this.#connected = false;
    this.#buttons.clear();
    await this.#running;
  }

  async release() {
    // Only clear a Dots menu that still belongs to this mode. If Telegram is
    // offline the local secret must still be removable immediately.
    const signal = AbortSignal.timeout(3500);
    try {
      if (await this.#menu({ allowEmpty: true, signal })) {
        await this.#call('deleteMyCommands', { scope: privateScope }, signal);
      }
      return true;
    } catch { return false; }
  }

  async #dispatch(update) {
    const cb = update.callback_query;
    const msg = cb ? cb.message : update.message;
    const sender = cb ? cb.from : msg?.from;
    if (!msg || msg.chat?.type !== 'private' || sender?.is_bot !== false
      || !validUserId(sender.id) || String(sender.id) !== String(msg.chat.id)
      || msg.sender_chat || msg.business_connection_id || msg.via_bot || msg.forward_origin || msg.is_automatic_forward
      || !Number.isSafeInteger(msg.message_id) || msg.message_id <= 0) return;
    if (!cb && (!Number.isSafeInteger(msg.date) || msg.date < this.#record.after)) return;
    if (!this.ownerId) {
      if (!cb && typeof msg.text === 'string') this.onPair?.({ ownerId: String(sender.id), text: msg.text });
      return;
    }
    if (String(sender.id) !== this.ownerId) return;
    if (cb && (typeof cb.id !== 'string' || String(msg.from?.id) !== this.#api.id || !msg.from.is_bot)) return;
    this.#lastContact = this.now();
    this.#save({ contact: this.#lastContact });
    if (cb) {
      const entry = this.#buttons.get(cb.data);
      const fresh = entry && entry.messageId === msg.message_id && entry.expires > this.now();
      await this.#call('answerCallbackQuery', { callback_query_id: cb.id,
        ...(!fresh && { text: 'Откройте свежее меню через /start' }),
      }).catch(() => {});
      if (!fresh) return;
      if (!entry.command.preserve) this.#buttons.delete(cb.data);
      return this.#command(entry.command, entry.command.preserve ? undefined : msg.message_id);
    }
    const text = this.scrub(msg.text ?? msg.caption).trim();
    if (typeof msg.text === 'string' && text.startsWith('/')) {
      const command = /^\/([a-z_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(text);
      if (command?.[2] && command[2].toLowerCase() !== this.username.toLowerCase()) return;
      let action = command?.[1]?.toLowerCase();
      if (!commands(this.mode).some(row => row.command === action)) action = 'help';
      const choice = ['model', 'bots', 'effort'].includes(action) ? command?.[3]?.trim() : undefined;
      return this.#command({ action, choice });
    }
    if (this.#job) return this.#show({ action: 'status', notice: problem('busy') });
    if (!msg.text && !msg.photo && !msg.voice && !msg.video_note) {
      return this.#show({ action: 'status', notice: problem('unsupported') });
    }
    const view = await this.#view();
    if (view.paused || !view.botId || !view.modelId) return this.#show({ action: 'status', notice: problem(view.paused ? 'paused' : 'unavailable') });
    if (this.#life.signal.aborted) return;
    const job = { id: randomUUID(), botId: view.botId, controller: new AbortController() };
    this.#save({ inFlight: true, selection: selection(view) });
    this.#job = job;
    void this.#answer(job, view, text, msg).catch(error => {
      if (!this.#life.signal.aborted) this.#error = safeCode(error);
    }).finally(() => {
      if (this.#job !== job) return;
      this.#job = null;
      if (this.#life.signal.aborted) return;
      try { this.#save({ inFlight: false }); }
      catch { this.#error = 'storage'; this.#life.abort(); this.#connected = false; }
    });
  }

  async #view(selection = this.#record.selection) {
    try { return await this.adapter.describe(selection); }
    catch { return emptyView; }
  }

  async #command(cmd, messageId) {
    const { action, choice } = cmd;
    if (action === 'unlink' && messageId) {
      this.#abortJob();
      this.#save({ revoked: true, inFlight: false });
      this.#connected = false;
      this.#error = 'revoked';
      const released = await this.release();
      await this.#deliver(released ? '<b>Telegram отключён.</b>' : '<b>Доступ отключён.</b> Не удалось удалить меню команд.', [], messageId).catch(() => {});
      this.#life.abort();
      this.onRevoke?.(released);
      return;
    }
    if (action === 'cancel') {
      const job = this.#job;
      if (job && (!cmd.job || cmd.job === job.id)) {
        this.#abortJob();
        return;
      }
      return this.#show({ action: 'status', notice: 'Нет активного ответа.' });
    }
    if (choice) {
      if (this.#job) return this.#show({ action: 'status', notice: problem('busy') });
      const view = await this.#view();
      const field = { model: 'modelId', bots: 'botId', effort: 'effort' }[action];
      const next = { ...selection(view), [field]: choice };
      if (action === 'model') next.effort = undefined;
      if (action === 'bots') {
        next.modelId = this.mode === 'cloud' ? (this.#record.selection?.modelId || view.modelId) : undefined;
        if (this.mode !== 'cloud') next.effort = undefined;
      }
      const available = action === 'model' ? view.models.map(m => m.id) : action === 'bots' ? view.bots.map(b => b.id)
        : view.models.find(m => m.id === view.modelId)?.efforts || [];
      const resolved = await this.#view(next);
      if ((cmd.botId && action !== 'bots' && cmd.botId !== view.botId)
        || (action === 'effort' && cmd.modelId && cmd.modelId !== view.modelId)
        || !available.includes(choice) || resolved[field] !== choice) {
        return this.#show({ action, notice: problem('choice') }, messageId);
      }
      this.#save({ selection: { ...selection(resolved), modelId: resolved.modelId || next.modelId } });
      return this.#show({ action: 'status' }, messageId);
    }
    return this.#show(cmd, messageId);
  }

  async #show(cmd, messageId) {
    const view = await this.#view();
    let history;
    if (cmd.action === 'history' && !view.paused && view.botId) {
      try { history = await this.adapter.history?.({ botId: view.botId, channelId: this.#record.channelId }); } catch {}
    }
    const card = panel({
      ...cmd, view, history, mode: this.mode, job: this.#job, button: this.#button.bind(this),
      notice: cmd.notice || (this.status().interrupted ? 'Предыдущий ответ прервался. Отправьте вопрос ещё раз.' : ''),
    });
    return this.#deliver(card.text, card.rows, messageId);
  }

  #button(text, command, style) {
    return { text: this.scrub(text), command, style };
  }

  async #deliver(text, rows, messageId, signal = this.#life.signal) {
    const bindings = [];
    const inline_keyboard = rows.map(row => row.map(({ text, command, style }) => {
      const id = randomBytes(12).toString('base64url');
      bindings.push([id, command]);
      return { text, callback_data: id, style };
    }));
    const data = {
      chat_id: this.ownerId, text: this.scrub(text), parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard },
    };
    const send = () => messageId
      ? this.#call('editMessageText', { ...data, message_id: messageId }, signal)
      : this.#call('sendMessage', { ...data, protect_content: true }, signal);
    let response;
    try { response = await send(); }
    catch (error) {
      if (error.code === 'unchanged') return messageId;
      if (error.code === 'request' && messageId) return this.#deliver(text, rows, null, signal);
      if (error.code !== 'rate' || error.retrySeconds > 10) throw error;
      await sleep(error.retrySeconds * 1000, undefined, { signal });
      response = await send();
    }
    const target = response?.message_id || messageId;
    for (const [id, entry] of this.#buttons) {
      if (entry.messageId === target || entry.expires < this.now()) this.#buttons.delete(id);
    }
    for (const [id, command] of bindings) {
      this.#buttons.set(id, { command, messageId: target, expires: this.now() + 15 * 60_000 });
    }
    while (this.#buttons.size > 200) this.#buttons.delete(this.#buttons.keys().next().value);
    return target;
  }

  async #answer(job, view, text, msg) {
    const deadline = AbortSignal.timeout(this.taskTimeoutMs);
    const signal = AbortSignal.any([this.#life.signal, job.controller.signal, deadline]);
    const title = titleFor(view.bots, view.botId, 'Dots');
    let messageId;
    const rows = [[this.#button('Остановить ответ', { action: 'cancel', job: job.id }, 'danger')]];
    let last = 0;
    const progress = async label => {
      if (last && this.now() - last < 1400) return;
      last = this.now();
      messageId = await this.#deliver(`<b>${html(title)}</b>\n\n<i>${html(clip(label, 130))}</i>`, rows, messageId, signal);
    };
    let typing;
    try {
      await progress(msg.voice || msg.video_note ? 'Распознаю речь…' : msg.photo ? 'Смотрю фото…' : 'Готовлю ответ…');
      typing = setInterval(() => { void this.#call('sendChatAction', { chat_id: this.ownerId, action: 'typing' }, signal).catch(() => {}); }, 4500);
      typing.unref?.();
      const media = await this.#api.media(msg, signal);
      signal.throwIfAborted();
      const result = await this.adapter.ask({
        ...selection(view), text, media, signal, requestId: job.id, channelId: this.#record.channelId, onProgress: progress,
        videoFrames: this.videoFrames,
      });
      signal.throwIfAborted();
      if (!result?.text?.trim()) throw failure('failed');
      const output = answers({ ...result, title });
      for (let i = 0; i < output.length; i++) {
        if (i > 0) await sleep(1050, undefined, { signal });
        const current = await this.#view();
        if (current.paused || current.botId !== view.botId) throw failure('paused');
        const footer = i === output.length - 1 ? [[this.#button('Меню', { action: 'status', preserve: true }), this.#button('Модель', { action: 'model', preserve: true })]] : [];
        await this.#deliver(output[i], footer, i ? undefined : messageId, signal);
      }
    } catch (error) {
      if (this.#life.signal.aborted || this.#record.revoked || fatal.has(this.#error)) return;
      const code = deadline.aborted ? 'timeout' : signal.aborted ? 'cancelled' : errCode(error);
      await this.#deliver(`<b>${html(title)}</b>\n\n${problem(code)}`, [[this.#button('Меню', { action: 'status' })]], messageId);
    } finally { clearInterval(typing); }
  }
}

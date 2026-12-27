// Same source in both packages. No dependency on DSH, a public HTTP listener,
// the user's Telegram session, or a bridge to another machine.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BotApi, failure, validUserId } from './bot-api.js';
import { pageRequest, webIntent } from './public-web.js';
import { isCarryExit, telegramCarry } from './carry-telegram.js';
import { isProjectPacket, projectResult } from './carry.js';
import { choiceCommand, telegramChoices } from './choices.js';
import { deliveryMonitor } from './delivery.js';
import { desktopProtocol, isDesktopButton } from './desktop-transfer.js';
import { answers, clip, commands, html, panel, privateScope, problem, titleFor } from './panels.js';

const fatal = new Set(['conflict', 'webhook', 'menu', 'token', 'storage', 'revoked']);
const safeErrors = new Set([...fatal, 'request', 'blocked', 'rate', 'timeout', 'network']);
const safeCode = error => safeErrors.has(error?.code) ? error.code : 'unavailable';
const errCode = error => typeof error?.code === 'string' ? error.code : 'failed';
const now = () => Date.now();
const emptyView = { bots: [], models: [], paused: true };
const historyHint = 'В /history видно только начало длинного ответа. Временные ответы не сохраняются.';
const selection = view => ({ botId: view.botId, modelId: view.modelId, effort: view.effort });
const sameChoice = (a, b) => a.botId === b.botId && a.modelId === b.modelId && a.effort === b.effort && a.revision === b.revision;
const taskControl = action => ['tasks', 'remind', 'watch', 'project'].includes(action) ||
  action.startsWith('task_') || action.startsWith('project_');
// Permit only explicit cancellation of earlier work while a transfer is open.
// The imported excerpt is never parsed as a command.
function taskStop(tasks, action, choice) {
  return Boolean(tasks && (action === 'task_cancel' ||
    (action === 'tasks' && /^(?:отменить|cancel)\s+№?[1-9]\d{0,8}$/iu.test(choice)) ||
    (tasks.projects && (action === 'project_stop' || action === 'project_pause' ||
      (action === 'project' && /^(?:стоп|stop|отмена)$/iu.test(choice))))));
}
// Only cancellations survive a restart. No text, draft, approval, launch,
// billing choice, continuation or general-purpose callback is reusable.
function savedStop(tasks, key, entry, now) {
  const { action, id, rev, preserve } = entry?.command ?? {};
  if (!tasks || typeof key !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(key) ||
      !Number.isSafeInteger(entry?.messageId) || entry.messageId < 1 ||
      !Number.isSafeInteger(entry.expires) || entry.expires <= now || entry.expires > now + 900_000) return;
  const task = action === 'task_cancel' && Number.isSafeInteger(id) && id > 0;
  const project = tasks.projects && ['project_stop', 'project_pause'].includes(action) &&
    typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && Number.isSafeInteger(rev) && rev > 0;
  if (!task && !project) return;
  return { messageId: entry.messageId, expires: entry.expires,
    command: { action, id, ...(project && { rev }), ...(preserve === true && { preserve: true, once: true }) } };
}
const mediaRef = value => value && ({
  file_id: value.file_id, file_size: value.file_size, width: value.width, height: value.height, duration: value.duration,
});
const mainChat = msg => !msg.message_thread_id && !msg.is_topic_message && !msg.direct_messages_topic
  && !msg.guest_query_id && !msg.sender_business_bot;
// Preserve origin, never the quoted/forwarded payload, across the queue.
// #admit already checked the private owner, sender, bot and pairing.
const originalTime = msg => mainChat(msg) && !msg.edit_date && !msg.is_from_offline && !msg.ephemeral_message_id &&
  !msg.reply_to_message && !msg.external_reply && !msg.quote && !msg.reply_to_story && !msg.media_group_id &&
  !msg.photo && !msg.video_note && !msg.document && !msg.audio && !msg.video && !msg.animation && !msg.story &&
  !msg.rich_message && !msg.caption && !msg.caption_entities && !msg.entities?.length &&
  !Object.keys(msg).some(key => key.startsWith('forward_')) &&
  (msg.voice ? msg.text == null : typeof msg.text === 'string') ? msg.date * 1000 : 0;
const english = sender => /^en(?:-|$)/i.test(sender?.language_code);
const receipt = msg => ({
  mainChat: mainChat(msg), english: english(msg.from),
  ...(msg.voice && { voiceAt: originalTime(msg) }),
  messageId: msg.message_id, photo: msg.photo && (Array.isArray(msg.photo) ? msg.photo.map(mediaRef) : []),
  voice: mediaRef(msg.voice), video_note: mediaRef(msg.video_note),
});

async function cancellable(signal, work) {
  signal.throwIfAborted();
  const stop = Promise.withResolvers();
  const abort = () => stop.reject(failure('stopped'));
  signal.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([work(), stop.promise]); }
  finally { signal.removeEventListener('abort', abort); }
}
// Telegram replaces the entire inline keyboard. Never overwrite an
// observed change to labels, callback IDs, layout or extra button fields.
function sameKeyboard(expected, markup) {
  const rows = markup?.inline_keyboard;
  return Array.isArray(rows) && rows.length === expected.length && expected.every((row, i) =>
    Array.isArray(rows[i]) && row.length === rows[i].length && row.every((button, j) => {
      const current = rows[i][j];
      return current && Object.keys(current).every(key => Object.hasOwn(button, key)) &&
        Object.keys(button).every(key => button[key] === current[key]);
    }));
}
const sameCommands = (a, b) => Array.isArray(a) && a.length === b.length
  && a.every((row, i) => row.command === b[i].command && row.description === b[i].description);

export class TelegramRemote {
  #api;
  #delivery;
  #restore = [];
  #repair;
  #retryRepairAt = 0;
  #state;
  #record;
  #life = new AbortController();
  #running;
  #job;
  #carry;
  #desktop;
  #readback;
  #choices;
  #pendingReset;
  #waiting = [];
  #retries = new Map();
  #buttons = new Map();
  #verified = false;
  #connected = false;
  #taskReady = false;
  #error = null;
  #lastPoll = 0;
  #lastContact = 0;

  constructor(options) {
    const { token, mode, ownerId, adapter, state, initialBotId, onPair, onRevoke, scrub,
      fetchImpl, nowFn = now, claimDelayMs = 900, taskTimeoutMs = 180_000 } = options;
    this.#api = new BotApi({ token, fetchImpl, maxWaitMs: options.requestTimeoutMs });
    if (!['local', 'cloud'].includes(mode)) throw failure('request');
    if (!validUserId(ownerId) && !(mode === 'local' && !ownerId && onPair)) throw failure('owner');
    this.ownerId = ownerId ? String(ownerId) : '';
    this.mode = mode;
    this.adapter = adapter;
    this.now = nowFn;
    this.claimDelayMs = claimDelayMs;
    this.taskTimeoutMs = taskTimeoutMs;
    this.speechTimeoutMs = options.speechTimeoutMs ?? 45_000;
    this.progressMs = options.progressMs ?? 12_000;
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
    this.#delivery = deliveryMonitor(options.onDelivery, {
      limitedUntil: this.#record.limitedUntil,
      onLimit: limitedUntil => {
        if (!this.#life.signal.aborted && !this.#record.revoked) this.#save({ limitedUntil });
      },
    });
    if (this.#record.revoked) this.#error = 'revoked';
    if (this.ownerId && !this.#record.revoked && Array.isArray(this.#record.progress)) {
      this.#restore = this.#record.progress.slice(-8);
    }
    this.username = this.#record.username || null;
    this.#choices = telegramChoices({ adapter, scrub: this.scrub, now: this.now, button: this.#button.bind(this) });
    this.#carry = telegramCarry({
      adapter, scrub: this.scrub, now: this.now, channelId: this.#record.channelId,
      locked: () => Boolean(this.#record.carry),
      lock: value => {
        // A transfer can be locked before its preview, while an ordinary
        // answer is still in flight. Leaving must not cancel that queue.
        if (!value && this.#job && !this.#job.carry) return this.#save({ carry: false });
        this.#abortJob();
        this.#job = null;
        this.#save({ carry: value, waiting: 0, inFlight: false });
      },
      button: this.#button.bind(this),
    });
    if (mode === 'cloud' && !this.#record.revoked) {
      this.#desktop = desktopProtocol(token, this.ownerId);
      this.#readback = options.createReadback?.({
        ownerId: this.ownerId, now: this.now,
        retire: id => this.#retireListen(id),
        ready: () => this.#connected && !this.#life.signal.aborted && !this.#record.revoked
          && !this.#record.carry && !this.#job && !this.#delivery.wait(),
        notice: (text, signal) => this.#deliver(text, [], undefined, signal, undefined, true),
        recording: signal => {
          void this.#call('sendChatAction', { chat_id: this.ownerId, action: 'record_voice' },
            AbortSignal.any([signal, AbortSignal.timeout(1800)])).catch(() => {});
        },
        send: (form, signal, check) => this.#delivery.send(async () => {
          const result = await this.#call('sendVoice', form, signal);
          if (!result?.voice || String(result.chat?.id) !== this.ownerId) throw failure('network');
          return result;
        }, { signal, mode: 'strict', check }),
      });
      this.tasks = options.createTasks?.({
        scrub: this.scrub,
        channelId: this.#record.channelId,
        online: () => this.#taskReady && this.#connected && !this.#life.signal.aborted && !this.#record.revoked
          && this.now() - this.#lastPoll < 35_000,
        processingUpdates: () => !this.#taskReady && this.#connected && !this.#life.signal.aborted && !this.#record.revoked,
        probe: signal => this.#menu({ signal }),
        button: this.#button.bind(this),
        projectUpdates: {
          ready: () => !this.#delivery.wait(),
          edit: (id, card, signal) => {
            if (!Number.isSafeInteger(id) || id < 1 || !this.#connected || this.#record.revoked) return;
            const guard = AbortSignal.any([signal, this.#life.signal, AbortSignal.timeout(1800)]);
            return this.#deliver(card.text, card.rows, id, guard, undefined, false, { mode: 'pulse', project: true });
          },
        },
        sendCard: (card, signal) => this.#deliver(card.text, card.rows, undefined,
          AbortSignal.any([signal, this.#life.signal]), undefined, true),
        // A scheduled notification always goes directly to this verified owner.
        // No retry on an ambiguous send, including after process restart.
        send: (text, signal) => {
          const guard = AbortSignal.any([signal, this.#life.signal]);
          return this.#delivery.send(() => this.#call('sendMessage', {
            chat_id: this.ownerId, text: this.scrub(text), parse_mode: 'HTML',
            link_preview_options: { is_disabled: true }, protect_content: true,
          }, guard), { signal: guard, mode: 'strict' });
        },
      });
      for (const [key, value] of Object.entries(this.#record.stops || {}).slice(-64)) {
        const restored = savedStop(this.tasks, key, value, this.now());
        if (restored) this.#buttons.set(key, restored);
      }
    }
  }

  status() {
    return {
      enabled: !this.#record.revoked, connected: this.#connected, mode: this.mode,
      ownerId: this.ownerId || null, username: this.username, error: this.#error,
      ...(this.#readback && { readback: true, reading: this.#readback.busy }),
      running: Boolean(this.#job), queued: this.#waiting.length, lastPollAt: this.#lastPoll || null,
      lastContactAt: this.#lastContact || this.#record.contact || null,
      interrupted: Boolean(this.#record.inFlight && !this.#job),
      delivery: { ...this.#delivery.status(), unresolved: this.#restore.length },
      ...selection(this.#record.selection),
    };
  }

  #save(changes) {
    if (changes.selection || changes.carry || changes.revoked) this.#readback?.clear();
    const next = { ...this.#record, ...changes };
    try { this.#state.write(next); } catch { throw failure('storage'); }
    this.#record = next;
  }

  #call(method, params = {}, signal = this.#life.signal) {
    return this.#api.call(method, params, signal);
  }

  #commands() {
    return commands(this.mode, { tasks: Boolean(this.tasks), watches: this.tasks?.watches, projects: this.tasks?.projects,
      browse: this.adapter?.browseEnabled === true, readback: Boolean(this.#readback) });
  }

  async #menu({ allowEmpty = false, signal, upgrade = false } = {}) {
    const list = await this.#call('getMyCommands', { scope: privateScope }, signal);
    if (allowEmpty && Array.isArray(list) && !list.length) return false;
    if (sameCommands(list, this.#commands())) return true;
    // Upgrade only the exact old menu of this mode, never a custom menu.
    const recognized = mode => [{ legacy: true }, {}, { tasks: true }, { tasks: true, watches: true },
      { tasks: true, projects: true }, { tasks: true, watches: true, projects: true }]
      .some(options => sameCommands(list, commands(mode, options)) ||
        sameCommands(list, commands(mode, { ...options, readback: true })) ||
        sameCommands(list, commands(mode, { ...options, readback: true, browse: true })) ||
        sameCommands(list, commands(mode, { ...options, browse: true })) ||
        sameCommands(list, commands(mode, { ...options, newChat: false })) ||
        sameCommands(list, commands(mode, { ...options, carry: false })));
    if (recognized(this.mode)) return !upgrade;
    const other = this.mode === 'local' ? 'cloud' : 'local';
    if (recognized(other)) throw failure('conflict');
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
    if (!await this.#menu({ allowEmpty: true, upgrade: true })) {
      await this.#call('setMyCommands', { scope: privateScope, commands: this.#commands() });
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
        if (!this.#connected) {
          this.#delivery.poll('verify');
          await this.#open();
        }
        // Telegram may choose a new random update_id after a week of inactivity.
        const stale = this.now() - (this.#record.lastUpdate || 0) > 6 * 86400_000;
        const offset = stale ? 0 : this.#record.offset;
        this.#delivery.poll('waiting');
        const repairDelay = this.#restore.length && !this.#repair && !this.#job
          ? Math.max(this.#delivery.wait(), this.#retryRepairAt - Date.now()) : 24_000;
        const updates = await this.#call('getUpdates', {
          offset, timeout: this.tasks && !this.#taskReady ? 0 : Math.min(24, Math.ceil(repairDelay / 1000)),
          limit: 25, allowed_updates: ['message', 'callback_query', 'widget_query'],
        });
        if (!Array.isArray(updates)) throw failure('network');
        this.#delivery.poll('received');
        this.#lastPoll = this.now();
        this.#error = null;
        backoff = 1000;
        if (updates.length) {
          this.#taskReady = false;
          await this.#menu();
        }
        let cursor = offset;
        for (const update of updates) {
          if (signal.aborted) return;
          const id = update?.update_id;
          if (!Number.isSafeInteger(id) || id < cursor) continue;
          cursor = id + 1;
          // Commit first: replay after a crash must never spend twice.
          const widget = update.widget_query;
          const entry = widget || update.shared_widget_query ? undefined : this.#admit(update);
          // Record transfer mode atomically with Telegram's offset. Even a
          // crash during the very first preview cannot open the next message
          // as an ordinary chat turn.
          const startCarry = entry && this.ownerId && !entry.cb && typeof entry.msg.text === 'string' &&
            /^\s*\/carry(?:@(\w+))?\s+(\S[\s\S]*)/i.exec(entry.msg.text);
          const lock = startCarry && !isCarryExit(startCarry[2]) &&
            (!startCarry[1] || startCarry[1].toLowerCase() === this.username.toLowerCase());
          const button = entry?.cb && this.#buttons.get(entry.cb.data);
          if (!this.#record.carry && !this.#job && button &&
              button.messageId === entry.msg.message_id && button.expires > this.now()) {
            if (button.command.action === 'project_discuss') entry.enterProject = true;
            if (this.#choices.sending(button.command)) entry.enterChoice = true;
          }
          // A paid background stage can survive a process kill. Commit an
          // explicit stop before acknowledging its offset, even before an
          // answerCallbackQuery. Repeating the same stop is harmless.
          if (entry && this.tasks?.stop) entry.stop = this.#recordStop(entry);
          const direct = entry && this.#desktop && await this.#desktopUpdate(entry);
          this.#save({ offset: cursor, lastUpdate: this.now(), ...(direct?.desktop && { desktop: direct.desktop }),
            ...((lock || entry?.enterProject || entry?.enterChoice || direct?.kind === 'c') && { carry: true }) });
          if (entry || widget) {
            this.#delivery.poll('dispatch');
            try {
              if (widget) await this.#widgetQuery(widget);
              else await this.#dispatch(entry, direct);
            } catch (error) {
              // An outgoing edit failure must not stop receiving owner
              // cancellations or cause a second polling loop to start.
              if (!error?.outgoing || fatal.has(safeCode(error))) throw error;
            }
          }
        }
        if (updates.length < 25 && !signal.aborted) this.#repairProgress();
        if (this.tasks && updates.length < 25 && !signal.aborted) {
          // Drain queued cancellations before resuming the durable scheduler.
          this.#taskReady = true;
          this.tasks.start();
        }
        if (!updates.length) await sleep(120, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        this.#connected = false;
        this.#readback?.clear();
        this.#taskReady = false;
        this.#error = safeCode(error);
        // A temporary getUpdates failure cannot authorize another stage.
        // Let already-issued work save its reply. The online gate remains
        // closed until polling resumes and queued cancellations are drained.
        if (!['network', 'timeout', 'rate'].includes(this.#error)) this.tasks?.suspend();
        if (fatal.has(this.#error)) {
          this.#delivery.poll('stopped', error);
          this.#abortJob();
          return;
        }
        this.#delivery.poll('retry', error);
        this.#verified = false;
        await sleep(error?.retrySeconds * 1000 || backoff, undefined, { signal }).catch(() => {});
        backoff = Math.min(15_000, backoff * 2);
      }
    }
  }

  #abortJob() {
    this.#readback?.clear();
    this.#waiting = [];
    for (const entry of this.#retries.values()) clearTimeout(entry.timer);
    this.#retries.clear();
    const job = this.#job;
    if (!job || job.controller.signal.aborted) return;
    job.controller.abort();
    void Promise.resolve().then(() => this.adapter.cancel?.({ requestId: job.id, botId: job.botId })).catch(() => {});
  }

  async dispose() {
    this.#life.abort();
    this.#choices.clear();
    this.#carry.clear();
    this.tasks?.close();
    this.#abortJob();
    this.#connected = false;
    this.#buttons.clear();
    await this.#readback?.dispose();
    await this.#running;
    await this.#repair;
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

  #admit(update) {
    const cb = update.callback_query;
    const msg = cb ? cb.message : update.message;
    const sender = cb ? cb.from : msg?.from;
    if (!msg || msg.chat?.type !== 'private' || sender?.is_bot !== false
      || !validUserId(sender.id) || String(sender.id) !== String(msg.chat.id)
      || msg.sender_chat || msg.business_connection_id || msg.via_bot || msg.forward_origin || msg.is_automatic_forward
      || !Number.isSafeInteger(msg.message_id) || msg.message_id <= 0) return;
    if (!cb && (!Number.isSafeInteger(msg.date) || msg.date < this.#record.after)) return;
    if (this.ownerId && String(sender.id) !== this.ownerId) return;
    if (cb && (typeof cb.id !== 'string' || String(msg.from?.id) !== this.#api.id || !msg.from.is_bot)) return;
    if (this.mode === 'cloud' && cb && this.#buttons.get(cb.data)?.command.action === 'unlink' &&
        (!mainChat(msg) || cb.inline_message_id || msg.date === 0)) return;
    const seen = this.#record.received || [];
    if (!cb && seen.includes(msg.message_id)) return;
    return { cb, msg, sender, seen };
  }

  #recordStop({ cb, msg }) {
    let cmd;
    if (cb) {
      const control = savedStop(this.tasks, cb.data, this.#buttons.get(cb.data), this.now());
      if (control?.messageId !== msg.message_id) return;
      cmd = control.command;
    } else {
      if (typeof msg.text !== 'string' || msg.photo || msg.voice || msg.video_note) return;
      const command = /^\/(tasks|project)(?:@(\w+))?\s+([\s\S]+)$/i.exec(msg.text.trim());
      if (!command || (command[2] && command[2].toLowerCase() !== this.username.toLowerCase())) return;
      cmd = { action: command[1].toLowerCase(), choice: command[3].trim() };
      if (!taskStop(this.tasks, cmd.action, cmd.choice)) return;
    }
    const result = this.tasks.stop({ cmd, view: emptyView, button: this.#button.bind(this) });
    if (result.projectEnded) this.#carry.endProject();
    return result;
  }

  async #desktopUpdate(entry) {
    const { cb, msg } = entry;
    if (cb) {
      if (!isDesktopButton(cb.data)) return;
      const event = this.#desktop.admit(entry, this.#record.desktop, this.now());
      if (!event) return { error: 'Кнопка устарела или связь изменилась. Проверьте /desktop.' };
      if (this.#record.carry) return { error: 'Сначала выйдите через /carry стоп. Затем нажмите кнопку ещё раз.' };
      if (this.#job) return { error: problem('busy') };
      if (event.kind === 'j') {
        if (!this.tasks?.projects || !this.tasks.checkHandoff) return { error: 'Проекты на сервере выключены.' };
        // Reject before committing the one-use ID. Once admitted, the ID
        // still commits with the poll offset, before the first download.
        const error = this.tasks.checkHandoff(await this.#view());
        if (this.now() >= event.until) return { error: 'Срок переноса истёк. Отправьте проект заново с компьютера.' };
        if (error) return { error: error + ' Файл не открыт. Повторите нажатие до истечения срока.' };
      }
      return event;
    }
    if (typeof msg.text !== 'string') return;
    const input = msg.text.trim();
    const state = this.#record.desktop;
    if (state?.id && input === this.#desktop.code(state.id, state.messageId)) return { kind: 'pin' };
    const match = /^\/desktop(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(input);
    if (!match || (match[1] && match[1].toLowerCase() !== this.username.toLowerCase())) return;
    if (!/^(?:стоп|stop)$/iu.test(match[2] || '')) return { kind: 'status' };
    // Revoke before acknowledging the offset, including on process death.
    return { kind: 'off', previous: state?.messageId, desktop: { floor: Math.max(state?.floor || 0, msg.message_id) } };
  }

  async #desktopAction(event, cb, msg) {
    const signal = AbortSignal.any([this.#life.signal, AbortSignal.timeout(22_000)]);
    if (cb) void this.#call('answerCallbackQuery', { callback_query_id: cb.id,
      ...(event.error && { text: event.error, show_alert: true }),
    }, AbortSignal.any([signal, AbortSignal.timeout(1800)])).catch(() => {});
    if (event.error) return;
    if (event.kind === 'pin') return this.#deliver('Введите код только в настройках Dots на компьютере.', []);
    if (event.kind === 'status') return this.#deliver([
      '<b>Перенос с компьютера</b> · Dots Cloud',
      'Ваш ID · <code>' + this.ownerId + '</code>',
      this.#record.desktop?.id
        ? 'Связь разрешена. Отключить и заблокировать все неоткрытые переносы — /desktop стоп.'
        : 'Связь выключена. В Dots откройте настройки Telegram → Dots Cloud и введите этот ID. Никогда не присылайте токен в чат.',
    ].join('\n'), []);
    if (event.kind === 'off') {
      if (event.previous) await this.#call('editMessageText', {
        chat_id: this.ownerId, message_id: event.previous, text: 'Связь с компьютером отозвана.',
      }, signal).catch(() => {});
      return this.#deliver('Доступ с компьютера отозван. Удалите привязку и в настройках Dots на компьютере. Уже открытые диалоги и проекты останутся.', []);
    }
    if (event.kind === 'p') {
      return this.#deliver(this.#desktop.confirmation(event.desktop), [], msg.message_id, signal, undefined, true);
    }
    let command;
    try {
      if (event.kind === 'c') {
        const view = await this.#view(undefined, signal);
        if (view.paused || !view.botId || !view.modelId) throw failure('blocked');
      }
      const bytes = await this.#api.desktopFile(msg.document, signal);
      if (this.now() >= event.until || this.#record.desktop?.id !== event.desktop.id) throw failure('expired');
      command = this.#desktop.open(event, bytes, this.scrub);
    } catch {
      this.#life.signal.throwIfAborted();
      return this.#deliver('Не удалось открыть перенос. Проверьте доступ и отправьте заново с компьютера.' +
        (event.kind === 'c' ? ' Для выхода — /carry стоп.' : ''), []);
    }
    signal.throwIfAborted();
    return this.#command(event.kind === 'c' ? { action: 'carry', choice: command.slice(7) }
      : { action: 'project_from', choice: command });
  }

  #listen(msg, sender, button = false) {
    const en = english(sender);
    if (!this.#readback) return this.#deliver(en ? 'Voice replies are off.' : 'Озвучка выключена.', []);
    if (!mainChat(msg) || (button && msg.date === 0) || (!button && (msg.reply_to_message || msg.external_reply || msg.quote ||
        msg.photo || msg.document || msg.audio || msg.video || msg.animation || msg.voice || msg.video_note || msg.caption ||
        !/^\/(?:listen|голос)(?:@\w+)?$/iu.test(msg.text?.trim())))) {
      return this.#deliver(en ? 'Send /listen alone in the main chat.' : 'Отправьте /listen отдельно в основном чате, без ответа на сообщение.', []);
    }
    const notice = this.#readback.request({ en, messageId: msg.message_id, date: msg.date,
      buttonId: button ? msg.message_id : undefined });
    if (notice) return this.#deliver(notice, []);
  }

  async #dispatch({ cb, msg, sender, seen, stop, enterProject, enterChoice }, directEvent) {
    if (!this.ownerId) {
      if (!cb && typeof msg.text === 'string') this.onPair?.({ ownerId: String(sender.id), text: msg.text });
      return;
    }
    this.#lastContact = this.now();
    // Any other owner interaction invalidates a previous confirmation,
    // including switching models and coming back to the original one.
    if (this.#pendingReset?.id !== cb?.data) this.#pendingReset = undefined;
    // A previous prompt must not revoke a connection after the owner has
    // moved on, for example to create a reminder or start a paid project.
    if (this.mode === 'cloud') for (const [id, entry] of this.#buttons) {
      if (entry.command.action === 'unlink' && id !== cb?.data) this.#buttons.delete(id);
    }
    this.#save({ contact: this.#lastContact, ...(!cb && { received: [...seen.slice(-63), msg.message_id] }) });
    if (directEvent) {
      this.#choices.clear();
      return this.#desktopAction(directEvent, cb, msg);
    }
    if (cb) {
      const entry = this.#buttons.get(cb.data);
      const fresh = entry && entry.messageId === msg.message_id && entry.expires > this.now();
      if (this.#readback && Object.hasOwn(msg, 'reply_markup')) {
        const card = [...this.#buttons.values()].find(b => b.messageId === msg.message_id)?.answerKeyboard;
        if (card && !sameKeyboard(card.rows, msg.reply_markup)) card.changed = true;
      }
      const wait = Math.ceil(this.#delivery.wait() / 1000);
      // Keep the original card, live edits and cancellation controls intact.
      // A blocked tap must not replace a project with the private excerpt.
      const blocked = fresh && this.#record.carry && !enterProject && taskControl(entry.command.action) &&
        !taskStop(this.tasks, entry.command.action, entry.command.choice);
      const hint = blocked ? 'Сначала выйдите из временного диалога через /carry стоп.' : fresh && this.#choices.hint(entry.command);
      const toast = !fresh ? 'Откройте свежее меню через /start'
        : wait ? 'Telegram ограничил отправку. Подождите ' + wait + ' с.' : hint;
      const ack = this.#call('answerCallbackQuery', { callback_query_id: cb.id,
        ...(toast && { text: toast }),
      }, AbortSignal.any([this.#life.signal, AbortSignal.timeout(1800)])).catch(error => {
        if (!this.#life.signal.aborted) this.#delivery.event('callback', 'error', error);
      });
      // Stopping a paid request cannot depend on the cosmetic callback toast.
      if (fresh && entry.command.action !== 'cancel') await ack;
      if (!fresh || hint) return;
      if (entry.command.action === 'unlink' && entry.expires <= this.now()) return;
      if (entry.command.action === 'listen') {
        // Expiry can revoke this exact callback while the toast is in flight.
        if (this.#buttons.get(cb.data) !== entry) return;
        return this.#listen(msg, sender, true);
      }
      if (!entry.command.preserve || entry.command.once) this.#buttons.delete(cb.data);
      if (entry.command.action === 'choice') return this.#choose(entry.command, msg.message_id, enterChoice);
      this.#choices.clear();
      return this.#command(entry.command, entry.command.preserve ? undefined : msg.message_id, stop, enterProject);
    }
    this.#choices.clear();
    const text = this.scrub(msg.text ?? msg.caption).trim();
    const direct = typeof msg.text === 'string' && !msg.photo && !msg.voice && !msg.video_note;
    // Intercept malformed copies and captions before web, media, chat,
    // queues and the temporary conversation. Never downgrade to /project.
    const raw = String(msg.text ?? msg.caption ?? '').trim();
    const natural = this.tasks?.natural;
    if (natural && !(direct && raw.startsWith('/')) && natural.matches(raw)) {
      const card = natural.propose(raw, {
        view: await this.#view(), sentAt: direct && originalTime(msg),
        temporary: this.#record.carry, privacy: raw !== text,
      });
      return this.#deliver(card.text, card.rows, undefined, this.#life.signal, msg.message_id);
    }
    if (this.mode === 'cloud' && /^\/(?:listen|голос)(?![\p{L}\d_])/iu.test(raw)) {
      const target = /^\/(?:listen|голос)@(\w+)/iu.exec(raw)?.[1];
      if (target && target.toLowerCase() !== this.username.toLowerCase()) return;
      return this.#listen(msg, sender);
    }
    if (isProjectPacket(raw)) {
      const target = /^\/project_from@(\w+)/i.exec(raw)?.[1];
      if (target && target.toLowerCase() !== this.username.toLowerCase()) return;
      if (this.#record.carry) {
        return this.#deliver('Сначала завершите временный диалог через /carry стоп. Затем пришлите команду проекта заново.', []);
      }
      if (this.mode !== 'cloud' || !this.tasks?.projects) {
        return this.#deliver('Для проекта нужен личный бот Dots Cloud с включёнными проектами. Модель не вызывалась.', []);
      }
      if (!direct || msg.document || msg.audio || msg.video || msg.animation || raw !== text || !raw.startsWith('/project_from\n')) {
        return this.#deliver('Пришлите команду проекта из Dots целиком одним текстовым сообщением, без вложений и закрытых данных.', []);
      }
      return this.#command({ action: 'project_from', choice: raw });
    }
    const input = choiceCommand(msg.text ?? msg.caption, this.username,
      direct && !msg.document && !msg.audio && !msg.video && !msg.animation && !msg.caption, this.scrub);
    if (input?.ignore) return;
    if (input) return this.#choose({ input });
    if (!direct && /^\/carry(?:@\w+)?(?:\s|$)/i.test(text)) {
      return this.#command({ action: 'carry', notice: 'Пришлите команду отдельно, без вложений.' });
    }
    const command = direct && /^\/([a-z_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(text);
    if (command?.[2] && command[2].toLowerCase() !== this.username.toLowerCase()) return;
    const action = command?.[1]?.toLowerCase();
    const argument = command?.[3]?.trim();
    if (this.mode === 'cloud' && action === 'disconnect' && !mainChat(msg)) return;
    if (action === 'carry' || taskStop(this.tasks, action, argument)) return this.#command({ action, choice: argument }, undefined, stop);
    if (action === 'stop') {
      if (!argument) return this.#command({ action: 'cancel' });
      return this.#deliver(['/stop без номера останавливает ответ и очищает очередь.',
        ...(this.tasks ? ['Для отмены задачи укажите её номер, например <code>/tasks отменить 1</code>.'] : []),
        ...(this.tasks?.projects ? ['Для завершения проекта используйте /project стоп.'] : []),
      ].join('\n'), []);
    }
    if (this.#record.carry) {
      if (['cancel', 'disconnect'].includes(action)) return this.#command({ action });
      if (!this.#carry.live() || !direct || text.startsWith('/') || this.#job) {
        return this.#command({ action: 'carry', notice: this.#job ? problem('busy')
          : this.#carry.live() ? 'Временный диалог принимает только текст. Обычные команды доступны после выхода.' : '' });
      }
      const view = await this.#view();
      if (view.paused || !view.botId || !view.modelId) return this.#command({ action: 'carry', notice: problem('paused') });
      return this.#run({ view, msg: receipt(msg), text, carry: true, videoFrames: this.videoFrames });
    }
    // Browser access has no natural-language aliases, attachment captions,
    // callback actions or fallback to another web provider.
    const browse = action === 'browse' || /^\/browse(?:@\w+)?(?:\s|$)/i.test(raw);
    const page = browse && pageRequest(argument);
    if (browse) {
      if (this.mode !== 'cloud' || this.adapter?.browseEnabled !== true) {
        return this.#show({ action: 'help', notice: problem('browser_disabled') });
      }
      if (action !== 'browse' || !direct || raw !== text || msg.document || msg.audio || msg.video || msg.animation ||
        msg.caption || !page) return this.#show({ action: 'help', notice: problem('browser_input') });
    }
    const web = browse ? page : direct ? webIntent(text, command) : null;
    if (web?.error) return this.#show({ action: 'help', notice: problem(web.error) });
    if (!web && direct && text.startsWith('/')) {
      if (!this.#commands().some(row => row.command === action)) return this.#command({ action: 'help' });
      if (action === 'new' && argument) return this.#deliver('Отправьте /new без текста. Я покажу, что будет сброшено.', []);
      const choice = ['model', 'bots', 'effort', 'tasks', 'remind', 'watch', 'project'].includes(action) ? argument : undefined;
      return this.#command({ action, choice });
    }
    if (!msg.text && !msg.photo && !msg.voice && !msg.video_note) {
      return this.#show({ action: 'status', notice: problem('unsupported') });
    }
    const view = await this.#view();
    if (view.paused || !view.botId || !view.modelId) return this.#show({ action: 'status', notice: problem(view.paused ? 'paused' : 'unavailable') });
    if (this.#life.signal.aborted) return;
    if (browse && view.web?.browse !== true) return this.#show({ action: 'help', notice: problem('browser_disabled') });
    if (web && view.web?.[web.kind] === false) return this.#show({ action: 'help', notice: problem('web_unsupported') });
    return this.#enqueue({ text: web?.value ?? text, web, msg: receipt(msg), view, videoFrames: this.videoFrames });
  }

  #retryButton(item) {
    const id = randomUUID();
    const timer = setTimeout(() => this.#retries.delete(id), 10 * 60_000);
    timer.unref?.();
    this.#retries.set(id, { item, timer });
    if (this.#retries.size > 4) {
      const first = this.#retries.keys().next().value;
      clearTimeout(this.#retries.get(first).timer);
      this.#retries.delete(first);
    }
    return this.#button('Повторить', { action: 'retry', id }, 'primary');
  }

  // Receipts contain only IDs of our own status messages and a short-lived
  // match for an ordinary, already saved answer. Never store another copy of
  // a reply, transcript, file reference, or a hash of a private conversation.
  #receipt(id, stage, proof) {
    if (!Number.isSafeInteger(id) || id < 1 || this.#life.signal.aborted || this.#record.revoked) return;
    const valid = row => row.id !== id && row.until > this.now();
    const progress = (this.#record.progress || []).filter(valid);
    if (stage) progress.push({ id, stage, until: this.now() + 900_000, ...(proof && { proof }) });
    this.#save({ progress: progress.slice(-8) });
    this.#restore = this.#restore.filter(row => this.#record.progress.includes(row));
  }

  #proof(view, text) {
    return createHash('sha256').update(JSON.stringify([this.#record.channelId,
      view.botId, view.modelId, view.revision, text])).digest('base64url');
  }

  #repairProgress() {
    if (!this.#restore.length || this.#repair || this.#job || this.#delivery.wait() || Date.now() < this.#retryRepairAt) return;
    let entry = this.#restore[0];
    const offset = this.#record.offset;
    const signal = AbortSignal.any([this.#life.signal, AbortSignal.timeout(12_000)]);
    const eligible = () => this.#connected && !this.#record.revoked && this.#record.progress?.includes(entry)
      && entry.until > this.now() && entry.until <= this.now() + 900_000;
    this.#repair = (async () => {
      if (!Number.isSafeInteger(entry.id) || entry.id <= 0 || !eligible() || entry.repairs >= 3) return;
      const attempts = (entry.repairs || 0) + 1;
      const retry = { ...entry, repairs: attempts };
      this.#save({ progress: this.#record.progress.map(row => row === entry ? retry : row) });
      this.#restore[0] = entry = retry;
      let text;
      if (entry.stage === 'answer') {
        // Do not replace an answer which Telegram might already have accepted
        // with an error. Recreate only a verified single-part ordinary reply.
        if (entry.proof && !this.#record.carry) {
          const view = await this.#view(undefined, signal);
          if (!view.paused && view.botId && view.modelId) {
            const rows = await cancellable(signal, () => this.adapter.history?.({
              ...selection(view), channelId: this.#record.channelId,
            }));
            const reply = rows?.find(row => row.role === 'assistant' && this.#proof(view, row.text) === entry.proof);
            if (reply && this.scrub(reply.text) === reply.text) {
              const current = await this.#view(undefined, signal);
              if (!current.paused && sameChoice(current, view) && !this.#record.carry &&
                  !this.#job && offset === this.#record.offset) {
                text = answers({ text: reply.text, title: titleFor(view.bots, view.botId, 'Dots') })[0];
              }
            }
          }
        }
        if (!text) {
          // A temporary discussion cannot be recovered. Only retire its
          // old Stop control. No duplicate messages or paid calls.
          if (eligible()) {
            const button = this.#button('Доставка не подтверждена · Проверить', { action: 'status', preserve: true,
              notice: 'Повтора запроса не было. ' + historyHint });
            await this.#call('editMessageReplyMarkup', {
              chat_id: this.ownerId, message_id: entry.id,
              reply_markup: { inline_keyboard: [[{ text: button.text, callback_data: button.id }]] },
            }, signal);
            if (eligible()) this.#buttons.set(button.id, { command: button.command, messageId: entry.id, expires: entry.until });
          }
          return;
        }
      } else if (entry.stage === 'cancelled') {
        text = 'Запрос отменён. Я не повторял его после перезапуска.';
      } else if (['working', 'queued'].includes(entry.stage)) {
        text = entry.stage === 'queued' ? 'После перезапуска очередь очищена. Сообщение не отправлено модели.'
          : 'Обработка прервалась. Я не повторял запрос. Проверьте /history перед новой отправкой.';
      }
      if (!text || !eligible()) return;
      await this.#deliver(text, [], entry.id, signal, undefined, false, { mode: 'pulse' });
      this.#delivery.restored(entry.stage === 'answer');
      if (entry.stage === 'answer' && !this.#job && !this.#record.waiting) this.#save({ inFlight: false });
    })().then(() => {
      if (!this.#life.signal.aborted && this.#restore.includes(entry)) this.#receipt(entry.id);
    }).catch(error => {
      if (this.#life.signal.aborted) return;
      this.#delivery.event('restart', 'error', error);
      if (!error.outgoing) this.#delivery.limit(error);
      this.#retryRepairAt = Date.now() + 15_000;
      if (this.#restore.includes(entry) && (entry.repairs >= 3 || ['request', 'unchanged', 'blocked'].includes(error?.code))) {
        this.#receipt(entry.id);
      }
    }).catch(() => {}).finally(() => { this.#repair = null; });
  }


  async #enqueue(item) {
    if (this.#life.signal.aborted || this.#record.revoked) return;
    if (!this.#job) return this.#run(item);
    if (this.#waiting.length === 3) {
      return this.#deliver('<b>Очередь заполнена</b>\n\nСообщение не добавлено. Повторите после одного из ответов.',
        item.web?.kind === 'browse' ? [] : [[this.#retryButton(item)]], item.messageId, undefined, item.msg.messageId);
    }
    // Keep only text and Telegram file references in RAM. Download and recheck
    // current permissions at the front of the queue, never during admission.
    const id = randomUUID();
    const queued = { ...item, id };
    this.#waiting.push(queued);
    this.#save({ waiting: this.#waiting.length });
    queued.ack = this.#deliver('<b>В очереди · ' + this.#waiting.length + ' из 3</b>\n\nОтвечу по порядку. /cancel остановит всё.',
      [[this.#button('Убрать из очереди', { action: 'drop', id })]], item.messageId, undefined, item.msg.messageId)
      .then(target => {
        if (this.#waiting.includes(queued)) this.#receipt(target, 'queued');
        return target;
      }).catch(() => undefined);
  }

  #run(item) {
    if (this.#life.signal.aborted || this.#record.revoked || fatal.has(this.#error)) return;
    const job = { id: randomUUID(), botId: item.view.botId, controller: new AbortController(), carry: item.carry };
    this.#save({ inFlight: true, waiting: this.#waiting.length, selection: selection(item.view) });
    this.#job = job;
    void this.#answer(job, item).catch(error => {
      if (this.#life.signal.aborted) return;
      this.#error = safeCode(error);
      if (fatal.has(this.#error)) {
        this.#delivery.poll('stopped', error);
        this.#abortJob();
        this.#connected = false;
        this.#life.abort();
      }
    }).finally(() => {
      if (this.#job !== job) return;
      this.#job = null;
      if (this.#life.signal.aborted) return;
      try {
        if (this.#waiting.length) this.#run(this.#waiting.shift());
        else this.#save({ inFlight: false, waiting: 0 });
      }
      catch { this.#error = 'storage'; this.#life.abort(); this.#connected = false; }
    });
  }

  async #view(selection = this.#record.selection, outer = this.#life.signal) {
    const signal = AbortSignal.any([outer, AbortSignal.timeout(10_000)]);
    try { return await cancellable(signal, () => this.adapter.describe(selection)); }
    catch { outer.throwIfAborted(); return emptyView; }
  }

  async #widgetQuery(q) {
    // WidgetQuery has a chat and message_id, not a CallbackQuery.message.
    // Only the owner's original, non-shared private message is eligible.
    if (!this.ownerId || typeof q.id !== 'string' || !q.id || q.id.length > 128 ||
        q.from?.is_bot !== false || !Number.isSafeInteger(q.from.id) || String(q.from.id) !== this.ownerId ||
        q.chat?.type !== 'private' || !Number.isSafeInteger(q.chat.id) || String(q.chat.id) !== this.ownerId ||
        !Number.isSafeInteger(q.message_id) || q.message_id < 1 ||
        q.inline_message_id != null || q.widget_id != null) return;
    const limited = this.#delivery.wait() > 0;
    const cmd = !limited && !this.#record.carry && q.type?.type === 'data' && q.type.wallet_card == null &&
      this.#choices.fromWidget(q.message_id, q.data);
    // Acknowledge receipt before the route lookup. No model is called and
    // this acknowledgement does not claim that a review was delivered.
    try {
      await this.#call('answerWidgetQuery', {
        widget_query_id: q.id, data: cmd ? 'received' : limited ? 'RATE_LIMITED' : 'expired',
      }, AbortSignal.any([this.#life.signal, AbortSignal.timeout(1800)]));
    } catch (error) {
      this.#life.signal.throwIfAborted();
      this.#delivery.event('callback', 'error', error);
    }
    if (!cmd) return;
    this.#pendingReset = undefined;
    this.#lastContact = this.now();
    this.#save({ contact: this.#lastContact });
    return this.#choose(cmd);
  }

  async #choose(cmd, messageId, enterChoice) {
    if (this.#record.carry && !enterChoice) {
      return this.#deliver('Временный диалог остаётся открытым. Чтобы перейти к карточкам, выйдите через /carry стоп.', [], messageId);
    }
    if (cmd.op === 'send' && !enterChoice) {
      this.#choices.clear();
      return this.#deliver(this.#job ? problem('busy') : 'Подтверждение устарело. Откройте /choose или /seats заново.', [], messageId);
    }
    const signal = AbortSignal.any([this.#life.signal, AbortSignal.timeout(10_000)]);
    let view, card;
    try {
      view = await this.#view(undefined, signal);
      card = await cancellable(signal, () => this.#choices.handle(cmd, view, signal));
      signal.throwIfAborted();
    } catch {
      this.#life.signal.throwIfAborted();
      this.#choices.clear();
      card = { text: 'Не удалось проверить выбор. Модели ничего не отправлено.', rows: [] };
    }
    if (card.widget && !this.#api.widgetDenied) {
      const { id, params } = card.widget;
      const signal = this.#life.signal;
      try {
        const sent = await this.#delivery.send(async () => {
          const result = await this.#call('sendWidget', { ...params, chat_id: this.ownerId, protect_content: true }, signal);
          if (result?.chat?.type !== 'private' || String(result.chat.id) !== this.ownerId) throw failure('network');
          return result;
        }, { signal, mode: 'message' });
        signal.throwIfAborted();
        this.#choices.bindWidget(id, sent.message_id);
        return;
      } catch (error) {
        // A transport failure may conceal a successful send. Only a
        // definite rejection may be replaced with a keyboard automatically.
        if (error?.code !== 'request') throw Object.assign(error, { outgoing: true });
      }
    }
    // A native seat map uses 35+ callbacks. Retire the superseded draft
    // before allocating them so repeated /hall cannot evict other controls.
    if (cmd.input?.widget && cmd.input.seats) {
      for (const [id, entry] of this.#buttons) {
        if (entry.command.action === 'choice') this.#buttons.delete(id);
      }
    }
    if (!enterChoice || !card.send) {
      const notice = enterChoice ? '\nВременный диалог закрыт. Выйдите через /carry стоп.' : '';
      return this.#deliver(card.text + notice, card.rows, messageId);
    }
    // Keep the accepted selection visible after the response. An ambiguous
    // Telegram receipt cannot start a paid request or leave a retry control.
    await this.#deliver('<b>Ваш выбор</b>\n\n' + html(card.send.context) +
      '\n\nВременный диалог · /stop остановит ответ, /carry стоп завершит обсуждение.',
      [], messageId, this.#life.signal, undefined, true);
    this.#life.signal.throwIfAborted();
    try { this.#carry.openChoice(card.send); }
    catch { return this.#deliver('Подтверждение устарело. Ничего не отправлено. Выйдите через /carry стоп.', [], messageId); }
    return this.#run({ view, msg: {}, text: card.send.text, carry: true, videoFrames: this.videoFrames });
  }

  async #newChat(cmd, messageId) {
    this.#readback?.clear();
    const pending = this.#pendingReset;
    this.#pendingReset = undefined;
    const notice = text => this.#show({ action: 'status', notice: text }, messageId);
    const stale = 'Контекст изменился или подтверждение устарело. Откройте /new заново.';
    if (this.#job) return notice(problem('busy'));
    const view = await this.#view();
    this.#life.signal.throwIfAborted();
    if (view.paused || !view.botId || !view.modelId || !this.adapter.newChat) return notice(problem('unavailable'));
    const confirm = cmd.action === 'new_confirm';
    const context = { ...selection(view), channelId: this.#record.channelId };
    if ((cmd.botId && (cmd.botId !== view.botId || cmd.modelId !== view.modelId)) ||
        (confirm && (!pending || pending.until <= this.now() || !pending.stamp))) return notice(stale);
    let result;
    try { result = this.adapter.newChat(context, confirm ? pending.stamp : undefined); }
    catch (error) {
      return notice(error?.code === 'busy' ? problem('busy') : error?.code === 'choice' ? stale
        : 'Не удалось изменить контекст. Проверьте /history.');
    }
    const name = titleFor(view.bots, view.botId, 'Dots');
    if (confirm) {
      if (!result?.cleared) return notice(stale);
      // Old retry controls must not put a cleared question into the new chat.
      for (const [id, held] of this.#retries) if (held.item.view.botId === view.botId) {
        clearTimeout(held.timer);
        this.#retries.delete(id);
      }
      return notice('Контекст очищен · ' + name + '. Следующий вопрос начнёт новый диалог.');
    }
    if (!result?.count) return notice('У собеседника «' + name + '» пока нет реплик в этом контексте.');
    const reset = this.#button('Сбросить контекст', { action: 'new_confirm' }, 'danger');
    this.#pendingReset = { id: reset.id, stamp: result.stamp, until: this.now() + 180_000 };
    return this.#deliver([
      '<b>Начать заново?</b>', '', '<b>' + html(name) + '</b>', html(titleFor(view.models, view.modelId, '')),
      '', 'Реплик в контексте · ' + result.count,
      result.plan ? 'Это отдельная история текущего профиля ChatGPT.' : 'Эта история общая для обычных моделей этого собеседника.',
      '', 'Удалю эти реплики из истории Dots Cloud. Следующий вопрос начнёт новый диалог.',
      'Переписка в Telegram, подписки, задачи и проекты останутся.', '', 'Подтверждение действует три минуты.',
    ].join('\n'), [[this.#button('Отмена', { action: 'history' }), reset]], messageId);
  }

  async #exportProject(cmd, messageId) {
    const signal = AbortSignal.any([this.#life.signal, AbortSignal.timeout(10_000)]);
    const view = await this.#view(undefined, signal);
    signal.throwIfAborted();
    const part = this.tasks?.discussion?.(cmd, view, this.scrub);
    const command = part?.text && projectResult(part.text, this.scrub);
    if (!command) return this.#deliver(html(part?.error || 'Перенос недоступен. Откройте /project заново.'), [], messageId);
    const block = '<pre>' + html(command) + '</pre>';
    if (cmd.action === 'project_copy') {
      // Editing the protected preview cannot make the command copyable.
      // Never retry an ambiguous send or change the project's status.
      return this.#deliver(block, [], undefined, signal, undefined, true, { copyable: true });
    }
    return this.#deliver([
      '<b>На компьютер</b> · только выбранный итог', '', block, '',
      'Проверьте текст. Следующее сообщение можно переслать. Скопируйте его целиком и вставьте в чат Dots на компьютере.',
      'Текст останется в Telegram и в буфере обмена. Приёмка проекта отдельно через /project.',
    ].join('\n'), [
      [this.#button('Готово для копирования', { action: 'project_copy', id: cmd.id, rev: cmd.rev, page: cmd.page }, 'success')],
      [this.#button('Отмена', { action: 'project' })],
    ], messageId, signal);
  }

  async #command(cmd, messageId, stop, enterProject) {
    const { action, choice } = cmd;
    if (action === 'carry' || action.startsWith('carry_') || action === 'project_discuss' ||
      (this.#record.carry && !['cancel', 'disconnect', 'unlink'].includes(action) && !taskStop(this.tasks, action, choice))) {
      if (this.#job && !this.#job.carry && !(action === 'carry' && isCarryExit(choice))) {
        return this.#show({ action: 'status', notice: problem('busy') + (this.#record.carry
          ? ' Повторите /carry с текстом после ответа или выйдите через /carry стоп.' : '') });
      }
      const signal = AbortSignal.any([this.#life.signal, AbortSignal.timeout(10_000)]);
      let card;
      try {
        const view = await this.#view(undefined, signal);
        if (action === 'project_discuss') {
          if (this.#record.carry && !enterProject) {
            return this.#deliver('Сначала завершите текущий перенос через /carry стоп. Затем откройте /project.', []);
          }
          const part = this.tasks?.discussion?.(cmd, view, this.scrub);
          if (!part?.text) return this.#deliver(html(part?.error || problem('unavailable')) +
            '\n\nТекст не передан. Сначала выйдите через /carry стоп.', []);
          cmd = { action: 'carry', choice: part.text, projectUntil: part.until };
        }
        if (cmd.action === 'carry' && this.tasks?.natural?.matches(cmd.choice, true)) {
          return this.#deliver('Не переношу напоминания. Для новой задачи выйдите через /carry стоп и пришлите просьбу отдельно.', [], messageId);
        }
        card = await cancellable(signal, () => this.#carry.handle(cmd, view, signal));
      } catch (error) {
        if (error?.code === 'storage') throw error;
        this.#life.signal.throwIfAborted();
        card = this.#carry.card(problem('unavailable'));
      }
      // Only a freshly confirmed export is copyable. Editing a protected
      // preview would retain Telegram's copy restriction.
      if (card.copyable) return this.#call('sendMessage', {
        chat_id: this.ownerId, text: this.scrub(card.text), parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }, protect_content: false,
      }, signal);
      return this.#deliver(card.text, card.rows, messageId);
    }
    if (this.mode === 'cloud' && (action === 'new' || action === 'new_confirm')) return this.#newChat(cmd, messageId);
    if (action === 'project_desktop' || action === 'project_copy') return this.#exportProject(cmd, messageId);
    if (this.tasks && taskControl(action)) {
      const view = stop ? emptyView : await this.#view();
      this.#life.signal.throwIfAborted();
      const card = stop || this.tasks.handle({ cmd, view, button: this.#button.bind(this) });
      if (this.#record.carry) {
        const rows = card.rows.map(row => row.filter(b => taskStop(this.tasks, b.command.action, b.command.choice)))
          .filter(row => row.length);
        rows.push([this.#button('К переносу диалога', { action: 'carry' })]);
        return this.#deliver(card.text + '\n\nРежим переноса остаётся включён. Для выхода — /carry стоп.', rows, messageId);
      }
      if (!card.receipt) {
        const target = await this.#deliver(card.text, card.rows, messageId);
        card.observe?.(target);
        return;
      }
      let target;
      try {
        target = await this.#deliver(card.text, card.rows, messageId, this.#life.signal, undefined, true);
      } finally { card.receipt(Boolean(target), target); }
      return;
    }
    if (action === 'drop' && messageId) {
      const index = this.#waiting.findIndex(entry => entry.id === cmd.id);
      if (index === -1) return;
      this.#waiting.splice(index, 1);
      this.#receipt(messageId);
      this.#save({ waiting: this.#waiting.length });
      return this.#deliver('Сообщение убрано из очереди.', [], messageId);
    }
    if (action === 'retry' && messageId) {
      const held = this.#retries.get(cmd.id);
      if (held) { this.#retries.delete(cmd.id); clearTimeout(held.timer); }
      const view = await this.#view();
      if (!held || !sameChoice(held.item.view, view) || view.paused || held.item.videoFrames !== this.videoFrames) {
        return this.#deliver('Запрос устарел или изменились настройки. Отправьте сообщение заново.', [], messageId);
      }
      return this.#enqueue({ ...held.item, view, messageId, ack: null });
    }
    if (action === 'unlink' && messageId) {
      this.#abortJob();
      this.#carry.clear();
      this.#save({ revoked: true, inFlight: false, progress: [] });
      this.tasks?.close(true);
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
        const cleared = [...this.#waiting];
        job.cleared = cleared.length;
        this.#receipt(job.messageId, 'cancelled');
        this.#abortJob();
        // The next update can change models immediately, even in the same
        // polling batch. An old answer's finally cannot release the new job.
        this.#job = null;
        this.#save({ inFlight: false, waiting: 0 });
        for (const entry of cleared) {
          void entry.ack.then(async target => {
            if (!target || this.#life.signal.aborted || this.#record.revoked) return;
            this.#receipt(target, 'cancelled');
            const finish = AbortSignal.any([this.#life.signal, AbortSignal.timeout(180_000)]);
            await this.#deliver('Очередь очищена. Запрос отменён.', [], target, finish, undefined, false, { mode: 'finish' });
            this.#receipt(target);
          }).catch(() => {});
        }
        return;
      }
      const reading = this.#readback?.busy;
      if (!cmd.job && !job) this.#abortJob();
      if (reading && !cmd.job && !job) return this.#deliver('Озвучка остановлена. Уже отправленное голосовое останется в чате.', []);
      const notice = job ? 'Эта кнопка для другого ответа. Для остановки текущего отправьте /stop.'
        : 'Нет активного ответа.' + (this.tasks ? ' Для отмены задачи — /tasks отменить 1, укажите её номер.' : '')
          + (this.tasks?.projects ? ' Остановить проект — /project стоп.' : '');
      if (this.#record.carry) return this.#command({ action: 'carry', notice });
      return this.#show({ action: 'status', notice });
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
    if (cmd.action === 'model' && !cmd.page && this.adapter.refreshModels) {
      const signal = AbortSignal.any([this.#life.signal, AbortSignal.timeout(8000)]);
      try { await cancellable(signal, () => this.adapter.refreshModels(signal)); }
      catch {
        this.#life.signal.throwIfAborted();
        cmd = { ...cmd, notice: 'Не удалось обновить модели ChatGPT. Показан последний список.' };
      }
    }
    const view = await this.#view();
    let history;
    if (cmd.action === 'history' && !view.paused && view.botId) {
      const signal = AbortSignal.any([this.#life.signal, AbortSignal.timeout(10_000)]);
      try {
        history = await cancellable(signal, () => this.adapter.history?.({
          botId: view.botId, channelId: this.#record.channelId, modelId: view.modelId || this.#record.selection?.modelId,
        }));
      } catch { this.#life.signal.throwIfAborted(); }
    }
    const delivery = this.#delivery.status();
    const hint = this.status().interrupted
      ? 'После перезапуска не повторяю прерванные запросы (' + (1 + (this.#record.waiting || 0)) + '). Перед новой отправкой проверьте /history.'
      : this.#restore.length ? 'Проверяю доставку. Повторного запроса к модели нет.'
      : delivery.last?.stage === 'delivery' && delivery.last.outcome === 'failed'
        ? 'Доставка предыдущего ответа не подтверждена. ' + historyHint : '';
    const card = panel({
      ...cmd, view, history, mode: this.mode, job: this.#job, queued: this.#waiting.length, button: this.#button.bind(this),
      tasks: Boolean(this.tasks), watches: this.tasks?.watches, projects: this.tasks?.projects,
      naturalHelp: this.tasks?.natural?.help, readback: Boolean(this.#readback), notice: cmd.notice || hint,
    });
    return this.#deliver(card.text, card.rows, messageId);
  }

  #button(text, command, style) {
    return { text: this.scrub(text), command, style, id: randomBytes(12).toString('base64url') };
  }

  #retireListen(messageId) {
    const found = [...this.#buttons].find(([, entry]) => entry.messageId === messageId && entry.command.action === 'listen');
    if (!found) return;
    const [id, { answerKeyboard: card }] = found;
    this.#buttons.delete(id);
    if (!card || card.changed || this.#life.signal.aborted || !this.#connected || this.#delivery.wait()) return;
    const inline_keyboard = card.rows.map(row => row.filter(b => b.callback_data !== id)).filter(row => row.length);
    return () => {
      if (card.changed || this.#life.signal.aborted || !this.#connected || this.#record.revoked ||
          this.#job || this.#delivery.wait() || !inline_keyboard.length) return;
      const controls = inline_keyboard.flat();
      const bound = [...this.#buttons.values()].filter(b => b.messageId === messageId);
      if (bound.length !== controls.length || controls.some(b => {
        const current = this.#buttons.get(b.callback_data);
        return current?.answerKeyboard !== card || current.expires <= this.now();
      })) return;
      const signal = AbortSignal.any([this.#life.signal, AbortSignal.timeout(1800)]);
      return this.#delivery.send(() => this.#call('editMessageReplyMarkup', {
        chat_id: this.ownerId, message_id: messageId, reply_markup: { inline_keyboard },
      }, signal), { signal, mode: 'pulse', messageId });
    };
  }

  async #deliver(text, rows, messageId, signal = this.#life.signal, replyTo, strict = false, options = {}) {
    if (messageId && !options.project && this.tasks?.beforeEdit) await this.tasks.beforeEdit(messageId);
    const bindings = [];
    const inline_keyboard = rows.map(row => row.map(({ text, command, style, id }) => {
      // Reuse a still-valid cancellation on the same message even when
      // the owner refreshes manually while another tap is in transit.
      if (options.project || (messageId && taskStop(this.tasks, command.action, command.choice))) for (const [key, entry] of this.#buttons) {
        if (entry.messageId === messageId && entry.expires > this.now() &&
            JSON.stringify(entry.command) === JSON.stringify(command)) { id = key; break; }
      }
      bindings.push([id, command]);
      return { text, callback_data: id, style };
    }));
    const data = {
      chat_id: this.ownerId, text: this.scrub(text), parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard },
    };
    const send = () => messageId
      ? this.#call('editMessageText', { ...data, message_id: messageId }, signal)
      : this.#call('sendMessage', { ...data, protect_content: !options.copyable,
        ...(replyTo && { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
      }, signal);
    let response;
    const mode = strict ? 'strict' : options.mode || 'message';
    try {
      response = await this.#delivery.send(async () => {
        const result = await send();
        if (result?.chat && String(result.chat.id) !== this.ownerId) throw failure('network');
        return result;
      }, { signal, mode, messageId, check: options.check });
    }
    catch (error) {
      if (options.project && (!rows.length || ['request', 'blocked'].includes(error?.code))) {
        this.#forgetControls(messageId);
        this.#saveStops();
      }
      if (mode === 'message' && error.code === 'request' && messageId) return this.#deliver(text, rows, null, signal);
      throw Object.assign(error, { outgoing: true });
    }
    signal.throwIfAborted();
    const target = response?.message_id || messageId;
    this.#forgetControls(target);
    const answerKeyboard = mode === 'answer' && bindings.some(([, cmd]) => cmd.action === 'listen') &&
      { rows: inline_keyboard, changed: Object.hasOwn(response, 'reply_markup') && !sameKeyboard(inline_keyboard, response.reply_markup) };
    for (const [id, command] of bindings) {
      this.#buttons.set(id, { command, messageId: target, expires: this.now() + 15 * 60_000,
        ...(answerKeyboard && { answerKeyboard }) });
    }
    this.#readback?.afterDelivery();
    while (this.#buttons.size > 200) this.#buttons.delete(this.#buttons.keys().next().value);
    this.#saveStops();
    return target;
  }

  #forgetControls(target) {
    for (const [id, entry] of this.#buttons) {
      if (entry.messageId === target || entry.expires < this.now()) this.#buttons.delete(id);
    }
  }

  #saveStops() {
    if (this.tasks && !this.#record.revoked && !this.#life.signal.aborted) {
      const stops = Object.fromEntries([...this.#buttons].map(([key, entry]) => [key, savedStop(this.tasks, key, entry, this.now())])
        .filter(([, entry]) => entry).slice(-64));
      if (JSON.stringify(this.#record.stops || {}) !== JSON.stringify(stops)) this.#save({ stops });
    }
  }

  async #answer(job, item) {
    const { view, text, msg } = item;
    const browse = item.web?.kind === 'browse';
    const mark = this.#delivery.begin();
    const deadline = AbortSignal.timeout(this.taskTimeoutMs);
    const speech = new AbortController();
    const discussion = item.carry ? this.#carry.signal : null;
    const lifetime = AbortSignal.any([this.#life.signal, job.controller.signal, discussion].filter(Boolean));
    const signal = AbortSignal.any([lifetime, deadline, speech.signal]);
    const title = titleFor(view.bots, view.botId, 'Dots');
    let messageId = item.ack ? await item.ack : item.messageId;
    const cancel = this.#button('Остановить ответ', { action: 'cancel', job: job.id }, 'danger');
    const started = Date.now();
    let last = 0, label = '', pending, pulse, stageTimer, completed, issued = false, delivered = 0, stopped = false;
    let downloading = false;
    const progress = (next = label, force = false) => {
      label = next;
      // Only the first acknowledgement gates execution. Later progress edits
      // coalesce, are short-lived and cannot delay or repeat a model request.
      if (stopped || pending || signal.aborted || (!force && Date.now() - last < 2400)) return;
      const first = last === 0;
      if (!first && this.#delivery.wait()) return;
      last = Date.now();
      const elapsed = Math.floor((last - started) / 1000);
      const behind = this.#waiting.length;
      const extra = (elapsed ? ' · ' + elapsed + ' с' : '') + (behind ? '\nВ очереди · ' + behind : '');
      cancel.text = behind ? 'Остановить всё' : 'Остановить ответ';
      const guard = first ? signal : AbortSignal.any([signal, AbortSignal.timeout(3500)]);
      pending = this.#deliver(`<b>${html(title)}</b>\n\n<i>${html(clip(label, 130))}</i>${extra}`,
        [[cancel]], messageId, guard, msg.messageId, false, { mode: first ? 'ack' : 'pulse' })
        .then(id => {
          messageId = job.messageId = id;
          if (first) this.#receipt(id, 'working');
        }).finally(() => { pending = null; });
      if (first) return pending;
      pending.catch(error => {
        if (!signal.aborted && guard.aborted) this.#delivery.event('pulse', 'error', failure('timeout'));
      });
    };
    const stopIndicators = async () => {
      stopped = true;
      clearTimeout(stageTimer);
      clearInterval(pulse);
      await pending?.catch(() => {});
    };
    const onStage = stage => {
      clearTimeout(stageTimer);
      if (stopped || signal.aborted) return;
      if (stage === 'speech') {
        mark('speech');
        stageTimer = setTimeout(() => speech.abort(), this.speechTimeoutMs);
        stageTimer.unref?.();
      } else if (stage === 'frames') {
        mark('frames');
        progress('Подготавливаю кадры…');
      } else {
        mark('model');
        progress('Готовлю ответ…');
      }
    };
    try {
      const current = await this.#view(undefined, signal);
      if (current.paused) throw failure('paused');
      if (!sameChoice(current, view) || this.videoFrames !== item.videoFrames) throw failure('choice');
      if (browse && current.web?.browse !== true) throw failure('browser_disabled');
      await progress(browse ? 'Открываю страницу в облачном браузере…'
        : item.web ? (item.web.kind === 'search' ? 'Ищу источники…' : 'Читаю страницу…')
        : msg.voice || msg.video_note ? 'Распознаю речь…' : msg.photo ? 'Смотрю фото…' : 'Готовлю ответ…');
      pulse = setInterval(() => progress(label, true), this.progressMs);
      pulse.unref?.();
      let media;
      if (msg.voice || msg.video_note || msg.photo) {
        downloading = true;
        mark('download');
        try { media = await this.#api.media(msg, signal); }
        catch (error) {
          const limited = this.#delivery.limit(error);
          if (limited ? this.#delivery.wait() > 120_000 : !['network', 'timeout'].includes(error?.code)) throw error;
          this.#delivery.event('download', 'retry', error);
          await sleep(limited ? this.#delivery.wait() : 600, undefined, { signal });
          const again = await this.#view(undefined, signal);
          if (again.paused || !sameChoice(again, view) || this.videoFrames !== item.videoFrames) throw failure('choice');
          try { media = await this.#api.media(msg, signal); }
          catch (retry) { this.#delivery.limit(retry); throw retry; }
        }
        downloading = false;
      }
      if (msg.voice || msg.video_note) onStage('speech');
      else mark(browse ? 'browser' : 'model');
      // Only a speech-stage callback can provide a draft. Never inspect a
      // generated response, a caption or video frames for an action to run.
      const natural = this.tasks?.natural;
      let proposal;
      const onSpeech = natural && media && ((speech, privacy) => {
        if (!natural.matches(speech, media.kind !== 'voice' || !msg.voiceAt)) return false;
        signal.throwIfAborted();
        proposal = natural.propose(speech, { view, voice: true, privacy,
          sentAt: media.kind === 'voice' && msg.voiceAt, temporary: this.#record.carry });
        return true;
      });
      const result = await cancellable(signal, () => item.carry ? this.#carry.ask(text, signal) : this.adapter.ask({
        ...selection(view), revision: view.revision, text, media, signal, requestId: job.id, channelId: this.#record.channelId,
        onProgress: progress, onStage, web: item.web, videoFrames: item.videoFrames, ...(onSpeech && { onSpeech }),
      }));
      signal.throwIfAborted();
      if (proposal) {
        completed = { saved: false };
        mark('delivery');
        await stopIndicators();
        const check = async () => {
          const current = await this.#view(undefined, lifetime);
          if (current.paused || !sameChoice(current, view) || this.#record.carry) throw failure('paused');
          if (proposal.expired?.()) throw failure('expired');
        };
        issued = true;
        const delivery = AbortSignal.any([lifetime, AbortSignal.timeout(180_000)]);
        await this.#deliver(proposal.text, proposal.rows, messageId, delivery, msg.messageId, false, { mode: 'answer', check });
        this.#receipt(messageId);
        mark('delivered');
        return;
      }
      if (!result?.text?.trim()) throw failure('failed');
      completed = result;
      mark('delivery');
      const output = answers({ ...result, title: item.carry ? title + ' · временный диалог' : title });
      const proof = !item.carry && !result.noRestore && result.saved !== false && !item.web &&
        output.length === 1 && result.text.length <= 2048 ? this.#proof(view, result.text) : undefined;
      // Commit the match immediately, even while the last progress edit is
      // draining. A restart can then reconcile the existing card safely.
      this.#receipt(messageId, 'answer', proof);
      await stopIndicators();
      // The provider deadline must not consume the delivery window. Respect
      // Telegram's retry_after independently, while /stop remains immediate.
      const delivery = AbortSignal.any([lifetime, AbortSignal.timeout(180_000)]);
      const check = async () => {
        const current = await this.#view(undefined, delivery);
        if (current.paused || current.botId !== view.botId || current.revision !== view.revision) throw failure('paused');
        if (browse) {
          if (!sameChoice(current, view) || current.web?.browse !== true || !result.checkDelivery) throw failure('browser_denied');
          try { result.checkDelivery(); } catch { throw failure('browser_denied'); }
        }
        if (item.carry && !this.#carry.live()) throw failure('expired');
      };
      const listen = this.#readback && !item.carry && !item.web && msg.mainChat && !this.#waiting.length &&
        this.scrub(result.text) === result.text && this.#readback.prepare(result, msg.english);
      for (let i = 0; i < output.length; i++) {
        if (i > 0) await sleep(1050, undefined, { signal: delivery });
        const footer = i !== output.length - 1 ? [] : item.carry
          ? [[this.#button('Перенести или выйти', { action: 'carry', preserve: true })]]
          : [[this.#button('Меню', { action: 'status', preserve: true }), this.#button('Модель', { action: 'model', preserve: true })]];
        const offer = listen && i === output.length - 1 && !this.#waiting.length;
        if (offer) footer.push([this.#button(listen.label, { action: 'listen', preserve: true, once: true })]);
        if (!i) issued = true;
        const target = await this.#deliver(output[i], footer, i ? undefined : messageId, delivery, msg.messageId, false, { mode: 'answer', check });
        delivered++;
        if (!i) this.#receipt(messageId);
        if (offer && !delivery.aborted && !this.#record.carry) {
          this.#readback.remember(listen, target);
          if (this.#waiting.length) this.#readback.clear();
        }
      }
      mark('delivered');
    } catch (error) {
      await stopIndicators();
      const code = job.controller.signal.aborted ? 'cancelled' : discussion?.aborted ? 'expired' : speech.signal.aborted ? 'speech_timeout'
        : !completed && deadline.aborted ? 'timeout' : errCode(error);
      mark('failed', failure(code, error?.retrySeconds));
      if (this.#life.signal.aborted || this.#record.revoked || fatal.has(this.#error)) return;
      if (code === 'storage') throw error;
      const buttons = item.carry ? [this.#button('Перенести или выйти', { action: 'carry', preserve: true })]
        : [this.#button('Меню', { action: 'status' }), this.#button('Модель', { action: 'model' })];
      let description = !item.carry && code === 'expired' ? 'Черновик устарел. Повторите просьбу.' : problem(code);
      if (job.cleared) description += ' Убрано из очереди · ' + job.cleared + '.';
      if (completed && !['cancelled', 'paused', 'expired'].includes(code)) {
        // An unconfirmed first edit may already contain the full answer.
        // Never overwrite it with an error or charge for another inference.
        if (issued && !delivered && ['network', 'rate', 'timeout', 'failed'].includes(code)) {
          const receipt = this.#record.progress?.find(row => row.id === messageId);
          if (receipt) this.#restore.push(receipt);
          return;
        }
        description = browse && code === 'browser_denied' ? 'Доступ к странице изменился. Пересказ скрыт. Запрос мог быть оплачен.'
          : completed.saved === false
          ? 'Не удалось доставить весь ответ. Он не сохранён в Dots.'
          : delivered
          ? 'Не удалось доставить весь ответ. Через /history восстановить продолжение нельзя. Если его нет в чате, пришлите последнюю строку и попросите продолжить. Это новый запрос к модели.'
          : 'Не удалось доставить весь ответ. ' + historyHint;
      } else if (item.carry) {
        if (code === 'private') description = 'Нельзя передавать ссылки, секреты и служебные данные. Вопрос — до 1 800 знаков.';
        if (code === 'expired') description = 'Временный диалог закрыт. Откройте /carry.';
      } else if (browse) {
        if (['timeout', 'incomplete'].includes(code)) description = problem('browser_failed');
      } else if (downloading && ['network', 'timeout'].includes(code)) {
        buttons.unshift(this.#retryButton(item));
        description = 'Не удалось загрузить файл из Telegram. Модель не вызывалась. Попробуйте ещё раз.';
      } else if (['speech_timeout', 'timeout', 'transcription', 'network', 'unavailable', 'failed'].includes(code)) {
        buttons.unshift(this.#retryButton(item));
        description += '\nПовтор может снова израсходовать квоту.';
      }
      if (code === 'cancelled') this.#receipt(messageId, 'cancelled');
      else if (issued && !delivered) this.#receipt(messageId);
      // A late failure of another chunk must not erase the first part.
      const finish = AbortSignal.any([this.#life.signal, AbortSignal.timeout(180_000)]);
      await this.#deliver(`<b>${html(title)}</b>\n\n${description}`, [buttons], delivered ? undefined : messageId,
        finish, msg.messageId, false, { mode: 'finish' });
      this.#receipt(messageId);
    } finally { await stopIndicators(); }
  }
}

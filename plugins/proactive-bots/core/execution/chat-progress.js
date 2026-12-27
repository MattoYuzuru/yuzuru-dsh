import { canReuseChatMessage, chatExtras } from '../shared/chat-reply.js';

// Match a whole conversational turn. A request to check a parcel, server, PR, etc.
// still needs the ordinary agent, as does a turn containing a second instruction.
export function isTaskStatus(text) {
  const clean = String(text ?? '').trim().toLowerCase().replaceAll('ё', 'е')
    .replace(/[?!.…]+$/u, '').replace(/\s+/gu, ' ').trim()
    .replace(/^(?:ну|слушай|скажи|подскажи|покажи|проверь|посмотри|узнай|расскажи)[, ]+/, '')
    .replace(/[, ]+пожалуйста$/, '');
  return [
    /^(?:статус|что там с|как там) (?:планировщика|планировщиком|планом|планированием|планирования)$/,
    /^(?:что|че|чо)(?: там)? (?:по|со?) (?:статус(?:у|ом)|прогресс(?:у|ом)|задачей|задаче|исследованием|исследованию)$/,
    /^(?:какой |как там |как |дай |текущий |какой сейчас |какой у нас )?(?:статус|прогресс)(?: (?:по )?(?:(?:текущей|моей|нашей|последней|этой) )?(?:задач[еи]|исследования|исследованию|работ[ые]|запуска|запуску|планировани[яю]))?$/,
    /^как (?:там|продвигается|идет)(?: (?:задача|работа|исследование|дела с задачей))?$/,
    /^(?:на каком (?:ты |мы )?этапе(?: сейчас)?|(?:что|че) (?:там|уже готово|уже сделано)|есть (?:ли )?(?:прогресс|подвижки))$/,
    /^(?:(?:уже )?готово|ты (?:еще работаешь|закончил|закончила)|долго еще|сколько осталось|как успехи|как дела с задачей|что с задачей)$/,
    /^(?:\/?status|progress|any (?:updates?|progress)|(?:what['’]s|what is) (?:the )?(?:task )?status|how(?:['’]s| is) it going|are you (?:done|still working))$/,
  ].some(pattern => pattern.test(clean));
}

const STAGES = {
  preparing: ['Готовлю запуск', 'Preparing the task'],
  reply: ['Жду ответ модели', 'Waiting for the model'],
  writing: ['Пишу ответ…', 'Writing a reply…'],
  browser: ['Запрошено открытие страницы', 'Page requested'],
  working: ['Задача выполняется', 'Task in progress'],
  search: ['Запрошен поиск', 'Search requested'],
  read: ['Запрошено чтение данных', 'Data read requested'],
  change: ['Запрошено изменение файлов', 'File change requested'],
  command: ['Запрошен запуск команды', 'Command requested'],
  tool: ['Запрошен инструмент', 'Tool requested'],
};
const TERMINAL = {
  completed: ['Задача завершена.', 'Task completed.'],
  aborted: ['Задача остановлена.', 'Task cancelled.'],
  cancelled: ['Задача остановлена.', 'Task cancelled.'],
  failed: ['Задача завершилась с ошибкой.', 'Task failed.'],
  awaiting_approval: ['Жду подтверждения.', 'Waiting for approval.'],
  budget_capped: ['Достигнут лимит бюджета.', 'Budget limit reached.'],
  preflight_skipped: ['Задача не запускалась.', 'Task skipped before execution.'],
  no_action: ['Дополнительных действий не потребовалось.', 'No action needed.'],
  stalled: ['Задача приостановлена.', 'Task stalled.'],
};

function laneLabel(group, ru) {
  const count = status => group.lanes.filter(lane => lane.status === status).length;
  const done = count('completed'), failed = count('failed'), stopped = count('cancelled');
  const coverage = done + '/' + group.lanes.length;
  return [
    ru ? 'Готово потоков ' + coverage : coverage + ' lanes complete',
    failed && (ru ? 'ошибок ' : 'failed ') + failed,
    stopped && (ru ? 'отменено ' : 'cancelled ') + stopped,
    group.synthesizing && done && (ru ? 'собираю общий ответ' : 'combining results'),
  ].filter(Boolean).join(' · ');
}

// The pre-execute hook proves a request, never success. Neither tool arguments,
// provider output nor tool names are allowed in progress messages.
function toolStage(name) {
  if (/(?:^|_)(?:search|find|grep)(?:_|$)/i.test(name)) return 'search';
  if (/(?:browser|web_fetch|fetch_web|web_open)/i.test(name)) return 'browser';
  if (/^(?:view_file|read_file|list_dir|read)$/i.test(name)) return 'read';
  if (/^(?:write_file|edit_file|apply_patch)$/i.test(name)) return 'change';
  if (/^(?:bash|shell|exec_command|run_command)$/i.test(name)) return 'command';
  return 'tool';
}

export class ChatProgress {
  constructor(owner, { botId, runId, prompt, live, group = null, dryRun = false, started }) {
    this.owner = owner;
    this.botId = botId;
    this.runId = runId;
    this.ru = /[А-Яа-яЁё]/u.test(prompt);
    this.live = live;
    this.group = group;
    this.dryRun = dryRun;
    this.started = started ?? owner.clock().getTime();
    this.stage = 'preparing';
    this.lastPost = -Infinity;
    this.posts = 0;
    this.tools = 0;
    this.posted = new Set();
  }

  // Only transient events while waiting. The clock is evidence of elapsed time,
  // never of successful tool execution or the proportion of work completed.
  start() {
    if (this.timer || this.dryRun) return;
    const pulse = () => {
      if (!this.live() || this.dryRun) return;
      if (this.firstFeedbackMs == null) this.publish(this.label(this.ru));
      else if (this.owner.clock().getTime() - this.started - this.lastFeedbackMs >= 1000) {
        this.publish(this.describe(this.ru));
      }
      this.timer = setTimeout(pulse, 12000);
      this.timer.unref?.();
    };
    this.timer = setTimeout(pulse, 300);
    this.timer.unref?.();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  feedback() {
    const elapsed = Math.max(0, this.owner.clock().getTime() - this.started);
    this.firstFeedbackMs ??= elapsed;
    this.worstGapMs = this.longestPause(elapsed);
    this.lastFeedbackMs = elapsed;
  }

  longestPause(elapsed) {
    return Math.max(this.worstGapMs ?? 0, elapsed - (this.lastFeedbackMs ?? 0));
  }

  publish(label) {
    this.feedback();
    this.owner.eventBus?.publish?.('bot/activity', {
      botId: this.botId, runId: this.runId, label, phase: this.group ? 'lanes' : 'typing',
      startedAtMs: this.started,
      ...(!this.group ? { stage: this.stage, toolCount: this.tools } : {}),
      ...(this.route ? { route: this.route, effort: this.effort } : {}),
      ...(this.group ? { groupId: this.group.groupId } : {}),
    });
  }

  label(ru) {
    return this.group ? laneLabel(this.group, ru) : STAGES[this.stage][ru ? 0 : 1];
  }

  describe(ru) {
    const seconds = Math.max(0, Math.floor((this.owner.clock().getTime() - this.started) / 1000));
    const elapsed = seconds < 60 ? seconds + (ru ? ' с' : 's') : Math.floor(seconds / 60) + (ru ? ' мин' : ' min');
    return [this.label(ru), this.tools && ((ru ? 'запросов к инструментам ' : 'tool requests ') + this.tools), elapsed]
      .filter(Boolean).join(' · ');
  }

  writing() {
    // A sub-300ms reply needs no typing flash. The first pulse can pick up
    // this stage if the provider is still generating at that point.
    if (!this.live() || this.dryRun) return;
    this.stage = 'writing';
    if (this.firstFeedbackMs != null) this.publish(this.label(this.ru));
  }

  requested(name) {
    if (!this.live() || this.dryRun) return;
    this.tools++;
    this.update(toolStage(name));
  }

  update(stage) {
    if (!this.live() || this.dryRun) return;
    this.stage = stage;
    const { owner } = this;
    const now = owner.clock();
    const label = this.label(this.ru);
    if (this.lastLabel === label) return;
    this.lastLabel = label;
    this.publish(label);
    // Coalesce bursts. A slow silent worker never generates fictional heartbeats.
    if (now.getTime() - this.started < 15_000 || now.getTime() - this.lastPost < 30_000 ||
        this.posts >= 3 || this.posted.has(label) || !owner.repository?.appendChatMessage) return;
    this.posts++;
    this.lastPost = now.getTime();
    this.posted.add(label);
    void this.post(label, now).catch(() => {});
  }

  async post(text, now) {
    const { owner, botId, runId, group } = this;
    const message = await owner.repository.appendChatMessage({
      botId, role: 'assistant', runId, text, createdAt: now.toISOString(),
      metadata: { beat: 'progress', ...(group ? { groupId: group.groupId } : {}) },
    });
    if (message && this.live()) owner.eventBus?.publish?.('chat/message', message);
  }
}

export function isConversationTurn(message) {
  return !message?.metadata?.error && !['ack', 'multi_lane_ack', 'lane_steer', 'lane_steer_ack', 'lane_cancel',
    'progress', 'status', 'status_query'].includes(message.metadata?.beat);
}

function shortText(runner, value, limit) {
  return runner.redactor?.scrubString(String(value || '')).replace(/[^\p{L}\p{N} ,.:/()-]/gu, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, limit);
}

function taskTitle(runner, botId, messages, runId) {
  const row = messages.find(m => m.role === 'user' && m.runId === runId &&
    canReuseChatMessage(m, botId, runner.servicesRef?.memoryIngestor));
  const title = shortText(runner, row?.text, 49);
  return title ? '«' + title.slice(0, 48) + (title.length > 48 ? '…' : '') + '»' : '#' + runId.slice(-6);
}

async function inspectChat(runner, botId, replyTo, ru, messages, target) {
  const { repository, servicesRef } = runner;
  const targetRunId = target?.metadata?.targetRunId ?? target?.runId;
  const unknown = ru ? 'Не могу подтвердить статус этой задачи.' : 'I cannot verify the status of that task.';
  if (replyTo && !targetRunId) return { text: unknown };

  const active = new Map();
  for (const progress of runner.chatProgress.values()) {
    if (progress.botId === botId && progress.live()) active.set(progress.runId, progress);
  }
  for (const progress of servicesRef?.laneManager?.activeProgress?.(botId) ?? []) {
    active.set(progress.runId, progress);
  }
  if (!replyTo && active.size > 1) {
    const lines = [...active.values()].slice(0, 6).map(p => '- ' + taskTitle(runner, botId, messages, p.runId) + ' — ' + p.describe(ru));
    const intro = ru ? 'Активных задач ' + active.size + '. Ответь на сообщение нужной задачи, чтобы уточнить статус.'
      : active.size + ' active tasks. Reply to a task message for its status.';
    return { text: [intro, ...lines].join('\n') };
  }
  const current = replyTo ? active.get(targetRunId) : active.values().next().value;
  if (current) return { text: current.describe(ru), targetRunId: current.runId };

  const visibleRunIds = new Set(messages.map(m => m.runId).filter(Boolean));
  const run = replyTo ? await repository.getRun(targetRunId)
    : (await repository.listRuns({ botId, limit: 100 })).find(r => r.botId === botId && r.triggerKind === 'user_chat' && visibleRunIds.has(r.id));
  // A group started directly by bot_lanes_manage has no BotRunner record.
  const final = messages.findLast(m => m.metadata?.beat === 'multi_lane_synthesis' &&
    (replyTo ? m.runId === targetRunId : m.createdAt > (run?.startedAt ?? '')));
  if (final?.runId && (!run || final.runId !== run.id || run.status === 'completed')) {
    const { lanesCompleted, lanesTotal } = final.metadata;
    const outcome = final.metadata.status === 'budget_capped' ? 'budget_capped' : lanesCompleted ? 'completed' : 'failed';
    const label = final.metadata.unmerged
      ? (ru ? 'Есть отдельные ответы. Свести их не удалось.' : 'Separate answers are available. I couldn’t combine them.')
      : TERMINAL[outcome][ru ? 0 : 1];
    return { text: label + (ru ? ' Готово потоков ' : ' Completed lanes ') + lanesCompleted + '/' + lanesTotal,
      targetRunId: final.runId };
  }
  if (run?.botId !== botId) {
    return { empty: !replyTo, text: replyTo ? unknown : (ru ? 'Активных задач в этом чате не вижу.' : 'No active tasks in this chat.') };
  }
  const result = TERMINAL[run.status]?.[ru ? 0 : 1] ?? unknown;
  const prefix = replyTo ? '' : (ru ? 'Последний запрос ' : 'Last request ') + taskTitle(runner, botId, messages, run.id) + '. ';
  return { text: prefix + result, targetRunId: run.id };
}

async function inspectStatus(runner, botId, replyTo, ru) {
  const { repository, servicesRef } = runner;
  const messages = (await repository.listChatMessages(botId, { limit: 400, contextChannel: null }))
    .filter(m => m.botId === botId && !m.metadata?.channelId && !['telegram', 'deepdive', 'selection', 'profile_note'].includes(m.metadata?.source));
  const target = replyTo && messages.find(m => m.id === replyTo.messageId);
  const factoryId = target?.metadata?.factoryMessageId ?? (target?.metadata?.factory && target.id);
  if (replyTo && !factoryId) return inspectChat(runner, botId, replyTo, ru, messages, target);

  let plans = [];
  const unavailable = ru ? 'Не могу подтвердить статус планирования.' : 'Planning status unavailable.';
  try {
    plans = await servicesRef?.factoryBridge?.listStatuses?.(botId) ?? [];
  } catch {
    if (replyTo) return { text: unavailable, factoryMessageId: factoryId };
  }
  const format = plan => [
    shortText(runner, plan.providerLabel, 48) || (ru ? 'Планировщик' : 'Planner'),
    shortText(runner, plan.title, 48), shortText(runner, plan.status, 120),
  ].filter(Boolean).join(' · ');
  if (replyTo) {
    const plan = plans.find(p => p.messageId === factoryId);
    return { text: plan ? format(plan) : unavailable, factoryMessageId: factoryId };
  }
  const chat = await inspectChat(runner, botId, replyTo, ru, messages, target);
  if (!plans.length) return chat;
  const recent = [...plans].reverse();
  const open = recent.filter(p => !['завершено', 'отменено', 'ошибка'].includes(p.status));
  const shown = (open.length ? open : recent.slice(0, 1)).slice(0, 3);
  const rows = shown.map(format);
  if (chat.empty && shown.length === 1) return { text: rows[0], factoryMessageId: shown[0].messageId };
  return { text: [...(chat.empty ? [] : [chat.text]), ...rows].join('\n\n') };
}

// A status exchange is a pair of messages, never a new run, model call or steering note.
export async function answerTaskStatus(runner, { bot, promptOverride, replyTo, dryRun, signal }) {
  const botId = bot.id;
  const epoch = runner.servicesRef?.resetEpoch ?? 0;
  const check = () => {
    signal?.throwIfAborted();
    runner.killSwitch?.assertCanRun?.(botId);
    if ((runner.servicesRef?.resetEpoch ?? 0) !== epoch) throw new Error('Chat reset');
  };
  check();
  const { text, targetRunId, factoryMessageId } = await inspectStatus(runner, botId, replyTo, /[А-Яа-яЁё]/u.test(promptOverride));
  async function save(role, content, beat) {
    check();
    const row = await runner.repository.appendChatMessage({
      botId, role, text: content, dryRun, createdAt: runner.clock().toISOString(),
      metadata: {
        beat, ...(targetRunId ? { targetRunId } : {}), ...(factoryMessageId ? { factoryMessageId } : {}),
        ...(role === 'user' ? chatExtras([], replyTo).metadata : {}),
      },
    });
    check();
    runner.eventBus?.publish?.('chat/message', row);
    return row;
  }
  const userMessage = await save('user', promptOverride, 'status_query');
  const chatMessage = await save('assistant', text, 'status');
  return { userMessage, chatMessage, kind: 'task_status', run: null, envelope: null };
}

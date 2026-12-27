    // Keep excerpts outside the reply/Markdown subtree and out of the store.
    // Only the answer's counters survive closing this disclosure.
    const DOTS_HISTORY_READ_CSS = `
.dots-history-read {
  font-size: 12.5px; line-height: 1.48; min-width: 0; max-width: 100%;
  color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere;
}
.dots-history-read button {
  display: inline-flex; gap: 6px; align-items: center; text-align: start;
  max-width: 100%; min-height: 28px; padding: 3px 6px; background: transparent;
  border: none; border-radius: 7px; color: var(--dots-accent-text); cursor: pointer;
  font: inherit; font-weight: 550; white-space: normal; overflow-wrap: anywhere;
}
.dots-history-read .dots-history-toggle { color: inherit; margin-inline-start: -4px; }
.dots-history-toggle svg { flex: none; }
.dots-history-toggle[aria-expanded=true] svg:last-child { transform: rotate(180deg); }
.dots-history-read button:hover, .dots-history-toggle[aria-expanded=true] {
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dots-accent-text);
}
.dots-history-read :focus-visible { outline: 2px solid var(--dots-accent); outline-offset: 1px; }
.dots-history-panel {
  width: 520px; max-width: 100%; box-sizing: border-box;
  max-height: min(340px, 45vh); overflow: auto; scroll-padding: 7px;
  margin-top: 5px; padding: 10px 12px; border-radius: 12px;
  background: var(--dots-surface-layer); border: 1px solid var(--dsw-alias-border-l1);
  -webkit-user-select: none; user-select: none;
}
.dots-history-head, .dots-history-counts { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 10px; }
.dots-history-counts { color: var(--dsw-alias-label-primary); font-weight: 550; font-variant-numeric: tabular-nums; }
.dots-history-panel p { margin: 4px 0 0; }
.dots-history-panel ol { list-style: none; padding: 0; margin: 0; }
.dots-history-panel li { margin-top: 8px; padding-top: 7px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dots-history-head { font-size: 12px; }
.dots-history-head > button { margin-inline-start: auto; }
.dots-history-line {
  color: var(--dsw-alias-label-primary); font-size: 13px; white-space: pre-wrap;
  unicode-bidi: plaintext; padding-inline-start: 9px; border-inline-start: 2px solid var(--dsw-alias-border-l2);
}
.dots-history-line.is-owner { border-color: var(--dots-accent); }
.dots-history-line > strong { font-weight: 600; }
@media (pointer: coarse) { .dots-history-read button { min-height: 40px; } }
@container dots-main (max-width: 440px) {
  .dots-msg-wrap:has(.dots-history-read) { flex-direction: column; align-items: stretch; gap: 0; }
  .dots-msg-wrap:has(.dots-history-read) .dots-msg-actions { align-self: flex-end; }
  .dots-history-panel { padding-inline: 9px; }
}`;

    function dotsHistorySummary(m, botId) {
      const summary = m?.metadata?.historyRead;
      const selected = m?.metadata?.source === 'selection';
      if (m?.role !== 'assistant' || !m.id || m.botId !== botId || m.optimistic || m.pending ||
          m.streaming || m.partial || m.dryRun || m.metadata?.source === 'telegram' || m.metadata?.channelId ||
          ['ack', 'progress', 'multi_lane_ack'].includes(m.metadata?.beat) || summary?.v !== 1 ||
          !Number.isInteger(summary.excerpts) || summary.excerpts < 0 ||
          (selected ? summary.selection !== true || summary.excerpts < 1 || summary.excerpts > 20 ||
            summary.recent !== 0 || summary.unavailable !== false : summary.excerpts > 8 || summary.selection === true) ||
          !Number.isInteger(summary.recent) || summary.recent < 0 || summary.recent > 14 ||
          typeof summary.clipped !== 'boolean' || typeof summary.unavailable !== 'boolean') return null;
      return summary;
    }

    function dotsHistoryResult(data, count, selected = false) {
      if (data?.expired === true) return { phase: 'expired' };
      if (data?.expired !== false || !Array.isArray(data.excerpts) || data.excerpts.length > count ||
          !Number.isInteger(data.omitted) || data.omitted < 0 || data.omitted + data.excerpts.length > count) throw new Error();
      const text = value => typeof value === 'string' && value.trim() ? value : '';
      const excerpts = [];
      for (const row of data.excerpts) {
        if (!['chat', 'fact', 'note'].includes(row?.kind) || (selected && row.kind !== 'chat')) continue;
        const chat = row.kind === 'chat';
        const user = chat && text(row.user);
        const assistant = chat && !selected && text(row.assistant);
        const body = !chat && text(row.text);
        if (!user && !assistant && !body) continue;
        const date = typeof row.date === 'string' && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|\+00:00))?$/u.test(row.date)
          && Number.isFinite(Date.parse(row.date)) && new Date(row.date).toISOString().slice(0, 10) === row.date.slice(0, 10)
          ? row.date : null;
        excerpts.push({ kind: row.kind, user, assistant, body, date, messageId: text(row.messageId) });
      }
      return { phase: 'ready', excerpts, omitted: Math.max(data.omitted, count - excerpts.length) };
    }

    // Opening the sources changes the height of the last bubble. Keep the
    // disclosure button and the panel above the floating Latest Messages
    // control. Do nothing if the reader scrolled away during the request.
    function dotsFitHistory(trigger) {
      const parent = trigger?.closest?.('.dots-history-read');
      const stream = parent?.closest?.('.dots-chat-stream');
      if (!stream) return;
      const bounds = stream.getBoundingClientRect();
      const head = trigger.getBoundingClientRect();
      if (head.bottom <= bounds.top || head.top >= bounds.bottom) return;
      const bottom = parent.getBoundingClientRect().bottom;
      const room = Math.floor(head.top - bounds.top - 6);
      const delta = Math.ceil(bottom + 52 - bounds.bottom);
      if (delta > 0 && room > 0) stream.scrollTop += Math.min(delta, room);
    }

    function DotsHistoryRead({ store, t, message, summary, messagesById, reader, onJump, zone }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const { id: messageId, botId } = message;
      const { excerpts, recent, clipped, unavailable } = summary;
      const selectedOnly = summary.selection === true;
      const [view, setView] = useState(null);
      const trigger = useRef(null);
      const jumpAfterClose = useRef(null);
      const session = useRef(null);
      const panelId = 'dots-history-' + botId + '-' + messageId;
      const release = () => {
        const ticket = session.current;
        if (!ticket) return;
        session.current = null;
        if (reader.current === ticket) reader.current = null;
        clearTimeout(ticket.expiry);
        clearTimeout(ticket.timeout);
        ticket.unsubscribe?.();
        document.removeEventListener('visibilitychange', ticket.hidden);
        window.removeEventListener('pagehide', ticket.close);
      };
      const close = () => { release(); setView(null); };
      const useReleaseEffect = React.useLayoutEffect ?? useEffect;
      useReleaseEffect(() => release, [store, botId, messageId]);
      useReleaseEffect(() => {
        if (view) dotsFitHistory(trigger.current);
        else if (jumpAfterClose.current) {
          const id = jumpAfterClose.current;
          jumpAfterClose.current = null;
          onJump(id);
        }
      }, [view]);

      // No request from render or effects, including Strict Mode replays.
      // A late response cannot reopen a closed panel, even across A → B → A.
      const show = async () => {
        if (session.current?.pending || store.disposed) return;
        reader.current?.close();
        const generation = store.generation;
        const selected = store.state.selectedBotId;
        const ticket = { close, hidden: () => { if (document.hidden) close(); } };
        reader.current = session.current = ticket;
        const current = () => {
          if (session.current !== ticket || store.disposed || generation !== store.generation ||
              store.state.activeView !== 'bot' || selected !== store.state.selectedBotId) return false;
          const row = store.state.chatMessagesByBot?.[botId]?.find(m => m.id === messageId);
          const info = dotsHistorySummary(row, botId);
          return info && row.createdAt === message.createdAt && row.text === message.text &&
            info.excerpts === excerpts && info.recent === recent && info.clipped === clipped && info.unavailable === unavailable &&
            (info.selection === true) === selectedOnly;
        };
        if (!current()) { close(); return; }
        ticket.unsubscribe = store.subscribe(() => { if (!current()) close(); });
        window.addEventListener('pagehide', ticket.close);
        document.addEventListener('visibilitychange', ticket.hidden);
        const now = Date.now();
        const until = Date.parse(message.createdAt) + 20 * 60_000;
        const expired = !(until > now);
        const lifetime = !excerpts || expired ? 120_000 : Math.min(120_000, until - now);
        ticket.expiry = setTimeout(close, lifetime);
        if (!excerpts || expired) {
          setView({ phase: !excerpts ? 'empty' : 'expired' });
          return;
        }
        setView({ phase: 'loading' });
        ticket.pending = true;
        const complete = result => {
          if (session.current !== ticket || !ticket.pending) return;
          ticket.pending = false;
          clearTimeout(ticket.timeout);
          if (!current() || Date.now() >= now + lifetime) { close(); return; }
          setView(result);
        };
        ticket.timeout = setTimeout(() => complete({ phase: 'error' }), 12_000);
        try {
          const data = await store.api('/api/proactive-bots/autonomy', {
            method: 'POST', body: { area: 'history', botId, messageId },
          });
          if (session.current === ticket && ticket.pending) complete(dotsHistoryResult(data, excerpts, selectedOnly));
        } catch { complete({ phase: 'error' }); }
      };

      const title = tr('What the bot saw', 'Что видел бот');
      const count = excerpts + ' ' + tr(excerpts === 1 ? 'excerpt' : 'excerpts',
        excerpts === 1 ? 'выдержка' : excerpts >= 2 && excerpts <= 4 ? 'выдержки' : 'выдержек');
      const status = {
        loading: tr('Checking excerpts…', 'Сверяю выдержки…'),
        empty: unavailable ? tr('Chat history could not be read for this reply.', 'При ответе не удалось прочитать переписку.')
          : tr('The search returned no excerpts.', 'Поиск не нашёл подходящих выдержек.'),
        expired: tr('These excerpts are no longer available. You can check them for up to 20 minutes after a reply.',
          'Срок сверки истёк. Выдержки доступны до 20 минут после ответа.'),
        error: tr('Could not load excerpts.', 'Не удалось загрузить выдержки.'),
      };
      const line = (text, label, owner) => text && h('p', { className: 'dots-history-line' + (owner ? ' is-owner' : '') },
        label && h('strong', null, label + ' · '), h('bdi', { dir: 'auto' }, text));
      const stamp = date => {
        // A date-only note is a calendar date, never midnight in the chat's zone.
        const timed = date.length > 10;
        const calendar = new Date(date).toLocaleDateString(tr('en', 'ru'), {
          day: 'numeric', month: 'short', year: 'numeric', timeZone: timed ? dotsCalendar(zone).zone : 'UTC',
        });
        return timed ? calendar + ' · ' + formatShortTime(date, zone) : calendar;
      };
      const entry = (item, index) => {
        const target = item.messageId && messagesById.get(item.messageId);
        const jump = target && target.id !== messageId && target.botId === botId &&
          ['user', 'assistant'].includes(target.role) && !target.optimistic && !target.hidden && !target.metadata?.factory;
        const kind = { chat: tr('Chat', 'Переписка'), note: tr('Note', 'Заметка'), fact: tr('Fact', 'Факт') }[item.kind];
        return h('li', { key: index },
          h('div', { className: 'dots-history-head' },
            h('span', null, kind),
            item.date ? h('time', { dateTime: item.date }, stamp(item.date)) : tr('Undated', 'Без даты'),
            jump ? h('button', { type: 'button', 'aria-label': tr('Jump to message for excerpt ', 'Перейти к сообщению из выдержки ') + (index + 1), onClick: () => {
              // Finish collapsing before changing the stream's scroll position.
              jumpAfterClose.current = target.id;
              close();
            } }, tr('Jump to message', 'Перейти'), h(SmallIcon, { kind: 'arrow-up', size: 12 })) : null),
          line(item.user, tr('You', 'Вы'), true), line(item.assistant, tr('Bot', 'Бот')), line(item.body));
      };
      return h('div', { className: 'dots-history-read', onKeyDown: e => {
        if (!view || e.key !== 'Escape' || e.isComposing) return;
        e.preventDefault(); e.stopPropagation(); close(); trigger.current?.focus();
      } },
        h('button', { ref: trigger, type: 'button', className: 'dots-history-toggle',
          'aria-expanded': !!view, 'aria-controls': view ? panelId : undefined, onClick: view ? close : show },
          h(SmallIcon, { kind: 'search', size: 14 }), title + ' · ' + count, h(SmallIcon, { kind: 'chevron', size: 13 })),
        view && h('div', { id: panelId, className: 'dots-history-panel', role: 'region', 'aria-label': title, tabIndex: 0,
          onCopy: e => e.preventDefault(), onDragStart: e => e.preventDefault() },
          h('div', { className: 'dots-history-counts' },
            h('span', null, (selectedOnly ? tr('Your selection · ', 'Вы выбрали · ')
              : tr('Search excerpts · ', 'Выдержки из поиска · ')) + excerpts),
            !selectedOnly && h('span', null, tr('Recent messages · ', 'Недавние реплики · ') + recent)),
          recent > 0 && h('p', null, excerpts ? tr('Recent messages may overlap with excerpts and are not listed separately.',
            'Недавние реплики могут совпадать с выдержками и отдельно не показаны.')
            : tr('Only the recent message count is shown here.', 'Здесь показано только число недавних реплик.')),
          clipped && h('p', null, tr('Some context was shortened.', 'Часть контекста сокращена.')),
          h('div', { role: 'status' },
            status[view.phase] && h('p', null, status[view.phase]),
            view.omitted > 0 && h('p', null, tr('Excerpts that could not be rechecked · ', 'Не удалось повторно сверить · ') + view.omitted)),
          view.phase === 'error' && h('button', { type: 'button', onClick: () => {
            trigger.current?.focus({ preventScroll: true }); void show();
          } }, tr('Retry', 'Повторить')),
          view.excerpts?.length ? h('ol', null, ...view.excerpts.map(entry)) : null));
    }

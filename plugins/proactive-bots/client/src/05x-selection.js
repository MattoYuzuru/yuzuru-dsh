    // A one-use preview belongs to this chat surface. Never put its rows,
    // filter, checked IDs or ticket in the store, a draft, or a chat prompt.
    const DOTS_SELECTION_CSS = `
.dots-excerpts {
  position: absolute; inset: 0; z-index: 22; visibility: visible;
  display: flex; padding: 12px; background: var(--dots-surface);
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.45;
  overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere;
}
.dots-excerpts .dots-card {
  width: 100%; max-width: 610px; margin: auto; height: min(760px, 100%);
  box-sizing: border-box; overflow: auto; overscroll-behavior: contain;
}
.dots-excerpts :focus-visible { outline: 2px solid var(--dots-accent); outline-offset: -2px; }
.dots-excerpts .dots-btn { height: auto; min-height: 34px; padding: 5px 10px; white-space: normal; }
.dots-excerpts .dots-input { box-sizing: border-box; min-width: 0; font: inherit; }
.dots-excerpts textarea { resize: vertical; min-height: 58px; max-height: 150px; }
.dots-excerpts-head, .dots-excerpts-tools, .dots-excerpts-actions {
  display: flex; justify-content: space-between; align-items: center; gap: 5px 10px;
}
.dots-excerpts-head > div { min-width: 0; }
.dots-excerpts-head strong { font-size: 15px; }
.dots-excerpts-head .dots-icon-btn { flex: none; width: 36px; height: 36px; }
.dots-excerpts-head .dots-hint { white-space: normal; }
.dots-excerpts-head .dots-hint bdi { display: inline-block; vertical-align: bottom; overflow: hidden;
  white-space: nowrap; max-width: min(100%, 28ch); text-overflow: ellipsis; }
.dots-excerpts-tools, .dots-excerpts-actions { flex-wrap: wrap; }
.dots-excerpts-tools > .dots-input { flex: 1 1 118px; }
.dots-excerpts-tools button { margin-inline-start: auto; }
.dots-excerpts small, .dots-excerpts label, .dots-excerpts p { margin: 0; }
.dots-excerpts small, .dots-excerpts p {
  font-size: 12px; line-height: 1.4; color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.dots-excerpts-list {
  list-style: none; margin: 0; padding: 0; min-height: 110px; flex: 1 1 0;
  overflow: auto; overscroll-behavior: contain; scroll-padding: 5px;
  border-block: 1px solid var(--dsw-alias-border-l1);
}
.dots-excerpts-list li + li { border-top: 1px solid var(--dsw-alias-border-l1); }
.dots-excerpts-list label { display: flex; align-items: flex-start; gap: 9px; padding: 10px; font-size: 14px; cursor: pointer; }
.dots-excerpts-list input { flex: none; margin: 1px 0 0; width: 17px; height: 17px; accent-color: var(--dots-accent); }
.dots-excerpts-list bdi { display: block; white-space: pre-wrap; unicode-bidi: plaintext; margin-top: 3px; }
.dots-excerpts-list label > span { min-width: 0; }
.dots-excerpts-list mark { background: #ffe28c; color: #242011; border-radius: 2px; }
.dots-excerpts-list .dots-kept { font-weight: 600; }
.dots-excerpts-actions > small { flex: 1 1 170px; }
.dots-excerpts-actions small > span { display: inline-block; }
.dots-excerpts-list label:has(:disabled) { cursor: default; }
.dots-excerpts-list li:has(:checked) { box-shadow: inset 3px 0 var(--dots-accent); background: color-mix(in srgb, var(--dots-accent) 9%, transparent); }
.dots-excerpts-list li:focus-within { outline: 2px solid var(--dots-accent); outline-offset: -2px; }
.dots-excerpts-list .dots-btn { margin: -5px 12px 5px 25px; color: var(--dots-accent-text); }
.dots-excerpts-empty { margin: auto; text-align: center; max-width: 36ch; }
.dots-excerpts-empty button { margin-top: 10px; }
.dots-excerpts [role=alert], .dots-excerpts [aria-invalid=true] { color: var(--dsw-alias-state-error-primary); }
.dots-excerpts .dots-card > :not(.dots-excerpts-list) { flex-shrink: 0; }
@media (pointer: coarse) {
  .dots-excerpts .dots-input { font-size: 16px; }
  .dots-excerpts .dots-btn { min-height: 40px; }
}
@container dots-main (max-width: 440px) {
  .dots-excerpts { padding: 0; }
  .dots-excerpts .dots-card { padding: 10px; gap: 7px; border: 0; }
  .dots-excerpts-actions .dots-btn-primary { flex: 1 1 auto; }
}
`;

    function dotsSelectionCommand(text) {
      return /^\s*\/(?:excerpts|выдержки)(?:\s+|$)([\s\S]*)$/iu.exec(text)?.[1] ?? null;
    }

    function dotsSelectionPage(data, now, earlier = null) {
      const key = value => typeof value === 'string' && value.length <= 512 && value.trim() !== '';
      const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|\+00:00)$/u.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value.slice(0, 10);
      const expanded = Boolean(earlier);
      const more = data?.more ?? 0;
      if (data?.ok !== true || !Array.isArray(data.items) || data.items.length > (expanded ? 200 : 20) ||
          Boolean(data.expanded) !== expanded || !Number.isInteger(more) || more < 0 || more > 180 ||
          (more && data.items.length !== 20) || (expanded && (!earlier.more || more || data.items.length <= 20 ||
          data.ticket === earlier.ticket || data.limitBytes !== earlier.limitBytes))) throw new Error();
      if (!data.items.length) return data.reason === 'personal_memory_off'
        ? { phase: 'restricted', canRequest: data.canRequest === true } : { phase: 'empty' };
      const { ticket, limitBytes, expiresAt } = data;
      if (!key(ticket) || !timestamp(expiresAt) || !Number.isInteger(limitBytes) || limitBytes < 1 || limitBytes > 9000) throw new Error();
      const until = Math.min(earlier?.until ?? now + 600_000, Date.parse(expiresAt));
      if (until <= now) return { phase: 'expired' };
      const ids = new Set();
      const items = data.items.map(({ id, date, bytes, shortened, text }) => {
        if (!key(id) || ids.has(id) || !timestamp(date) || typeof shortened !== 'boolean' ||
            !Number.isInteger(bytes) || bytes < 1 || bytes > limitBytes ||
            typeof text !== 'string' || !text.trim() || text.length > limitBytes) throw new Error();
        ids.add(id);
        return { id, date, bytes, shortened, text };
      });
      // Only a verified extension of the same preview can inherit a checked
      // row. No question, filter, text or individual selection goes upstream.
      if (expanded && earlier.items.some((row, i) => row.id !== items[i].id || row.text !== items[i].text ||
          row.bytes !== items[i].bytes || row.date !== items[i].date || row.shortened !== items[i].shortened)) throw new Error();
      return { phase: 'ready', ticket, until, limitBytes, items, more, expanded,
        picked: new Set(earlier?.picked), filter: earlier?.filter ?? '' };
    }

    function dotsFoldExcerpt(s) { return s.toLowerCase().replace(/ё/gu, 'е'); }

    function dotsSelectionPlan({ items, picked, filter, limitBytes }) {
      // Filtering cannot conceal a checked message. Filling the remaining
      // space never drops earlier choices or selects a hidden result.
      const words = [...new Set(dotsFoldExcerpt(filter).split(/\s+/u).filter(Boolean))];
      const matchesFilter = !words.length ? items : items.filter(row => {
        const folded = dotsFoldExcerpt(row.text);
        return words.every(word => folded.includes(word));
      });
      const matching = new Set(matchesFilter.map(row => row.id));
      const visible = items.filter(row => picked.has(row.id) || matching.has(row.id));
      const selected = items.filter(row => picked.has(row.id));
      const bytes = selected.reduce((total, row) => total + row.bytes, 0);
      let free = limitBytes - bytes;
      const add = [];
      for (const row of visible) {
        if (picked.size + add.length >= 20) break;
        if (picked.has(row.id) || row.bytes > free) continue;
        add.push(row.id);
        free -= row.bytes;
      }
      return { visible, selected, bytes, add, matching, words, found: matching.size, retained: visible.length - matching.size };
    }

    // The positions are local display data. Never rewrite a saved excerpt
    // or use the preview to form a model request. The server sees only IDs.
    function dotsExcerptPreview(text, words, expanded) {
      if (!words?.length) {
        const short = sliceUtf16Safe(text.split('\n', 4).join('\n'), 180);
        return { parts: [expanded || short === text ? text : short + '…'], clipped: short !== text };
      }
      const folded = dotsFoldExcerpt(text);
      // Some characters, e.g. capital dotted I, occupy more units after
      // lowercasing. Map a hit back onto complete original code points.
      let offsets;
      if (text.length !== folded.length) {
        offsets = [];
        let at = 0;
        for (const cp of text) {
          const end = at + cp.length;
          for (let j = 0; j < cp.toLowerCase().length; j++) offsets.push([at, end]);
          at = end;
        }
      }
      const hits = [];
      for (const word of words) {
        const at = folded.indexOf(word);
        if (at < 0 || !word) continue;
        hits.push([offsets?.[at]?.[0] ?? at, offsets?.[at + word.length - 1]?.[1] ?? at + word.length]);
      }
      if (!hits.length) return dotsExcerptPreview(text, [], expanded);
      hits.sort((a, b) => a[0] - b[0]);
      const first = hits[0][0], last = Math.max(...hits.map(x => x[1]));
      // Show a continuous context even for two widely spaced words. Do not
      // join older and newer parts of the message into a misleading phrase.
      let start = Math.max(0, Math.min(first - 56, text.length - 180));
      let end = Math.min(text.length, Math.max(start + 180, last + 32));
      if (start && /[\uDC00-\uDFFF]/u.test(text[start])) start--;
      if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end])) end++;
      const clipped = Boolean(start || end < text.length);
      if (expanded) { start = 0; end = text.length; }
      const parts = start ? ['…'] : [];
      let at = start;
      for (const [left, right] of hits) {
        if (right <= at) continue;
        if (at < left) parts.push(text.slice(at, left));
        parts.push({ match: text.slice(Math.max(left, at), right) });
        at = right;
      }
      if (at < end) parts.push(text.slice(at, end));
      if (end < text.length) parts.push('…');
      return { parts, clipped };
    }

    function DotsExcerptRow({ row, checked, blocked, words, outside, onChange, t, zone }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [full, setFull] = useState(false);
      const { parts, clipped } = dotsExcerptPreview(row.text, outside ? null : words, full);
      const stamp = formatDateTime(row.date, t, zone);
      return h('li', null,
        h('label', null,
          h('input', { type: 'checkbox', checked, onChange, disabled: blocked }),
          h('span', null,
            h('small', null, h('time', { dateTime: row.date }, stamp),
              outside && h('span', { className: 'dots-kept' }, tr(' · Outside search', ' · Вне поиска')),
              row.shortened && tr(' · shortened excerpt', ' · сокращённая выдержка'),
              blocked && tr(' · exceeds selection limit', ' · не помещается в лимит')),
            h('bdi', { dir: 'auto' }, ...parts.map((p, i) => typeof p === 'string' ? p : h('mark', { key: i }, p.match))))),
        clipped && h('button', { type: 'button', className: 'dots-btn dots-btn-ghost',
          'aria-expanded': full, onClick: () => setFull(v => !v) },
          full ? tr('Show less', 'Свернуть') : tr('Read full excerpt', 'Показать всю выдержку')));
    }

    function DotsSelection({ store, botId, name, generation, t, zone, initial, busy, onClose, grant }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [question, setQuestion] = useState(initial);
      const [page, setPage] = useState({ phase: 'loading' });
      const pane = useRef(null);
      const list = useRef(null);
      const pending = useRef(null);
      const filterField = useRef(null);
      const active = useRef(false);
      const timer = useRef(null);
      const current = () => {
        const s = store.state;
        return active.current && !store.disposed && store.generation === generation &&
          s.activeView === 'bot' && s.selectedBotId === botId && s.bots.some(b => b.id === botId && b.status === 'active') &&
          !s.globalPaused && !s.settings?.globalPaused && s.settings?.dotsEnabled !== false && !s.pausedBots?.includes(botId);
      };
      const clear = () => {
        clearTimeout(timer.current);
        const request = pending.current;
        pending.current = null;
        request?.abort();
      };
      const close = (sent = false, focus = true) => {
        active.current = false;
        clear();
        onClose(sent, focus);
      };
      const expire = () => {
        clear();
        setPage({ phase: 'expired' });
      };
      // Expansion rotates the ticket. Only Ask can start a model call.
      // A lost acknowledgement drops the ticket too. Never retry automatically.
      const post = async fields => {
        if (!current() || pending.current || document.hidden) return;
        const ask = fields.action === 'ask';
        const expand = fields.action === 'expand';
        clear();
        const request = new AbortController();
        pending.current = request;
        setPage({ phase: ask ? 'sending' : 'loading' });
        const failed = () => {
          if (pending.current !== request) return;
          clear();
          if (current()) setPage({ phase: ask ? 'unknown' : 'error' });
        };
        timer.current = setTimeout(failed, ask ? 30_000 : 12_000);
        try {
          const data = await store.api('/api/proactive-bots/autonomy', {
            method: 'POST', signal: request.signal, body: { area: 'selection', botId, ...fields },
          });
          if (pending.current !== request || !current()) return;
          if (ask) {
            if (data?.ok !== true || data.accepted !== true || typeof data.runId !== 'string' || !data.runId.trim()) throw new Error();
            close(true);
            return;
          }
          const next = dotsSelectionPage(data, Date.now(), expand ? page : null);
          clear();
          if (next.phase === 'ready') timer.current = setTimeout(expire, Math.max(0, next.until - Date.now()));
          setPage(next);
        } catch { failed(); }
      };
      const refresh = () => post({ action: 'list' });
      const usePreviewEffect = React.useLayoutEffect ?? useEffect;
      // The parent panel needs a return destination only while this picker
      // exists. Changing the grant refreshes the ticket, not the draft.
      usePreviewEffect(() => () => {
        if (store.state.selectionReviewBotId === botId && store.generation === generation) {
          store.setState({ selectionReviewBotId:null });
        }
      }, [store, botId, generation]);
      usePreviewEffect(() => {
        active.current = true;
        if (!current()) { close(false, false); return; }
        if (!store.state.rightPanelOpen || store.state.selectionReviewBotId !== botId) pane.current?.focus();
        const stop = store.subscribe(() => { if (active.current && !current()) close(false, false); });
        const leave = () => close(false, false);
        const hide = () => { if (document.hidden) leave(); };
        document.addEventListener('visibilitychange', hide);
        window.addEventListener('pagehide', leave);
        // Strict Mode can mount and immediately remove a first instance.
        let mounted = true;
        queueMicrotask(() => { if (mounted) void refresh(); });
        return () => {
          mounted = active.current = false;
          clear();
          stop();
          document.removeEventListener('visibilitychange', hide);
          window.removeEventListener('pagehide', leave);
        };
      }, [store, botId, generation, grant]);

      usePreviewEffect(() => {
        if (page.expanded && current()) filterField.current?.focus({ preventScroll: true });
      }, [page.expanded]);

      const ready = page.phase === 'ready';
      const sending = page.phase === 'sending';
      const plan = ready && dotsSelectionPlan(page);
      const count = ready ? plan.selected.length : 0;
      const valid = question.length <= 1800 && !!question.trim();
      const ask = () => {
        if (!current() || !ready || !count || busy || store.state.runningBotIds?.[botId] ||
            !valid || count > 20 || plan.bytes > page.limitBytes || pending.current) return;
        if (Date.now() >= page.until) return expire();
        void post({ action: 'ask', ticket: page.ticket, ids: plan.selected.map(row => row.id), question: question.trim() });
      };
      const filter = ready && !!page.filter.trim();
      const fill = ready && plan.add.length < plan.visible.length - count;
      const change = patch => setPage(prev => prev === page ? { ...page, ...patch } : prev);
      const status = {
        loading: tr('Loading saved messages…', 'Загружаю сохранённые сообщения…'),
        sending: tr('Sending…', 'Отправляю…'),
        error: tr('Could not load messages. Try refreshing.', 'Не удалось загрузить сообщения. Обновите список.'),
        unknown: tr('Could not confirm sending. Check the chat before selecting again.',
          'Не удалось подтвердить отправку. Проверьте чат, прежде чем выбрать сообщения заново.'),
        expired: tr('Preview expired. Refresh and select again.', 'Срок просмотра истёк. Обновите список и выберите сообщения заново.'),
        restricted: tr('This bot cannot read personal memory. Selecting messages requires access.',
          'Боту закрыт доступ к личной памяти. Для выбора сообщений нужно разрешить чтение.'),
        empty: tr('No eligible saved messages yet. Send a text in this chat without a quote or attachment. Expired and private turns are excluded.',
          'Пока нет подходящих сообщений. Напишите в этот чат без цитаты и вложений. Скрытые сообщения и записи с истёкшим сроком хранения в список не попадают.'),
      };
      const title = tr('Ask about messages', 'Спросить по сообщениям');
      const closeLabel = tr('Close', 'Закрыть');
      const search = tr('Filter messages', 'Фильтр по тексту');
      const label = tr('Your question', 'Ваш вопрос');
      const noDrop = e => { e.preventDefault(); e.stopPropagation(); };
      return h('section', { className: 'dots-excerpts', role: 'dialog', 'aria-label': title + ' · ' + name,
        ref: pane, tabIndex: -1, onDragEnter: noDrop, onDragOver: noDrop, onDrop: noDrop,
        onKeyDown: e => {
          if (e.key !== 'Escape' || e.nativeEvent?.isComposing) return;
          e.preventDefault(); e.stopPropagation(); close();
        } },
        h('style', null, DOTS_SELECTION_CSS),
        h('div', { className: 'dots-card' },
          h('div', { className: 'dots-excerpts-head' },
            h('div', null, h('strong', null, title),
              h('div', { className: 'dots-hint' }, h('bdi', { dir: 'auto' }, name),
                tr(' · Select up to 20 saved messages', ' · Выберите до 20 своих сохранённых реплик'))),
            h('button', { type: 'button', className: 'dots-icon-btn', 'aria-label': closeLabel,
              title: closeLabel, onClick: () => close() }, h(SmallIcon, { kind: 'close', size: 16 }))),
          ready ? h(Fragment, null,
            h('div', { className: 'dots-excerpts-tools' },
              h('input', { type: 'search', ref: filterField, className: 'dots-input', value: page.filter, 'aria-label': search,
                maxLength: 100, autoComplete: 'off', spellCheck: false, placeholder: search,
                onChange: e => { change({ filter: e.target.value }); if (list.current) list.current.scrollTop = 0; },
                onKeyDown: e => {
                  if (e.key !== 'ArrowDown' || e.nativeEvent?.isComposing) return;
                  e.preventDefault(); list.current?.querySelector('input:enabled')?.focus();
                } }),
              h('button', { type: 'button', className: 'dots-btn', disabled: !plan.add.length,
                onClick: () => change({ picked: new Set([...page.picked, ...plan.add]) }) },
                fill && plan.add.length ? tr('Add ', 'Добавить ') + plan.add.length + tr(' that fit', ' по лимиту')
                  : filter ? tr('Select matches', 'Выбрать найденные') : tr('Select all', 'Выбрать все'))),
            page.more > 0 && h('button', { type: 'button', className: 'dots-btn dots-btn-ghost dots-excerpts-older',
              onClick: () => { if (Date.now() >= page.until) return expire(); void post({ action: 'expand', ticket: page.ticket }); } },
              tr('Include older messages', 'Показать более ранние') + ' · +' + page.more),
            filter && h('small', { role: 'status' },
              plan.found ? tr('Matches · ', 'Найдено · ') + plan.found : tr('No matches', 'Совпадений нет'),
              plan.retained ? tr(' · Selected outside the filter · ', ' · Выбрано вне фильтра · ') + plan.retained : null),
            h('ol', { className: 'dots-excerpts-list', ref: list, 'aria-label': tr('Your messages', 'Ваши сообщения'),
              onKeyDown: e => dotsMoveBetweenButtons(e, 'input[type=checkbox]') },
              ...plan.visible.map(row => {
                const checked = page.picked.has(row.id);
                return h(DotsExcerptRow, { key: row.id, row, t, zone, checked, words: plan.words,
                  outside: filter && !plan.matching.has(row.id),
                  blocked: !checked && (count >= 20 || row.bytes + plan.bytes > page.limitBytes),
                  onChange: () => {
                    const picked = new Set(page.picked);
                    if (checked) picked.delete(row.id); else picked.add(row.id);
                    change({ picked });
                  },
                });
              })),
            h('div', { className: 'dots-excerpts-actions' },
              h('small', { role: 'status' },
                h('span', null, tr('Selected ', 'Выбрано ') + count + tr(' of 20', ' из 20')), ' · ',
                h('span', null, tr('Loaded ', 'Загружено ') + page.items.length),
                count === 20 || plan.bytes === page.limitBytes ? tr(' · Limit reached', ' · Лимит исчерпан')
                : fill ? tr(' · Some messages won’t fit', ' · Не все сообщения поместятся') : null),
              h('button', { type: 'button', className: 'dots-btn dots-btn-ghost', disabled: !count, style: count ? undefined : { visibility: 'hidden' },
                onClick: () => change({ picked: new Set() }) }, tr('Clear all', 'Снять все'))))
            : h('div', { className: 'dots-excerpts-empty' },
                h('div', { role: ['error', 'unknown', 'expired'].includes(page.phase) ? 'alert' : 'status' }, status[page.phase]),
                page.canRequest && h('div', null, h('button', { type: 'button', className: 'dots-btn dots-btn-primary',
                  'data-dots-open': 'panel', onClick: () => {
                    if (!current()) return;
                    store.openBotProfile(botId, 'memory', { fromSelection:true });
                    queueMicrotask(() => pane.current?.closest('.dots-root')?.querySelector('[data-dots-memory-access]')?.focus());
                  } },
                  tr('Review access in profile', 'Настроить доступ в профиле'))),
                !sending && page.phase !== 'loading' && h('button', { type: 'button', className: 'dots-btn',
                  onClick: refresh }, tr('Refresh', 'Обновить'))),
          h('textarea', { className: 'dots-input', value: question, rows: 2, readOnly: sending,
            'aria-label': label, placeholder: label, autoComplete: 'off', spellCheck: false,
            'aria-invalid': question.length > 1800, onChange: e => setQuestion(e.target.value) }),
          h('p', null, tr('The model may run in the cloud. It sees only your question and checked excerpts, with no other messages or tools. The question and answer stay in this chat.',
            'Модель может быть облачной. Она увидит только вопрос и отмеченные выдержки, без других сообщений и инструментов. Вопрос и ответ останутся в этом чате.')),
          h('div', { className: 'dots-excerpts-actions' },
            h('small', { role: question.length > 1800 ? 'alert' : undefined }, question.length >= 1500 ? question.length + '/1800' : null),
            busy && !sending && h('small', { role: 'status' }, tr('Wait for the current reply', 'Дождитесь ответа бота')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-primary', disabled: !count || !valid || busy,
              onClick: ask }, h(SmallIcon, { kind: 'send', size: 14 }), tr('Ask', 'Спросить')))));
    }

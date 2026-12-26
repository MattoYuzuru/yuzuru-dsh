    // The host passes only normalized surfaces from completed assistant messages.
    // No model-supplied component names, DOM attributes, URLs or action handlers.
    function dotsSurfaceText(value, limit, multiline = false) {
      return typeof value === 'string' && value.length <= limit && Boolean(value.trim())
        && (value.isWellFormed?.() ?? true) && (multiline || !value.includes('\n'))
        && !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);
    }

    function dotsSurfaceValues(block) {
      return block.kind === 'seats'
        ? block.rows.flatMap(row => row.seats.filter(seat => seat && !seat.taken))
        : block.options;
    }

    function dotsSurfaceAnswerValid(block, answer, allowEmpty = false) {
      if (block.kind === 'question') {
        return (allowEmpty && answer === '') || dotsSurfaceText(answer, 280, block.multiline);
      }
      const limit = block.kind === 'seats' ? block.max : block.multiple ? 8 : 1;
      return Array.isArray(answer) && (allowEmpty || answer.length > 0) && answer.length <= limit
        && new Set(answer).size === answer.length
        && answer.every(value => dotsSurfaceValues(block).some(item => item.value === value));
    }

    function dotsSurfaceShapeValid(surface) {
      const text = dotsSurfaceText;
      const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value)
        && !['__proto__', 'prototype', 'constructor'].includes(value);
      const list = (items, max) => Array.isArray(items) && items.length > 0 && items.length <= max;
      if (!id(surface?.surfaceId) || !['1.0', 'v0.9.1', 'v0.9'].includes(surface.version)
        || !list(surface.blocks, 20)) return false;
      const fields = new Set();
      let map = false;
      for (const block of surface.blocks) {
        if (block?.kind === 'divider') continue;
        if (block?.kind === 'text' && text(block.text, 512, true)
          && ['h1', 'h2', 'h3', 'body', 'caption'].includes(block.variant)) continue;
        if (!id(block?.id) || fields.has(block.id) || !text(block.label, 96)) return false;
        fields.add(block.id);
        const values = new Set();
        const unique = value => id(value) && !values.has(value) && values.add(value);
        if (block.kind === 'choice') {
          if (typeof block.multiple !== 'boolean' || !list(block.options, 24)
            || !block.options.every(option => text(option?.label, 96) && unique(option.value))
            || new Set(block.options.map(option => option.label)).size !== block.options.length) return false;
        } else if (block.kind === 'question') {
          if (typeof block.multiline !== 'boolean') return false;
        } else if (block.kind === 'seats') {
          if (map || !['top', 'bottom', 'left', 'right'].includes(block.screen)
            || !Number.isInteger(block.max) || block.max < 1 || block.max > 8
            || (block.currency != null && !['RUB', 'USD', 'EUR', 'GBP'].includes(block.currency))
            || !list(block.rows, 16)) return false;
          map = true;
          const names = new Set();
          for (const row of block.rows) {
            if (!text(row?.label, 8) || names.has(row.label) || !list(row.seats, 24)) return false;
            names.add(row.label);
            const labels = new Set();
            for (const seat of row.seats) {
              if (seat === null) continue;
              if (!text(seat?.label, 8) || !unique(seat.value) || typeof seat.taken !== 'boolean'
                || labels.has(seat.label) || (seat.type != null && !['standard', 'comfort', 'vip', 'accessible'].includes(seat.type))
                || (block.currency ? !Number.isSafeInteger(seat.price) || seat.price < 0 || seat.price > 1e7
                  : seat.price != null)) return false;
              labels.add(seat.label);
            }
          }
          if (!dotsSurfaceValues(block).length || values.size > 180) return false;
        } else return false;
        if (!dotsSurfaceAnswerValid(block, block.initial, true)) return false;
        if (surface.submitted != null && (!Object.hasOwn(surface.submitted, block.id)
          || !dotsSurfaceAnswerValid(block, surface.submitted[block.id]))) return false;
      }
      return fields.size > 0 && fields.size <= 6;
    }

    function dotsSurfaceType(type, t) {
      return {
        standard: dotsText(t, 'Standard', 'Стандарт'), comfort: dotsText(t, 'Comfort', 'Комфорт'),
        vip: 'VIP', accessible: dotsText(t, 'Accessible', 'Доступное место'),
      }[type];
    }

    function DotsSeatMark({ type }) {
      const shape = {
        standard: 'M3 3h10v10H3z', comfort: 'M8 1.5 14.5 8 8 14.5 1.5 8z',
        vip: 'M8 1l2.1 4.5L15 6l-3.6 3.5.9 5L8 12l-4.3 2.5.9-5L1 6l4.9-.5Z',
        accessible: 'M6 4v5h5l2 4h1M6 6h4M4 7a4 4 0 1 0 5 4M6 1.4a1 1 0 1 0 .1 0Z',
      }[type];
      return h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', 'aria-hidden': true, 'data-type': type },
        h('path', { d: shape, fill: type === 'accessible' ? 'none' : 'currentColor', stroke: 'currentColor',
          strokeWidth: type === 'accessible' ? 1.9 : 1, strokeLinejoin: 'round', strokeLinecap: 'round' }));
    }

    function dotsSurfaceSeatName(row, seat, t) {
      return dotsText(t, 'Row ', 'Ряд ') + row.label + dotsText(t, ' · Seat ', ' · Место ') + seat.label
        + (seat.type ? ' · ' + dotsSurfaceType(seat.type, t) : '');
    }

    function dotsSurfaceMoney(amount, currency, t) {
      return amount.toLocaleString(detectLocaleLang(t), {
        ...(currency ? { style: 'currency', currency } : {}),
        minimumFractionDigits: 0, maximumFractionDigits: 2,
      });
    }

    // Only show a total if every selected seat has a quote.
    function DotsSurfaceSelection({ block, answer, t }) {
      if (block.kind === 'question') return h('span', { className: 'dots-surface-answer' }, answer.trim());
      if (block.kind === 'choice') return h('div', { className: 'dots-surface-pills' },
        ...block.options.filter(option => answer.includes(option.value))
          .map(option => h('span', { key: option.value }, option.label)));
      const selected = block.rows.flatMap(row => row.seats.filter(seat => seat && answer.includes(seat.value))
        .map(seat => ({ row, seat })));
      const priced = selected.length && selected.every(({ seat }) => seat.price != null);
      return h('div', { className: 'dots-surface-selected' },
        h('div', { className: 'dots-surface-pills' },
          ...selected.map(({ row, seat }) => h('span', { key: seat.value }, dotsSurfaceSeatName(row, seat, t),
            selected.length > 1 && seat.price != null ? ' · ' + dotsSurfaceMoney(seat.price, block.currency, t) : null))),
        priced ? h('strong', null, dotsText(t, 'Total ', 'Итого '),
          dotsSurfaceMoney(selected.reduce((sum, { seat }) => sum + seat.price, 0), block.currency, t)) : null);
    }

    // The map occupies a single tab stop. Arrow keys cross aisles, skip taken
    // seats and find the nearest column in a shorter row.
    function dotsSurfaceNavigate(rows, row, col, key) {
      const open = i => rows[i].seats.flatMap((seat, j) => seat && !seat.taken ? [j] : []);
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        const step = key === 'ArrowDown' ? 1 : -1;
        for (let i = row + step; i >= 0 && i < rows.length; i += step) {
          const columns = open(i);
          if (columns.length) return [i, columns.sort((a, b) => Math.abs(a - col) - Math.abs(b - col))[0]];
        }
      } else {
        const columns = open(row);
        const index = columns.indexOf(col);
        const next = { Home: 0, End: columns.length - 1, ArrowLeft: index - 1, ArrowRight: index + 1 };
        if (Object.hasOwn(next, key) && columns[next[key]] != null) return [row, columns[next[key]]];
      }
      return [row, col];
    }

    function DotsSurfaceSeats({ block, answer, change, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const first = dotsSurfaceValues(block)[0];
      const groups = new Map();
      for (const row of block.rows) {
        for (const seat of row.seats) {
          if (!seat?.type) continue;
          if (!groups.has(seat.type)) groups.set(seat.type, []);
          if (!seat.taken && seat.price != null) groups.get(seat.type).push(seat.price);
        }
      }
      const [cursor, setCursor] = useState(answer[0] || first?.value);
      const buttons = useRef(new Map());
      const atLimit = answer.length >= block.max;
      const move = (event, i, j) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const [r, c] = dotsSurfaceNavigate(block.rows, i, j, event.key);
        buttons.current.get(block.rows[r].seats[c].value)?.focus();
      };
      const screen = { top: tr('Screen above', 'Экран сверху'), bottom: tr('Screen below', 'Экран снизу'),
        left: tr('Screen on the left', 'Экран слева'), right: tr('Screen on the right', 'Экран справа') };
      return h('div', { className: 'dots-surface-seats' },
        h('div', { className: 'dots-surface-theatre', 'data-screen': block.screen },
          h('div', { className: 'dots-surface-screen', 'aria-hidden': true }, tr('Screen', 'Экран')),
          h('div', { className: 'dots-surface-viewport', role: 'group', 'aria-label': screen[block.screen] },
            h('div', { className: 'dots-surface-plan', dir: 'ltr',
              style: { '--seat-cols': Math.max(...block.rows.map(row => row.seats.length)) } },
              ...block.rows.map((row, i) => h('div', { key: i, className: 'dots-surface-row' },
                h('span', { className: 'dots-surface-axis', 'aria-hidden': true }, row.label),
                ...row.seats.map((seat, j) => {
                  if (!seat) return h('span', { key: j, 'aria-hidden': true });
                  const selected = answer.includes(seat.value);
                  const locked = !selected && atLimit && block.max > 1;
                  const name = dotsSurfaceSeatName(row, seat, t)
                    + (seat.taken ? ' · ' + tr('Taken', 'Занято')
                      : seat.price == null ? '' : ' · ' + dotsSurfaceMoney(seat.price, block.currency, t));
                  return h('button', {
                    type: 'button', key: j, className: 'dots-surface-seat', 'data-type': seat.type,
                    ref: el => { if (el) buttons.current.set(seat.value, el); else buttons.current.delete(seat.value); },
                    tabIndex: cursor === seat.value ? 0 : -1, disabled: seat.taken,
                    title: name, 'aria-label': name, 'aria-pressed': selected, 'aria-disabled': seat.taken || locked,
                    onKeyDown: e => move(e, i, j), onFocus: () => setCursor(seat.value),
                    onClick: () => {
                      if (seat.taken || locked) return;
                      change(selected ? answer.filter(v => v !== seat.value)
                        : block.max === 1 ? [seat.value] : [...answer, seat.value]);
                    },
                  }, seat.type ? h(DotsSeatMark, { type: seat.type }) : null,
                  seat.taken ? h(SmallIcon, { kind: 'close', size: 12 }) : seat.label,
                  selected ? h('span', { className: 'dots-surface-tick' }, h(SmallIcon, { kind: 'check', size: 10 })) : null);
                })))))),
        h('div', { className: 'dots-surface-legend' },
          h('span', null, tr('Available', 'Свободно')),
          h('span', null, tr('Selected', 'Выбрано')),
          h('span', null, h(SmallIcon, { kind: 'close', size: 12 }), tr('Taken', 'Занято'))),
        groups.size > 0 ? h('div', { className: 'dots-surface-types' },
          ...Array.from(groups, ([type, prices]) => {
            const price = prices.length ? Array.from(new Set([Math.min(...prices), Math.max(...prices)]))
              .map(n => dotsSurfaceMoney(n, block.currency, t)).join('–') : '';
            return h('span', { key: type }, h(DotsSeatMark, { type }), dotsSurfaceType(type, t),
              price ? ' · ' + price : null);
          })) : null,
        h('div', { role: 'status' },
          answer.length ? h(DotsSurfaceSelection, { block, answer, t }) : null,
          !first ? tr('No seats available', 'Свободных мест нет')
            : atLimit && block.max > 1 ? tr('Deselect a seat to choose another.', 'Чтобы выбрать другое место, снимите одно из выделений.') : null));
    }

    function DotsSurfaceField({ block, answer, change, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const isChoice = block.kind === 'choice';
      const isQuestion = block.kind === 'question';
      const max = isQuestion ? 280 : isChoice ? (block.multiple ? Math.min(block.options.length, 8) : 1) : block.max;
      const hint = isQuestion ? tr('Your answer', 'Ваш ответ') : max === 1 ? tr('Pick one', 'Один вариант')
        : tr('Up to ', 'До ') + max;
      return h('div', { className: 'dots-surface-field', role: 'group', 'aria-label': block.label },
        h('div', { className: 'dots-surface-label' },
          h('strong', null, block.label),
          h('span', null, !isQuestion && !answer.length ? hint : answer.length + ' / ' + max)),
        isQuestion ? h(block.multiline ? 'textarea' : 'input', {
          className: 'dots-surface-input', 'aria-label': block.label, value: answer, placeholder: hint,
          rows: block.multiline ? 3 : undefined, autoComplete: 'off', spellCheck: false, maxLength: max,
          onChange: event => change(event.target.value.slice(0, max)),
        }) : isChoice ? h('div', { className: 'dots-surface-options' },
          ...block.options.map(option => {
            const selected = answer.includes(option.value);
            const locked = !selected && block.multiple && answer.length >= max;
            return h('button', {
              type: 'button', key: option.value, className: 'dots-surface-option',
              disabled: locked, 'aria-pressed': selected,
              onClick: () => {
                if (locked) return;
                change(selected ? answer.filter(v => v !== option.value) : block.multiple ? [...answer, option.value] : [option.value]);
              },
            }, h('span', { className: block.multiple ? 'is-multi' : undefined, 'aria-hidden': true },
              selected ? h(SmallIcon, { kind: 'check', size: 13 }) : null), option.label);
          })) : h(DotsSurfaceSeats, { block, answer, change, t }),
        isQuestion && answer.trim() && !dotsSurfaceAnswerValid(block, answer)
          ? h('small', { role: 'alert' }, tr('Remove unsupported characters.', 'Удалите неподдерживаемые символы.')) : null);
    }

    function DotsSurfaceForm({ surface, store, t, botId, messageId }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const fields = surface.blocks.filter(block => ['choice', 'question', 'seats'].includes(block.kind));
      const [draft, setDraft] = useState(() => Object.fromEntries(fields.map(block => [block.id, block.initial])));
      const [phase, setPhase] = useState('edit');
      const [failureStatus, setFailureStatus] = useState(null);
      const sending = useRef(false);
      const heading = useRef(null);
      const focusAfterTransition = useRef(false);
      const sent = Boolean(surface.submitted) || phase === 'sent';
      const editing = phase === 'edit' && !sent;
      const busy = phase === 'sending' && !sent;
      const failed = phase === 'failed' && !sent;
      const hasSeats = fields.some(block => block.kind === 'seats');
      const answers = surface.submitted ?? draft;
      const ready = fields.every(block => dotsSurfaceAnswerValid(block, answers[block.id]));
      const transition = next => {
        focusAfterTransition.current = true;
        setPhase(next);
      };
      useEffect(() => {
        if (focusAfterTransition.current) heading.current?.focus();
        focusAfterTransition.current = false;
      }, [phase]);
      const submit = async () => {
        if (sent || sending.current || !ready || !['review', 'failed'].includes(phase)) return;
        sending.current = true;
        setPhase('sending');
        try {
          const clean = Object.fromEntries(fields.map(({ id, kind }) => [id, kind === 'question' ? draft[id].trim() : draft[id]]));
          await store.submitSurface({ botId, messageId, surfaceId: surface.surfaceId, answers: clean });
          transition('sent');
        } catch (error) {
          sending.current = false;
          setFailureStatus(error?.status ?? null);
          transition('failed');
          if (error?.status === 409) void store.loadBotDetail?.(botId);
        }
      };
      const title = sent ? tr('Sent to chat', 'Ответ отправлен в чат') : editing
        ? (hasSeats ? tr('Seat selection', 'Выбор мест') : tr('Your reply', 'Ваш ответ'))
        : tr('Review your reply', 'Проверьте ответ');
      return h('section', { className: 'dots-surface-card', 'aria-label': title, 'aria-busy': busy },
        h('div', { className: 'dots-surface-head', ref: heading, tabIndex: -1 },
          h(SmallIcon, { kind: sent ? 'check' : 'message', size: 15 }), title),
        h('div', { className: 'dots-surface-body' },
          ...surface.blocks.map((block, key) => {
            if (block.kind === 'divider') return h('hr', { key });
            if (block.kind === 'text') {
              const tag = { h1: 'h3', h2: 'h4', h3: 'h5', caption: 'small', body: 'p' }[block.variant];
              return h(tag, { key, className: 'dots-surface-text' }, block.text);
            }
            const answer = answers[block.id];
            return editing ? h(DotsSurfaceField, { key, block, answer, t,
              change: value => setDraft(prev => ({ ...prev, [block.id]: value })) })
              : h('div', { key, className: 'dots-surface-summary' },
                h('small', null, block.label), h(DotsSurfaceSelection, { block, answer, t }));
          })),
        !sent ? h('div', { className: 'dots-surface-foot' },
          editing && fields.some(block => block.kind === 'question')
            ? h('small', null, tr('Keep passwords, login codes and payment details out of chat.',
                'Не указывайте пароли, коды входа и платёжные данные.')) : null,
          hasSeats ? h('small', null, tr('This only sends a chat reply. No booking or payment.',
            'Ответ уйдёт в чат. Бронирования и оплаты не будет.')) : null,
          failed ? h('div', { role: 'alert' }, failureStatus === 409
            ? tr('This card has another reply. Check the chat.', 'На карточку уже отвечают или ответили. Проверьте чат.')
            : failureStatus === 403
              ? tr('Reply blocked. Check that the bot is active and remove any private keys or login codes.',
                'Отправка заблокирована. Проверьте, что бот активен, и уберите из ответа ключи и коды входа.')
              : [400, 404, 422].includes(failureStatus)
                ? tr('This answer or card is no longer valid. Edit your reply or ask for a new card.',
                  'Ответ не подходит или карточка устарела. Измените ответ или попросите новую карточку.')
                : tr('Could not confirm delivery. Check the chat before retrying.',
                  'Не удалось подтвердить отправку. Перед повтором проверьте чат.')) : null,
          h('div', { className: 'dots-surface-actions' },
            editing ? h('button', {
              type: 'button', className: 'dots-btn dots-btn-primary dots-surface-review', disabled: !ready,
              onClick: () => { if (ready) transition('review'); },
            }, tr('Review reply', 'Проверить ответ'), h(SmallIcon, { kind: 'chevron-right' }))
              : h(Fragment, null,
                h('button', { type: 'button', className: 'dots-btn dots-surface-edit', disabled: busy,
                  onClick: () => { if (!sending.current) transition('edit'); } }, tr('Edit', 'Изменить')),
                h('button', {
                  type: 'button', className: 'dots-btn dots-btn-primary dots-surface-submit',
                  disabled: busy || !ready, onClick: submit,
                }, h(SmallIcon, { kind: busy || failed ? 'refresh' : 'send' }),
                busy ? tr('Sending…', 'Отправляем…') : failed ? tr('Retry in chat', 'Повторить отправку в чат')
                  : tr('Send to chat', 'Отправить в чат'))))) : null);
    }

    function DotsSurfaceCard({ surface, store, t, botId, messageId }) {
      if (!dotsSurfaceShapeValid(surface) || typeof botId !== 'string' || !botId.trim()
        || typeof messageId !== 'string' || !messageId.trim() || (!surface.submitted && typeof store?.submitSurface !== 'function')) {
        return h('div', { className: 'dots-hint' }, dotsText(t,
          'This card is unavailable. You can reply in chat.', 'Карточка недоступна. Можно ответить в чате.'));
      }
      // Never reuse a previous message's draft, or submit it against updated choices.
      const key = JSON.stringify([botId, messageId, surface.surfaceId, surface.version, surface.blocks]);
      return h(DotsSurfaceForm, { key, surface, store, t, botId, messageId });
    }

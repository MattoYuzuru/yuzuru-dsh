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

    // Date and time answers are civil values. Never convert them to an instant in
    // the device time zone (including skipped or repeated hours at DST changes).
    function dotsSurfaceMoment(mode, value) {
      if (typeof value !== 'string') return false;
      const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
      if (mode === 'time') return clock.test(value);
      if (mode === 'datetime-local') {
        if (value.length !== 16 || value[10] !== 'T' || !clock.test(value.slice(11))) return false;
      } else if (mode !== 'date' || value.length !== 10) return false;
      const day = value.slice(0, 10);
      if (!/^(?!0000)\d{4}-\d\d-\d\d$/.test(day)) return false;
      const date = new Date(day + 'T00:00:00Z');
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
    }

    function dotsSurfaceRange(block, answers) {
      const min = block.minFrom ? answers[block.minFrom] : block.min;
      const max = block.maxFrom ? answers[block.maxFrom] : block.max;
      const missing = [block.minFrom, block.maxFrom].find(id => id && !dotsSurfaceMoment(block.mode, answers[id]));
      return { min, max, missing, conflict: Boolean(min && max && min > max) };
    }

    function dotsSurfaceAnswerValid(block, answer, allowEmpty = false, answers = {}) {
      if (block.kind === 'datetime') {
        const { min, max, missing, conflict } = dotsSurfaceRange(block, answers);
        if (conflict) return false;
        if (allowEmpty && answer === '') return true;
        return dotsSurfaceMoment(block.mode, answer) && (!missing || allowEmpty)
          && (!min || answer >= min) && (!max || answer <= max);
      }
      if (block.kind === 'question') {
        return (allowEmpty && answer === '') || dotsSurfaceText(answer, 280, block.multiline);
      }
      const limit = block.kind === 'seats' ? block.max : block.kind === 'choice' && block.multiple ? 8 : 1;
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
      const dates = new Map();
      const initial = {};
      let map = false;
      for (const block of surface.blocks) {
        if (block?.kind === 'divider') continue;
        if (block?.kind === 'text' && text(block.text, 512, true)
          && ['h1', 'h2', 'h3', 'body', 'caption'].includes(block.variant)) continue;
        if (!id(block?.id) || fields.has(block.id) || !text(block.label, 96)) return false;
        fields.add(block.id);
        const values = new Set();
        const unique = value => id(value) && !values.has(value) && values.add(value);
        if (block.kind === 'offers') {
          if (typeof dotsOfferShapeValid !== 'function' || typeof DotsSurfaceOffers !== 'function'
            || typeof DotsOfferSelection !== 'function' || !dotsOfferShapeValid(block)) return false;
        } else if (block.kind === 'datetime') {
          if (surface.version !== '1.0' || !['date', 'time', 'datetime-local'].includes(block.mode)) return false;
          for (const bound of ['min', 'max']) {
            const value = block[bound], from = block[bound + 'From'];
            if (value !== undefined && !dotsSurfaceMoment(block.mode, value)) return false;
            if (from !== undefined && (value !== undefined || dates.get(from) !== block.mode)) return false;
          }
          dates.set(block.id, block.mode);
          initial[block.id] = block.initial;
        } else if (block.kind === 'choice') {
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
        if (!dotsSurfaceAnswerValid(block, block.initial, true, initial)) return false;
        if (surface.submitted != null && (!Object.hasOwn(surface.submitted, block.id)
          || !dotsSurfaceAnswerValid(block, surface.submitted[block.id], false, surface.submitted))) return false;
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
    function DotsSurfaceSelection({ block, answer, t, compactPair = false }) {
      if (block.kind === 'offers') return h(DotsOfferSelection, { block, answer, t });
      if (block.kind === 'datetime') return h('time', { dateTime: answer }, dotsSurfaceDateLabel(answer, t),
        block.mode === 'date' ? null : dotsText(t, ' · local time', ' · местное время'));
      if (block.kind === 'question') return h('span', { className: 'dots-surface-answer' }, answer.trim());
      if (block.kind === 'choice') return h('div', { className: 'dots-surface-pills' },
        ...block.options.filter(option => answer.includes(option.value))
          .map(option => h('span', { key: option.value }, option.label)));
      const selected = block.rows.flatMap(row => row.seats.filter(seat => seat && answer.includes(seat.value))
        .map(seat => ({ row, seat })));
      const priced = selected.length && selected.every(({ seat }) => seat.price != null);
      // Only group equal quotes while editing. Keep each full row, class and
      // price in the review and the final receipt, even for an identical pair.
      const [a, b] = selected;
      const pair = compactPair && selected.length === 2 && priced && a.row === b.row &&
        a.seat.type === b.seat.type && a.seat.price === b.seat.price &&
        /^\d+$/.test(a.seat.label) && /^\d+$/.test(b.seat.label) && a.seat.label !== b.seat.label;
      return h('div', { className: 'dots-surface-selected' },
        pair ? h('div', { className: 'dots-surface-pills' }, h('span', null,
          dotsText(t, 'Row ', 'Ряд '), a.row.label, dotsText(t, ' · Seats ', ' · Места '), a.seat.label, ', ', b.seat.label,
          a.seat.type ? ' · ' + dotsSurfaceType(a.seat.type, t) : '',
          ' · 2 × ', dotsSurfaceMoney(a.seat.price, block.currency, t)))
        : h('div', { className: 'dots-surface-pills' },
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

    // Keep occupied columns aligned across uneven rows. Only an aisle shared
    // by the entire plan can give up space without shrinking a seat target.
    function dotsSeatTracks(rows) {
      return Array.from({ length: Math.max(...rows.map(row => row.seats.length)) }, (_, col) =>
        rows.some(row => row.seats[col]) ? 'var(--seat-width)' : 'var(--aisle-width)');
    }

    // Work in physical coordinates, before filtering out gaps or taken seats.
    // Keep a manually chosen seat, never auto-pick an accessible or VIP seat.
    function dotsSeatPair(block, answer, width) {
      if (block.max < 2 || answer.length > 1) return null;
      let best = null;
      for (const [i, row] of block.rows.entries()) {
        for (let j = 0; j + 1 < row.seats.length; j++) {
          const a = row.seats[j], b = row.seats[j + 1];
          if (!a || !b || a.taken || b.taken || (answer.length && a.value !== answer[0] && b.value !== answer[0])) continue;
          if (a.type !== b.type || ![undefined, null, 'standard', 'comfort'].includes(a.type)) continue;
          if (/^\d+$/.test(a.label) && /^\d+$/.test(b.label) && Math.abs(Number(a.label) - Number(b.label)) !== 1) continue;
          const price = block.currency ? a.price + b.price : null;
          const distance = (2 * j + 2 - width) ** 2 + (2 * i + 1 - block.rows.length) ** 2;
          if (!best || price < best.price || (price === best.price && distance < best.distance)) {
            best = { row, a, b, price, distance };
          }
        }
      }
      return best;
    }

    // After picking seats the suggestion disappears and the legend can grow.
    // Only move the message pane, by the minimum needed, if the focused seat
    // and the enabled review button can both remain in view.
    function dotsFitSeatSelection(target) {
      const card = target?.closest?.('.dots-surface-card');
      const review = card?.querySelector('.dots-surface-review:not(:disabled)');
      const stream = card?.closest('.dots-chat-stream');
      if (!review || !stream) return;
      const bounds = stream.getBoundingClientRect();
      const seat = target.getBoundingClientRect();
      if (seat.bottom <= bounds.top || seat.top >= bounds.bottom) return;
      const delta = Math.ceil(review.getBoundingClientRect().bottom + 8 - bounds.bottom);
      if (delta > 0 && seat.top - bounds.top >= delta + 8) stream.scrollTop += delta;
    }

    function DotsSurfaceSeats({ block, answer, change, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const first = dotsSurfaceValues(block)[0];
      const tracks = dotsSeatTracks(block.rows);
      const pair = dotsSeatPair(block, answer, tracks.length);
      const pairAction = answer.length ? tr('Add adjacent seat', 'Добавить рядом') : tr('Two together', 'Два рядом');
      const pairLocation = pair && tr('Row ', 'Ряд ') + pair.row.label + tr(' · Seats ', ' · Места ') +
        pair.a.label + tr(' and ', ' и ') + pair.b.label + (pair.a.type ? ' · ' + dotsSurfaceType(pair.a.type, t) : '');
      const pairTotal = pair?.price == null ? tr('Price not listed', 'Цена не указана')
        : tr('For both ', 'За пару ') + dotsSurfaceMoney(pair.price, block.currency, t);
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
      const reveal = useRef(null);
      const useSeatLayout = (typeof React !== 'undefined' && React.useLayoutEffect) || useEffect;
      useSeatLayout(() => {
        const picked = reveal.current;
        reveal.current = null;
        if (picked && atLimit && answer.includes(picked)) dotsFitSeatSelection(buttons.current.get(picked));
      }, [answer, atLimit]);
      const choosePair = () => {
        if (!pair) return;
        const values = [pair.a.value, pair.b.value];
        const next = values.find(value => value !== answer[0]);
        reveal.current = next;
        change(values);
        setCursor(next);
        const target = buttons.current.get(next);
        target?.focus({ preventScroll: true });
        target?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
      };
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
          h('div', { className: 'dots-surface-viewport', role: 'group', 'aria-label': screen[block.screen],
            'aria-description': tr('Move with arrow keys. Press Space to choose a seat.',
              'Перемещайтесь стрелками. Пробел выбирает место.') },
            h('div', { className: 'dots-surface-plan', dir: 'ltr',
              style: { '--seat-tracks': tracks.join(' ') } },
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
                      reveal.current = selected ? null : seat.value;
                      change(selected ? answer.filter(v => v !== seat.value)
                        : block.max === 1 ? [seat.value] : [...answer, seat.value]);
                    },
                  }, seat.type ? h(DotsSeatMark, { type: seat.type }) : null,
                  seat.taken ? h(SmallIcon, { kind: 'close', size: 12 }) : seat.label,
                  selected ? h('span', { className: 'dots-surface-tick' }, h(SmallIcon, { kind: 'check', size: 10 })) : null);
                })))))),
        pair ? h('button', { type: 'button', className: 'dots-surface-pair', onClick: choosePair,
          'aria-label': [pairAction, pairLocation, pairTotal].join(' · ') },
          h('strong', null, pairAction), h('span', null, pairTotal), h('small', null, pairLocation)) : null,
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
        h('div', { role: 'status', 'aria-atomic': true },
          answer.length ? h(DotsSurfaceSelection, { block, answer, t, compactPair: true }) : null,
          !first ? tr('No seats available', 'Свободных мест нет')
            : atLimit && block.max > 1 ? tr('Deselect a seat to choose another.', 'Чтобы снять выбор, нажмите ещё раз.') : null));
    }

    function dotsSurfaceDateLabel(value, t, compact = false) {
      if (value.length === 5) return value;
      const date = new Date(value.slice(0, 10) + 'T00:00:00Z');
      const label = date.toLocaleDateString(detectLocaleLang(t), {
        timeZone: 'UTC', day: 'numeric', month: compact ? 'short' : 'long',
        ...(compact ? {} : { year: 'numeric', weekday: 'short' }),
      });
      return label + (value.length > 10 ? ' · ' + value.slice(11) : '');
    }

    // Generate a few shortcuts inside the current range. Keep a previously
    // chosen time when switching dates; always show the exact proposed time.
    function dotsSurfaceDates(block, answer, { min, max }, t, now = new Date()) {
      const pad = n => String(n).padStart(2, '0');
      const options = [];
      const add = (value, label) => {
        if (!dotsSurfaceMoment(block.mode, value) || (min && value < min) || (max && value > max)) return;
        if (!options.some(option => option.value === value)) options.push({ value, label });
      };
      if (block.mode === 'time') {
        const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
        const start = min ? minutes(min) : Math.max(0, minutes(max || '23:59') - 60);
        const times = min || max ? [start, start + 30, start + 60] : [540, 780, 1080];
        for (const n of times) {
          const value = pad(Math.floor(n / 60)) + ':' + pad(n % 60);
          add(value, value);
        }
        if (max && options.length < 3) add(max, max);
        return options;
      }
      const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
      const lower = min?.slice(0, 10), upper = max?.slice(0, 10);
      const first = lower && (lower > today || block.minFrom) ? lower : today;
      const ending = upper && upper < first;
      const at = (day, offset) => {
        const d = new Date(day + 'T00:00:00Z');
        d.setUTCDate(d.getUTCDate() + offset);
        return d.toISOString().slice(0, 10);
      };
      const tomorrow = at(today, 1);
      for (let i = 0; i < 3; i++) {
        const day = ending ? at(upper, i - 2) : at(first, i);
        if (!dotsSurfaceMoment('date', day)) continue;
        let value = day;
        if (block.mode === 'datetime-local') {
          const time = dotsSurfaceMoment(block.mode, answer) ? answer.slice(11) : '09:00';
          value += 'T' + time;
          if (day === lower && value < min) value = min;
          if (day === upper && value > max) value = max;
        }
        const relative = day === today ? dotsText(t, 'Today', 'Сегодня')
          : day === tomorrow ? dotsText(t, 'Tomorrow', 'Завтра') : '';
        const label = relative ? relative + (value.length > 10 ? ' · ' + value.slice(11) : '')
          : dotsSurfaceDateLabel(value, t, true);
        add(value, label);
      }
      return options;
    }

    function DotsSurfaceDate({ block, answer, answers, fields, change, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const bounds = dotsSurfaceRange(block, answers);
      const { min, max, missing, conflict } = bounds;
      const disabled = Boolean(missing || conflict);
      const invalid = Boolean(answer && !disabled && !dotsSurfaceAnswerValid(block, answer, false, answers));
      const label = id => fields.find(field => field.id === id)?.label;
      const hint = missing ? tr('First choose ', 'Сначала выберите ') + '«' + label(missing) + '»'
        : conflict ? tr('This range is empty. Change the earlier selection.', 'Диапазон пуст. Измените предыдущий выбор.')
        : invalid && !dotsSurfaceMoment(block.mode, answer) ? tr('Check the format.', 'Проверьте формат.')
        : [min && tr('From ', 'От ') + dotsSurfaceDateLabel(min, t),
          max && tr('Through ', 'До ') + dotsSurfaceDateLabel(max, t)].filter(Boolean).join(' · ');
      const description = invalid ? tr('Choose another value. ', 'Измените выбор. ') + hint : hint;
      const quick = disabled ? [] : dotsSurfaceDates(block, answer, bounds, t);
      const local = block.mode === 'date' ? '' : tr('Local time', 'Местное время');
      return h('div', { className: 'dots-surface-field dots-surface-date' },
        h('label', null,
          h('span', { className: 'dots-surface-label' }, h('strong', null, block.label),
            local ? h('span', null, local) : null),
          h('input', {
            type: block.mode, className: 'dots-surface-input', required: true,
            'aria-label': block.label, 'aria-description': [local, description].filter(Boolean).join(' · '),
            'aria-invalid': invalid, value: answer, min: disabled ? undefined : min, max: disabled ? undefined : max,
            disabled, autoComplete: 'off', onChange: event => change(event.target.value),
          })),
        description ? h('small', { role: invalid || conflict ? 'alert' : 'status' }, description) : null,
        quick.length ? h('div', { className: 'dots-surface-quick', role: 'group',
          'aria-label': tr('Suggestions', 'Подсказки') + ' · ' + block.label },
          ...quick.map(option => h('button', {
            key: option.value, type: 'button', className: 'dots-btn',
            'aria-pressed': option.value === answer, title: dotsSurfaceDateLabel(option.value, t),
            onClick: () => change(option.value),
          }, option.label))) : null);
    }

    function DotsSurfaceOptions({ block, answer, change, max, t }) {
      const buttons = useRef(new Map());
      const [cursor, setCursor] = useState(answer[0] ?? block.options[0].value);
      const open = block.options.filter(option => !block.multiple || answer.length < max || answer.includes(option.value));
      const active = open.some(option => option.value === cursor) ? cursor : open[0].value;
      const move = (event, value) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const index = open.findIndex(option => option.value === value);
        const positions = { Home: 0, End: open.length - 1, ArrowLeft: index - 1, ArrowRight: index + 1,
          ArrowUp: index - 1, ArrowDown: index + 1 };
        if (!Object.hasOwn(positions, event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        let next = positions[event.key];
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          // Prefer the same visual column when the grid has two or more columns.
          const current = buttons.current.get(value);
          const step = event.key === 'ArrowDown' ? 1 : -1;
          if (current?.offsetLeft != null) {
            for (let i = index + step; open[i]; i += step) {
              const el = buttons.current.get(open[i].value);
              if (el?.offsetLeft === current.offsetLeft && el.offsetTop !== current.offsetTop) { next = i; break; }
            }
          }
        }
        const target = open[(next + open.length) % open.length].value;
        setCursor(target);
        buttons.current.get(target)?.focus();
      };
      return h('div', {
        className: 'dots-surface-options', role: 'group', 'aria-label': block.label,
        'aria-description': dotsText(t, 'Move with the arrow keys. Press Space to select.',
          'Для перемещения используйте стрелки, для выбора нажмите пробел.'),
      },
        ...block.options.map(option => {
          const selected = answer.includes(option.value);
          const locked = !selected && block.multiple && answer.length >= max;
          return h('button', {
            type: 'button', key: option.value, className: 'dots-surface-option',
            disabled: locked, 'aria-pressed': selected, tabIndex: active === option.value ? 0 : -1,
            ref: el => { if (el) buttons.current.set(option.value, el); else buttons.current.delete(option.value); },
            onFocus: () => setCursor(option.value), onKeyDown: e => move(e, option.value),
            onClick: () => {
              if (locked) return;
              setCursor(option.value);
              change(selected ? answer.filter(v => v !== option.value) : block.multiple ? [...answer, option.value] : [option.value]);
            },
          }, h('span', { className: block.multiple ? 'is-multi' : undefined, 'aria-hidden': true },
            selected ? h(SmallIcon, { kind: 'check', size: 13 }) : null), option.label);
        }));
    }

    function DotsSurfaceField({ block, answer, change, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const isChoice = block.kind === 'choice';
      const isQuestion = block.kind === 'question';
      const invalid = isQuestion && answer.length > 0 && !dotsSurfaceAnswerValid(block, answer);
      const max = isQuestion ? 280 : isChoice ? (block.multiple ? Math.min(block.options.length, 8) : 1) : block.max;
      const hint = isQuestion ? tr('Your answer', 'Ваш ответ') : max === 1 ? tr('Pick one', 'Один вариант')
        : tr('Up to ', 'До ') + max;
      return h('div', { className: 'dots-surface-field', role: isChoice ? undefined : 'group',
        'aria-label': isChoice ? undefined : block.label },
        h('div', { className: 'dots-surface-label' },
          h('strong', null, block.label),
          h('span', { 'aria-live': isChoice ? 'polite' : undefined },
            !isQuestion && !answer.length ? hint : answer.length + ' / ' + max)),
        isQuestion ? h(block.multiline ? 'textarea' : 'input', {
          className: 'dots-surface-input', 'aria-label': block.label, value: answer, placeholder: hint,
          required: true, 'aria-invalid': invalid,
          rows: block.multiline ? 3 : undefined, autoComplete: 'off', spellCheck: false, maxLength: max,
          onChange: event => change(event.target.value.slice(0, max)),
        }) : isChoice ? h(DotsSurfaceOptions, { block, answer, change, max, t })
          : h(DotsSurfaceSeats, { block, answer, change, t }),
        invalid ? h('small', { role: 'alert' }, answer.trim()
          ? tr('Remove unsupported characters.', 'Удалите неподдерживаемые символы.')
          : tr('Enter a reply.', 'Введите ответ.')) : null);
    }

    function DotsSurfaceForm({ surface, store, t, botId, messageId, shape }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const fields = surface.blocks.filter(block => ['choice', 'question', 'seats', 'offers', 'datetime'].includes(block.kind));
      const drafts = store?.surfaceDrafts;
      const [saved] = useState(() => !surface.submitted && drafts?.read(botId, messageId, shape));
      const [draft, setDraft] = useState(() => saved?.draft ?? Object.fromEntries(fields.map(block => [block.id, block.initial])));
      const [phase, setPhase] = useState(saved?.phase ?? 'edit');
      const [failureStatus, setFailureStatus] = useState(saved?.status ?? null);
      const sending = useRef(Boolean(saved?.pending));
      const touched = useRef(false);
      const heading = useRef(null);
      const focusAfterTransition = useRef(false);
      const sent = Boolean(surface.submitted) || phase === 'sent';
      const editing = phase === 'edit' && !sent;
      const busy = phase === 'sending' && !sent;
      const failed = phase === 'failed' && !sent;
      const hasSeats = fields.some(block => block.kind === 'seats');
      const answers = surface.submitted ?? draft;
      const incomplete = fields.filter(block => !dotsSurfaceAnswerValid(block, answers[block.id], false, answers));
      const ready = !incomplete.length;
      const next = incomplete[0];
      // When a linked date has no valid values its control is disabled.
      // Direct the owner to the earlier field that can reopen the range.
      const check = next?.kind === 'datetime' && dotsSurfaceRange(next, answers).conflict
        ? fields.find(block => block.id === (next.minFrom || next.maxFrom)) : next;
      const transition = next => {
        focusAfterTransition.current = true;
        setPhase(next);
      };
      useEffect(() => {
        if (focusAfterTransition.current) heading.current?.focus();
        focusAfterTransition.current = false;
      }, [phase]);
      // Do not write to the store from a React state updater. An untouched card never gets cached.
      useEffect(() => {
        if (sent) drafts?.clear(botId, messageId);
        else if (touched.current && (phase === 'edit' || phase === 'review') && !store?.disposed) {
          drafts?.save(botId, messageId, shape, { draft, phase });
        }
      }, [draft, phase, sent, drafts, shape, botId, messageId]);
      const settle = result => {
        if (result.sent) transition('sent');
        else {
          sending.current = false;
          setFailureStatus(result.status);
          transition('failed');
        }
      };
      // A reopened card follows the original request. Never resend on navigation.
      useEffect(() => {
        if (!saved?.pending) return;
        let watching = true;
        saved.pending.then(result => { if (watching) settle(result); });
        return () => { watching = false; };
      }, [saved]);
      const submit = async () => {
        if (sent || sending.current || !ready || !['review', 'failed'].includes(phase)) return;
        sending.current = true;
        setPhase('sending');
        const pending = (async () => {
          try {
            const clean = Object.fromEntries(fields.map(({ id, kind }) => [id, kind === 'question' ? draft[id].trim() : draft[id]]));
            await store.submitSurface({ botId, messageId, surfaceId: surface.surfaceId, answers: clean });
            return { sent: true };
          } catch (error) {
            if (error?.status === 409) void store.loadBotDetail?.(botId);
            return { sent: false, status: Number.isInteger(error?.status) ? error.status : null };
          }
        })();
        if (!store?.disposed) drafts?.save(botId, messageId, shape, { draft, pending, phase: 'sending' });
        settle(await pending);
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
            const editor = block.kind === 'offers' ? DotsSurfaceOffers
              : block.kind === 'datetime' ? DotsSurfaceDate : DotsSurfaceField;
            return editing ? h(editor, { key, block, answer, t,
              ...(block.kind === 'offers' ? { store, botId, messageId } : {}),
              ...(block.kind === 'datetime' ? { answers, fields } : {}),
              change: value => {
                touched.current = true;
                setDraft(prev => ({ ...prev, [block.id]: value }));
              } })
              : h('div', { key, className: 'dots-surface-summary' },
                h('small', null, block.label), h(DotsSurfaceSelection, { block, answer, t }));
          })),
        !sent ? h('div', { className: 'dots-surface-foot' },
          editing && fields.some(block => block.kind === 'question')
            ? h('small', null, tr('Keep passwords, login codes and payment details out of chat.',
                'Не указывайте пароли, коды входа и платёжные данные.')) : null,
          hasSeats || fields.some(block => block.kind === 'offers') ? h('small', null, tr('This only sends a chat reply. No booking or payment.',
            'Ответ в чат. Без брони и оплаты.')) : null,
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
            editing && fields.length > 1 ? h('small', { className: 'dots-surface-progress', role: 'status' },
              tr('Completed ', 'Заполнено ') + (fields.length - incomplete.length) + '/' + fields.length +
                (check ? tr(' · Check “', ' · Проверьте «') + check.label + tr('”', '»') : '')) : null,
            editing ? h('button', {
              type: 'button', className: 'dots-btn dots-btn-primary dots-surface-review', disabled: !ready,
              onClick: () => { if (ready) { touched.current = true; transition('review'); } },
            }, tr('Review reply', 'Проверить ответ'), h(SmallIcon, { kind: 'chevron-right' }))
              : h(Fragment, null,
                h('button', { type: 'button', className: 'dots-btn dots-surface-edit', disabled: busy,
                  onClick: () => { if (!sending.current) { touched.current = true; transition('edit'); } } }, tr('Edit', 'Изменить')),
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
      return h(DotsSurfaceForm, { key, shape: key, surface, store, t, botId, messageId });
    }

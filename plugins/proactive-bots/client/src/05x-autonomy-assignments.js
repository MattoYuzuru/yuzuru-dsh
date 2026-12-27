    const assignmentCss = `
      .dots-assignments, .dots-assignments .da-stack { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; min-width:0; overflow-wrap:anywhere; }
      .dots-assignments .da-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(158px,100%),1fr)); gap:10px; }
      .dots-assignments .da-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; min-width:0; }
      .dots-assignments .da-row > .da-grow { flex:1 1 138px; min-width:0; }
      .dots-assignments .da-title { display:block; font-size:13px; font-weight:600; color:var(--dsw-alias-label-primary); }
      .dots-assignments .da-open { display:block; text-align:start; background:none; border:0; padding:0; margin:0; cursor:pointer; font:inherit; }
      .dots-assignments .da-status { font-size:12px; color:var(--dots-accent-text); }
      .dots-assignments .da-preview { overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
      .dots-assignments .da-progress { width:100%; height:5px; border-radius:9px; background:var(--dsw-alias-border-l1); overflow:hidden; }
      .dots-assignments .da-progress > div { height:100%; border-radius:9px; background:var(--dots-accent); }
      .dots-assignments .da-step { padding-inline-start:10px; border-inline-start:2px solid var(--dsw-alias-border-l2); }
      .dots-assignments .da-step[data-submitted=true] { border-color:var(--dots-accent); }
      .dots-assignments .da-note { white-space:pre-wrap; font-size:12.5px; line-height:1.55; }
      .dots-assignments .dots-textarea { min-height:58px; font:inherit; line-height:1.45; }
      .dots-assignments .dots-btn { white-space:normal; }
      .dots-assignments article { scroll-margin-block:20px; }
      .dots-assignments details > summary { cursor:pointer; }
      .dots-assignments .da-history { padding:0; margin:8px 0 0; list-style:none; max-height:310px; overflow:auto; }
      .dots-assignments .da-history li { padding:6px 0; border-top:1px solid var(--dsw-alias-border-l1); }
      .da-dialog { --da-gutter:14px; margin:auto; padding:0; width:min(580px,94vw); max-height:88dvh; overflow:hidden; overscroll-behavior:contain;
        color:var(--dsw-alias-label-primary); background:var(--dots-surface); border:1px solid var(--dsw-alias-border-l1);
        border-radius:14px; box-sizing:border-box; box-shadow:0 12px 64px #0004; overflow-wrap:anywhere; }
      .da-dialog::backdrop { background:#10121a66; }
      .da-dialog[open] { display:flex; flex-direction:column; }
      .da-dialog > .da-stack { padding:var(--da-gutter); overflow:auto; }
      .da-dialog > .da-pane:not([hidden]) { display:flex; flex-direction:column; min-height:0; }
      .da-dialog > .da-pane > .dots-card-head { flex:none; flex-wrap:nowrap; padding:10px var(--da-gutter) 6px; border-bottom:1px solid var(--dsw-alias-border-l1); }
      .da-dialog > .da-pane > .dots-card-head .dots-card-title { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .da-dialog .da-body { min-height:0; padding:0 var(--da-gutter) var(--da-gutter); overflow-y:auto; overscroll-behavior:contain; scroll-padding:12px; }
      .da-dialog .dots-assignments { margin-top:10px; }
      .da-dialog .dots-assignments .dots-actions { flex-wrap:wrap; }
      .da-dialog .dots-assignments .dots-btn { height:auto; min-height:34px; max-width:100%; }
      .da-dialog .dots-assignments :is(input,textarea,select) { min-width:0; max-width:100%; box-sizing:border-box; }
      .da-dialog .dots-assignments ol.da-note { padding-inline-start:22px; margin:0; }
      .da-dialog .da-stack { display:grid; gap:10px; min-width:0; }
      .da-dialog .da-row { display:flex; flex-wrap:wrap; gap:8px; }
      @media (max-width:520px) {
        .da-dialog { --da-gutter:10px; }
        .da-dialog .dots-assignments :is(input,textarea,select) { font-size:16px; }
        .da-dialog .dots-assignments .dots-btn { min-height:40px; }
      }
    `;

    function dotsAssignmentLabel(outcome, t) {
      const pairs = {
        created: ['Created', 'Поручение создано'], proposed: ['Proposal for review', 'Проект поручения'],
        started: ['Step in progress', 'Бот работает над шагом'], progress: ['Partial result', 'Промежуточный результат'],
        submitted: ['Step submitted', 'Есть результат шага'], review: ['Ready for review', 'Проверьте результат'],
        blocked: ['Needs input', 'Нужны данные'], interrupted: ['Interrupted. Check the last run before resuming.', 'Работа прервалась. Проверьте последний запуск.'],
        deadline: ['Deadline reached. Edit the date to continue.', 'Срок истёк. Чтобы продолжить, измените дату.'],
        paused: ['Paused', 'На паузе'], resumed: ['Scheduled', 'По расписанию'], revised: ['Updated', 'Изменено'],
        stalled: ['No change after three attempts', 'Три попытки без изменений'], failed: ['Step failed. Check tools and model access.', 'Шаг не выполнен. Проверьте доступ к модели и инструментам.'],
        accepted: ['Accepted', 'Принято'], cancelled: ['Cancelled', 'Отменено'],
        budget: ['Check model availability and budget', 'Проверьте доступность модели и бюджет'],
        context_limit: ['The brief and evidence need a larger model context. Change the model before resuming.',
          'Задача и результаты шагов не помещаются в контекст модели. Выберите модель с большим окном и продолжите.'],
        denied: ['Blocked by policy', 'Действие запрещено правилами'], approval: ['Approval required', 'Нужно подтверждение'],
        deferred: ['Deferred by limits or pause', 'Отложено из-за лимитов или паузы'],
        invalid: ['No usable evidence. Clarify the task and retry.', 'Нет пригодного отчёта. Уточните задачу и повторите шаг.'],
        dry_run: ['Simulation only', 'Только симуляция'], draft: ['Draft', 'Черновик'],
        active: ['Active', 'В работе'], waiting_external: ['Waiting for input', 'Ждёт ответа'],
        waiting_approval: ['Awaiting permission', 'Ждёт разрешения'], completed: ['Accepted', 'Принято'],
      };
      return dotsText(t, ...(pairs[outcome] ?? ['Review status', 'Проверить состояние']));
    }

    function dotsAssignmentStatus(m, t) {
      const { lastOutcome } = m.assignment;
      if (['draft', 'cancelled', 'completed'].includes(m.status)) return dotsAssignmentLabel(m.status, t);
      if (m.status === 'waiting_external' && m.steps?.length && m.steps.every(s => s.status === 'done')) {
        return dotsAssignmentLabel('review', t);
      }
      if (dotsAssignmentConflict(m)) return dotsText(t, 'Check the schedule', 'Проверьте срок');
      if (lastOutcome === 'created') return dotsAssignmentLabel('resumed', t);
      return dotsAssignmentLabel(lastOutcome === 'revised' ? m.status : lastOutcome, t);
    }

    // datetime-local carries no offset. Try offsets on both sides of any
    // transition, then round-trip through the configured zone. Reject a gap
    // or a repeated minute instead of silently shifting a new deadline.
    function dotsAssignmentInstant(value, zone, original) {
      if (!value) return null;
      if (original && value === dotsCivilMinute(original, zone)) return original;
      if (!/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) return undefined;
      const wall = Date.parse(value + ':00Z');
      if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16) !== value) return undefined;
      const matches = new Set();
      for (const probe of [wall - 86400000, wall, wall + 86400000]) {
        const offset = Date.parse(dotsCivilMinute(probe, zone) + ':00Z') - probe;
        const candidate = wall - offset;
        if (dotsCivilMinute(candidate, zone) === value) matches.add(candidate);
      }
      if (matches.size === 1) return new Date([...matches][0]).toISOString();
      return undefined;
    }

    function dotsAssignmentButton(label, fn, disabled, style = '') {
      return h('button', { type: 'button', className: 'dots-btn dots-btn-sm ' + style,
        disabled: Boolean(disabled), onClick: fn }, label);
    }

    function dotsAssignmentZoneNotice(t, zone, current) {
      return zone !== current && h('div', { role: 'status', className: 'dots-hint' },
        dotsText(t, 'The Dots time zone changed. Times in this form still use ', 'Часовой пояс Dots изменился. В этой форме время по-прежнему указано для зоны ') + zone + '.');
    }

    // The model cannot infer a working schedule from the title. This is a
    // necessary bound for the automatic starts, not an ETA or a guarantee.
    function dotsAssignmentFit(startAt, deadlineAt, count, cadence, original) {
      if (!deadlineAt || !Number.isInteger(count) || count < 1 || count > 20 ||
          !Number.isInteger(cadence) || cadence < 15 || cadence > 43200) return null;
      const now = Date.now();
      let start = Math.max(now, Date.parse(startAt) || 0);
      // Mirror the edit rules in core/autonomy/assignments.js. A new start
      // wins. A deadline alone never brings the next automatic check forward.
      if (original?.status === 'active' && startAt === original.assignment.startAt) {
        const { cadenceMinutes, history } = original.assignment;
        const previous = cadence !== cadenceMinutes && history.findLast(item =>
          ['progress', 'submitted', 'deferred', 'resumed'].includes(item.outcome));
        start = previous && previous.outcome !== 'resumed'
          ? Math.max(start, Date.parse(previous.at) + cadence * 60000)
          : Math.max(now, Date.parse(original.nextCheckAt));
      }
      const deadline = Date.parse(deadlineAt);
      const earliest = start + (count - 1) * cadence * 60000;
      if (!(deadline > now && deadline <= earliest)) return null;
      if (count === 1) return { earliest, single: true, suggestion: null };
      // Use whole quarter hours and leave room for the last step. Reaching
      // the deadline exactly is already too late. Do not promise completion.
      const unit = 15 * 60000 * (count - 1);
      const shorter = Math.floor((deadline - start - 1) / unit) * 15;
      return { earliest, suggestion: shorter >= 15 && shorter < cadence ? shorter : null };
    }

    function dotsAssignmentConflict(m) {
      if (m.status !== 'active' || !Number.isFinite(Date.parse(m.nextCheckAt)) || !Array.isArray(m.steps) || m.assignment?.inFlight ||
          m.assignment?.pauseUntil || !(Date.parse(m.deadlineAt) > Date.now())) return null;
      return dotsAssignmentFit(m.nextCheckAt, m.deadlineAt, m.steps.filter(s => s?.status !== 'done').length,
        m.assignment?.cadenceMinutes);
    }

    function dotsLastStepWarning(t, problem, zone) {
      const next = formatDateTime(new Date(problem.earliest).toISOString(), t, zone);
      return dotsText(t,
        'The last step cannot start automatically before the deadline. It is scheduled for ' + next + '. Change the schedule or extend the deadline.',
        'По расписанию последний шаг не начнётся до срока. Он запланирован на ' + next + '. Измените расписание или продлите срок.');
    }

    function dotsAssignmentTimingWarning(t, startAt, deadlineAt, count, cadence, { change, original, zone } = {}) {
      const problem = dotsAssignmentFit(startAt, deadlineAt, count, cadence, original);
      if (!problem) return null;
      const minutes = problem.suggestion;
      return h('div', { className: 'da-stack' },
        h('div', { className: 'dots-banner', role: 'alert' },
          problem.single ? dotsLastStepWarning(t, problem, zone)
          : dotsText(t, 'At this interval the last step cannot start before the deadline. Shorten the interval or change the deadline.',
            'При таком интервале последний шаг не начнётся до срока. Сократите интервал или сдвиньте срок.')),
        change && minutes && h('div', { className: 'da-row' },
          dotsAssignmentButton(dotsText(t, 'Try ' + minutes + ' min', 'Подставить ' + minutes + ' мин'), () => change(minutes)),
          h('span', { className: 'dots-hint' }, dotsText(t, 'Draft only. Leave time for the work itself.',
            'Только в форме. Оставьте время и на работу.'))));
    }

    function DotsAssignmentEditor({ t, bots, botId, original, save, busy, onClose, zone: currentZone, chat, initial, store, snap, conflict }) {
      // datetime-local carries no offset. A settings refresh in another tab
      // must not reinterpret a draft or shift an unchanged saved instant.
      const [zone] = useState(currentZone);
      const tr = (en, ru) => dotsText(t, en, ru);
      const request = useRef(null);
      const [review, setReview] = useState(null);
      const [form, set] = useState(() => ({
        botId: original?.botId || botId || bots.find(b => b.status === 'active')?.id || bots[0]?.id || '',
        title: original?.title ?? '', objective: original?.objective ?? initial?.objective ?? '',
        excerpt: initial?.excerpt,
        criteria: original?.successCriteria?.join('\n') ?? initial?.criteria ?? '',
        start: dotsCivilMinute(original?.assignment.startAt, zone), deadline: dotsCivilMinute(original?.deadlineAt, zone),
        cadence: String(original?.assignment.cadenceMinutes ?? 1440),
        guidance: original?.assignment.guidance ?? '',
      }));
      const change = key => ev => {
        const value = ev.target.value;
        set(prev => ({ ...prev, [key]: value, ...(key === 'objective' && !value ? { excerpt: null } : {}) }));
      };
      // Keep references inside this editor. An assignment can also be open in a
      // second host surface, with the same translated field labels.
      const fields = useRef({});
      const field = (label, key, props = {}, type = 'input', options = []) =>
        h('label', { className: 'dots-field' }, h('span', { className: 'dots-label' }, label),
          h(type, { className: 'dots-' + type, 'aria-label': label, disabled: busy, value: form[key], onChange: change(key),
            ref: el => { fields.current[key] = el; }, ...props },
            ...options.map(([value, name]) => h('option', { key: value, value }, name))));
      const frozen = Boolean(original?.runIds.length);
      const fromChat = chat && !original;
      const deadlineInput = useRef(null);
      const commitment = initial?.commitment;
      const [manualDate, setManualDate] = useState(false);
      const day = fromChat && !manualDate && dotsCommitmentDayField(initial, form, zone);
      const enterTime = ev => {
        if (!day || busy || conflict) return;
        const time = ev.target.value;
        set(prev => {
          if (prev !== form || day !== dotsCommitmentDayField(initial, prev, zone)) return { ...prev };
          return { ...prev, deadline: time ? day + 'T' + time : '' };
        });
      };
      const preview = () => commitment ? dotsCommitmentDeadline(initial, form, zone) : dotsAssignmentDeadline(form, zone);
      const offer = fromChat && preview();
      const fillDeadline = () => {
        if (!offer || busy || conflict) return;
        // Never apply a stale button after an edit, expiry or midnight.
        const fresh = preview();
        set(prev => {
          if (prev !== form) return prev;
          if (fresh?.value !== offer.value) return { ...prev }; // Refresh the preview without writing a date.
          return { ...prev, deadline: offer.value };
        });
        deadlineInput.current?.focus();
      };
      const bot = bots.find(b => b.id === form.botId);
      const suggested = fromChat ? dotsAssignmentTitle(form.objective) : '';
      const title = form.title.trim() || suggested;
      const criteria = form.criteria.split('\n').map(s => s.trim()).filter(Boolean);
      const startAt = dotsAssignmentInstant(form.start, zone, original?.assignment.startAt);
      const deadlineAt = dotsAssignmentInstant(form.deadline, zone, original?.deadlineAt);
      const invalidTime = startAt === undefined || deadlineAt === undefined;
      const dateError = invalidTime || (deadlineAt && Date.parse(deadlineAt) <= Math.max(Date.now(), Date.parse(startAt) || 0));
      const criteriaError = criteria.length > 20 || new Set(criteria).size !== criteria.length || criteria.some(s => s.length > 240);
      const invalid = !bot ? ['botId', tr('Choose an available Dot', 'Выберите доступного бота')]
        : !title && !fromChat ? ['title', tr('Add a title', 'Введите название')]
        : !form.objective.trim() ? ['objective', tr('Add a goal', 'Укажите цель')]
        : form.objective.trim().length > 4000 ? ['objective', tr('Shorten the goal', 'Сократите цель')]
        : !criteria.length ? ['criteria', tr('Add at least one acceptance criterion', 'Добавьте хотя бы один критерий готовности')]
        : criteriaError ? ['criteria', tr('Review the acceptance criteria', 'Проверьте критерии готовности')]
        : dateError ? startAt === undefined ? ['start', tr('Check the start time', 'Проверьте время начала')]
            : ['deadline', tr('Check the deadline', 'Проверьте срок')]
        : !Number.isInteger(+form.cadence) || +form.cadence < 15 || +form.cadence > 43200
          ? ['cadence', tr('Enter 15 to 43,200 whole minutes', 'Введите целое число минут от 15 до 43 200')]
          : null;
      const valid = !busy && !conflict && !invalid && Boolean(title);
      const focusInvalid = () => {
        if (!invalid) return;
        const el = invalid[0] === 'deadline' ? deadlineInput.current : fields.current[invalid[0]];
        if (el && !el.disabled) {
          el.focus();
          el.scrollIntoView?.({ block: 'center', behavior: 'instant' });
        }
      };
      const suspended = bot?.status !== 'active' || snap?.globalPaused || snap?.pausedBots?.includes(form.botId) || snap?.settings?.dotsEnabled === false;
      const submit = activate => {
        if (!valid || (activate && (commitment || suspended || (fromChat && review !== zone)))) return;
        if (deadlineAt && Date.parse(deadlineAt) <= Date.now()) {
          set(prev => ({ ...prev })); // A review can stay open past the deadline.
          return;
        }
        if (!original) {
          const key = JSON.stringify([form, activate, zone]);
          if (request.current?.key !== key) request.current = {
            key, id: globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2).padStart(12, '0'),
          };
        }
        return save(original, original ? 'edit' : 'create', {
          ...(!original ? { requestKey: request.current.id } : {}),
          ...(form.excerpt ? { excerpt: form.excerpt } : {}),
          botId: form.botId, title, objective: form.objective.trim(), successCriteria: criteria,
          cadenceMinutes: +form.cadence, activate, guidance: form.guidance.trim(),
          startAt, deadlineAt,
        });
      };
      const presets = [[60, tr('Hourly', 'Каждый час')], [360, tr('Every 6 h', 'Каждые 6 ч')],
        [1440, tr('Daily', 'Раз в сутки')], [10080, tr('Weekly', 'Раз в неделю')]];
      if (fromChat && review === zone && bot) {
        return h('section', { className: 'dots-card da-stack' },
          dotsAssignmentZoneNotice(t, zone, currentZone),
          h(DotsAssignmentReview, { t, bot, title, objective: form.objective.trim(), criteria,
            guidance: form.guidance.trim(), startAt, deadlineAt, cadence: +form.cadence, zone }),
          commitment ? h('span', { className: 'dots-hint' }, tr('Saving this draft does not start work.',
            'Сохранение черновика не запустит работу.'))
            : suspended && h('span', { className: 'dots-hint' }, tr('Runs paused. You can save a draft.', 'Запуски приостановлены. Можно сохранить черновик.')),
          dateError && h('span', { role: 'alert' }, tr('Change the deadline before scheduling.', 'Перед запуском измените срок.')),
          h('div', { className: 'da-row' },
            !commitment && dotsAssignmentButton(tr('Confirm schedule', 'Подтвердить запуск'), () => submit(true), !valid || suspended, 'dots-btn-primary'),
            dotsAssignmentButton(tr('Save draft', 'В черновики'), () => submit(false), !valid, commitment ? 'dots-btn-primary' : ''),
            dotsAssignmentButton(tr('Back', 'Назад'), () => setReview(null), busy)));
      }
      return h('section', { className: 'dots-card da-stack' },
        h('strong', null, original ? tr('Edit assignment', 'Изменить поручение') : tr('New assignment', 'Новое поручение')),
        field(tr('Dot', 'Исполнитель'), 'botId', { disabled: Boolean(busy || original || botId) }, 'select', bots.map(b => [b.id, b.name])),
        fromChat && !form.objective && h(DotsAssignmentPicker, { store, snap, botId, t, set, disabled: busy }),
        commitment && h('div', { className: 'dots-hint', role: 'status' }, tr(
          'Check the goal and deadline. This saves a draft. You can schedule it later from Details.',
          'Проверьте цель и срок. Сохранится черновик. Запуск можно будет подтвердить в разделе «Подробнее».')),
        fromChat && form.excerpt && !commitment && h('div', { className: 'dots-hint', role: 'status' },
          tr('Edit the copied text to state the goal. Clear the field to choose another message.',
            'Уточните цель в скопированном тексте. Чтобы выбрать другую реплику, очистите поле.')),
        !fromChat && field(tr('Title', 'Название'), 'title', { maxLength: 200, autoFocus: true, required: true }),
        field(tr('Goal and constraints', 'Цель и ограничения'), 'objective', { rows: 3, maxLength: 4000, required: true, disabled: busy || frozen,
          autoFocus: Boolean(fromChat),
          placeholder: tr('What should be ready by the end?', 'Какой результат нужен в конце?') }, 'textarea'),
        form.objective.trim().length > 4000 && h('span', { role: 'alert' }, tr('Shorten the goal to 4,000 characters.', 'Сократите цель до 4 000 знаков.')),
        fromChat && field(tr('Title (optional)', 'Название (необязательно)'), 'title', { maxLength: 200, placeholder: suggested }),
        field(tr('Acceptance criteria · one per line', 'Критерии готовности · каждый с новой строки'), 'criteria',
          { rows: 3, maxLength: 4820, required: true, disabled: busy || frozen, placeholder: tr(
            'Give at least one. For example, “The report lists sources and conclusions.”',
            'Нужен хотя бы один. Например, «В отчёте указаны источники и выводы»') }, 'textarea'),
        criteriaError ? h('span', { role: 'alert' }, tr('Use up to 20 distinct criteria of up to 240 characters each.', 'До 20 разных критериев, не больше 240 знаков на каждый.')) : null,
        frozen ? h('div', { className: 'dots-hint' }, tr('Original criteria are preserved once work starts. Use guidance to clarify.', 'После первого запуска исходные критерии сохранятся. Добавьте уточнение ниже.')) : null,
        field(tr('Guidance for the next steps (optional)', 'Уточнение для следующих шагов (необязательно)'), 'guidance',
          { rows: 2, maxLength: 1000 }, 'textarea'),
        h('div', { className: 'da-fields' },
          field(tr('Start · blank for now', 'Начало · можно сразу'), 'start', { type: 'datetime-local' }),
          day ? field(tr('Deadline time (optional)', 'К какому времени (необязательно)'), 'deadline', {
            type: 'time', value: form.deadline.slice(11), ref: deadlineInput, onChange: enterTime,
            title: dotsCommitmentDate(commitment, t) + ' · ' + zone,
          }) : field(tr('Deadline (optional)', 'Срок (необязательно)'), 'deadline', { type: 'datetime-local', ref: deadlineInput })),
        day && h('div', { className: 'da-row' },
          h('span', { className: 'dots-hint', role: 'status' },
            tr('Check the day · ', 'Сверьте день · ') + dotsCommitmentDate(commitment, t),
            !form.deadline && h('div', null, tr('No time was given. Enter just the time or leave the deadline blank.',
              'Время не указано. Введите только время или оставьте срок пустым.'))),
          dotsAssignmentButton(tr('Change date', 'Изменить дату'), () => {
            setManualDate(true);
            deadlineInput.current?.focus();
          }, busy || conflict)),
        dateError ? h('div', { role: 'alert' }, invalidTime
          ? tr('Choose another time. This minute is missing or repeated in the selected time zone.',
            'Выберите другое время. В этом часовом поясе такая минута пропущена или повторяется.')
          : tr('The deadline must follow the start and be in the future.', 'Срок должен быть позже начала и текущего времени.')) : null,
        dotsAssignmentZoneNotice(t, zone, currentZone),
        h('div', { className: 'dots-hint' }, tr('Time zone', 'Часовой пояс') + ' · ' + zone,
          fromChat && !day && (offer
            ? tr(' · The suggestion only fills the deadline field.', ' · Подсказка заполнит только поле срока.')
            : !form.deadline && !form.excerpt && /(?:к завтрашнему дню|до завтра|by tomorrow)[.!]?\s*$/iu.test(form.objective)
            ? tr(' · Set dates here. For a suggestion, include a time in the goal, e.g. “by tomorrow 5pm”.',
              ' · Укажите даты здесь. Для подсказки добавьте в цель время, например «завтра к 18:30».')
            : tr(' · Set dates here, even if the goal mentions them.', ' · Укажите даты здесь, даже если упомянули их в тексте.'))),
        offer && h('div', { className: 'da-row' },
          dotsAssignmentButton(tr('Use deadline from goal · ', 'Подставить срок из цели · ') + dotsAssignmentFullTime(offer.instant, t, zone),
            fillDeadline, busy || conflict)),
        h('div', { className: 'da-row' },
          ...presets.map(([n, label]) => h('button', { type: 'button', key: n, disabled: busy,
            className: 'dots-btn dots-btn-sm' + (Number(form.cadence) === n ? ' dots-btn-primary' : ''),
            'aria-pressed': Number(form.cadence) === n, onClick: () => set(prev => ({ ...prev, cadence: String(n) })) }, label))),
        field(tr('Minutes between steps · 15 to 43,200', 'Интервал между шагами в минутах · от 15 до 43 200'),
          'cadence', { type: 'number', min: 15, max: 43200, step: 1, required: true }),
        !dateError && !criteriaError && dotsAssignmentTimingWarning(t, startAt, deadlineAt,
          frozen ? original.steps.filter(s => s.status !== 'done').length : criteria.length, +form.cadence, {
            original, zone,
            change: !busy && !conflict && !frozen && !original?.assignment.history?.some(e => ['deferred', 'progress', 'submitted'].includes(e.outcome))
              ? minutes => set(prev => ({ ...prev, cadence: String(minutes) })) : null,
          }),
        !original && suspended && h('span', { className: 'dots-hint' }, tr('Runs paused. You can save a draft.', 'Запуски приостановлены. Можно сохранить черновик.')),
        h('div', { className: 'dots-hint' }, fromChat ? tr(
          'One criterion per step. No model calls until you confirm scheduling. Use plain text without links, contacts or secrets.',
          'Один критерий — один шаг. До подтверждения запуска модель не вызывается. Нужен текст без ссылок, контактов и секретов.') : tr(
          'While Dots is running, each check works on one criterion using allowed read access and the Dot’s budget. Review the evidence here. Keep passwords out of this form.',
          'Пока Dots запущен, бот проверяет по одному критерию за раз в пределах бюджета и прав на чтение. Результаты появятся здесь. Не вводите пароли.')),
        invalid && !busy && !conflict && h('div', { className: 'da-row' },
          invalid[0] === 'botId' && (original || botId)
            ? h('span', { className: 'dots-hint', role: 'status' }, tr('This Dot is unavailable.', 'Этот бот недоступен.'))
            : dotsAssignmentButton(invalid[1], focusInvalid, false)),
        h('div', { className: 'dots-actions' },
          fromChat ? dotsAssignmentButton(tr('Review', 'Проверить условия'), () => setReview(zone), !valid, 'dots-btn-primary')
            : dotsAssignmentButton(original ? tr('Save changes', 'Сохранить') : tr('Schedule', 'Запланировать'),
              () => submit(!original), !valid || (!original && suspended), 'dots-btn-primary'),
          !original && !commitment ? dotsAssignmentButton(tr('Save draft', 'В черновики'), () => submit(false), !valid) : null,
          dotsAssignmentButton(chat ? tr('Discard changes', 'Отменить изменения') : tr('Close', 'Закрыть'), onClose, busy, 'dots-btn-ghost')),
        conflict && h('div', { role: 'alert' }, tr(
          'This assignment changed elsewhere. Keep a copy of your edits before reopening the latest version.',
          'Поручение уже изменили. Скопируйте нужные правки и откройте последнюю версию.')));
    }

    function DotsAssignmentRow({ mission: m, rowId, bot, t, open, onToggle, onEdit, save, busy, suspended, zone }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [action, setAction] = useState('');
      const [until, setUntil] = useState('');
      const [pauseZone, setPauseZone] = useState(zone);
      // Drafts belong only to this expanded assignment revision. The API
      // accepts one zero-based step index and its own comment per request.
      const [feedback, setFeedback] = useState({});
      const [step, setStep] = useState(0);
      const revisionInput = useRef(null);
      const a = m.assignment;
      const active = m.status === 'active';
      const closed = ['completed', 'cancelled'].includes(m.status);
      const finished = m.steps.filter(s => s.status === 'done').length;
      const reviewing = !closed && finished === m.steps.length;
      const paused = suspended || bot?.status !== 'active';
      const expired = m.deadlineAt && Date.parse(m.deadlineAt) <= Date.now();
      const incomplete = !active && !closed && !reviewing;
      const label = key => dotsAssignmentLabel(key, t);
      const when = iso => formatDateTime(iso, t, zone);
      const pauseUntil = action === 'pause' ? dotsAssignmentInstant(until, pauseZone) : null;
      const badPause = action === 'pause' && until && (!pauseUntil || Date.parse(pauseUntil) <= Date.now()
        || (m.deadlineAt && Date.parse(pauseUntil) >= Date.parse(m.deadlineAt)));
      const reset = () => { setAction(''); setFeedback({}); setUntil(''); };
      useEffect(() => {
        if (action !== 'return') return;
        if (!open) { reset(); return; }
        const input = revisionInput.current;
        input?.focus({ preventScroll: true });
        input?.closest('.da-revision')?.scrollIntoView?.({ block: 'nearest' });
      }, [action, step, open]);
      const confirm = (kind, body) => save(m, kind, body).then(ok => { if (ok) reset(); });
      const btn = (name, fn, disabled, style) => dotsAssignmentButton(name, fn, busy || disabled, style);
      const number = finished + '/' + m.steps.length;
      const conflict = open && !paused && dotsAssignmentConflict(m);
      const cadence = a.cadenceMinutes;
      const interval = cadence % 1440 === 0 ? (cadence / 1440) + tr(' d', ' дн.')
        : cadence % 60 === 0 ? (cadence / 60) + tr(' h', ' ч') : cadence + tr(' min', ' мин');
      const actionLabel = action === 'cancel' ? tr('Cancel assignment and stop work?', 'Отменить поручение и остановить работу?')
        : tr('Resume at (optional)', 'Возобновить в указанное время (необязательно)');
      const revision = (s, i) => {
        if (closed || a.inFlight || s.status !== 'done') return null;
        if (action !== 'return' || step !== i) return btn(tr('Request revision', 'Вернуть на доработку'), () => {
          setStep(i); setAction('return');
        }, false, 'dots-btn-ghost');
        const text = feedback[i] || '';
        const otherDrafts = Object.keys(feedback).some(key => Number(key) !== i && feedback[key].trim());
        return h('div', { className: 'da-stack da-revision', style: { marginTop: 8 } },
          h('label', { className: 'dots-field' },
            h('strong', null, tr('Step ', 'Шаг ') + (i + 1) + ' · ' + s.title),
            tr('What needs revising?', 'Что нужно исправить?'),
            h('textarea', { className: 'dots-textarea', ref: revisionInput, rows: 2, maxLength: 1000,
              autoComplete: 'off', disabled: busy, value: text,
              onChange: ev => setFeedback({ ...feedback, [i]: ev.target.value }) })),
          m.steps.slice(i + 1).some(next => next.status === 'done') && h('div', { className: 'dots-hint' },
            tr('Later results stay as submitted. Request a revision for any that depend on this step.',
              'Результаты следующих шагов останутся прежними. Если они зависят от этой правки, верните их на доработку отдельно.')),
          otherDrafts && h('div', { className: 'dots-hint', role: 'status' },
            tr('Only this comment will be sent. Sending it or leaving the editor clears the other drafts.',
              'Отправится только этот комментарий. При отправке или выходе из формы остальные черновики удалятся.')),
          h('div', { className: 'dots-actions' },
            btn(tr('Return and pause', 'Вернуть и приостановить'), () => confirm('return', { stepIndex: i, guidance: text.trim() }),
              !text.trim(), 'dots-btn-primary'),
            btn(tr('Back', 'Назад'), reset)));
      };
      return h('article', { id: rowId, tabIndex: -1, className: 'dots-card da-stack' },
        h('div', { className: 'da-row' },
          h('button', { type: 'button', className: 'da-open da-grow', 'aria-expanded': open, onClick: onToggle },
            h('span', { className: 'da-title' }, m.title),
            h('span', { className: 'dots-hint' }, [bot?.name || m.botId, number, a.source === 'proposal' && !a.activatedAt
              ? tr('Proposed by Dot', 'Предложено ботом') : ''].filter(Boolean).join(' · '))),
          h('span', { className: 'da-status', role: 'status' }, dotsAssignmentStatus(m, t)),
          btn(open ? tr('Collapse', 'Свернуть') : tr('Details', 'Подробнее'), onToggle, false, 'dots-btn-ghost')),
        h('div', { className: 'da-progress', role: 'progressbar', 'aria-label': tr('Submitted criteria', 'Критерии с результатом'),
          'aria-valuemin': 0, 'aria-valuemax': m.steps.length, 'aria-valuenow': finished },
          h('div', { style: { width: (100 * finished / m.steps.length) + '%' } })),
        !open && a.latestNote ? h('div', { className: 'da-preview da-note' }, a.latestNote) : null,
        !open && !a.latestNote ? h('div', { className: 'da-preview da-note' }, m.objective) : null,
        !closed ? h('div', { className: 'da-row dots-hint' },
          m.nextCheckAt ? h('span', null, tr('Next step · ', 'Следующий шаг · ') + when(m.nextCheckAt)) : null,
          a.pauseUntil ? h('span', null, tr('Paused until ', 'На паузе до ') + when(a.pauseUntil)) : null,
          m.deadlineAt ? h('span', null, tr('Due · ', 'Срок · ') + when(m.deadlineAt)) : null,
          active && paused ? h('span', null, tr('Runs paused in Dots', 'Запуски приостановлены в Dots')) : null,
          !reviewing && expired ? h('span', null, tr('Extend the deadline before resuming.', 'Перед продолжением продлите срок.')) : null) : null,
        open ? h('div', { className: 'da-stack' },
          conflict && h('div', { className: 'dots-banner' }, conflict.single ? dotsLastStepWarning(t, conflict, zone) : tr(
            'Last step starts no earlier than ' + when(new Date(conflict.earliest).toISOString()) + '. Edit the interval or deadline.',
            'Последний шаг начнётся не раньше ' + when(new Date(conflict.earliest).toISOString()) + '. Измените интервал или срок.')),
          h('div', { className: 'da-note' }, m.objective),
          a.guidance ? h('div', { className: 'da-note' }, tr('Guidance · ', 'Уточнение · ') + a.guidance) : null,
          h('div', { className: 'dots-hint' }, [
            tr('Start · ', 'Начало · ') + when(a.startAt), tr('Interval · ', 'Интервал · ') + interval,
            tr('Runs · ', 'Запуски · ') + (a.runCount ?? m.runIds.length), m.totalUsdSpent ? '$' + Number(m.totalUsdSpent).toFixed(4) : '',
          ].filter(Boolean).join('   /   ')),
          reviewing ? h('div', { className: 'dots-banner' }, tr(
            'Review each result and its references. The Dot’s report has not been independently verified.',
            'Проверьте результаты и ссылки. Бот подготовил отчёт, независимой проверки не было.')) : null,
          ...m.steps.map((s, i) => h('div', { className: 'da-step', key: s.id, 'data-submitted': s.status === 'done' },
            h('div', { className: 'da-row' },
              h('strong', { className: 'da-grow' }, (i + 1) + '. ' + s.title),
              h('span', { className: 'dots-hint' }, s.status === 'done' ? tr('Submitted', 'Есть результат')
                : s.status === 'blocked' ? tr('Blocked', 'Нужно уточнение')
                : s.status === 'in_progress' ? tr('In progress', 'В работе') : tr('Pending', 'В очереди'))),
            a.revisionNotes?.[i] && h('div', { className: 'da-note' }, tr('Revision request · ', 'Комментарий к доработке · ') + a.revisionNotes[i]),
            s.checkpointNote ? h('div', { className: 'da-note' }, s.checkpointNote) : null,
            ...s.artifactRefs.map(ref => h('div', { key: ref, className: 'dots-hint' }, ref)),
            revision(s, i))),
          !closed && action === 'activate' && bot ? h('div', { className: 'da-stack' },
            h(DotsAssignmentReview, { t, bot, title: m.title, objective: m.objective, criteria: m.successCriteria,
              guidance: a.guidance, startAt: a.startAt, deadlineAt: m.deadlineAt, cadence, zone }),
            h('div', { className: 'da-row' },
              btn(tr('Confirm schedule', 'Подтвердить запуск'), () => confirm('activate'), paused || expired, 'dots-btn-primary'),
              btn(tr('Back', 'Назад'), () => setAction(''))))
          : !closed && (action === 'pause' || action === 'cancel') ? h('div', { className: 'da-stack' },
            h('label', { className: 'dots-field' }, actionLabel,
              action === 'pause' ? h('input', { className: 'dots-input', type: 'datetime-local', value: until, onChange: ev => setUntil(ev.target.value) }) : null),
            action === 'pause' && dotsAssignmentZoneNotice(t, pauseZone, zone),
            action === 'pause' ? h('div', { className: 'dots-hint', role: badPause ? 'alert' : undefined },
              pauseZone, badPause ? tr(' · Choose an unambiguous future time before the deadline.',
                ' · Выберите однозначное время в будущем до окончания срока.') : null) : null,
            h('div', { className: 'dots-actions' },
              btn(action === 'cancel' ? tr('Confirm cancellation', 'Подтвердить отмену') : tr('Pause', 'Приостановить'),
                () => confirm(action, pauseUntil ? { pauseUntil } : {}), badPause,
                action === 'cancel' ? 'dots-btn-danger' : 'dots-btn-primary'),
              btn(tr('Back', 'Назад'), () => setAction('')))) : null,
          !closed && !action ? h('div', { className: 'dots-actions' },
            reviewing ? btn(tr('Accept result', 'Принять результат'), () => confirm('accept'), false, 'dots-btn-primary') : null,
            active && !a.inFlight ? btn(tr('Run one step', 'Выполнить шаг'), () => confirm('run'),
              paused || expired || Date.parse(a.startAt) > Date.now(), 'dots-btn-primary') : null,
            incomplete ? btn(m.status === 'draft' ? tr('Review and schedule', 'Проверить и запланировать') : tr('Resume', 'Продолжить'),
              () => m.status === 'draft' ? setAction('activate') : confirm('resume'), paused || expired, 'dots-btn-primary') : null,
            active ? btn(tr('Pause…', 'На паузу…'), () => { setUntil(''); setPauseZone(zone); setAction('pause'); }) : null,
            !a.inFlight ? btn(tr('Edit', 'Изменить'), onEdit) : null,
            btn(tr('Cancel assignment', 'Отменить поручение'), () => setAction('cancel'), false, 'dots-btn-danger')) : null,
          h('details', null,
            h('summary', { className: 'dots-hint' }, tr('Recent history', 'Последние изменения')),
            h('ol', { className: 'da-history' }, ...a.history.slice().reverse().map((entry, i) =>
              h('li', { key: i }, h('div', null, when(entry.at) + ' · ' + label(entry.outcome)),
                entry.note ? h('div', { className: 'da-note' }, entry.note) : null,
                entry.runId ? h('div', { className: 'dots-hint' }, entry.runId) : null))))) : null);
    }

    function DotsAssignments({ store, snap, t, botId = null, focusMissionId = null, focusRequest, createRequest = 0, chat = null }) {
      const { zone } = dotsCalendar(snap.settings?.defaultTimezone);
      const tr = (en, ru) => dotsText(t, en, ru);
      const [editor, setEditor] = useState(null);
      const [selected, setSelected] = useState(focusMissionId);
      const [archive, setArchive] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const pending = useRef(false);
      const rowId = id => (chat ? 'dots-chat-assignment-' : 'dots-assignment-') + id;
      const bots = (snap.bots || []).filter(b => b.status !== 'archived' && (!botId || b.id === botId));
      const assignments = (snap.missions || []).filter(m => m.assignment && (!botId || m.botId === botId));
      const closed = m => ['cancelled', 'completed'].includes(m.status);
      const open = assignments.filter(m => !closed(m));
      const previous = assignments.filter(closed);
      useEffect(() => {
        setSelected(null);
        setEditor(chat?.command ? { initial: chat.command } : null);
        setError('');
        setArchive(false);
        if (chat && store.loadMissions) void store.loadMissions(botId).catch(() => {
          setError(tr('Could not refresh assignments.', 'Не удалось обновить поручения.'));
        });
      }, [botId]);
      useEffect(() => { if (createRequest && !editor && !pending.current) { setEditor({}); setError(''); } }, [createRequest]);
      useEffect(() => {
        if (!focusMissionId) return;
        setSelected(focusMissionId);
        setArchive(previous.some(m => m.id === focusMissionId));
      }, [focusMissionId, focusRequest]);
      useEffect(() => {
        if (!selected || typeof document === 'undefined') return;
        const row = document.getElementById?.(rowId(selected));
        row?.focus?.({ preventScroll: true });
        row?.scrollIntoView?.({ block: 'nearest' });
      }, [selected, focusRequest]);
      const save = async (mission, action, changes = {}) => {
        if (pending.current) return false;
        if (chat && ['create', 'edit', 'return'].includes(action)) changes = { ...changes, chatDraft: true };
        pending.current = true;
        const generation = store.generation;
        setBusy(true);
        setError('');
        try {
          const result = await store.api('/api/proactive-bots/autonomy', {
            method: 'POST', body: { area: 'assignments', action, missionId: mission?.id, expectedRevision: mission?.revision, ...changes },
          });
          const item = result?.mission;
          if (store.disposed || generation !== store.generation) return false;
          if (!item?.assignment) throw new Error();
          store.setState(prev => {
            const latest = prev.missions.find(m => m.id === item.id);
            return latest?.revision > item.revision ? prev : { ...prev, missions: upsertById(prev.missions, item, true) };
          });
          setEditor(null);
          if (action === 'create' && editor?.initial) chat?.onCreated?.();
          setArchive(closed(store.state.missions.find(m => m.id === item.id) || item));
          setSelected(item.id);
          return true;
        } catch (e) {
          if (store.disposed || generation !== store.generation) return false;
          setError(e?.status === 409 && changes.excerpt ? tr('The source changed or is protected. Clear the goal to choose again.',
              'Сообщение изменилось или защищено. Очистите цель, чтобы выбрать заново.')
            : e?.status === 409 ? tr('This assignment changed. Reopen it to see the latest version.', 'Поручение изменилось. Откройте его заново, чтобы увидеть новую версию.')
            : e?.status === 403 ? tr('Check the Dot’s status and permissions.', 'Проверьте статус бота и разрешения.')
            : e?.status === 400 && changes.chatDraft ? tr('Check the dates and criteria. Remove links, contacts, private text and commands.',
              'Проверьте сроки и критерии. Уберите ссылки, контакты, закрытые данные и команды.')
            : e?.status === 400 ? tr('Check the dates, criteria and text. Remove any credentials.', 'Проверьте даты, критерии и текст. Уберите данные для входа.')
            : tr('Could not confirm the change. Refresh before retrying.', 'Изменение не подтверждено. Обновите список перед повтором.'));
          if (store?.loadMissions) await store.loadMissions().catch(() => {});
          return false;
        } finally { pending.current = false; setBusy(false); }
      };
      const content = h('section', { className: 'dots-assignments', 'aria-label': tr('Assignments', 'Поручения') },
        !chat && h('style', null, assignmentCss),
        chat && !editor && typeof DotsAnticipation === 'function' && h(DotsAnticipation, {
          store, snap, t, botId, onOpenAssignment: id => {
            setSelected(id);
            document.getElementById?.(rowId(id))?.focus();
            return true;
          },
        }),
        h('div', { className: 'dots-card-head' },
          (!chat || !editor) && h('strong', { className: 'dots-card-title' }, (chat ? tr('Open', 'Открытые') : tr('Assignments', 'Поручения')) + (open.length ? ' · ' + open.length : '')),
          !editor && bots.length ? dotsAssignmentButton(tr('New assignment', 'Новое поручение'), () => {
            setEditor({}); setError('');
          }, busy, 'dots-btn-primary') : null),
        bots.length === 0 ? h('span', { className: 'dots-hint' }, tr('Create a Dot to give it an assignment.', 'Создайте бота, чтобы дать ему поручение.')) : null,
        !editor && !open.length && bots.length ? h('span', { className: 'dots-hint' }, tr(
          'Give a Dot a goal and criteria. It can work in stages and keep the results here between restarts.',
          'Укажите цель и критерии. Бот будет работать поэтапно, результаты сохранятся здесь даже после перезапуска.')) : null,
        chat && !editor && h('span', { className: 'dots-hint' }, tr(
          'You can also type “make this an assignment” in chat to open a draft.',
          'Можно написать в чате «в работу» или «поставь это поручением». Откроется черновик.')),
        editor && bots.length ? h(DotsAssignmentEditor, { key: editor.id || 'new', t, bots, botId, zone, chat, initial: editor.initial, snap, store,
          conflict: editor.id && !assignments.some(m => m.id === editor.id && m.revision === editor.revision),
          original: editor.id ? editor : null, save, busy, onClose: () => { setEditor(null); setError(''); } }) : null,
        error ? h('div', { className: 'dots-banner dots-banner-error', role: 'alert' }, error) : null,
        ...(chat && editor ? [] : [...open, ...(archive ? previous : [])]).map(m => h(DotsAssignmentRow, {
          // A confirmation applies only to the exact version the owner saw.
          key: m.botId + ':' + m.id + ':' + m.revision, rowId: rowId(m.id), mission: m, bot: bots.find(b => b.id === m.botId), t, zone, open: selected === m.id,
          onToggle: () => setSelected(selected === m.id ? null : m.id),
          onEdit: () => { setError(''); setEditor(m); }, save, busy: busy || Boolean(editor),
          suspended: snap.globalPaused || snap.settings?.dotsEnabled === false || snap.pausedBots?.includes?.(m.botId),
        })),
        previous.length && !(chat && editor) ? dotsAssignmentButton((archive ? tr('Hide history', 'Скрыть историю') : tr('Past assignments', 'Прошлые поручения')) + ' · ' + previous.length,
          () => setArchive(!archive), false, 'dots-btn-ghost') : null);
      if (!chat) return content;
      return bots[0] ? h(DotsAssignmentDialog, { bot: bots[0], t, busy, editing: Boolean(editor), onClose: chat.onClose }, content) : null;
    }

    function DotsAutonomySettings({ store, snap, t }) {
      return h(Fragment, null,
        h('section', { className: 'dots-card' }, h(DotsInitiative, { store, snap, t })),
        typeof DotsSources === 'function' && h(DotsSources, { store, snap, t }),
        h(DotsDreams, { store, snap, t }));
    }

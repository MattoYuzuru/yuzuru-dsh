    // The sample shares its storage format with edited skills and with
    // recordings that include extra owner notes. Only the complete built-in
    // example can supply values. Never infer defaults from the parameter IDs.
    function diveSampleValues(skill, version) {
      if (skill.source !== 'demo' || version.number !== 1 || version.reason !== 'recording'
          || version.steps.length !== 4 || version.params.join(',') !== 'value1,value2,value3') return null;
      const ru = version.steps[0].text === 'Открыть отчёт {{value1}}';
      const sample = ru
        ? ['Открыть отчёт {{value1}}', 'Выбрать период {{value2}}', 'Проверить итог по поставкам', 'Экспортировать отчёт в {{value3}}']
        : ['Open the {{value1}} report', 'Filter by {{value2}}', 'Review the total deliveries', 'Export the report as {{value3}}'];
      if (version.title !== sample[0] || version.trigger !== sample[0] ||
          version.steps.some((step, i) => step.text !== sample[i] || step.app !== 'Numbers' || step.origin !== 'note')) return null;
      return { value1:ru ? 'Поставки' : 'Deliveries', value2:ru ? 'май' : 'May', value3:'PDF' };
    }

    // Presentation only. Keep the original token in every request.
    // A free-form slot is explained by its use, without guessing
    // the subject, unit or value from a word that happens to be nearby.
    function diveSkillGuide(skill, t, version = skill.version) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const sample = diveSampleValues(skill, version);
      // Only a verified recording gets example values or the sample check.
      // A server-verified correction inherits just the fixed UI labels.
      const report = !!sample || (skill.source === 'demo' && version.reason === 'correction' && version.reportLabels === true);
      const names = new Map(report ? [
        ['value1', tr('Report name', 'Название отчёта')], ['value2', tr('Period', 'Период')],
        ['value3', tr('Export format', 'Формат экспорта')],
      ] : [
        ['query', tr('Search query', 'Поисковый запрос')], ['filter', tr('Filter', 'Фильтр')],
        ['format', tr('Format', 'Формат')], ['item', tr('Item', 'Объект')],
        ['file', tr('File', 'Файл')], ['recipient', tr('Recipient', 'Получатель')],
      ]);
      const labels = new Map(), tokens = new Map();
      const template = [version.title, version.trigger, version.outcome, ...version.steps.map(s => s.text)].join('\n');
      for (const [i, key] of version.params.entries()) {
        const fromWindow = version.steps.some(step => ['mark','frame'].includes(step.origin) && step.text.includes('{{' + key + '}}'));
        const named = (report || fromWindow) && names.get(key);
        const base = named || (/^(?:value|arg)\d+$/u.test(key) ? tr('Field ', 'Поле ') + (i + 1) : key);
        // A literal [name] or another translated label must never become
        // a different parameter when a correction is saved.
        let label = base, suffix = 2;
        while (tokens.has(label) || template.includes('[' + label + ']')) label = base + ' (' + suffix++ + ')';
        labels.set(key, label);
        tokens.set(label, '{{' + key + '}}');
      }
      const readable = (text, gap) => text.replace(/\{\{([\p{L}][\p{L}\d_]{0,23})\}\}/gu,
        (_, key) => key === gap ? '___' : '[' + (labels.get(key) || key) + ']');
      const encode = text => text.replace(/\[([^\[\]]+)\]/gu, (literal, label) => tokens.get(label) || literal);
      const title = report ? tr('Deliveries report', 'Отчёт по поставкам') : readable(version.title);
      const check = sample && tr('Check the file format. Compare the name, period and total with the original report.',
        'Проверьте формат файла. Сверьте название, период и итог с исходным отчётом.');
      const field = key => {
        const slot = '{{' + key + '}}';
        const includes = text => text.includes(slot);
        const steps = version.steps.flatMap((step, i) => includes(step.text) ? [i + 1] : []);
        const source = steps.length ? version.steps[steps[0] - 1].text
          : [version.title, version.trigger, version.outcome].find(includes);
        const where = steps.length ? (steps.length === 1 ? tr('Step ', 'Шаг ') : tr('Steps ', 'Шаги ')) + steps.join(', ')
          : includes(version.title) ? tr('Title', 'Название') : includes(version.trigger)
            ? tr('Use when', 'Когда применять') : tr('Expected result', 'Ожидаемый результат');
        const context = readable(source, key);
        const at = readable(source.slice(0, source.indexOf(slot))).length;
        const excerpt = (at > 52 ? '…' : '') + context.slice(Math.max(0, at - 52), at + 55) + (context.length > at + 55 ? '…' : '');
        const name = labels.get(key);
        return { name, where, excerpt };
      };
      return { sample, report, title, labels, readable, encode, field, check };
    }

    function diveChangedSteps(t, numbers) {
      return (numbers.length === 1 ? dotsText(t, 'Changed step ', 'Исправлен шаг ')
        : dotsText(t, 'Changed steps ', 'Исправлены шаги ')) + numbers.join(', ');
    }

    function DotsDiveFields({ version, guide, t, params, change, disabled }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      if (!version.params.length) return null;
      const fields = version.params.map(key => {
        const { name, where, excerpt } = guide.field(key);
        return h('label', { key, className:'dots-field dots-label', style:{ overflowWrap:'anywhere' } },
          h('span', null, h('strong', null, name), ' · ', where),
          !guide.sample && h('span', { className:'dots-hint' }, excerpt),
          h('input', { className:'dots-input', value:Object.hasOwn(params, key) ? params[key] : '',
            style:{ minWidth:0, marginTop:'auto', boxSizing:'border-box' }, maxLength:100, autoComplete:'off', disabled,
            placeholder:tr('Optional', 'Необязательно'), 'data-dive-param':key,
            'aria-label':[name, where, ...(!guide.sample ? [excerpt] : [])].join(' · '),
            onChange:e => change({ ...params, [key]:e.target.value }) }));
      });
      return h('div', { style:{ display:'grid', gap:10,
        gridTemplateColumns:'repeat(auto-fit, minmax(min(100%, 172px), 1fr))' } }, ...fields);
    }

    // Both entry points must practice exactly the approved template, even
    // while the library is showing the newer, unapproved correction.
    function diveApprovedSkill(skill) {
      if (skill.approved === true && !skill.withheld && skill.version) return skill;
      if (!skill.published?.version || skill.published.withheld) return null;
      const { id, revision, source, updatedAt, published } = skill;
      return { id, revision, source, updatedAt, version:published.version, pendingCorrection:true };
    }

    // DeepDive drafts are local owner data. Do not copy them into the shared
    // snapshot, chat history or localStorage. Remount all inputs on bot change.
    function DotsDiveLearning({ store, t, botId, refreshKey, practice, editing, setEditing }) {
      if (!botId) return h('div', { className: 'dots-hint' },
        dotsText(t, 'Choose a Dot to review skills.', 'Выберите бота для просмотра навыков.'));
      return h(DotsDiveLibrary, { key: botId, botId, refreshKey, store, t, practice, editing, setEditing });
    }

    function DotsDiveLibrary({ store, t, botId, refreshKey, practice, editing, setEditing }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [skills, setSkills] = useState(null);
      const [selected, setSelected] = useState(null);
      const [error, setError] = useState('');
      const seq = useRef(0);
      const opened = useRef(null);
      const picker = useRef(null);
      const focus = useRef(null);
      const path = '/api/proactive-bots/dive';
      const load = async () => {
        const id = ++seq.current;
        try {
          const data = await store.api(path + '?skills=1&botId=' + encodeURIComponent(botId));
          if (!Array.isArray(data?.skills)) throw new Error();
          if (seq.current !== id) return;
          setSkills(data.skills);
          setError('');
          // A save can match an existing skill or yield several drafts. Open
          // only an ID returned by that save in this bot's library, once.
          if (refreshKey?.botId === botId && opened.current !== refreshKey && Array.isArray(refreshKey.ids)) {
            const first = refreshKey.ids.find(key => data.skills.some(skill => skill.id === key));
            if (first) {
              opened.current = refreshKey;
              focus.current = first;
              setSelected(first);
            }
          }
        } catch {
          if (seq.current === id) setError(tr('Could not load skills.', 'Не удалось загрузить навыки.'));
        }
      };
      useEffect(() => { void load(); return () => { seq.current++; }; }, [store, refreshKey]);
      useEffect(() => {
        if (!focus.current || focus.current !== selected) return;
        focus.current = null;
        picker.current?.focus?.({ preventScroll:true });
        picker.current?.scrollIntoView?.({ block:'nearest' });
      }, [skills, selected]);
      const post = async body => {
        const data = await store.api(path, { method: 'POST', body: { ...body, botId } });
        if (!data) throw new Error();
        if (data.deleted || data.skill) {
          seq.current++;
          setSkills(all => (all || []).filter(s => s.id !== body.id)
            .concat(data.skill ? [data.skill] : [])
            .sort((a, b) => (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0)));
          setSelected(data.skill?.id || null);
          setError('');
        }
        return data;
      };
      const current = skills?.find(s => s.id === selected);
      const locked = !!editing || !!practice?.active;
      const status = s => s.published ? tr('Correction draft', 'Черновик с правками')
        : !s.approved ? tr('Draft', 'Черновик') : s.cloud
        ? tr('Approved · cloud allowed', 'Одобрен · облако разрешено')
        : tr('Approved · local only', 'Одобрен · только локально');
      return h('section', { className: 'dots-card', style: { overflowWrap: 'anywhere' } },
        h('div', { className: 'dots-card-head' },
          h('strong', { className: 'dots-card-title' }, tr('Learned skills', 'Навыки по примерам'), skills ? ' · ' + skills.length : ''),
          h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: load, disabled:locked }, tr('Refresh', 'Обновить'))),
        error ? h('div', { role: 'alert', className: 'dots-hint' }, error) : null,
        !skills ? (error ? null : h('div', { role: 'status' }, tr('Loading…', 'Загрузка…')))
          : !skills.length ? h('div', { className: 'dots-hint' }, tr(
            'Record a demonstration or add a step. Quoted examples become parameters. Drafts stay out of chat until approved.',
            'Покажите задачу или добавьте шаг. Примеры в кавычках станут параметрами. Черновики не попадут в чат без одобрения.'))
          : h('label', { className: 'dots-field dots-label' }, tr('Choose a skill to review', 'Выберите навык для проверки'),
            h('select', { ref:picker, className:'dots-select', style:{ minWidth:0, maxWidth:'100%' }, value: current?.id ?? '', disabled:locked,
              onChange:e => { if (!locked) { opened.current = refreshKey; setSelected(e.target.value); } } },
              h('option', { value: '' }, tr('Select a skill…', 'Выберите навык…')),
              ...skills.map(s => h('option', { key: s.id, value: s.id },
                (s.source === 'demo' ? tr('Demo · ', 'Демо · ') : '')
                + (s.withheld ? tr('Content hidden', 'Содержимое скрыто') : diveSkillGuide(s, t).title) + ' · ' + status(s)
                + ' · ' + new Date(s.updatedAt).toLocaleString(tr('en', 'ru')))))),
        current ? h(DotsDiveSkill, { key: current.id + '-' + current.revision, skill: current, status: status(current), t, post, practice, setEditing }) : null);
    }

    function DotsDiveSkill({ skill, status, post, t, practice, setEditing }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const v = skill.version;
      const approved = diveApprovedSkill(skill);
      const canRevoke = !!(skill.approved || skill.published);
      const [mode, setMode] = useState('');
      const [edit, setEdit] = useState(v);
      const [params, setParams] = useState({});
      const [trial, setTrial] = useState(null);
      const [history, setHistory] = useState([]);
      const [cloud, setCloud] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [confirmCancel, setConfirmCancel] = useState(false);
      useEffect(() => {
        if (mode !== 'edit') return;
        setEditing?.(true);
        return () => setEditing?.(false);
      }, [mode, setEditing]);
      const run = async (action, extra = {}) => {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          const response = await post({ action: 'skill.' + action, id: skill.id, revision: skill.revision, ...extra });
          if (response.versions) { setHistory(response.versions); setMode('history'); }
          if (response.trial) setTrial(response.trial);
        } catch (e) {
          setError(e?.status === 409 || e?.status === 404
            ? tr('This skill changed. Refresh and review it again.', 'Навык изменился. Обновите список и проверьте его снова.')
            : e?.status === 403 ? tr('Check the selected Dot and pause settings.', 'Проверьте выбранного бота и настройки паузы.')
              : tr('Could not finish. Check the fields, parameter names and connection. Avoid sensitive data.',
                'Не удалось завершить. Проверьте поля, имена параметров и подключение. Исключите личные данные.'));
        } finally { setBusy(false); }
      };
      const btn = (label, onClick, style = '', disabled = false) => h('button',
        { type: 'button', className: 'dots-btn dots-btn-sm ' + style, onClick, disabled: busy || disabled }, label);
      const cancel = () => {
        setError(''); setTrial(null); setParams({}); setCloud(false); setEdit(v); setMode(''); setConfirmCancel(false);
      };
      const close = btn(tr('Cancel', 'Отмена'), () => {
        if (mode === 'edit' && JSON.stringify(edit) !== JSON.stringify(v)) setConfirmCancel(true);
        else cancel();
      });
      const hint = text => h('div', { className: 'dots-hint' }, text);
      const row = (...items) => h('div', { className: 'dots-actions' }, ...items);
      if (skill.withheld) return h(Fragment, null,
        hint(approved ? tr('Privacy checks blocked the draft. The approved version is still in use.',
          'Проверка приватности заблокировала черновик. Одобренная версия по-прежнему действует.')
          : tr('Privacy checks blocked this skill. Its contents cannot be shown or recalled.',
            'Проверка приватности заблокировала этот навык. Просмотр и использование недоступны.')),
        mode === 'delete' ? row(btn(tr('Delete all versions permanently', 'Удалить все версии навсегда'), () => run('delete'), 'dots-btn-danger'), close)
          : row(canRevoke ? btn(tr('Revoke', 'Отозвать'), () => run('revoke')) : null,
            btn(tr('Delete', 'Удалить'), () => setMode('delete'), 'dots-btn-danger')),
        error ? h('div', { role: 'alert' }, error) : null);
      const input = (label, value, maxLength, change, key) => h('label', { className: 'dots-label', key },
        label, h('input', { className: 'dots-input', value, maxLength, autoComplete: 'off', disabled: busy,
          'aria-label': label, onChange: e => change(e.target.value) }));
      const guide = diveSkillGuide(skill, t);
      const previous = skill.published?.version;
      const corrected = previous && v.reason === 'correction'
        ? v.steps.flatMap((s, i) => s.text !== previous.steps[i]?.text ? [i + 1] : []) : [];
      const origin = {
        mark: tr('Marked', 'Отметка'), frame: tr('Inferred', 'Гипотеза'),
        note: tr('Note', 'Заметка'), edit: tr('Edited', 'Правка'),
      };
      const steps = (plan, display) => h('ol', { style: { margin: 0, paddingInlineStart: 22 } },
        ...plan.steps.map((s, i) => h('li', { key: i, style: { marginBlock: 5 } },
          s.app ? h('strong', null, s.app + ' · ') : null, display.readable(s.text),
          s.origin && (!display.report || s.origin === 'edit') ? hint(origin[s.origin]) : null)));
      const plan = (data, display = guide) => h(Fragment, null,
        h('strong', null, display.report ? display.title : display.readable(data.title)),
        (!display.report || data.trigger !== data.steps[0].text) && hint(tr('Use when · ', 'Когда применять · ') + display.readable(data.trigger)),
        steps(data, display),
        h('div', { className:'dots-field' }, h('strong', { className:'dots-label' }, tr('Expected result', 'Ожидаемый результат')),
          h('span', null, display.readable(data.outcome)),
          display.check && hint(display.check)));
      const patchStep = (i, patch) => setEdit({ ...edit, steps: edit.steps.map((s, j) => i === j ? { ...s, ...patch } : s) });
      const move = (i, by) => {
        const copy = edit.steps.slice();
        copy.splice(i + by, 0, ...copy.splice(i, 1));
        setEdit({ ...edit, steps: copy });
      };
      const invalid = [edit.title, edit.trigger, edit.outcome, ...edit.steps.map(s => s.text)].some(s => !s.trim());
      return h(Fragment, null,
        hint([status, 'v' + v.number, skill.source === 'demo' ? tr('Demonstration', 'Демонстрация') : tr('Window', 'Окно'),
          tr('Observations ', 'Наблюдений ') + skill.observations].join(' · ')),
        corrected.length > 0 && h('strong', { role:'status' }, diveChangedSteps(t, corrected)),
        skill.published && h('div', { role:'status', className:'dots-hint' },
          skill.published.withheld ? tr('Privacy checks blocked the approved version.', 'Проверка приватности заблокировала одобренную версию.')
            : tr('Until you approve the draft, practice and suggestions use v', 'До одобрения черновика для практики и подсказок действует v') +
              skill.published.number + (skill.published.cloud ? tr(' · cloud allowed', ' · облако разрешено') : tr(' · local only', ' · только локально'))),
        mode === 'edit' ? h(Fragment, null,
          hint(tr('Use {{name}} for a variable, up to 12 names. Save before leaving DeepDive. The new draft needs approval again.',
            'Обозначайте переменные как {{имя}}, до 12 имён. Сохраните изменения перед выходом из DeepDive. Новый черновик нужно одобрить заново.')),
          input(tr('Title', 'Название'), edit.title, 100, title => setEdit({ ...edit, title })),
          input(tr('Use when', 'Когда применять'), edit.trigger, 180, trigger => setEdit({ ...edit, trigger })),
          ...edit.steps.map((s, i) => h('div', { key: i, className: 'dots-card' },
            input(tr('App ', 'Приложение ') + (i + 1), s.app, 64, app => patchStep(i, { app })),
            input(tr('Step ', 'Шаг ') + (i + 1), s.text, 300, text => patchStep(i, { text })),
            row(btn(tr('Up', 'Выше'), () => move(i, -1), '', i === 0),
              btn(tr('Down', 'Ниже'), () => move(i, 1), '', i === edit.steps.length - 1),
              btn(tr('Remove', 'Убрать'), () => setEdit({ ...edit, steps: edit.steps.filter((_, j) => i !== j) }), '', edit.steps.length === 1)))),
          row(btn(tr('Add step', 'Добавить шаг'), () => setEdit({ ...edit, steps: [...edit.steps, { app: '', text: '' }] }), '', edit.steps.length >= 24)),
          input(tr('Expected result', 'Ожидаемый результат'), edit.outcome, 180, outcome => setEdit({ ...edit, outcome })),
          invalid && hint(tr('Fill in the title, when to use the skill, each step and the expected result.',
            'Заполните название, условие применения, все шаги и ожидаемый результат.')),
          confirmCancel ? row(tr('Discard unsaved changes?', 'Отменить несохранённые правки?'),
            btn(tr('Keep editing', 'Продолжить правку'), () => setConfirmCancel(false)),
            btn(tr('Discard changes', 'Отменить правки'), cancel, 'dots-btn-danger'))
            : row(btn(tr('Save draft', 'Сохранить черновик'), () => run('edit', { template: edit }), 'dots-btn-primary', invalid), close))
        : mode === 'history' ? h(Fragment, null,
          hint(tr('Up to six versions. Restoring creates an unapproved copy.', 'До шести версий. Восстановленная копия потребует одобрения.')),
          ...history.map(prior => {
            const display = diveSkillGuide(skill, t, prior);
            return h('details', { key: prior.number },
              h('summary', { style: { cursor: 'pointer' } }, 'v' + prior.number + ' · ' + display.title),
              plan(prior, display), prior.number === v.number ? null : btn(tr('Restore as draft', 'Вернуть как черновик'), () => run('restore', { number: prior.number })));
          }),
          row(close))
        : mode === 'practice' && approved ? h(DotsDivePractice, {
          key:skill.id + '-' + skill.revision, skill:approved, guide:diveSkillGuide(approved, t), practice, post, t, setEditing, onClose:() => setMode(''),
          onRevoke:() => run('revoke'), revoking:busy,
        })
        : mode === 'trial' ? h(Fragment, null,
          hint(guide.sample ? tr('Try another period, like June. Previewing a sample runs no actions and saves no values.',
            'Попробуйте другой период, например июнь. Значения не сохранятся, действия не выполнятся.') : tr('Local preview only. Use fictional inputs. Values are not saved and no actions run.',
            'Локальный просмотр. Укажите вымышленные значения. Параметры не сохраняются, действия не выполняются.')),
          h(DotsDiveFields, { version:v, guide, t, params, disabled:busy, change:next => { setTrial(null); setParams(next); } }),
          row(btn(tr('Preview steps', 'Показать шаги'), () => run('trial', { params }), 'dots-btn-primary'), close),
          trial ? h('div', { role:'status', className:'dots-card' },
            trial.missing.length ? hint(tr('Missing · ', 'Не заполнено · ') + trial.missing.map(key => guide.labels.get(key)).join(', ')) : null,
            plan(trial), !skill.approved && row(btn(tr('Review approval', 'К одобрению'), () => {
              setTrial(null); setParams({}); setMode('approve');
            }, 'dots-btn-primary'))) : null)
        : h(Fragment, null,
          plan(v),
          mode === 'delete' ? h(Fragment, null,
            hint(tr('Delete this skill and all versions permanently?', 'Удалить навык и все его версии без возможности восстановления?')),
            row(btn(tr('Delete permanently', 'Удалить навсегда'), () => run('delete'), 'dots-btn-danger'), close))
          : mode === 'approve' ? h(Fragment, null,
            hint(tr('Check every step. Dots can suggest this checklist in matching chats. No actions are authorized.',
              'Проверьте каждый шаг. Бот сможет предложить инструкцию в подходящем чате. Навык не разрешает выполнять действия.')),
            v.params.length > 0 && h('details', null,
              h('summary', { style:{ cursor:'pointer' } }, tr('Original template without preview values', 'Исходный шаблон без пробных значений')),
              plan(v, { readable:text => text })),
            h('label', { className: 'dots-label' }, h('input', { type: 'checkbox', checked: cloud, disabled: busy, onChange: e => setCloud(e.target.checked) }),
              tr(' Allow this version, including notes, in chats with cloud models', ' Разрешить передачу этой версии с заметками в чаты с облачными моделями')),
            row(btn(cloud ? tr('Approve for cloud too', 'Одобрить и для облака') : tr('Approve locally', 'Одобрить локально'),
              () => run('approve', { cloud }), 'dots-btn-primary'), close))
          : h(Fragment, null,
            !skill.approved && !skill.published && hint(tr('Preview the steps with sample values. Approve the skill to practice it.',
              'Проверьте подстановки в пробном прогоне. Чтобы пройти по шагам, одобрите навык.')),
            v.steps.some(s => s.origin === 'frame' || s.origin === 'mark') && hint(tr(
              'Inferred steps are guesses based on visible controls. A mark records a moment, not a click.',
              'Гипотезы основаны на видимых элементах. Отметка фиксирует момент и не подтверждает нажатие.')),
            row(approved && practice && typeof DotsDivePractice === 'function'
              ? btn(tr('Practice step by step', 'Пройти по шагам') + (skill.published ? ' · v' + approved.version.number : ''),
                () => setMode('practice'), skill.published ? '' : 'dots-btn-primary') : null,
              btn(tr('Dry run', 'Пробный прогон'), () => { setParams(guide.sample || {}); setMode('trial'); },
                skill.approved ? '' : 'dots-btn-primary'),
              !skill.approved ? btn(tr('Review approval', 'К одобрению'), () => setMode('approve')) : null,
              btn(tr('Edit', 'Изменить'), () => setMode('edit')),
              skill.versionCount > 1 ? btn(tr('History', 'История'), () => run('history')) : null,
              canRevoke ? btn(tr('Revoke', 'Отозвать'), () => run('revoke')) : null,
              btn(tr('Delete', 'Удалить'), () => setMode('delete'), 'dots-btn-danger')))),
        error ? h('div', { role: 'alert', className: 'dots-hint' }, error) : null);
    }

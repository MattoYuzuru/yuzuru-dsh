    function dotsPresetSchedule(item, t) {
      const first = item.triggers?.[0];
      if (!first) return '';
      const tr = (en, ru) => dotsText(t, en, ru);
      if (first.kind === 'heartbeat' && first.heartbeat?.baseIntervalMs) {
        return tr('Adaptive checks, every ', 'Плавающий интервал, от ') +
          Math.round(first.heartbeat.baseIntervalMs / 60000) + tr(' min initially', ' мин в начале');
      }
      const [, minute, hour, day] = /^(\d{1,2}) (\d{1,2}) \* \* (\*|0)$/.exec(first.cron?.expression || '') || [];
      return day ? (day === '*' ? tr('Daily', 'Ежедневно') : tr('Sundays', 'По воскресеньям')) +
        ' · ' + hour.padStart(2, '0') + ':' + minute.padStart(2, '0') : '';
    }

    function dotsPresetDocument(parts, format, language, brief) {
      if (!parts) return '';
      return [parts.base, parts.formats[format], parts.replies[language], brief.trim() && parts.brief + brief.trim()]
        .filter(Boolean).join('\n\n');
    }

    // Search by the owner's task as well as by the name of the helper.
    const DOTS_PRESET_SEARCH = {
      'morning-chief': 'утро задачи дела планирование спланировать распланировать календарь расписание встречи день agenda calendar schedule meetings time blocking',
      'inbox-radar': 'почта почту сообщения письма электронная переписка ответы разобрать письма email mail messages reply inbox check',
      'research-scout': 'источники ссылки проверить факты исследование статьи сравнить отчёты verify sources citations research facts check',
      'market-monitor': 'цена цены скидки покупки товара следить за ценой подешевело sale discount prices shopping track changes',
      'habit-coach': 'неделя прогресс привычки цели результаты рефлексия привычка habit goals progress reflection weekly',
      'devops-guardian': 'тесты сборка ошибки код падения журнал логи ci cd build failed tests errors logs regression',
      'learning-guide': 'учиться учёба обучение объяснить урок экзамен подготовка разобраться в теме learn teach explain study exam tutor',
      'choice-guide': 'выбрать сравнить варианты тарифы абонементы решение что лучше таблица choose comparison alternatives decide plans',
      'writing-editor': 'текст сократить редактура правка переписать статья написать письмо стиль draft revise rewrite shorten style write letter',
      'meeting-notes': 'встреча совещание созвона протокол конспект расшифровка итоги звонка transcript minutes recap call summary',
    };

    function dotsPresetMatches(templates, query) {
      const normalize = s => s.toLowerCase().replaceAll('ё', 'е');
      const words = (normalize(query).match(/[\p{L}\p{N}]+/gu) || [])
        .filter(word => !/^(?:в|на|для|по|с|и|как|мне|мой|моя|мои|the|an?|for|to|my|of|how|i)$/.test(word));
      const matches = (item, examples = false) => {
        const terms = [item.name, item.nameRu, item.outcome, item.outcomeRu, item.description, item.descriptionRu,
          item.setup, item.setupRu, DOTS_PRESET_SEARCH[item.id]];
        if (examples) terms.push(item.example, item.exampleRu, item.suggestion, item.suggestionRu);
        const content = normalize(terms.join(' '));
        return words.every(word => content.includes(word));
      };
      // Mentions in sample data (e.g. email in a task list) are a fallback.
      const primary = templates.filter(item => matches(item));
      return primary.length ? primary : templates.filter(item => matches(item, true));
    }

    function DotsPresetStarter({ manifest, soul, templates, t, onDraft }) {
      // A rewritten role should not get the stock suggestion, even if its slug survived.
      const item = templates?.find(template =>
        (manifest.slug === template.slug || manifest.slug?.startsWith(template.slug + '-')) &&
        (manifest.description === template.description || manifest.description === template.descriptionRu));
      if (!item || !soul?.rawMarkdown?.includes(manifest.description)) return null;
      const example = dotsText(t, item.example, item.exampleRu);
      if (!example) return null;
      return h('div', { className: 'dots-preset-first' },
        h('div', { className: 'dots-hint' }, dotsText(t, item.setup, item.setupRu)),
        h('button', { type: 'button', className: 'dots-suggestion-chip', title: example, onClick: () => onDraft(example) },
          dotsText(t, 'Insert an example', 'Вставить пример')));
    }

    function DotsPresetPicker({ store, snap, t, busy, onCreate, active = true }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [selected, setSelected] = useState(null);
      const [brief, setBrief] = useState('');
      const [format, setFormat] = useState('concise');
      const [language, setLanguage] = useState(tr('en', 'ru'));
      const [schedule, setSchedule] = useState('manual');
      const [localTime, setTime] = useState('09:00');
      const [name, setName] = useState('');
      const [query, setQuery] = useState('');
      const [custom, setCustom] = useState(null);
      const [preview, setPreview] = useState(false);
      const drafts = useRef(new Map());
      const title = useRef(null);
      const filter = useRef(null);
      const documentToggle = useRef(null);
      const template = snap.templates.find(item => item.id === selected);
      const localized = (item, key) => tr(item[key] || '', item[key + 'Ru'] || item[key] || '');
      const zone = snap.settings?.defaultTimezone || 'UTC';
      useEffect(() => {
        if (!active) return;
        if (selected) title.current?.focus?.();
        else filter.current?.focus?.();
      }, [selected, active]);
      if (!active) return null;
      const open = item => {
        const draft = drafts.current.get(item.id);
        const names = new Set(snap.bots.filter(b => b.status !== 'archived').map(b => b.name));
        const base = localized(item, 'name');
        let nextName = base;
        for (let i = 2; names.has(nextName); i++) nextName = base + ' ' + i;
        setSelected(item.id);
        setName(draft?.name ?? nextName);
        setBrief(draft?.brief ?? '');
        setSchedule(draft?.schedule ?? 'manual');
        setFormat(draft?.format ?? item.format ?? 'concise');
        setLanguage(draft?.language ?? tr('en', 'ru'));
        setTime(draft?.localTime ?? '09:00');
        setCustom(draft?.custom ?? null);
        setPreview(false);
      };
      if (!template) {
        const matching = dotsPresetMatches(snap.templates, query);
        return h('div', { className: 'dots-presets' },
          h('input', { type: 'search', ref: filter, className: 'dots-input', value: query,
            placeholder: tr('Find a bot by task', 'Найти бота по задаче'), 'aria-label': tr('Search presets', 'Поиск по шаблонам'),
            onChange: e => setQuery(e.target.value) }),
          !snap.templates.length && h('button', { type: 'button', className: 'dots-btn',
            disabled: snap.loading, onClick: () => void store.loadTemplates().catch(() => store.showToast(
              tr('Could not load presets.', 'Не удалось загрузить шаблоны.'), 'error')) },
            snap.loading ? tr('Loading…', 'Загрузка…') : tr('Reload presets', 'Обновить шаблоны')),
          !matching.length && Boolean(snap.templates.length) && h('span', { className: 'dots-hint', role: 'status' },
            tr('No matches. Try a shorter search or create your own bot.', 'Ничего не нашлось. Сократите запрос или создайте своего бота.')),
          h('div', { className: 'dots-presets-grid' }, ...matching.map(item => h('button', {
            key: item.id, type: 'button', className: 'dots-preset-card', 'data-preset': item.id,
            onClick: () => open(item), disabled: busy,
          }, h(BotMascotAvatar, { bot: item, size: 36 }),
          h('span', null, h('strong', null, localized(item, 'name')),
            h('span', null, localized(item, 'outcome') || localized(item, 'description'))),
          h(SmallIcon, { kind: 'chevron-right' })))));
      }
      const scheduleLabel = dotsPresetSchedule(template, t);
      const timed = ['weekly', 'daily', 'weekdays'].includes(schedule);
      const field = (label, child) => h('label', { className: 'dots-field' }, h('span', null, label), child);
      const example = localized(template, 'example');
      const setup = localized(template, 'setup');
      const suggestion = localized(template, 'suggestion');
      const included = brief.split('\n').includes(suggestion);
      const nextBrief = included ? brief.split('\n').filter(line => line !== suggestion).join('\n')
        : (brief ? brief + '\n' : '') + suggestion;
      const instructionLanguage = tr('en', 'ru');
      const generated = dotsPresetDocument(template.instructions?.[instructionLanguage], format, language, brief);
      const manual = custom !== null;
      const valid = name.trim() && (!manual || custom.trim()) && (!timed || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(localTime));
      const back = () => {
        drafts.current.set(template.id, { name, brief, format, language, localTime, schedule, custom });
        setSelected(null);
      };
      const launch = () => {
        if (!valid || busy) return;
        const slugs = new Set(snap.bots.filter(b => b.status !== 'archived').map(b => b.slug));
        let slug = template.slug || template.id;
        for (let i = 2; slugs.has(slug); i++) slug = template.id.slice(0, 40) + '-' + i;
        onCreate(template.id, { name: name.trim(), slug, instructionLanguage,
          ...(manual ? { instructions: custom.trim() } : { brief: brief.trim(), format, language }),
          schedule, ...(timed ? { localTime } : {}) });
      };
      return h('div', { className: 'dots-preset-detail' },
        h('button', { type: 'button', className: 'dots-rpanel-back', disabled: busy, ref: title, onClick: back },
          h(SmallIcon, { kind: 'back' }), tr('All presets', 'Все шаблоны')),
        h('div', { className: 'dots-preset-hero' },
          h(BotMascotAvatar, { bot: template, size: 52 }),
          h('div', null, h('strong', null, localized(template, 'name')),
            h('div', null, localized(template, 'description')),
            setup && h('div', { className: 'dots-hint' }, setup),
            example && h('div', { className: 'dots-preset-starter' }, tr('Example · “', 'Пример · «'), example, tr('”', '»')))),
        field(tr('Bot name', 'Имя бота'), h('input', { type: 'text', className: 'dots-input', maxLength: 80, value: name,
          onChange: e => setName(e.target.value), disabled: busy })),
        !manual && field(tr('What should it always keep in mind?', 'Что учитывать в каждом ответе?'), h('textarea', {
          className: 'dots-textarea', rows: 3, maxLength: 450, value: brief, disabled: busy,
          onChange: e => setBrief(e.target.value), placeholder: tr('Optional details, sources or limits', 'Необязательные детали, источники или ограничения'),
        })),
        !manual && suggestion && h('div', { className: 'dots-preset-example' },
          h('span', { className: 'dots-hint' }, tr('Idea', 'Идея')), h('span', null, suggestion),
          h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy || nextBrief.length > 450,
            onClick: () => setBrief(nextBrief) }, included ? tr('Remove', 'Убрать') : tr('Add', 'Добавить'))),
        h('div', { className: 'dots-preset-controls' },
          !manual && field(tr('Answer format', 'Формат ответа'), h('select', {
            className: 'dots-select', value: format, disabled: busy, onChange: e => setFormat(e.target.value),
          }, h('option', { value: 'concise' }, tr('Short answer', 'Кратко')),
          h('option', { value: 'steps' }, tr('Step by step', 'По шагам')), h('option', { value: 'table' }, tr('Table', 'В таблице')))),
          field(tr('Schedule', 'Расписание'), h('select', {
            className: 'dots-select dots-preset-schedule', value: schedule, disabled: busy, onChange: e => setSchedule(e.target.value),
          }, h('option', { value: 'manual' }, tr('Only when I ask', 'Только по запросу')),
          scheduleLabel && h('option', { value: 'preset' }, scheduleLabel),
          h('option', { value: 'daily' }, tr('Every day', 'Каждый день')),
          h('option', { value: 'weekdays' }, tr('Weekdays', 'По будням')),
          h('option', { value: 'weekly' }, tr('On Mondays', 'По понедельникам')))),
          !manual && field(tr('Reply language', 'Язык ответа'), h('select', {
            className: 'dots-select dots-preset-language', value: language, disabled: busy, onChange: e => setLanguage(e.target.value),
          }, h('option', { value: 'en' }, 'English'), h('option', { value: 'ru' }, 'Русский'))),
          timed && field(tr('Start time', 'Время запуска'), h('input', {
            type: 'time', className: 'dots-input', value: localTime, disabled: busy, onChange: e => setTime(e.target.value),
          }))),
        generated && !manual && h('details', { className: 'dots-preset-document' },
          h('summary', { ref: documentToggle }, tr('View and edit instructions', 'Посмотреть и изменить инструкцию')),
          h('div', { className: 'dots-preset-tools' },
            h('span', { className: 'dots-hint' }, tr('Includes your preferences. Edit here or later in Profile → Memory.',
              'Уже с вашими настройками. Текст можно изменить здесь или позже в профиле на вкладке «Память».')),
            h('button', { type: 'button', disabled: busy, className: 'dots-btn dots-btn-sm',
              onClick: () => { setCustom(generated); setPreview(false); } }, tr('Edit text', 'Изменить текст'))),
          h(SettingsMarkdown, { text: generated, t })),
        manual && h('div', { className: 'dots-preset-document is-custom' },
          h('div', { className: 'dots-preset-tools' },
            h('strong', null, tr('Your instructions · Markdown', 'Ваша инструкция · Markdown')),
            h('button', { type: 'button', disabled: busy, className: 'dots-btn dots-btn-sm',
              onClick: () => setPreview(p => !p) }, preview ? tr('Edit', 'Изменить') : tr('Preview', 'Просмотр'))),
          h('div', { className: 'dots-hint' }, tr('Edit the reply language, format and preferences directly in this text.',
            'Язык ответа, формат и пожелания теперь можно менять прямо в тексте.')),
          preview ? h(SettingsMarkdown, { text: custom, t })
            : h('textarea', { className: 'dots-textarea dots-instruction-editor', autoFocus: true, rows: 13,
                'aria-label': tr('Your instructions', 'Ваша инструкция'), maxLength: 12000,
                disabled: busy, value: custom, onChange: e => setCustom(e.target.value) }),
          !custom.trim() && h('div', { role: 'status' }, tr('Enter instructions or undo the edit.', 'Введите текст или отмените правки.')),
          h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-btn-ghost dots-preset-revert', disabled: busy,
            onClick: () => { setCustom(null); setPreview(false); requestAnimationFrame(() => documentToggle.current?.focus()); } },
            tr('Undo edits and return to fields', 'Отменить правки и вернуться к полям'))),
        h('div', { className: 'dots-preset-actions' },
          h('span', { className: 'dots-hint' }, schedule === 'manual'
            ? tr('No automatic runs. Send the first message in chat.', 'Без автозапуска. Напишите первое сообщение в чате.')
            : tr('Automatic runs enabled · ', 'Автозапуск включён · ') + zone),
          h('button', { type: 'button', className: 'dots-btn dots-btn-primary dots-preset-create', onClick: launch, disabled: busy || !valid },
            busy ? tr('Creating…', 'Создаю…') : tr('Create and open chat', 'Создать и открыть чат'))));
    }

    function dotsSurfaceExamples(t) {
      const tr = (en, ru) => dotsText(t, en, ru);
      return [
        { title: tr('Choose an answer', 'Выбор ответа'), code: tr('/poll How much detail? | Brief | Step by step', '/опрос Как ответить? | Кратко | По шагам') },
        { title: tr('Demo seating plan', 'Пример схемы зала'), code: tr('/seats', '/места') },
        { title: tr('Dates and time', 'Даты и время'), code: tr('/dates', '/даты') },
        { title: tr('Compare prices', 'Сравнить цены'), code: tr('/compare Demo · Plans\nStarter | 10 USD | 5 GB\nPlus | 15 USD | 20 GB', '/сравнить Пример · Тарифы\nСтарт | 300 RUB | 5 ГБ\nПлюс | 500 RUB | 20 ГБ') },
      ];
    }

    function DotsSurfacesSettings({ t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      return h('div', { className: 'dots-card dots-surface-help' },
        h('h3', { className: 'dots-card-title' }, tr('Interactive cards', 'Интерактивные карточки')),
        h('div', null, tr('Ask for clickable options or type / in a Dots chat to insert a local example. You can edit the question and answers before sending.',
          'Попросите бота показать варианты с кнопками или введите / в чате Dots, чтобы вставить пример. Перед отправкой можно изменить вопрос и ответы.')),
        ...dotsSurfaceExamples(t).map(({ title, code }) => h(MarkdownCodeBlock, { key: code, lang: title, code, t })),
        h('div', null, tr('Compare 2–8 offers in one currency. To check a source later, add | and a short public HTTPS link after the description. Leave out passwords, tokens and URL parameters.',
          'Для сравнения укажите 2–8 предложений в одной валюте. Чтобы вернуться к источнику, добавьте после описания знак | и короткую публичную HTTPS-ссылку без паролей, ключей и параметров.')),
        h('div', { className: 'dots-hint' }, tr('Review and edit your selection before sending it. The bot receives your answer as a message. This does not reserve seats or authorize a payment.',
          'Проверьте выбор перед отправкой. Бот получит ответ в чате. Билеты не бронируются, деньги не списываются.')));
    }

    const DOTS_PRESET_CSS = `
.dots-modal:has(.dots-presets, .dots-preset-detail) { container: dots-preset / inline-size; }
.dots-modal .dots-modal-head > div { flex-wrap: wrap; }
.dots-presets, .dots-preset-detail { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; }
.dots-presets-grid, .dots-preset-controls {
  display: grid; gap: 10px; align-items: stretch; grid-template-columns: repeat(auto-fit, minmax(min(100%, 255px), 1fr));
}
.dots-preset-card, .dots-preset-hero {
  display: flex; align-items: center; gap: 12px; min-width: 0; border-radius: 14px; font: inherit;
  color: var(--dsw-alias-label-primary); background: var(--dots-surface-layer); border: 1px solid var(--dsw-alias-border-l1);
  padding: 14px 12px; text-align: start; overflow-wrap: anywhere;
}
.dots-preset-card { cursor: pointer; }
.dots-preset-card:hover, .dots-preset-hero {
  background: color-mix(in srgb, var(--dots-accent) 6%, var(--dots-surface));
  border-color: color-mix(in srgb, var(--dots-accent) 32%, var(--dsw-alias-border-l1));
}
.dots-preset-card > svg, .dots-preset-hero > svg { flex: none; }
.dots-preset-card > span { display: grid; flex: 1; gap: 4px; min-width: 0; }
.dots-preset-card > span > span { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.45; }
.dots-preset-card strong, .dots-preset-hero strong { font-weight: 600; }
.dots-preset-hero strong { font-size: 16px; }
.dots-preset-hero > div { min-width: 0; display: grid; gap: 4px; }
.dots-preset-starter { font-size: 12.5px; line-height: 1.4; }
.dots-preset-first { display: grid; gap: 10px; justify-items: center; max-width: min(405px, 100%); text-align: center; }
.dots-preset-first .dots-hint { line-height: 1.45; overflow-wrap: anywhere; }
.dots-profile-schedule { min-width: 0; overflow-wrap: anywhere; }
.dots-profile-schedule :is(.dots-btn, .dots-react-pill) { white-space: normal; max-width: 100%; height: auto; min-height: 28px; }
.dots-preset-document { min-width: 0; font-size: 13px; overflow-wrap: anywhere; }
.dots-preset-document summary { cursor: pointer; color: var(--dots-accent-text); padding-block: 4px; font-weight: 550; }
.dots-preset-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-block: 8px; }
.dots-preset-tools > :first-child { flex: 1 1 180px; }
.dots-preset-document .dots-btn { white-space: normal; height: auto; min-height: 30px; max-width: 100%; }
.dots-preset-document .dots-settings-markdown {
  background: var(--dots-surface-layer); border-radius: 12px; padding: 12px; margin-block: 8px;
}
.dots-preset-document .dots-instruction-editor {
  min-height: 16em; width: 100%; margin-block: 8px; padding: 12px; line-height: 1.5;
}
.dots-preset-detail > button { justify-self: start; }
.dots-preset-detail .dots-textarea { min-height: 68px; resize: vertical; font: inherit; }
.dots-preset-detail label, .dots-preset-detail select { min-width: 0; }
.dots-preset-actions, .dots-preset-example { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
.dots-preset-actions { justify-content: flex-end; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 12px; }
.dots-preset-actions > span, .dots-preset-example > span:nth-child(2) { flex: 1 1 185px; }
.dots-preset-example { font-size: 12px; }
.dots-preset-controls { grid-template-columns: repeat(auto-fit, minmax(min(100%, 154px), 1fr)); }
.dots-preset-controls:has(input[type=time]) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.dots-surface-help .dots-md-pre { white-space: pre-wrap; overflow-wrap: anywhere; }
@container dots-preset (max-width: 425px) {
  .dots-preset-controls, .dots-preset-controls:has(input[type=time]) { grid-template-columns: minmax(0, 1fr); }
  .dots-preset-actions > button { width: 100%; }
}
`;

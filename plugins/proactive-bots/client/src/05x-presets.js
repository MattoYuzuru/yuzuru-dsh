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

    function DotsPresetPicker({ store, snap, t, busy, onCreate }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [selected, setSelected] = useState(null);
      const [brief, setBrief] = useState('');
      const [format, setFormat] = useState('concise');
      const [language, setLanguage] = useState(tr('en', 'ru'));
      const [schedule, setSchedule] = useState('manual');
      const [localTime, setTime] = useState('09:00');
      const [name, setName] = useState('');
      const [query, setQuery] = useState('');
      const title = useRef(null);
      const filter = useRef(null);
      const template = snap.templates.find(item => item.id === selected);
      const localized = (item, key) => tr(item[key] || '', item[key + 'Ru'] || item[key] || '');
      const zone = snap.settings?.defaultTimezone || 'UTC';
      useEffect(() => {
        if (selected) title.current?.focus?.();
        else filter.current?.focus?.();
      }, [selected]);
      const open = item => {
        setSelected(item.id);
        setName(localized(item, 'name'));
        setBrief('');
        setSchedule('manual');
        setFormat('concise');
        setLanguage(tr('en', 'ru'));
        setTime('09:00');
      };
      if (!template) {
        const words = query.toLowerCase().trim().split(/\s+/);
        const matching = snap.templates.filter(item => {
          const content = [item.name, item.nameRu, item.outcome, item.outcomeRu, item.description, item.descriptionRu].join(' ').toLowerCase();
          return words.every(word => content.includes(word));
        });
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
          }, h(BotMascotAvatar, { seed: item.id, size: 36 }),
          h('span', null, h('strong', null, localized(item, 'name')),
            h('span', null, localized(item, 'outcome') || localized(item, 'description'))),
          h(SmallIcon, { kind: 'chevron-right' })))));
      }
      const scheduleLabel = dotsPresetSchedule(template, t);
      const timed = ['weekly', 'daily', 'weekdays'].includes(schedule);
      const field = (label, child) => h('label', { className: 'dots-field' }, h('span', null, label), child);
      const example = localized(template, 'example');
      const setup = localized(template, 'setup');
      const valid = name.trim() && (!timed || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(localTime));
      const launch = () => {
        if (!valid || busy) return;
        const slugs = new Set(snap.bots.filter(b => b.status !== 'archived').map(b => b.slug));
        let slug = template.slug || template.id;
        for (let i = 2; slugs.has(slug); i++) slug = template.id.slice(0, 40) + '-' + i;
        onCreate(template.id, { name: name.trim(), slug, brief: brief.trim(), format, language,
          schedule, ...(timed ? { localTime } : {}) });
      };
      return h('div', { className: 'dots-preset-detail' },
        h('button', { type: 'button', className: 'dots-rpanel-back', disabled: busy, ref: title, onClick: () => setSelected(null) },
          h(SmallIcon, { kind: 'back' }), tr('All presets', 'Все шаблоны')),
        h('div', { className: 'dots-preset-hero' },
          h(BotMascotAvatar, { seed: template.id, size: 52 }),
          h('div', null, h('strong', null, localized(template, 'name')),
            h('div', null, localized(template, 'description')),
            setup && h('div', { className: 'dots-hint' }, setup))),
        field(tr('Bot name', 'Имя бота'), h('input', { type: 'text', className: 'dots-input', maxLength: 80, value: name,
          onChange: e => setName(e.target.value), disabled: busy })),
        field(tr('What should it keep in mind?', 'Что важно учитывать?'), h('textarea', {
          className: 'dots-textarea', rows: 3, maxLength: 450, value: brief, disabled: busy,
          onChange: e => setBrief(e.target.value), placeholder: tr('Optional details, sources or limits', 'Необязательные детали, источники или ограничения'),
        })),
        example && h('div', { className: 'dots-preset-example' },
          h('span', { className: 'dots-hint' }, tr('Example', 'Пример')), h('span', null, example),
          h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy || brief === example || (brief.length + example.length + 1 > 450),
            onClick: () => setBrief(prev => prev ? prev + '\n' + example : example) }, tr('Use example', 'Подставить пример'))),
        h('div', { className: 'dots-preset-controls' },
          field(tr('Answer format', 'Формат ответа'), h('select', {
            className: 'dots-select', value: format, disabled: busy, onChange: e => setFormat(e.target.value),
          }, h('option', { value: 'concise' }, tr('Short answer', 'Кратко')),
          h('option', { value: 'steps' }, tr('Step by step', 'По шагам')), h('option', { value: 'table' }, tr('Table', 'В таблице')))),
          field(tr('Schedule', 'Расписание'), h('select', {
            className: 'dots-select', value: schedule, disabled: busy, onChange: e => setSchedule(e.target.value),
          }, h('option', { value: 'manual' }, tr('Only when I ask', 'Только по запросу')),
          scheduleLabel && h('option', { value: 'preset' }, scheduleLabel),
          h('option', { value: 'daily' }, tr('Every day', 'Каждый день')),
          h('option', { value: 'weekdays' }, tr('Weekdays', 'По будням')),
          h('option', { value: 'weekly' }, tr('On Mondays', 'По понедельникам')))),
          field(tr('Reply language', 'Язык ответа'), h('select', {
            className: 'dots-select dots-preset-language', value: language, disabled: busy, onChange: e => setLanguage(e.target.value),
          }, h('option', { value: 'en' }, 'English'), h('option', { value: 'ru' }, 'Русский'))),
          timed && field(tr('Start time', 'Время запуска'), h('input', {
            type: 'time', className: 'dots-input', value: localTime, disabled: busy, onChange: e => setTime(e.target.value),
          }))),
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

    // Access editing is local until the owner reviews the exact changes and confirms.
    function dotsTrustFields(caps) {
      return {
        files: caps.filesystem.mode, roots: caps.filesystem.allowedRoots.join('\n'),
        shell: caps.shell.enabled ? caps.shell.mode : 'none', commands: caps.shell.commandAllowlist.join(', '),
        browser: caps.browser.mode, domains: caps.browser.allowedDomains.join(', '), tabs: caps.browser.maxConcurrentTabs,
        mac: caps.computerUse.enabled, apps: caps.computerUse.allowedBundleIds.join(', '),
        mcp: caps.mcpServers.join(', '),
      };
    }

    function dotsTrustList(value, folders = false) {
      return [...new Set(String(value).split(folders ? /\n/ : /[,\s]+/).map(x => x.trim()).filter(Boolean))];
    }

    function dotsTrustPatch(before, fields) {
      const starts = dotsTrustFields(before);
      const changed = (...names) => names.some(key => starts[key] !== fields[key]);
      const patch = {};
      if (changed('files','roots')) patch.filesystem = { mode: fields.files,
        allowedRoots: ['read_only','workspace_write'].includes(fields.files) ? dotsTrustList(fields.roots, true) : [] };
      if (changed('shell','commands')) patch.shell = { enabled: fields.shell !== 'none',
        mode: fields.shell === 'none' ? 'read_only' : fields.shell,
        commandAllowlist: ['none','unrestricted'].includes(fields.shell) ? [] : dotsTrustList(fields.commands) };
      if (changed('browser','domains','tabs')) patch.browser = { mode: fields.browser,
        allowedDomains: fields.browser === 'none' ? [] : dotsTrustList(fields.domains.toLowerCase()), maxConcurrentTabs: Number(fields.tabs) };
      if (changed('mac','apps')) patch.computerUse = { enabled: fields.mac, allowedBundleIds: fields.mac ? dotsTrustList(fields.apps) : [] };
      if (changed('mcp')) patch.mcpServers = dotsTrustList(fields.mcp);
      return patch;
    }

    function DotsTrustEditor({ bot, host, tr, busy, perform, inspect, apps, cloudRequest }) {
      const initial = dotsTrustFields(bot.capabilities);
      const [fields, setFields] = useState(initial);
      const [review, setReview] = useState(null);
      const [ack, setAck] = useState(false);
      const [page, setPage] = useState('');
      const [catalog, setCatalog] = useState(null);
      const discover = () => {
        setCatalog(null);
        void cloudRequest({ action: 'cloud.discover' }, data => setCatalog(data.pages));
      };
      const patch = dotsTrustPatch(bot.capabilities, fields);
      const keys = Object.keys(patch);
      const effective = bot.effective;
      const none = tr('Off', 'Нет доступа');
      const open = tr('Allowed', 'Разрешено');
      const files = { none, read_only: tr('Read folders', 'Чтение папок'), workspace_write: tr('Read and edit folders', 'Чтение и запись в папках'),
        full_home: tr('Read and edit home folder', 'Вся домашняя папка') };
      const shell = { none, read_only: tr('Read commands', 'Команды чтения'), workspace_write: tr('Selected commands', 'Выбранные команды'),
        unrestricted: tr('All commands', 'Любые команды') };
      const modes = { none, local_agent_chrome: tr('On this device', 'На устройстве'),
        ...(bot.locality === 'LocalBound' ? {} : { cloud_browser: tr('Cloud', 'Облако'), hybrid: tr('Device and cloud', 'Устройство и облако') }) };
      const titles = {
        filesystem: tr('Files', 'Файлы'), shell: tr('Terminal', 'Терминал'), computerUse: tr('Mac apps', 'Приложения Mac'),
        browser: tr('Browser', 'Браузер'), mcpServers: tr('MCP and Telegram', 'MCP и Telegram'), cloud: tr('Cloud sign-in', 'Вход в облаке'),
        all: tr('All access for this Dot', 'Все права этого бота'),
      };
      const change = updates => { setFields(prev => ({ ...prev, ...updates })); setReview(null); setAck(false); };
      const hint = (...children) => h('div', { className: 'dots-hint', style: { lineHeight: 1.5, overflowWrap: 'anywhere' } }, ...children);
      const button = (label, onClick, locked = false, style = '') =>
        h('button', { type: 'button', className: 'dots-btn dots-btn-sm ' + style, disabled: busy || locked, onClick }, label);
      const line = (...children) => h('div', { className: 'dots-actions', style: { flexWrap: 'wrap', gap: 6 } }, ...children);
      const set = key => ev => change({ [key]: ev.target.value });
      const select = (name, title, opts) => h('label', { className: 'dots-field' }, h('span', { className: 'dots-label' }, title),
        h('select', { className: 'dots-select', value: fields[name], disabled: busy, onChange: set(name) },
          ...Object.entries(opts).map(([v, text]) => h('option', { key: v, value: v }, text))));
      const input = (name, title, example, area = false) => h('label', { className: 'dots-field' },
        h('span', { className: 'dots-label' }, title),
        h(area ? 'textarea' : 'input', { className: area ? 'dots-textarea' : 'dots-input', dir: 'ltr', maxLength: 1900, disabled: busy,
          spellCheck: false, autoComplete: 'off', value: fields[name], onChange: set(name), placeholder: example }));
      const startReview = operation => { setAck(false); setReview(operation); };
      const toggle = (name, values) => line(...values.map(v => {
        const picked = dotsTrustList(fields[name]);
        const checked = picked.includes(v);
        return h('label', { key: v, className: 'dots-trust-option', style: { overflowWrap: 'anywhere' } },
          h('input', { type: 'checkbox', disabled: busy, checked, onChange: () => change({
            [name]: (checked ? picked.filter(x => x !== v) : [...picked, v]).join(', '),
          }) }), h('span', null, v));
      }));
      const reviewLabel = tr('Review changes', 'Проверить изменения');
      const revoke = (scope, url) => button(tr('Revoke', 'Отозвать'),
        () => startReview({ action: 'revoke', scope, ...(url ? { url } : {}) }), false, 'dots-btn-danger');
      const details = (key, icon, value, enabled, content) => h('details', { className: 'dots-trust-line', key },
        h('summary', null, h(SmallIcon, { kind: icon }), h('strong', null, titles[key]),
          h('span', { className: 'dots-trust-value', 'data-enabled': enabled ? 'yes' : 'no' }, value),
          h(SmallIcon, { kind: 'chevron' })),
        h('div', { className: 'dots-trust-stack' }, content, key !== 'cloud' ? line(
          button(reviewLabel, () => startReview({ action: 'permissions', patch }), !keys.length || effective.paused, 'dots-btn-primary'),
          enabled ? revoke(key) : null) : null));
      const planned = (key, scope) => {
        if (key === 'filesystem') return [files[scope.mode], ...scope.allowedRoots].join(' · ');
        if (key === 'shell') return scope.enabled ? [shell[scope.mode], ...scope.commandAllowlist].join(' · ') : none;
        if (key === 'browser') return scope.mode === 'none' ? none : [modes[scope.mode], scope.allowedDomains.join(', ') ||
          tr('All public sites', 'Все публичные сайты'), tr('Tabs', 'Вкладки') + ' × ' + scope.maxConcurrentTabs].join(' · ');
        if (key === 'computerUse') return scope.enabled ? scope.allowedBundleIds.join(', ') : none;
        return scope.join(', ') || none;
      };
      const confirm = async () => {
        if (!ack || !review || busy) return;
        const success = await perform(review);
        setAck(false);
        setReview(null);
        if (success) setPage('');
      };
      if (review) {
        const removing = review.action === 'revoke';
        return h('div', { className: 'dots-card', role: 'group', 'aria-label': reviewLabel },
          h('strong', null, bot.name, ' · ', removing ? tr('Revoke access', 'Отозвать доступ') : tr('Check the new permissions', 'Проверьте новые права')),
          removing ? h('strong', null, titles[review.scope]) : null,
          review.url ? h('div', { dir: 'ltr', style: { overflowWrap: 'anywhere' } }, review.url) : null,
          ...Object.entries(review.patch || {}).map(([key, before]) => h('div', { key, className: 'dots-field' },
            h('span', { className: 'dots-label' }, titles[key]),
            hint(planned(key, bot.capabilities[key])), h('div', { style: { overflowWrap: 'anywhere' } }, '→ ', planned(key, before)))),
          review.patch?.shell?.mode === 'unrestricted' ? h('div', { className: 'dots-banner dots-banner-warn' },
            tr('All commands run as your OS user. They can read private data, change files outside permitted folders and use the network.',
              'Команды выполняются от вашего имени. Они могут читать личные данные, менять файлы вне указанных папок и выходить в сеть.')) : null,
          review.scope === 'all' ? hint(tr('Stops current work, removes these permissions, site grants, API keys for this Dot and pending API requests. Saved site logins remain.',
            'Остановятся текущие задачи. Удалятся права, привязки сайтов, ключи API этого бота и запросы на них. Сохранённые пароли сайтов останутся.')) : null,
          review.scope === 'cloud' ? hint(tr('This stops this Dot’s current jobs and discards any pending filter results.',
            'Текущие задачи бота остановятся. Dots удалит ещё не полученные результаты фильтров.')) : null,
          review.scope === 'browser' ? hint(tr('This also revokes delegated logins and cloud pages.', 'Доступ к аккаунтам и облачным страницам тоже будет отозван.')) : null,
          !removing && review.url ? hint(tr('The cloud host will check this page. The Dot will be allowed to read it using the separate cloud account.',
            'Облачный сервер проверит страницу. Бот сможет читать её от имени аккаунта в отдельном облачном браузере.')) : null,
          review.patch ? hint(tr('Saving stops this Dot’s current jobs. New jobs use the reviewed permissions.',
            'Текущие задачи бота остановятся. Новые задачи будут использовать выбранные права.')) : null,
          h('label', { className: 'dots-trust-option' }, h('input', { type: 'checkbox', checked: ack, disabled: busy,
            onChange: ev => setAck(ev.target.checked) }), tr('I confirm these changes for this Dot', 'Подтверждаю изменения для этого бота')),
          line(button(removing ? tr('Revoke now', 'Отозвать сейчас') : tr('Confirm and apply', 'Подтвердить и применить'),
            () => void confirm(), !ack, removing ? 'dots-btn-danger' : 'dots-btn-primary'),
            button(tr('Back', 'Назад'), () => { setReview(null); setAck(false); })));
      }

      const configured = [...new Set([...host.mcp.candidates, ...dotsTrustList(fields.mcp)])];
      const cloudChosen = ['hybrid', 'cloud_browser'].includes(fields.browser);
      const publicWeb = effective.browser.local || effective.browser.cloud;
      const expanded = () => {
        const permittedApps = fields.mac ? dotsTrustList(fields.apps) : [];
        change({ files: 'full_home', shell: 'unrestricted', commands: '', browser: 'local_agent_chrome', domains: '',
          mcp: configured.filter(x => !host.excluded.includes(x)).join(', '),
          mac: Boolean(permittedApps.length), apps: permittedApps.join(', ') });
      };
      const project = () => change({ files: 'workspace_write', roots: host.workspace.join('\n') || fields.roots,
        shell: host.commands.length ? 'read_only' : 'none', commands: host.commands.join(', '),
        mac: false, apps: '', browser: 'local_agent_chrome', domains: '', mcp: '' });
      const issue = {
        paused: tr('The Dot is inactive or paused. Revocation is still available.', 'Бот выключен или на паузе. Права можно отозвать.'),
        dry_run: tr('Dry run limits actions to reads.', 'В режиме прогона доступны только чтения.'),
        mcp_scope_missing: tr('The MCP access service is unavailable.', 'Служба прав MCP недоступна.'),
        excluded_servers: tr('Some MCP servers are excluded by host settings.', 'Часть серверов MCP отключена на хосте.'),
        command_list_missing: tr('Add at least one command to enable this mode.', 'Добавьте хотя бы одну команду, чтобы включить этот режим.'),
        browser_cooling: tr('Automatic browser starts are paused for up to a minute.', 'Автозапуск Chrome приостановлен на минуту.'),
        cloud_missing: tr('The cloud browser is not configured.', 'Облачный браузер не настроен.'),
        cloud_domains_missing: tr('Specify exact cloud domains.', 'Укажите точные домены для облака.'),
        mac_helper_missing: tr('Mac control requires macOS and Swift.', 'Управление Mac требует macOS и Swift.'),
        apps_missing: tr('Select allowed Mac apps.', 'Выберите приложения Mac.'),
        accessibility_missing: tr('Mac Accessibility is off.', 'Не выдано разрешение «Универсальный доступ».'),
        api_unavailable: tr('The API vault is unavailable.', 'Хранилище ключей API недоступно.'),
        lms_profile_missing: tr('Open the dedicated Chrome for your LMS account.', 'Для входа в LMS откройте отдельный Chrome.'),
        actions_simulated: tr('Approval-only actions are disabled in this simulation.', 'Для действий с обязательным подтверждением включён пробный режим.'),
        lms_grant_unverified: tr('Check your LMS sign-in below.', 'Проверьте вход в LMS в разделе сайтов ниже.'),
      };
      const sessionLabels = {
        unchecked: tr('Not checked recently', 'Давно не проверяли'),
        ready: tr('Sign-in confirmed', 'Вход подтверждён'),
        sign_in: tr('Sign in again on the cloud host', 'Войдите снова на облачном сервере'),
        changed: tr('Profile or settings changed. Review access again.', 'Изменился профиль или настройки. Проверьте доступ заново.'),
        unavailable: tr('Check the server or permissions', 'Проверьте сервер и права'),
        suspended: tr('Access suspended', 'Доступ приостановлен'),
      };
      const cloudEntry = url => {
        const session = effective.browser.cloudSessions?.find(s => s.url === url);
        return h('div', { key: url, className: 'dots-trust-stack' },
          h('strong', { dir: 'ltr', style: { overflowWrap: 'anywhere', fontSize: 12 } }, url),
          hint(sessionLabels[session?.state || 'suspended'],
            session?.checkedAt ? ' · ' + new Date(session.checkedAt).toLocaleTimeString() : ''),
          line(session ? button(tr('Check sign-in', 'Проверить вход'), () => void cloudRequest({ action: 'cloud.check', url })) : null,
            effective.browser.cloud && !effective.restricted && (!session || session.state === 'changed')
              ? button(tr('Review again', 'Проверить заново'), () => startReview({ action: 'cloud.verify', url })) : null,
            revoke('cloud', url)));
      };
      const activityLabel = {
        'trust.permissions': tr('Permissions', 'Изменение прав'), 'trust.computer': tr('Mac action', 'Действие на Mac'),
        'trust.cloud': tr('Cloud sign-in', 'Вход в облаке'), 'trust.revoke': tr('Revocation', 'Отзыв прав'),
        'trust.cloud_read': tr('Cloud read', 'Чтение в облаке'), 'trust.controls': tr('Mac buttons', 'Кнопки на Mac'),
        'trust.cloud_control': tr('Cloud filter', 'Фильтр в облаке'), 'browser.read': tr('Page read', 'Чтение страницы'),
        'browser.actions': tr('Page actions', 'Действия на странице'), 'browser.access': tr('Site access', 'Доступ к сайту'),
        'vault.request': tr('API request', 'Запрос доступа к API'), 'vault.grant': tr('API grant', 'Доступ к API'),
        'vault.use': tr('API call', 'Обращение к API'), 'vault.revoke': tr('API revocation', 'Отзыв доступа к API'),
        'vault.check': tr('API check', 'Проверка API'),
      };
      const globalIssues = effective.issues.filter(k => k !== 'command_list_missing').map(k => issue[k]).filter(Boolean);
      return h('div', { className: 'dots-trust-stack' },
        globalIssues.length ? h('div', { className: 'dots-hint', role: 'status' }, globalIssues.join(' ')) : null,
        h('details', { className: 'dots-trust-presets' },
          h('summary', null, tr('Choose a starting point', 'Быстрая настройка')),
          h('div', { className: 'dots-trust-stack' },
            hint(tr('Project uses your workspace and configured read commands. Expanded adds home-folder access, all shell commands, configured MCP servers and selected Mac apps. Both use local public browsing. Sign-ins and API keys require separate grants.',
              '«Проект» использует рабочие папки и настроенные команды чтения. «Расширенный» добавит всю домашнюю папку, любые команды, настроенные MCP и выбранные приложения Mac. Оба режима включают локальный браузер для публичных сайтов. Аккаунты и ключи выдаются отдельно.')),
            line(button(tr('Project', 'Проект'), project, effective.paused || (!host.workspace.length && !fields.roots)),
              button(tr('Expanded', 'Расширенный'), expanded, effective.paused)))),
        h('div', { className: 'dots-trust-list' },
          details('filesystem', 'file', files[effective.filesystem], initial.files !== 'none', h(Fragment, null,
            select('files', titles.filesystem, files),
            ['read_only','workspace_write'].includes(fields.files) ? input('roots', tr('Absolute folders, one per line', 'Абсолютные пути, по одному на строку'), '~/Projects', true) : null,
            fields.files === 'full_home' ? hint(tr('Includes personal files. Protected folders remain excluded from file tools.',
              'Включает личные файлы. Инструменты работы с файлами исключают защищённые папки.')) : null)),
          details('shell', 'wrench', shell[effective.shell], initial.shell !== 'none', h(Fragment, null,
            select('shell', titles.shell, shell),
            ['read_only','workspace_write'].includes(fields.shell) && !dotsTrustList(fields.commands).length
              ? hint(issue.command_list_missing) : null,
            ['read_only','workspace_write'].includes(fields.shell) ? input('commands', tr('Allowed command names', 'Имена разрешённых команд'), 'pwd, ls') : null,
            fields.shell === 'none' ? null : fields.shell === 'read_only' ? hint(tr(
              'Allowed read commands are pwd, date, ls, cat, head, tail, wc and git (status, branch name or commit ID). File arguments also need folder access.',
              'Для чтения доступны pwd, date, ls, cat, head, tail, wc и git (статус, имя ветки или идентификатор коммита). Для чтения файлов нужен доступ к папке.')) :
            hint(tr('Commands run with your OS permissions. A list of names cannot restrict every argument. Only allow commands you trust.',
              'Команды выполняются с вашими правами в ОС. Список имён не ограничивает все аргументы. Разрешайте только доверенные команды.')))),
          details('computerUse', 'cpu', effective.computer.apps.length ? String(effective.computer.apps.length) : none, initial.mac, h(Fragment, null,
            line(h(Switch, { checked: fields.mac, onChange: mac => change({ mac }), disabled: busy || (!host.computer.available && !fields.mac), label: titles.computerUse }),
              tr('Work in selected apps', 'Работать в выбранных приложениях')),
            host.computer.available ? line(button(tr('Check Mac permissions and apps', 'Проверить права и приложения Mac'), () => void inspect(), effective.paused),
              host.computer.accessibility !== null ? hint(tr('Accessibility', 'Универсальный доступ'), ' · ', host.computer.accessibility ? open : none) : null)
              : hint(tr('Available with Swift on macOS.', 'Нужны macOS и Swift.')),
            fields.mac ? input('apps', tr('App identifiers', 'Идентификаторы приложений'), 'com.apple.TextEdit') : null,
            fields.mac && apps.length ? toggle('apps', apps) : null,
            hint(tr('Checks running app IDs without capturing the screen. Dots can read native button titles. Switching apps and pressing a button require separate confirmation. Grant Accessibility in System Settings → Privacy & Security.',
              'Проверка получает идентификаторы открытых приложений без снимков экрана. Бот может прочитать названия системных кнопок. Переключение приложений и нажатие кнопки требуют отдельного подтверждения. Разрешение выдаётся в настройках macOS → Конфиденциальность и безопасность → Универсальный доступ.')))),
          details('mcpServers', 'send', effective.mcp.allowed.length ? effective.mcp.allowed.length + (effective.mcp.telegram ? ' · Telegram' : '') : none,
            initial.mcp.length > 0, h(Fragment, null,
              input('mcp', tr('Allowed server IDs', 'Разрешённые серверы'), 'telegram'),
              toggle('mcp', configured.filter(x => !host.excluded.includes(x))),
              hint(host.mcp.bound ? tr('MCP policy service is active. The Dot will check the connection when needed.',
                'Служба прав MCP активна. Подключение бот проверит при обращении.') : tr('Enable MCP scope in Harness before using this grant.', 'Включите службу прав MCP в Harness.')),
              hint(tr('Telegram MCP uses your connected account. The separate remote bot is configured under Remote.',
                'Telegram MCP использует подключённый аккаунт. Удалённый бот настраивается отдельно.')))),
          details('browser', 'globe', publicWeb ? modes[initial.browser] : none, initial.browser !== 'none', h(Fragment, null,
            select('browser', titles.browser, modes),
            fields.browser !== 'none' ? h(Fragment, null,
              input('domains', cloudChosen ? tr('Exact domains required', 'Укажите точные домены') :
                tr('Domains · empty allows all public sites', 'Домены · пустой список разрешит все публичные сайты'), 'example.org'),
              select('tabs', tr('Simultaneous tabs', 'Вкладок одновременно'), [1,2,3,4,5,6,7,8].reduce((o, n) => ({ ...o, [n]: String(n) }), {}))) : null,
            hint(tr('Log in separately in Site access. Turning off browsing suspends saved grants. Revoke removes them.',
              'Войдите в аккаунт ниже в доступе к сайтам. Отключение браузера приостановит выданные права. Отзыв удалит их.')),
            ...effective.browser.sites.map(s => h('div', { className: 'dots-hint', key: s.domain }, s.domain, ' · ',
              s.state === 'renew' ? tr('Sign in again', 'Войдите снова') : s.state === 'sleeping' ? tr('Asleep', 'Спит') : tr('Available', 'Доступно'),
              s.autoRenew ? tr(' · automatic sign-in', ' · автовход') : '')))),
          details('cloud', 'cloud', String(bot.cloudPages.length), bot.cloudPages.length > 0, h(Fragment, null,
            hint(tr('Use a separate profile on your Dots Cloud host. Sign in there and add the exact page to the server list. Local cookies and passwords stay here.',
              'Используйте отдельный профиль на сервере Dots Cloud. Войдите там в аккаунт и добавьте точный адрес страницы в список на сервере. Локальные cookies и пароли останутся на этом устройстве.')),
            hint(tr('Each click or search filter requires a separate approval and an allowed control on the cloud host.',
              'Каждое нажатие или заполнение фильтра нужно разрешить на облачном сервере и отдельно подтвердить в Dots.')),
            ...bot.cloudPages.map(cloudEntry),
            effective.browser.cloud ? h(Fragment, null,
              line(button(tr('Find pages on server', 'Найти страницы на сервере'), discover, effective.restricted)),
              catalog ? h('div', { className: 'dots-trust-stack' },
                hint(catalog.length ? tr('Select a page. Finding it does not grant access or verify sign-in.',
                  'Выберите страницу. Поиск не подтверждает вход и не выдаёт доступ.')
                  : tr('No matching pages. Check the server list, browser profile and domain permissions.',
                    'Страниц нет. Проверьте список на сервере, профиль браузера и разрешённые домены.')),
                ...catalog.map(url => h('button', { type: 'button', key: url, className: 'dots-btn dots-btn-sm',
                  dir: 'ltr', style: { whiteSpace: 'normal', textAlign: 'start', height: 'auto', overflowWrap: 'anywhere' },
                  disabled: busy, onClick: () => setPage(url) }, url))
              ) : null,
              h('label', { className: 'dots-field' }, h('span', { className: 'dots-label' }, tr('HTTPS page without query or fragment', 'HTTPS-страница без параметров и якоря')),
                h('input', { className: 'dots-input', type: 'url', dir: 'ltr', value: page, autoComplete: 'off', disabled: busy, maxLength: 1024,
                  onChange: e => setPage(e.target.value), placeholder: 'https://example.org/home' })),
              line(button(tr('Review cloud access', 'Проверить облачный доступ'), () => startReview({ action: 'cloud.verify', url: page.trim() }), !page.trim() || effective.restricted)))
              : hint(tr('Configure Dots Cloud, then allow cloud browsing for the exact domain.', 'Настройте Dots Cloud и включите облачный браузер для нужного домена.'))))),
        keys.length ? h('div', { className: 'dots-banner' }, hint(tr('Draft', 'Черновик'), ' · ', keys.map(k => titles[k]).join(', ')),
          line(button(tr('Discard', 'Сбросить'), () => change(initial)), button(reviewLabel,
            () => startReview({ action: 'permissions', patch }), effective.paused, 'dots-btn-primary'))) : null,
        h('div', { className: 'dots-card-head' },
          h('details', null, h('summary', null, tr('Recent activity', 'История доступа')),
            bot.activity.length ? bot.activity.map((a, i) => h('div', { className: 'dots-hint', key: i },
              new Date(a.timestamp).toLocaleString(), ' · ', activityLabel[a.actionType] || a.actionType, ' · ', a.policyDecision === 'denied' ? tr('Denied', 'Отказано') : tr('Allowed', 'Разрешено')))
              : hint(tr('No access events yet.', 'Записей пока нет.'))),
          button(tr('Revoke all', 'Отозвать всё'), () => startReview({ action: 'revoke', scope: 'all' }), false, 'dots-btn-danger')));
    }

    function DotsTrustSettings({ store, snap, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [view, setView] = useState(null);
      const [selected, setSelected] = useState(snap?.selectedBotId || '');
      const [busy, setBusy] = useState(false);
      const [apps, setApps] = useState([]);
      const [note, setNote] = useState('');
      const [failed, setFailed] = useState(false);
      const seq = useRef(0);
      const lock = useRef(false);
      const path = '/api/proactive-bots/trust';
      const load = async () => {
        const version = ++seq.current;
        try {
          const value = await store.api(path);
          if (!Array.isArray(value?.bots) || !value.host) throw new Error();
          if (version === seq.current) { setView(value); setFailed(false); }
        } catch { if (version === seq.current) setFailed(true); }
      };
      useEffect(() => {
        void load();
        return () => { seq.current++; };
      }, [store, snap?.bots, snap?.vaultSites, snap?.killSwitch?.globalPaused]);
      const bot = view?.bots.find(b => b.id === selected) || view?.bots[0];
      const operation = async fn => {
        if (lock.current) return false;
        lock.current = true;
        setBusy(true);
        setNote('');
        try {
          const text = await fn();
          setNote(text);
          return true;
        } catch (error) {
          const messages = {
            ACCESS_CHANGED: tr('Permissions changed in another window. Check them again.', 'Права уже изменились. Проверьте их ещё раз.'),
            ACCESS_INVALID_SCOPE: tr('Check the folders, server IDs, allowed apps and commands.', 'Проверьте папки, имена серверов, приложения и команды.'),
            ACCESS_PENDING_LIMIT: tr('Resolve outstanding approvals first.', 'Сначала разберите предыдущие запросы в подтверждениях.'),
            COMPUTER_UNAVAILABLE: tr('Check that Swift is installed on this Mac.', 'Проверьте, установлен ли Swift на этом Mac.'),
            CLOUD_SIGN_IN_REQUIRED: tr('Sign in to the separate browser on the cloud host.', 'Войдите на сайт в отдельном браузере на облачном сервере.'),
            CLOUD_EXACT_PUBLIC_URL_REQUIRED: tr('Use an exact HTTPS address without parameters.', 'Введите точный HTTPS-адрес без параметров.'),
            CLOUD_GRANT_LIMIT: tr('Remove a cloud page before adding another one.', 'Удалите одну из облачных страниц, чтобы добавить новую.'),
            BROWSER_BUSY: tr('A browser task is running. Try again shortly.', 'Браузер занят. Повторите попытку позже.'),
            CLOUD_ACCESS_UNAVAILABLE: tr('Check the cloud service, exact page and dedicated profile.', 'Проверьте облачный сервис, полный адрес страницы и отдельный профиль.'),
            BROWSER_DOMAIN_NOT_GRANTED: tr('First allow this domain for the Dot.', 'Сначала разрешите этот домен для бота.'),
          };
          setNote(Object.hasOwn(messages, error?.message) ? messages[error.message]
            : tr('Could not confirm the change. Check the current permissions and approval status.',
              'Изменение не подтверждено. Проверьте текущие права и статус запроса в подтверждениях.'));
          return false;
        } finally {
          await load();
          setBusy(false);
          lock.current = false;
        }
      };
      const inspect = () => operation(async () => {
        const result = await store.api(path, { method: 'POST', body: { action: 'computer.inspect' } });
        setApps(result.apps);
        return tr('Available Mac apps', 'Доступные приложения Mac') + ' · ' + result.apps.length;
      });
      const cloudRequest = (data, done) => operation(async () => {
        const value = await store.api(path, { method: 'POST', body: { ...data, botId: bot.id, revision: bot.revision } });
        if (data.action === 'cloud.discover' ? !Array.isArray(value.pages) : !value.session?.state) throw new Error();
        done?.(value);
        return data.action === 'cloud.discover'
          ? tr('Pages found', 'Найдено страниц') + ' · ' + value.pages.length
          : tr('Check complete. See the page status.', 'Проверка завершена. Посмотрите статус страницы.');
      });
      const perform = data => operation(async () => {
        const request = await store.api(path, { method: 'POST', body: { ...data, botId: bot.id, revision: bot.revision } });
        if (data.action === 'revoke') {
          if (!request?.revoked) throw new Error();
        } else {
          if (!request?.approvalId || request.status !== 'awaiting_approval') throw new Error();
          const step = await store.requestStepUp(request.approvalId);
          if (!step?.stepUpToken || step.approvalId !== request.approvalId) throw new Error();
          const applied = await store.decideApproval(request.approvalId, 'approved', '', { stepUpToken: step.stepUpToken });
          if (applied?.applied !== true) throw new Error();
        }
        await Promise.allSettled([store.loadBotDetail?.(bot.id), store.loadApprovals?.(), store.loadVaultSites?.()]);
        return data.action === 'revoke' ? tr('Access revoked.', 'Доступ отозван.') : tr('Access updated.', 'Права обновлены.');
      });
      return h('section', { className: 'dots-trust-stack' },
        h('style', null, `
          .dots-trust-stack { display:flex; flex-direction:column; gap:10px; min-width:0; }
          .dots-trust-stack summary { cursor:pointer; font-size:12.5px; }
          .dots-trust-list { border:1px solid var(--dsw-alias-border-l1); border-radius:12px; min-width:0; }
          .dots-trust-line + .dots-trust-line { border-top:1px solid var(--dsw-alias-border-l1); }
          .dots-trust-line > summary { display:grid; grid-template-columns:16px minmax(0,1fr) minmax(0,auto) 14px; align-items:center; gap:8px; padding:12px; overflow-wrap:anywhere; }
          .dots-trust-line > summary::-webkit-details-marker { display:none; }
          .dots-trust-line > summary strong { font-weight:550; }
          .dots-trust-line[open] > summary svg:last-child { transform:rotate(180deg); }
          .dots-trust-line > .dots-trust-stack, .dots-trust-presets > .dots-trust-stack { padding:4px 12px 12px; }
          .dots-trust-line:hover { background:color-mix(in srgb,var(--dots-accent) 3%,transparent); }
          .dots-trust-value { color:var(--dsw-alias-label-secondary); font-size:11.5px; text-align:end; max-width:15ch; }
          .dots-trust-value[data-enabled=yes] { color:var(--dots-accent-text); }
          .dots-trust-option { display:flex; align-items:center; gap:6px; font-size:12px; min-width:0; cursor:pointer; }
          .dots-trust-option input { flex:none; margin:0; accent-color:var(--dots-accent); }
        `),
        h('div', { className: 'dots-card-head' },
          h('strong', { className: 'dots-card-title' }, h(SmallIcon, { kind: 'shield' }), tr('Dot permissions', 'Права бота')),
          h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy, onClick: () => { setNote(''); void load(); } },
            h(SmallIcon, { kind: 'refresh' }), tr('Refresh', 'Обновить'))),
        failed ? h('div', { className: 'dots-banner dots-banner-error', role: 'alert' },
          tr('Could not refresh permissions. Reconnect to Dots.', 'Не удалось обновить права. Проверьте подключение к Dots.')) : null,
        !view && !failed ? h('div', { className: 'dots-hint', role: 'status' }, tr('Loading permissions…', 'Загружаю права…')) : null,
        view && !bot ? h('div', { className: 'dots-hint' }, tr('Create a Dot to manage access.', 'Создайте бота, чтобы настроить доступ.')) : null,
        bot ? h('select', { className: 'dots-select', value: bot.id, disabled: busy, 'aria-label': tr('Choose a Dot', 'Выберите бота'),
          onChange: ev => { setSelected(ev.target.value); setNote(''); } },
          ...view.bots.map(row => h('option', { key: row.id, value: row.id }, row.name))) : null,
        busy || note ? h('div', { className: 'dots-hint', role: 'status' }, busy ? tr('Checking…', 'Проверяю…') : note) : null,
        bot ? h(DotsTrustEditor, { key: bot.id + ':' + bot.revision, bot, host: view.host, tr, busy: busy || failed, perform, inspect, apps, cloudRequest }) : null,
        view && typeof DotsTrustVault === 'function' ? h(DotsTrustVault, {
          key: 'api:' + (bot?.id || ''), store, snap, t, selectedBotId: bot?.id, initialVault: view.vault,
        }) : null);
    }

    // The model supplies one opaque request ID. The trusted route supplies every displayed permission.
    function DotsTrustVaultCard({ store, t, botId, block }) {
      if (!store || !botId || !/^vlt_[a-z0-9]{26}$/.test(block?.requestId || '')) return null;
      return h(DotsTrustVault, { key: botId + block.requestId, store, t, botId, requestId: block.requestId });
    }

    function dotsApiNames(tr) {
      return {
        bearer: tr('Bearer token', 'Токен Bearer'), api_key: tr('API key · X-API-Key', 'Ключ API · X-API-Key'),
        basic: tr('Login and password · Basic', 'Логин и пароль · Basic'),
      };
    }

    function dotsApiOutputs(tr) {
      return {
        status: tr('HTTP status only', 'Только статус HTTP'), number: tr('One number', 'Одно число'),
        boolean: tr('Yes or no', 'Да или нет'), count: tr('List length', 'Размер списка'),
      };
    }

    function dotsApiOutcome(tr, result) {
      const labels = {
        success: tr('Request succeeded', 'Запрос выполнен'),
        denied: tr('Access denied. Check the key and its permissions.', 'Доступ запрещён. Проверьте ключ и его права.'),
        redirect: tr('Redirect blocked. Check the address.', 'Переадресация заблокирована. Проверьте адрес.'),
        http_error: tr('Check the API response status', 'Проверьте код ответа API'),
        unexpected_data: tr('Check the JSON field and its type.', 'Проверьте поле JSON и его тип.'),
        dns_failed: tr('No public address found. No key sent.', 'Публичный адрес не найден. Ключ не отправлен.'),
        timeout: tr('Request timed out', 'Время ожидания истекло'),
        network_error: tr('Could not establish a secure connection', 'Не удалось установить защищённое соединение'),
        started: tr('Sent, no confirmed response', 'Отправлено, ответ не подтверждён'),
      };
      return [result.status ? 'HTTP ' + result.status : '', labels[result.code],
        typeof result.value === 'boolean' ? (result.value ? tr('Yes', 'Да') : tr('No', 'Нет')) : result.value]
        .filter(x => x !== '' && x != null).join(' · ');
    }

    function DotsApiGrant({ entry, mode, owner, onCancel }) {
      const { tr, button, busy, run } = owner;
      const [limit, setLimit] = useState('1');
      const [ttl, setTtl] = useState('1');
      const [output, setOutput] = useState(entry.output);
      const [field, setField] = useState(entry.field || '');
      const [verified, setVerified] = useState(false);
      const [invalid, setInvalid] = useState(false);
      const secret = useRef(null);
      const login = useRef(null);
      const renew = mode === 'renew';
      const basic = entry.kind === 'basic';
      const submit = () => {
        if (!verified || busy) return;
        const body = {
          action: renew ? 'vault.renew' : 'vault.grant', id: entry.id, revision: entry.revision,
          limit: Number(limit), ttlDays: Number(ttl), output, field: output === 'status' ? '' : field.trim(),
        };
        if (!renew) {
          const typed = secret.current?.value || '';
          const value = basic ? typed : entry.kind === 'bearer' ? typed.trim().replace(/^Bearer +/i, '') : typed.trim();
          if (value.length < 4 || value.length > 4096 || (basic ? !login.current?.value.trim() : !/^[!-~]+$/.test(value))) {
            setInvalid(true);
            return;
          }
          body.value = value;
          secret.current.value = '';
          if (basic) {
            body.username = login.current.value;
            login.current.value = '';
          }
        }
        setInvalid(false);
        void run(body, tr('Access saved. This Dot can use the approved address.', 'Доступ выдан. Бот может обратиться по разрешённому адресу.'));
      };
      const keepLocal = event => event.stopPropagation();
      const privateInput = (ref, title, size) => h('label', { className: 'dots-label' }, title,
        h('input', { type: 'password', autoComplete: 'new-password', autoCapitalize: 'none', spellCheck: false,
          onPaste: keepLocal, onInput: keepLocal, onKeyDown: keepLocal, onKeyUp: keepLocal, onDrop: keepLocal,
          ref, className: 'dots-input', maxLength: size, disabled: busy, 'aria-label': title }));
      const select = (title, value, set, options) => h('label', { className: 'dots-label', style: { flex: '1 1 124px' } },
        title, h('select', { className: 'dots-select', value, disabled: busy, onChange: e => set(e.target.value) },
          ...Object.entries(options).map(([v, label]) => h('option', { key: v, value: v }, label))));
      return h(Fragment, null,
        h('div', { className: 'dots-hint' }, tr(
          'Check the address against the service documentation. Use a read-only key. The server at this address will receive it.',
          'Сверьте адрес с документацией сервиса. Используйте ключ только для чтения. Сервер по этому адресу получит ключ.')),
        h('div', { className: 'dots-actions', style: { flexWrap: 'wrap' } },
          select(tr('Request limit', 'Лимит запросов'), limit, setLimit, { 1: '1', 5: '5', 10: '10', 30: '30', 100: '100' }),
          select(tr('Days', 'Срок в днях'), ttl, setTtl, { 1: '1', 7: '7', 30: '30', 90: '90' })),
        select(tr('What the Dot sees', 'Что увидит бот'), output, setOutput, dotsApiOutputs(tr)),
        output !== 'status' ? h('label', { className: 'dots-label' },
          tr('JSON field · leave blank for the whole value', 'Поле JSON · оставьте пустым для корневого значения'),
          h('input', { className: 'dots-input', placeholder: 'data.remaining', value: field, maxLength: 96, dir: 'ltr',
            disabled: busy, onChange: e => setField(e.target.value) })) : null,
        h('label', { className: 'dots-hint' },
          h('input', { type: 'checkbox', checked: verified, disabled: busy, onChange: e => setVerified(e.target.checked) }),
          ' ', tr('I trust this address and allow this Dot to use it.', 'Я доверяю этому адресу и разрешаю боту доступ.')),
        verified && !renew ? h(Fragment, null,
          basic ? privateInput(login, tr('Login', 'Логин'), 320) : null,
          privateInput(secret, basic ? tr('Password', 'Пароль') : entry.kind === 'bearer'
            ? tr('Token with or without Bearer', 'Токен с префиксом Bearer или без него')
            : tr('API key without a prefix', 'Ключ API без префикса'), entry.kind === 'bearer' ? 4104 : 4096),
          h('div', { className: 'dots-hint' }, tr('Enter credentials here only. They stay out of chat.',
            'Вводите данные только здесь. В переписку они не попадут.'))) : null,
        invalid ? h('div', { role: 'alert', className: 'dots-hint' }, tr('Fill in every required field. Use 4–4096 characters. Tokens cannot contain spaces.',
          'Заполните обязательные поля. Допустимо от 4 до 4096 символов. В самом токене не должно быть пробелов.')) : null,
        h('div', { className: 'dots-actions', style: { flexWrap: 'wrap' } },
          button(renew ? tr('Renew access', 'Продлить доступ') : tr('Save and allow', 'Сохранить и разрешить'), submit, !verified, 'dots-btn-primary'),
          button(tr('Cancel', 'Отмена'), onCancel)));
    }

    function DotsApiEntry({ entry, owner }) {
      const { tr, view, run, button } = owner;
      const [mode, setMode] = useState('');
      const bot = view.bots.find(b => b.id === entry.botId);
      const status = {
        pending: tr('Your approval needed', 'Ждёт решения'), ready: tr('Ready', 'Доступ выдан'),
        paused: tr('Activate the Dot and disable dry run', 'Активируйте бота и отключите пробный режим'),
        unbound: tr('Dot no longer exists', 'Бот больше не существует'), expired: tr('Expired', 'Срок истёк'),
        exhausted: tr('Limit reached', 'Лимит исчерпан'),
      }[entry.status];
      const url = new URL(entry.endpoint);
      const saved = entry.hasCredential;
      const editable = entry.status === 'pending' || (saved && ['ready', 'expired', 'exhausted'].includes(entry.status));
      const send = (action, message) => () => void run({ action, id: entry.id, revision: entry.revision }, message);
      const date = value => new Date(value).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
      return h('div', { className: 'dots-auth-card', style: { overflowWrap: 'anywhere' } },
        h('div', { className: 'dots-actions', style: { flexWrap: 'wrap', justifyContent: 'space-between' } },
          h('strong', null, bot?.name || entry.botId),
          h('span', { className: 'dots-hint' }, status)),
        h('div', { dir: 'ltr' }, 'GET ', h('strong', null, url.origin), url.pathname),
        h('div', { className: 'dots-hint' }, [dotsApiNames(tr)[entry.kind], dotsApiOutputs(tr)[entry.output], entry.field]
          .filter(Boolean).join(' · ')),
        h('div', { className: 'dots-hint' },
          saved ? tr('Requests left', 'Осталось запросов') + ' ' + entry.remaining + ' · ' : '',
          tr('Until ', 'До ') + date(entry.expiresAt)),
        entry.last ? h('div', { className: 'dots-hint' }, date(entry.last.at) + ' · ' + dotsApiOutcome(tr, entry.last)) : null,
        mode === 'last' && entry.status === 'ready' ? h(Fragment, null,
          h('div', { className: 'dots-hint', role: 'alert' }, tr('This test will use the last request. The Dot will need renewed access.',
            'Проверка израсходует последний запрос. Чтобы бот смог обратиться к API, придётся продлить доступ.')),
          h('div', { className: 'dots-actions' },
            button(tr('Use the last request', 'Потратить последний запрос'), () => {
              setMode('');
              send('vault.check')();
            }, entry.busy),
            button(tr('Cancel', 'Отмена'), () => setMode(''))))
        : mode === 'revoke' ? h(Fragment, null,
          h('div', { className: 'dots-hint' }, tr('This removes the saved credential from Dots. Revoke the key itself at the provider.',
            'Данные будут удалены из Dots. Сам ключ можно отозвать у провайдера.')),
          h('div', { className: 'dots-actions' },
            button(tr('Revoke and delete', 'Отозвать и удалить'), send('vault.revoke', tr('Access revoked.', 'Доступ отозван.')), false, 'dots-btn-danger'),
            button(tr('Cancel', 'Отмена'), () => setMode(''))))
        : mode && editable ? h(DotsApiGrant, { entry, owner, mode, onCancel: () => setMode('') })
        : h('div', { className: 'dots-actions', style: { flexWrap: 'wrap' } },
          editable && !saved ? button(tr('Review request', 'Рассмотреть запрос'), () => setMode('grant'), false, 'dots-btn-primary') : null,
          entry.status === 'ready' ? button(tr('Test · uses 1 request', 'Проверить · 1 запрос'), entry.remaining === 1 ? () => setMode('last') : send('vault.check'), entry.busy) : null,
          editable && saved ? button(tr('Renew', 'Продлить'), () => setMode('renew')) : null,
          editable && saved ? button(tr('Replace', 'Заменить'), () => setMode('grant')) : null,
          button(saved ? tr('Revoke', 'Отозвать') : tr('Decline', 'Отклонить'),
            saved ? () => setMode('revoke') : send('vault.revoke', tr('Request removed.', 'Запрос удалён.')), false, 'dots-btn-danger')));
    }

    function DotsApiRequest({ owner }) {
      const { tr, view, busy, button, run } = owner;
      const [open, setOpen] = useState(false);
      const [id, setId] = useState('');
      const [kind, setKind] = useState('bearer');
      const [endpoint, setEndpoint] = useState('');
      const bots = view.bots.filter(b => b.active && (!owner.selectedBotId || owner.selectedBotId === b.id));
      const botId = bots.find(b => b.id === id)?.id || bots[0]?.id;
      if (!bots.length) return h('div', { className: 'dots-hint' }, tr('Activate a Dot to add access.', 'Для выдачи доступа активируйте бота.'));
      if (!open) return h('div', null, button(tr('Add API access', 'Добавить доступ к API'), () => setOpen(true)));
      const create = async () => {
        if (await run({ action: 'vault.request', botId, endpoint: endpoint.trim(), kind },
          tr('Check the request below.', 'Проверьте запрос ниже.'))) {
          setOpen(false);
          setEndpoint('');
        }
      };
      return h('div', { className: 'dots-auth-card' },
        h('select', { className: 'dots-select', value: botId, disabled: busy, 'aria-label': tr('Dot', 'Бот'), onChange: e => setId(e.target.value) },
          ...bots.map(b => h('option', { key: b.id, value: b.id }, b.name))),
        h('select', { className: 'dots-select', value: kind, disabled: busy, 'aria-label': tr('Type', 'Тип'), onChange: e => setKind(e.target.value) },
          ...Object.entries(dotsApiNames(tr)).map(([v, label]) => h('option', { key: v, value: v }, label))),
        h('label', { className: 'dots-label' }, tr('Exact HTTPS address for GET', 'Точный HTTPS-адрес для GET'),
          h('input', { className: 'dots-input', dir: 'ltr', maxLength: 500, autoComplete: 'off', placeholder: 'https://api.example.com/v1/quota',
            value: endpoint, disabled: busy, onChange: e => setEndpoint(e.target.value) })),
        h('div', { className: 'dots-hint' }, tr('No query or secrets in the address. The Dot sees the address.',
          'Укажите адрес без параметров и секретов. Бот увидит адрес.')),
        h('div', { className: 'dots-actions' },
          button(tr('Continue', 'Далее'), create, !endpoint.trim(), 'dots-btn-primary'),
          button(tr('Cancel', 'Отмена'), () => { setOpen(false); setEndpoint(''); })));
    }

    function DotsTrustVault({ store, snap, t, requestId, botId, selectedBotId, initialVault }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [view, setView] = useState(initialVault || null);
      const [showAll, setShowAll] = useState(false);
      const locked = useRef(false);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState('');
      const seq = useRef(0);
      const path = '/api/proactive-bots/trust';
      const refresh = async () => {
        const version = ++seq.current;
        try {
          const data = await store.api(path, requestId ? { method: 'POST', body: { action: 'vault.card', id: requestId, botId } } : {});
          if (seq.current === version) setView(data?.vault || { available: false });
        } catch { if (seq.current === version) setView({ available: false }); }
      };
      useEffect(() => {
        // Settings already fetched a complete owner snapshot. Inline cards still
        // require their own request-to-Dot binding check on the server.
        if (initialVault && !requestId) {
          if (!locked.current) setView(initialVault);
        } else void refresh();
        return () => { seq.current++; };
      }, [store, requestId, botId, initialVault, snap?.vaultSites]);
      const run = async (body, message) => {
        if (busy || locked.current) return false;
        locked.current = true;
        setBusy(true);
        setNote('');
        seq.current++;
        try {
          const data = await store.api(path, { method: 'POST', body });
          if (!data?.vault?.available) throw new Error();
          if (requestId) await refresh();
          else setView(data.vault);
          setNote(data.result ? dotsApiOutcome(tr, data.result) : message || '');
          return true;
        } catch (error) {
          const errors = {
            VAULT_INVALID_SCOPE: tr('Check the HTTPS address or JSON field.', 'Проверьте HTTPS-адрес или поле JSON.'),
            VAULT_INVALID_CREDENTIAL: tr('Check the login and key format.', 'Проверьте логин и формат ключа.'),
            VAULT_REQUEST_LIMIT: tr('Remove an old request first.', 'Сначала удалите старый запрос.'),
            VAULT_BUSY: tr('This request is already in progress.', 'Запрос уже выполняется.'),
          };
          setNote(Object.hasOwn(errors, error?.message) ? errors[error.message]
            : tr('Check the latest access status and try again.', 'Проверьте текущий статус доступа и повторите попытку.'));
          await refresh();
          return false;
        } finally { locked.current = false; setBusy(false); }
      };
      const button = (label, onClick, disabled, style = '') =>
        h('button', { type: 'button', className: 'dots-btn dots-btn-sm ' + style, disabled: busy || disabled, onClick }, label);
      const owner = { tr, view, run, button, busy, selectedBotId };
      const rows = view?.entries || [];
      const entries = rows.filter(r => requestId ? (r.id === requestId && r.botId === botId && r.status !== 'unbound')
        : !selectedBotId || showAll || r.botId === selectedBotId)
        .sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending'));
      const pending = entries.filter(row => row.status === 'pending').length;
      const others = !requestId && selectedBotId && rows.some(r => r.botId !== selectedBotId);
      const reload = button(tr('Refresh', 'Обновить'), () => { setNote(''); void refresh(); });
      if (!view) return h('div', { className: 'dots-hint' }, tr('Checking access…', 'Проверяю доступ…'));
      if (!view.available) return h('div', { className: 'dots-hint' },
        tr('Cannot open API vault. Check the Dots connection and local storage.', 'Не удалось открыть сейф API. Проверьте подключение к Dots и локальное хранилище.'), ' ', reload);
      return h('section', { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        h('div', { className: 'dots-actions', style: { justifyContent: 'space-between', flexWrap: 'wrap' } },
          h('strong', null, h(SmallIcon, { kind: 'lock', size: 14 }), ' ', tr('API access', 'Доступ к API')), reload),
        !requestId ? h('div', { className: 'dots-actions', style: { flexWrap: 'wrap' } },
          h('span', { className: 'dots-hint' }, showAll || !selectedBotId ? tr('All Dots', 'Все боты') :
            view.bots.find(b => b.id === selectedBotId)?.name || selectedBotId, ' · ',
            tr('Pending', 'Ждут решения'), ' ', pending),
          others ? button(showAll ? tr('Only selected Dot', 'Только выбранный бот') : tr('Show all Dots', 'Показать всех ботов'),
            () => setShowAll(!showAll)) : null) : null,
        !view.persistent && entries.length ? h('div', { className: 'dots-hint' }, tr(
          'Temporary storage. Keys will be lost on restart.', 'Временное хранилище. После перезапуска ключи исчезнут.')) : null,
        !requestId ? h(DotsApiRequest, { owner }) : null,
        note || busy ? h('div', { className: 'dots-hint', role: 'status' }, busy ? tr('Working…', 'Выполняю…') : note) : null,
        entries.length ? entries.map(entry => h(DotsApiEntry, { key: entry.id + entry.revision, owner, entry }))
          : h('div', { className: 'dots-hint' }, requestId
            ? tr('No current request for this Dot.', 'У этого бота нет такого запроса.')
            : tr('Requests for read-only access appear here. Keys are entered separately from chat.',
              'Здесь появятся запросы на чтение данных. Для ключей есть отдельная форма.')));
    }

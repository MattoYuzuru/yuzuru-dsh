    // The form is owner-only. Never put tokens, pairing codes or API errors in
    // the Dots store, a settings draft, the clipboard or persistent browser state.
    function DotsRemoteSettings({ store, snap, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const endpoint = '/api/proactive-bots/remote';
      const [status, setStatus] = useState(null);
      const [busy, setBusy] = useState(false);
      const [warning, setWarning] = useState('');
      const [confirming, setConfirming] = useState(false);
      const [code, setCode] = useState('');
      const secret = useRef(null);
      const owner = useRef(null);
      const bot = useRef(null);
      const desktopSecret = useRef(null), desktopOwner = useRef(null), desktopCode = useRef(null);
      const version = useRef(0);
      const bots = (snap.bots || []).filter(item => item.status !== 'archived');
      const issue = warning || status?.error;
      const errors = {
        desktop_owner: tr('Enter the numeric ID shown by /desktop.', 'Введите числовой ID из ответа на /desktop.'),
        desktop_pair: tr('Check the code. If it expired, send /desktop stop and pair again.',
          'Проверьте код. Если срок истёк, отправьте /desktop стоп и повторите привязку.'),
        token: tr('Check the token in BotFather.', 'Проверьте токен в BotFather.'),
        owner: tr('Use your numeric Telegram user ID or leave it blank.', 'Укажите числовой ID своего аккаунта в Telegram или оставьте поле пустым.'),
        pair: tr('The code expired or the account changed. Start over.', 'Код истёк или изменился аккаунт. Начните заново.'),
        bot: tr('Choose an existing Dot.', 'Выберите доступного бота.'),
        busy: tr('Wait for the current reply or send /cancel.', 'Дождитесь ответа или отправьте /cancel.'),
        expired: tr('The code expired. Connect again for a new one.', 'Код истёк. Подключитесь ещё раз, чтобы получить новый.'),
        webhook: tr('This bot already has an active webhook. Use a separate bot.', 'У этого бота активен вебхук. Создайте отдельного бота.'),
        conflict: tr('Another service or Dots Cloud is using this bot. Disconnect it there first.', 'Этот бот уже подключён к другому сервису или Dots Cloud. Сначала отключите его там.'),
        menu: tr('This bot already has a command menu. Use a dedicated bot.', 'У бота уже настроено меню команд. Подключите отдельного бота.'),
        blocked: tr('Unblock the bot in Telegram and send /start.', 'Разблокируйте бота в Telegram и отправьте /start.'),
        rate: tr('Telegram requested a pause. Dots will retry.', 'Telegram запросил паузу. Dots повторит попытку.'),
        storage: tr('Cannot open private storage. Check permissions and other Dots instances.', 'Не удалось открыть хранилище. Проверьте права и другие запущенные копии Dots.'),
        cleanup: tr('Access revoked. Telegram could not remove the menu. Rotate the token in BotFather.', 'Доступ отозван. Меню в Telegram осталось. Обновите токен в BotFather.'),
      };
      const fallback = tr('Check the connection to Dots and Telegram, then try again.', 'Проверьте связь с Dots и Telegram и повторите попытку.');
      const refresh = async () => {
        const revision = ++version.current;
        try {
          const data = await store.api(endpoint);
          if (revision !== version.current || !data?.status) return;
          setStatus(data.status);
          if (data.status.ownerId || data.status.pendingOwnerId || !data.status.enabled) setCode('');
          setWarning(current => current === 'network' ? '' : current);
        } catch { if (revision === version.current) setWarning('network'); }
      };
      useEffect(() => {
        void refresh();
        return () => { version.current++; };
      }, [store]);
      useEffect(() => {
        if (busy || !status?.enabled) return;
        const timer = setInterval(() => { void refresh(); }, status.ownerId && status.connected ? 12000 : 2200);
        return () => clearInterval(timer);
      }, [busy, status?.enabled, status?.ownerId, status?.connected]);
      const run = async action => {
        if (busy) return;
        const body = { action };
        if (action === 'desktop_connect') {
          body.ownerId = desktopOwner.current?.value.trim();
          body.token = desktopSecret.current?.value.trim();
          desktopSecret.current.value = '';
          if (!body.token) { setWarning('token'); return; }
          if (!body.ownerId) { setWarning('desktop_owner'); return; }
        }
        if (action === 'desktop_confirm') {
          body.code = desktopCode.current?.value.trim();
          desktopCode.current.value = '';
        }
        if (action === 'connect') {
          body.token = secret.current?.value.trim();
          if (!body.token) { setWarning('token'); secret.current?.focus(); return; }
          body.ownerId = owner.current?.value.trim();
          body.botId = bot.current?.value;
          secret.current.value = '';
        }
        if (action === 'confirm') body.ownerId = status.pendingOwnerId;
        if (action === 'frames') body.enabled = !status.videoFrames;
        setBusy(true);
        setWarning('');
        const revision = ++version.current;
        try {
          const result = await store.api(endpoint, { method: 'POST', body });
          if (revision !== version.current || !result?.status) return;
          setCode(result.pairingCode || '');
          setStatus(result.status);
          setConfirming(false);
          if (result.released === false) setWarning('cleanup');
        } catch (error) {
          let key = String(error?.message || '').replace(/^telegram_/, '');
          if (action.startsWith('desktop_')) {
            if (key === 'owner') key = 'desktop_owner';
            if (key === 'pair' || key === 'expired') key = 'desktop_pair';
            if (key === 'rate') key = 'request';
          }
          if (revision === version.current) setWarning(Object.hasOwn(errors, key) ? key : 'request');
          if (revision === version.current && action === 'desktop_confirm') await refresh();
        } finally { setBusy(false); }
      };
      const heading = (icon, text) => h('div', { className: 'dots-card-title' }, h(SmallIcon, { kind: icon }), text);
      const hint = (...children) => h('div', { className: 'dots-hint', style: { overflowWrap: 'anywhere' } }, ...children);
      const button = (label, action, kind = '') => h('button', {
        type: 'button', className: 'dots-btn ' + kind, disabled: busy,
        onClick: () => { if (typeof action === 'function') action(); else void run(action); },
      }, label);
      const link = (name, label) => h('a', { href: 'https://t.me/' + name,
        target: '_blank', rel: 'noreferrer noopener', className: 'dots-btn dots-btn-sm' }, label, h(SmallIcon, { kind: 'external', size: 12 }));
      const row = (...children) => h('div', { className: 'dots-actions' }, ...children);
      const fields = { disabled: busy, className: 'dots-input', spellCheck: false, autoCapitalize: 'none', autoCorrect: 'off' };
      const statusText = !status ? tr('Checking…', 'Проверка…')
        : !status.enabled ? tr('Off', 'Выключен') : !status.connected ? tr('Connecting', 'Подключение')
          : !status.ownerId ? tr('Pairing', 'Привязка') : status.running ? tr('Replying', 'Отвечает') : tr('Connected', 'Подключён');
      const stage = status?.enabled && !status.ownerId;
      const sender = status?.sender;
      const senderFields = () => h('details', { onToggle: e => {
        if (!e.currentTarget.open && desktopSecret.current) desktopSecret.current.value = '';
      } },
        h('summary', { style: { cursor: 'pointer' } }, tr('Send directly to my cloud bot', 'Отправлять прямо в облачного бота')),
        hint(tr('In your private Dots Cloud chat, send /desktop. Enter the ID it shows. Never send the bot token in chat.',
          'В личном чате Dots Cloud отправьте /desktop и введите ID из ответа. Никогда не отправляйте токен в чат.')),
        h('label', { className: 'dots-label' }, tr('My Telegram ID', 'Мой ID в Telegram'),
          h('input', { ...fields, ref: desktopOwner, autoComplete: 'off', inputMode: 'numeric', maxLength: 16 })),
        h('label', { className: 'dots-label' }, tr('Cloud bot token', 'Токен облачного бота'),
          h('input', { ...fields, ref: desktopSecret, type: 'password', autoComplete: 'new-password', maxLength: 145 })),
        hint(tr('The bot token grants full bot access. Dots encrypts it locally and only sends transfers you approve. This sends a blank pairing request first.',
          'Токен даёт полный доступ к боту. Dots хранит его на компьютере в зашифрованном виде и отправляет выбранный текст только по вашей кнопке. Сначала придёт запрос привязки без личных данных.')),
        row(button(tr('Send pairing request', 'Отправить запрос привязки'), 'desktop_connect', 'dots-btn-primary')));
      const senderPanel = () => h('div', { style: { display: 'grid', gap: 8 } },
        h('strong', null, '@' + sender.username + ' · ID ' + sender.ownerId),
        sender.linked ? hint(tr('Ready to send. In a Dots chat, choose … → Transfer discussion → To Telegram. Check the preview and send.',
          'Отправка доступна. В чате Dots выберите … → Перенести диалог → В Telegram. Проверьте текст и отправьте.'))
          : h('label', { className: 'dots-label' }, tr('Confirm the request in your private chat and enter the 8-digit code within 5 minutes.',
            'Подтвердите запрос в личном чате и введите 8 цифр в течение 5 минут.'),
          h('input', { ...fields, ref: desktopCode, inputMode: 'numeric', autoComplete: 'off', type: 'password', maxLength: 8 })),
        hint(tr('To unlink, send /desktop stop in Telegram, then remove the token here. This leaves the cloud bot running.',
          'Для отключения отправьте /desktop стоп в Telegram и удалите токен здесь. Облачный бот продолжит работать.')),
        row(!sender.linked && button(tr('Confirm code', 'Проверить код'), 'desktop_confirm', 'dots-btn-primary'),
          button(sender.linked ? tr('Remove local token', 'Удалить локальный токен') : tr('Cancel pairing', 'Отменить привязку'),
            'desktop_off', 'dots-btn-danger')));
      const efforts = { off: tr('Off', 'Выключено'), none: tr('None', 'Без рассуждения'), low: tr('Low', 'Низкая'),
        medium: tr('Medium', 'Средняя'), high: tr('High', 'Высокая'), xhigh: tr('Very high', 'Очень высокая'),
        minimal: tr('Minimal', 'Минимальная'), max: tr('Maximum', 'Максимальная') };
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 } },
        !sender && h('div', { className: 'dots-card' },
          h('div', { className: 'dots-card-head' },
            heading('send', tr('Telegram on this computer', 'Telegram на этом компьютере')),
            h('span', { className: 'dots-badge dots-tone-' + (issue ? 'warn' : status?.connected && !stage ? 'success' : 'neutral') },
              issue && status?.enabled ? tr('Check connection', 'Проверьте связь') : statusText)),
          issue ? h('div', { role: 'alert', className: 'dots-hint' }, Object.hasOwn(errors, issue) ? errors[issue] : fallback) : null,
          !status ? button(tr('Refresh', 'Обновить'), refresh) : null,
          status && !status.enabled ? h('div', { style: { display: 'grid', gap: 12, minWidth: 0 } },
            hint(tr('Use a dedicated bot with an empty command menu. Dots replies in your private chat while Harness is running.',
              'Создайте отдельного бота с пустым меню команд. Dots отвечает в личном чате, пока работает Harness.')),
            row(link('BotFather', tr('Create a bot in BotFather', 'Создать бота в BotFather'))),
            h('label', { className: 'dots-label' }, tr('Bot token', 'Токен бота'),
              h('input', { ...fields, type: 'password', autoComplete: 'new-password', ref: secret, maxLength: 145,
                placeholder: tr('Paste the token from BotFather', 'Вставьте токен от BotFather') })),
            bots.length > 0 ? h('label', { className: 'dots-label' }, tr('First Dot', 'Первый собеседник'),
              h('select', { className: 'dots-select', ref: bot, disabled: busy,
                defaultValue: bots.find(item => item.id === snap.selectedBotId)?.id || bots[0].id },
                ...bots.map(item => h('option', { key: item.id, value: item.id }, item.name || item.id)))) :
              hint(tr('Create a Dot to receive answers.', 'Создайте бота в Dots, чтобы получать ответы.')),
            h('details', { onToggle: event => { if (!event.currentTarget.open && owner.current) owner.current.value = ''; } },
              h('summary', { style: { cursor: 'pointer' } }, tr('I know my Telegram user ID', 'Я знаю свой ID в Telegram')),
              h('label', { className: 'dots-label', style: { marginTop: 8 } }, tr('Trusted user ID', 'ID доверенного аккаунта'),
                h('input', { ...fields, autoComplete: 'off', ref: owner, inputMode: 'numeric', maxLength: 16,
                  placeholder: tr('Optional', 'Необязательно') })),
              hint(tr('This account gets access immediately. Leave blank to verify with a code.', 'Этот аккаунт получит доступ сразу. Оставьте поле пустым для проверки по коду.'))),
            hint(tr('Messages and media pass through Telegram and the model services you select. Dots encrypts the token locally. Remote chat cannot execute tools.',
              'Сообщения и вложения проходят через Telegram и выбранные сервисы моделей. Dots шифрует токен на компьютере. Вызов инструментов из этого чата отключён.')),
            row(button(busy ? tr('Checking…', 'Проверяю…') : tr('Connect Telegram', 'Подключить Telegram'), 'connect', 'dots-btn-primary'))) : null,
          status?.enabled ? row(status.username ? link(status.username, '@' + status.username) : null,
            status.ownerId ? h('span', { className: 'dots-hint' }, 'ID ' + status.ownerId) : null,
            button(tr('Refresh', 'Обновить'), refresh, 'dots-btn-ghost')) : null,
          stage && !status.pendingOwnerId ? h('div', { role: 'status' },
            code ? hint(tr('Send this command in your private chat with the bot within 10 minutes. Keep it private.',
              'Отправьте команду своему боту в личном чате в течение 10 минут. Никому её не пересылайте.')) : null,
            code ? h('code', { style: { display: 'block', marginTop: 8, userSelect: 'all', overflowWrap: 'anywhere' } }, '/start ' + code)
              : button(tr('Get a new code', 'Получить новый код'), 'renew')) : null,
          stage && status.pendingOwnerId ? h('div', { role: 'status' },
            h('strong', null, tr('Confirm Telegram ID ', 'Подтвердите ID в Telegram ') + status.pendingOwnerId),
            hint(tr('Confirm only if you just sent the code from your account.', 'Подтверждайте, только если вы сами только что отправили код.')),
            row(button(tr('Allow this account', 'Разрешить доступ'), 'confirm', 'dots-btn-primary'))) : null,
          status?.ownerId ? hint(tr('Send /start. Choose a Dot with /bots, a model with /model and reasoning depth with /effort. Stop a reply with /cancel.',
            'Отправьте /start. Выберите бота через /bots, модель через /model и глубину рассуждения через /effort. Команда /cancel остановит ответ.')) : null,
          status?.modelId ? hint([bots.find(item => item.id === status.botId)?.name,
            status.modelId === 'auto' ? tr('Automatic', 'Авто') : status.modelId,
            status.effort === 'auto' ? null : efforts[status.effort] || status.effort,
            status.queued ? tr('Queued ', 'В очереди ') + status.queued : null].filter(Boolean).join(' · ')) : null,
          status?.ownerId ? row(h(Switch, {
            checked: status.videoFrames, disabled: busy || status.running,
            label: tr('Include video frames', 'Анализировать кадры кружков'), onChange: () => void run('frames'),
          }), hint(tr('Share up to two still frames per video note with the selected vision model.',
            'Передавать до двух кадров из кружка выбранной модели с поддержкой изображений.'))) : null,
          status?.enabled && !status.persistent ? hint(tr('This connection lasts only until Harness restarts.', 'Это подключение действует только до перезапуска Harness.')) : null,
          status?.enabled ? (confirming ? h('div', null,
            hint(tr('This stops replies and removes the local token. Your chat history stays.', 'Ответы остановятся. Dots удалит локальный токен. История чата сохранится.')),
            row(button(tr('Keep connected', 'Оставить'), () => setConfirming(false)),
              button(tr('Revoke access', 'Отозвать доступ'), 'revoke', 'dots-btn-danger-solid'))) :
            row(status.error && status.ownerId ? button(tr('Reconnect', 'Подключить заново'), 'retry') : null,
              button(tr('Disconnect', 'Отключить'), () => setConfirming(true), 'dots-btn-danger'))) : null),
        h('div', { className: 'dots-card' },
          heading('cloud', 'Dots Cloud'),
          sender && issue ? h('div', { role: 'alert', className: 'dots-hint' }, Object.hasOwn(errors, issue) ? errors[issue] : fallback) : null,
          hint(tr('To keep chatting while the computer sleeps, run Dots Cloud on your own always-on server. It has separate models, history and billing.',
            'Чтобы получать ответы при выключенном компьютере, запустите Dots Cloud на своём сервере. Там отдельные модели, история и расходы.')),
          status && !status.enabled && (sender ? senderPanel() : senderFields()),
          h('details', null, h('summary', { style: { cursor: 'pointer' } }, tr('How to move the bot', 'Как перенести бота')),
            h('ol', { className: 'dots-hint', style: { paddingInlineStart: 18, display: 'grid', gap: 8 } },
              h('li', null, tr('Save your verified numeric ID, then disconnect this bot locally. Only one service can use it at a time.',
                'Сохраните проверенный числовой ID и отключите бота на компьютере. У одного бота может быть только один получатель обновлений.')),
              h('li', null, tr('Store a new token in the server vault as telegram_bot_token. Set ownerId and the allowed routeIds in telegramRemote.',
                'Сохраните новый токен в хранилище сервера как telegram_bot_token. В разделе telegramRemote укажите ownerId и разрешённые модели routeIds.')),
              h('li', null, tr('Enable telegramRemote, start the server and send /status. The heading should say Dots Cloud.',
                'Включите telegramRemote, запустите сервер и отправьте /status. В заголовке появится Dots Cloud.'))),
            hint(tr('Step-by-step guide in the Dots Cloud package', 'Инструкция в пакете Dots Cloud'), ' · ', h('code', null, 'docs/telegram-remote.ru.md')))));
    }

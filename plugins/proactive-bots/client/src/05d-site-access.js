    // The host renders this sign-in surface. A chat card supplies only the hostname.
    // Credentials live in uncontrolled inputs and a single owner request, never in the store.
    function siteInputUrl(value) {
      try {
        const raw = String(value || '').trim();
        if (!raw || /[\\\s?#@]/.test(raw)) return null;
        const url = new URL(raw.includes('://') ? raw : 'https://' + raw);
        return url.protocol === 'https:' && !url.port && url.hostname.includes('.') && !url.hostname.endsWith('.')
          && !url.username && !url.password ? url : null;
      } catch { return null; }
    }

    function useSiteOwner(store, t, revision) {
      const [view, setView] = useState(null);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState('');
      const seq = useRef(0);
      const refresh = async () => {
        const id = ++seq.current;
        const res = await store.api(API.VAULT);
        if (seq.current === id) setView(res);
      };
      const unavailable = dotsText(t, 'Could not load site access. Check the Dots connection.', 'Не удалось загрузить доступы. Проверьте подключение к Dots.');
      useEffect(() => {
        if (store) void refresh().catch(() => setNote(unavailable));
        return () => { seq.current++; };
      }, [store, revision]);
      const run = async (fn) => {
        if (busy || !store) return;
        setBusy(true);
        setNote('');
        try {
          const message = await fn(body => store.api(API.VAULT, { method: 'POST', body }));
          setNote(message || '');
        } catch {
          setNote(dotsText(t, 'Could not complete the request. Check the site, browser and Dot permissions.', 'Не удалось выполнить запрос. Проверьте адрес, браузер и права бота.'));
        } finally {
          await refresh().catch(() => setNote(unavailable));
          setBusy(false);
        }
      };
      const button = (label, fn, disabled = false, style = '') =>
        h('button', { type: 'button', className: 'dots-btn dots-btn-sm ' + style,
          disabled: disabled || busy || !store, onClick: () => void run(fn) }, label);
      const info = note || busy ? h('div', { role: 'status', className: 'dots-hint' },
        busy ? dotsText(t, 'Checking…', 'Проверяю…') : note) : null;
      return { store, t, view, run, info, button, busy };
    }

    function SiteSignIn({ owner, initial = '', fixedHost = '', onSaved }) {
      const { view, t, button, busy } = owner;
      const tr = (en, ru) => dotsText(t, en, ru);
      const [raw, setRaw] = useState(initial);
      const [mode, setMode] = useState('manual');
      const [label, setLabel] = useState('');
      const user = useRef(null);
      const pass = useRef(null);
      const url = siteInputUrl(raw);
      const valid = Boolean(url && (!fixedHost || url.hostname === fixedHost));
      const domain = valid ? url.hostname : '';
      const existing = view?.sites?.find(site => site.domain === domain);
      const ready = view?.configured?.local;
      const status = (result) => {
        if (result?.code === 'CAPTCHA_REQUIRED') return t('auth.captchaUseHitl');
        return result?.ok || result?.authenticated ? tr('Session detected. Choose a Dot and its access below.', 'Сессия найдена. Выберите бота и права ниже.')
          : tr('Sign-in is still required. Try signing in manually.', 'Вход не подтверждён. Попробуйте войти вручную.');
      };
      const launch = async post => {
        const data = await post({ action: 'hitl_login', domain, loginUrl: url.href });
        if (!data?.result?.launched) return tr('Cannot open a dedicated browser. Check the CDP endpoint.', 'Не удалось открыть отдельный браузер. Проверьте адрес CDP.');
        return t('auth.browserOpened');
      };
      const sync = async post => {
        const data = await post({ action: 'sync_session', domain });
        if (data?.status?.authenticated) onSaved?.(domain);
        return data?.status?.authenticated ? status(data.status) : t('auth.sessionNotDetected');
      };
      const save = async post => {
        if (!user.current?.value.trim() || !pass.current?.value) return tr('Enter both fields.', 'Заполните оба поля.');
        const request = post({ action: 'save_secret', domain, loginUrl: url.href, label: label.trim() || domain,
          username: user.current.value.trim(), password: pass.current.value, autoLogin: Boolean(ready) });
        pass.current.value = '';
        user.current.value = '';
        const data = await request;
        onSaved?.(domain);
        return ready ? status(data?.loginResult) : t('auth.savedNeedsLogin');
      };
      const input = (extra, title) => h('input', { className: 'dots-input', disabled: busy, placeholder: title, 'aria-label': title, ...extra });
      return h('div', { className: 'dots-auth-card' },
        h('label', { className: 'dots-label' }, t('auth.loginUrlLabel'),
          input({ value: raw, onChange: e => setRaw(e.target.value) }, 'https://example.com/login')),
        valid ? h('strong', { style: { overflowWrap: 'anywhere' }, dir: 'ltr' }, url.origin)
          : h('div', { className: 'dots-hint' }, tr('Use an exact HTTPS address without query or fragment.', 'Укажите точный HTTPS-адрес без параметров и якоря.')),
        h('div', { className: 'dots-hint' }, tr(
          'Check the address before signing in. Use a separate Dots browser. Never paste passwords or codes in chat.',
          'Перед входом проверьте адрес. Используйте отдельный браузер Dots. Не отправляйте пароли или коды в чат.')),
        !ready ? h('div', { className: 'dots-hint' }, tr(
          'To use a session, save the dedicated local CDP address in Browser settings.',
          'Чтобы использовать сессию, сохраните адрес локального CDP в настройках браузера.')) : null,
        h(Segmented, { value: mode, options: [
          { value: 'manual', label: tr('Browser', 'Браузер') },
          { value: 'vault', label: tr('Local vault', 'Локальный сейф') },
        ], onChange: setMode }),
        mode === 'manual' ? h('div', { className: 'dots-actions', style: { flexWrap: 'wrap' } },
          button(tr('Open sign-in page', 'Открыть вход'), launch, !valid, 'dots-btn-primary'),
          button(tr('Check session', 'Проверить сессию'), sync, !valid || !ready))
        : h(Fragment, null,
            h('div', { className: 'dots-vault-badge' }, h(SmallIcon, { kind: 'lock', size: 12 }), t('auth.vaultBadge')),
            existing?.hasSecret ? h('div', { className: 'dots-hint' },
              tr('Saving replaces the login and revokes existing grants.', 'Сохранение заменит данные входа и отзовёт выданные права.')) : null,
            input({ value: label, onChange: e => setLabel(e.target.value) }, t('auth.labelOptional')),
            input({ ref: user, autoComplete: 'off', maxLength: 320 }, t('auth.usernameLabel')),
            input({ ref: pass, type: 'password', autoComplete: 'new-password', maxLength: 4096 }, t('auth.passwordLabel')),
            button(ready ? t('auth.saveAndLogin') : tr('Save to vault', 'Сохранить в сейф'), save, !valid, 'dots-btn-primary')),
        existing?.hasSecret && ready ? button(tr('Use saved login', 'Войти с сохранённым паролем'),
          async post => status((await post({ action: 'auto_login', domain }))?.result), !valid) : null);
    }

    function SiteDelegation({ owner, site, botId, inline = false }) {
      const { view, store, t, button } = owner;
      const tr = (en, ru) => dotsText(t, en, ru);
      const [selected, setSelected] = useState(botId || '');
      const [scope, setScope] = useState('read');
      const bots = (view?.browsers || []).filter(b => !inline || b.botId === botId);
      const bot = bots.find(b => b.botId === selected) || bots[0];
      const domain = site.domain;
      const grants = (site.grants || []).filter(g => !inline || g.botId === botId);
      const grant = grants.find(g => g.botId === bot?.botId);
      const canUse = ['hybrid', 'local_agent_chrome'].includes(bot?.mode)
        && (!bot.allowedDomains?.length || bot.allowedDomains.includes(domain));
      const scopeLabel = v => v === 'actions' ? tr('Read and propose actions', 'Чтение и предложения действий') : tr('Read only', 'Только чтение');
      const set = (id, value) => async post => {
        await post({ action: 'site_access', domain, botId: id, scope: value });
        return value === 'none' ? tr('Access revoked. The login is still saved.', 'Доступ отозван. Вход сохранён.') : tr('Access saved for this session.', 'Доступ сохранён для этой сессии.');
      };
      const request = async () => {
        const spec = { mode: bot.mode === 'cloud_browser' ? 'hybrid' : (bot.mode === 'none' ? 'local_agent_chrome' : bot.mode),
          allowedDomains: [...new Set([...(bot.allowedDomains || []), domain])] };
        await store.grantScope(bot.botId, 'browser', spec, domain);
        return tr('Review the browser permission in Approvals. Then come back to grant this session.', 'Проверьте права браузера в разделе подтверждений. Затем вернитесь и разрешите доступ к сессии.');
      };
      return h(Fragment, null,
        ...grants.map(g => h('div', { className: 'dots-vault-row', key: g.botId },
          h('span', null, (bots.find(b => b.botId === g.botId)?.name || g.botId) + ' · ' + scopeLabel(g.scope)),
          button(tr('Revoke', 'Отозвать'), set(g.botId, 'none'), false, 'dots-btn-danger'))),
        site.sessionActive && bot ? h(Fragment, null,
          h('div', { className: 'dots-hint' }, tr(
            'The selected Dot can send page text to its model. You approve each proposed action in Approvals.',
            'Выбранный бот сможет передавать текст страниц своей модели. Каждую операцию нужно одобрить в разделе подтверждений.')),
          inline ? h('strong', null, bot.name) : h('select', { className: 'dots-select', value: bot.botId,
            'aria-label': tr('Choose a Dot', 'Выберите бота'), onChange: e => { setSelected(e.target.value); setScope('read'); } },
            ...bots.map(b => h('option', { key: b.botId, value: b.botId }, b.name))),
          bot.status !== 'active' ? h('div', { className: 'dots-hint' }, tr('Activate this Dot first.', 'Сначала активируйте бота.'))
            : !canUse ? button(tr('Request browser permission', 'Запросить права браузера'), request)
            : h(Fragment, null,
                h('select', { className: 'dots-select', value: scope, 'aria-label': tr('Access', 'Права'),
                  onChange: e => setScope(e.target.value) },
                  ...['read', 'actions'].map(v => h('option', { key: v, value: v }, scopeLabel(v)))),
                button(grant ? tr('Renew access', 'Обновить доступ') : tr('Grant access', 'Разрешить доступ'), set(bot.botId, scope), false, 'dots-btn-primary'),
                inline && grant ? button(tr('Continue in chat', 'Продолжить в чате'), async () => {
                  await store.triggerBot(botId, { promptOverride: tpl(t('auth.followUpPrompt'), { domain }) });
                }) : null))
          : null);
    }

    function SiteAccessCard({ block, store, t, botId }) {
      const tr = t || store?.t || (k => en[k] || k);
      const owner = useSiteOwner(store, tr);
      const raw = String(block.domain || '').trim();
      const host = siteInputUrl(raw)?.hostname;
      if (!host || host !== raw.toLowerCase() || !store) return h('div', { className: 'dots-hint' },
        dotsText(tr, 'Check the site in Browser settings.', 'Проверьте сайт в настройках браузера.'));
      const site = owner.view?.sites?.find(s => s.domain === host);
      return h('div', { className: 'dots-auth-card', key: host },
        h('strong', { dir: 'ltr', style: { overflowWrap: 'anywhere' } }, 'https://' + host),
        h(SiteSignIn, { owner, fixedHost: host, initial: site?.loginUrl || 'https://' + host }),
        owner.info,
        site && botId ? h(SiteDelegation, { owner, site, botId, inline: true }) : null);
    }

    function SiteAccessPanel({ store, snap, t, defaultOpenAdd = false }) {
      const owner = useSiteOwner(store, t, snap.vaultSites);
      const { view, info, button } = owner;
      const [adding, setAdding] = useState(defaultOpenAdd);
      const [armed, setArmed] = useState('');
      const tr = (en, ru) => dotsText(t, en, ru);
      const sites = view?.sites ?? [];
      return h('div', { className: 'dots-profile-block' },
        h('div', { className: 'dots-card-head' },
          h('strong', null, t('auth.vaultTitle')),
          h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => setAdding(v => !v) },
            adding ? t('auth.cancelBtn') : t('auth.addSite'))),
        adding ? h(SiteSignIn, { owner, onSaved: () => setAdding(false) }) : null,
        info,
        !sites.length && view ? h('div', { className: 'dots-hint' }, t('auth.vaultEmpty')) : null,
        ...sites.map(site => h('details', { key: site.siteId, className: 'dots-auth-card' },
          h('summary', { style: { cursor: 'pointer', overflowWrap: 'anywhere' } }, site.domain, ' · ',
            site.sessionActive ? tr('Session detected', 'Сессия найдена') : site.hasSecret ? t('auth.statusSaved') : t('auth.statusExpired'),
            site.grants.length ? ' · ' + site.grants.length : ''),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 } },
            site.label !== site.domain ? h('strong', null, site.label) : null,
            h(SiteDelegation, { owner, site, botId: snap.selectedBotId }),
            h('details', { open: !site.sessionActive || undefined },
              h('summary', { style: { cursor: 'pointer' } }, tr('Sign in or change account', 'Войти или сменить аккаунт')),
              h(SiteSignIn, { owner, initial: site.loginUrl, fixedHost: site.domain })),
            button(armed === site.siteId ? tr('Confirm removal', 'Подтвердить удаление') : t('auth.logoutSite'),
              async post => {
                if (armed !== site.siteId) { setArmed(site.siteId); return; }
                setArmed('');
                const data = await post({ action: 'logout_site', domain: site.domain });
                return data?.result?.ok === false ? tpl(t('auth.logoutIncomplete'), { msg: site.domain }) : t('toast.saved');
              }, false, 'dots-btn-danger')))),
        sites.length ? button(armed === '*' ? t('auth.wipeConfirm') : t('auth.wipeVault'),
          async post => {
            if (armed !== '*') {
              setArmed('*');
              return tr('This removes all saved logins and grants. Browser cookies remain.', 'Все данные входа и разрешения будут удалены из сейфа. Cookies браузера сохранятся.');
            }
            setArmed('');
            await post({ action: 'wipe_vault' });
            return t('toast.saved');
          }, false, 'dots-btn-danger') : null);
    }

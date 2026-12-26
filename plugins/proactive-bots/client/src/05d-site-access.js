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

    async function dotsBrowserProfile(owner, operation) {
      const data = await owner.store.api('/api/proactive-bots/trust', {
        method: 'POST', body: { action: 'browser_profile', operation },
      });
      return data?.result?.ok === true;
    }

    async function dotsEnsureProfile(owner) {
      const chrome = owner.view?.configured?.chrome;
      return !chrome?.persistent || !chrome.canPersist || (chrome.running && !chrome.background)
        || dotsBrowserProfile(owner, 'open');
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
      const chrome = view?.configured?.chrome;
      const savedProfile = chrome?.persistent && chrome.canPersist;
      const ready = view?.configured?.local || savedProfile;
      const failed = tr('Cannot open Dots Chrome. Check the global pause and running tasks.', 'Не удалось открыть Chrome для Dots. Проверьте общую паузу и запущенные задачи.');
      const status = (result) => {
        if (result?.code === 'CAPTCHA_REQUIRED') return t('auth.captchaUseHitl');
        return result?.ok || result?.authenticated ? tr('Session detected. Choose a Dot and its access below.', 'Сессия найдена. Выберите бота и права ниже.')
          : tr('Sign-in is still required. Try signing in manually.', 'Вход не подтверждён. Попробуйте войти вручную.');
      };
      const launch = async post => {
        if (savedProfile && !await dotsEnsureProfile(owner)) return failed;
        const data = await post({ action: 'hitl_login', domain, loginUrl: url.href });
        if (!data?.result?.launched) return tr('Cannot open a dedicated browser. Check the CDP endpoint.', 'Не удалось открыть отдельный браузер. Проверьте адрес CDP.');
        return t('auth.browserOpened');
      };
      const sync = async post => {
        if (savedProfile && !await dotsEnsureProfile(owner)) return failed;
        const data = await post({ action: 'sync_session', domain });
        if (data?.status?.authenticated) onSaved?.(domain);
        return data?.status?.authenticated ? status(data.status) : t('auth.sessionNotDetected');
      };
      const save = async post => {
        if (savedProfile && !await dotsEnsureProfile(owner)) {
          if (pass.current) pass.current.value = '';
          return failed;
        }
        if (!user.current?.value.trim() || !pass.current?.value) return tr('Enter both fields.', 'Заполните оба поля.');
        const request = post({ action: 'save_secret', domain, loginUrl: url.href, label: label.trim() || domain,
          username: user.current.value.trim(), password: pass.current.value, autoLogin: Boolean(ready) });
        pass.current.value = '';
        user.current.value = '';
        const data = await request;
        onSaved?.(domain);
        return ready ? status(data?.loginResult) : t('auth.savedNeedsLogin');
      };
      const stop = ev => ev.stopPropagation();
      const loginField = { onPaste: stop, onInput: stop, onKeyDown: stop, onKeyUp: stop, onDrop: stop, spellCheck: false, autoCapitalize: 'none' };
      const input = (extra, title) => h('input', { className: 'dots-input', disabled: busy, placeholder: title, 'aria-label': title, ...extra });
      return h('div', { className: 'dots-auth-card' },
        h('label', { className: 'dots-label' }, t('auth.loginUrlLabel'),
          input({ value: raw, onChange: e => setRaw(e.target.value) }, 'https://example.com/login')),
        valid ? h('strong', { style: { overflowWrap: 'anywhere' }, dir: 'ltr' }, url.origin)
          : h('div', { className: 'dots-hint' }, tr('Use an exact HTTPS address without query or fragment.', 'Укажите точный HTTPS-адрес без параметров и якоря.')),
        h('div', { className: 'dots-hint' }, tr(
          'Check the address before signing in. Use a separate Dots browser. Never paste passwords or codes in chat.',
          'Перед входом проверьте адрес. Используйте отдельный браузер Dots. Не отправляйте пароли или коды в чат.')),
        !ready ? h('div', { className: 'dots-hint' }, view?.configured?.chrome?.available
          ? tr('Open a separate Chrome in Site access first.', 'Сначала откройте отдельный Chrome в разделе «Доступ к сайтам».')
          : tr('To use a session, save the dedicated local CDP address in Browser settings.',
            'Чтобы использовать сессию, сохраните адрес локального CDP в настройках браузера.')) : null,
        h(Segmented, { value: mode, options: [
          { value: 'manual', label: tr('Browser', 'Браузер') },
          { value: 'vault', label: tr('Local vault', 'Локальный сейф') },
        ], onChange: setMode }),
        mode === 'manual' ? h('div', { className: 'dots-actions', style: { flexWrap: 'wrap' } },
          button(tr('Open sign-in page', 'Открыть вход'), launch, !valid || (!ready && view?.configured?.chrome?.available), 'dots-btn-primary'),
          button(tr('Check session', 'Проверить сессию'), sync, !valid || !ready),
          ['hitl_pending', 'temporary_pending'].includes(existing?.sessionStatus?.method) && ready
            ? button(tr('Cancel sign-in', 'Отменить вход'), async post => {
                await post({ action: 'cancel_hitl', domain });
                return tr('Sign-in cancelled.', 'Вход отменён.');
              }) : null)
        : h(Fragment, null,
            h('div', { className: 'dots-vault-badge' }, h(SmallIcon, { kind: 'lock', size: 12 }), t('auth.vaultBadge')),
            existing?.hasSecret ? h('div', { className: 'dots-hint' },
              tr('Saving replaces the login and revokes existing grants.', 'Сохранение заменит данные входа и отзовёт выданные права.')) : null,
            input({ value: label, onChange: e => setLabel(e.target.value) }, t('auth.labelOptional')),
            input({ ...loginField, ref: user, autoComplete: 'off', maxLength: 320 }, t('auth.usernameLabel')),
            input({ ...loginField, ref: pass, type: 'password', autoComplete: 'new-password', maxLength: 4096 }, t('auth.passwordLabel')),
            button(ready ? t('auth.saveAndLogin') : tr('Save to vault', 'Сохранить в сейф'), save, !valid, 'dots-btn-primary')),
        existing?.hasSecret && ready ? button(tr('Use saved login', 'Войти с сохранённым паролем'),
          async post => {
            if (savedProfile && !await dotsEnsureProfile(owner)) return failed;
            return status((await post({ action: 'auto_login', domain }))?.result);
          }, !valid) : null);
    }

    function SiteDelegation({ owner, site, botId, inline = false }) {
      const { view, store, t, button } = owner;
      const tr = (en, ru) => dotsText(t, en, ru);
      const [selected, setSelected] = useState(botId || '');
      const [scope, setScope] = useState('read');
      const [renew, setRenew] = useState(false);
      const permanent = site.sessionStatus?.method?.startsWith('persistent_') && view?.configured?.chrome?.canPersist;
      const renewable = permanent && site.hasSecret && site.sessionStatus.method === 'persistent_form';
      const bots = (view?.browsers || []).filter(b => !inline || b.botId === botId);
      const bot = bots.find(b => b.botId === selected) || bots[0];
      const domain = site.domain;
      const grants = (site.grants || []).filter(g => !inline || g.botId === botId);
      const grant = grants.find(g => g.botId === bot?.botId);
      const canUse = ['hybrid', 'local_agent_chrome'].includes(bot?.mode)
        && (!bot.allowedDomains?.length || bot.allowedDomains.includes(domain));
      const scopeLabel = v => v === 'actions' ? tr('Read and propose actions', 'Чтение и предложения действий') : tr('Read only', 'Только чтение');
      const set = (id, value) => async post => {
        if (value !== 'none' && permanent && !await dotsEnsureProfile(owner)) return tr('Open Dots Chrome first.', 'Сначала откройте Chrome для Dots.');
        await post({ action: 'site_access', domain, botId: id, scope: value, autoRenew: Boolean(value !== 'none' && renewable && renew) });
        if (value !== 'none' && permanent) return tr('Access saved until revoked or the account changes.', 'Доступ сохранён до отзыва или смены аккаунта.');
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
          h('span', null, (bots.find(b => b.botId === g.botId)?.name || g.botId) + ' · ' + scopeLabel(g.scope)
            + (g.renewable ? tr(' · Auto sign-in', ' · Автовход') : '')),
          button(tr('Revoke', 'Отозвать'), set(g.botId, 'none'), false, 'dots-btn-danger'))),
        site.sessionActive && bot ? h(Fragment, null,
          h('div', { className: 'dots-hint' }, tr(
            'The selected Dot can send page text to its model. You approve each proposed action in Approvals.',
            'Выбранный бот сможет передавать текст страниц своей модели. Каждую операцию нужно одобрить в разделе подтверждений.')),
          inline ? h('strong', null, bot.name) : h('select', { className: 'dots-select', value: bot.botId,
            'aria-label': tr('Choose a Dot', 'Выберите бота'), onChange: e => { setSelected(e.target.value); setScope('read'); setRenew(false); } },
            ...bots.map(b => h('option', { key: b.botId, value: b.botId }, b.name))),
          bot.status !== 'active' ? h('div', { className: 'dots-hint' }, tr('Activate this Dot first.', 'Сначала активируйте бота.'))
            : !canUse ? button(tr('Request browser permission', 'Запросить права браузера'), request)
            : h(Fragment, null,
                h('select', { className: 'dots-select', value: scope, 'aria-label': tr('Access', 'Права'),
                  onChange: e => setScope(e.target.value) },
                  ...['read', 'actions'].map(v => h('option', { key: v, value: v }, scopeLabel(v)))),
                renewable ? h('label', { className: 'dots-hint' },
                  h('input', { type: 'checkbox', checked: renew, onChange: e => setRenew(e.target.checked) }),
                  tr(' Allow one automatic sign-in with the saved password when the session expires. Codes and CAPTCHA require you.',
                    ' При истечении сессии разрешить одну попытку входа с паролем из сейфа. Код или CAPTCHA потребуют вашего участия.')) : null,
                button(grant ? tr('Renew access', 'Обновить доступ') : tr('Grant access', 'Разрешить доступ'), set(bot.botId, scope), false, 'dots-btn-primary'),
                inline && grant ? button(tr('Continue in chat', 'Продолжить в чате'), async () => {
                  await store.triggerBot(botId, { promptOverride: tpl(t('auth.followUpPrompt'), { domain }) });
                }) : null))
          : null);
    }

    function SiteAccessCard({ block, store, t, botId }) {
      const tr = t || store?.t || (k => en[k] || k);
      const owner = useSiteOwner(store, tr, store?.getSnapshot?.()?.vaultSites);
      const raw = String(block.domain || '').trim();
      const host = siteInputUrl(raw)?.hostname;
      if (!host || host !== raw.toLowerCase() || !store) return h('div', { className: 'dots-hint' },
        dotsText(tr, 'Check the site in Browser settings.', 'Проверьте сайт в настройках браузера.'));
      const site = owner.view?.sites?.find(s => s.domain === host);
      return h('div', { className: 'dots-auth-card', key: host },
        h('strong', { dir: 'ltr', style: { overflowWrap: 'anywhere' } }, 'https://' + host),
        h(SiteSignIn, { key: site?.siteId || host, owner, fixedHost: host, initial: site?.loginUrl || 'https://' + host }),
        owner.info,
        site && botId ? h(SiteDelegation, { owner, site, botId, inline: true }) : null);
    }

    function BrowserPermissions({ owner, botId }) {
      const { view, t, store, button } = owner;
      const tr = (en, ru) => dotsText(t, en, ru);
      const [id, setId] = useState(botId || '');
      const [site, setSite] = useState('');
      const [channel, setChannel] = useState('local');
      const list = view?.browsers || [];
      const bot = list.find(b => b.botId === id) || list[0];
      if (!bot) return null;
      const cloud = channel === 'cloud';
      const domain = siteInputUrl(site)?.hostname;
      const existing = (bot.allowedDomains || []);
      const canCloud = view.configured.cloud && bot.locality !== 'LocalBound';
      const request = async () => {
        const mode = cloud ? 'cloud_browser' : 'local_agent_chrome';
        const next = bot.mode === 'none' || bot.mode === mode ? mode : 'hybrid';
        const allowedDomains = [...new Set([...existing, domain])];
        await store.grantScope(bot.botId, 'browser', { mode: next, allowedDomains }, domain);
        setSite('');
        return tr('Review the exact domain list in Approvals.', 'Проверьте точный список доменов в разделе подтверждений.');
      };
      return h('details', null,
        h('summary', { style: { cursor: 'pointer' } }, tr('Public pages and cloud browser', 'Публичные страницы и облачный браузер')),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 8 } },
          h('select', { className: 'dots-select', value: bot.botId, 'aria-label': tr('Choose a Dot', 'Выберите бота'),
            onChange: e => setId(e.target.value) }, ...list.map(b => h('option', { key: b.botId, value: b.botId }, b.name))),
          h(Segmented, { value: channel, onChange: setChannel, options: [
            { value: 'local', label: tr('On this device', 'На устройстве') },
            { value: 'cloud', label: tr('Cloud', 'Облако') },
          ] }),
          h('div', { className: 'dots-hint', style: { overflowWrap: 'anywhere' } },
            cloud ? tr('For signed-in reads, configure a separate cloud profile in the Dot permissions.',
              'Для чтения после входа настройте отдельный облачный профиль в разделе прав бота.')
            : tr('Without a browser connection Dots can read public page text without scripts or cookies.',
              'Без подключения к браузеру Dots может прочитать текст публичной страницы без скриптов и cookies.')),
          cloud && !canCloud ? h('div', { className: 'dots-hint' },
            bot.locality === 'LocalBound' ? tr('This Dot runs only locally.', 'Бот работает только локально.')
              : tr('Configure the Dots Cloud browser endpoint and private auth file on the host.',
                'Настройте адрес браузера Dots Cloud и закрытый файл авторизации на хосте.')) : null,
          h('div', { className: 'dots-hint', style: { overflowWrap: 'anywhere' } },
            !['hybrid', cloud ? 'cloud_browser' : 'local_agent_chrome'].includes(bot.mode)
              ? tr('Disabled for this Dot', 'Отключено для этого бота')
              : existing.join(', ') || (cloud ? tr('No domains allowed', 'Доступных доменов нет')
                : tr('All public domains. Adding a domain restricts access to the list.',
                  'Все публичные домены. После добавления будут доступны только домены из списка.'))),
          h('input', { className: 'dots-input', value: site, 'aria-label': t('auth.domainLabel'),
            placeholder: 'example.com', onChange: e => setSite(e.target.value) }),
          button(tr('Request domain access', 'Запросить доступ к домену'), request,
            !domain || (cloud && !canCloud) || bot.status !== 'active'),
          bot.mode !== 'none' ? button(tr('Request browser shutdown for this Dot', 'Запросить отключение браузера у бота'),
            async () => {
              await store.grantScope(bot.botId, 'browser', { mode: 'none', allowedDomains: [] });
              return tr('Confirm in Approvals. Revoke account access separately below.',
                'Подтвердите в разделе подтверждений. Доступ к аккаунтам отзывается отдельно ниже.');
            }, false, 'dots-btn-danger') : null));
    }

    // Only the owner settings surface offers process controls. Chat blocks can
    // suggest a site but cannot initiate a launch or supply launch parameters.
    function DedicatedChrome({ owner, armed, setArmed }) {
      const { view, t, button } = owner;
      const chrome = view?.configured?.chrome;
      if (!chrome?.available && !chrome?.running && !chrome?.persistent && !chrome?.profileUnavailable) return null;
      const tr = (en, ru) => dotsText(t, en, ru);
      const running = chrome.running;
      if (chrome.profileUnavailable) return h('div', { className: 'dots-hint', role: 'alert' },
        tr('Cannot verify the Dots profile. Check the data folder and its permissions.', 'Не удалось проверить профиль Dots. Проверьте каталог данных и права доступа.'));
      if (chrome.persistent) return h('div', { className: 'dots-auth-card' },
        h('strong', null, tr('Saved Dots profile', 'Постоянный профиль Dots'), ' · ',
          !chrome.canPersist ? tr('External CDP in use', 'Выбран внешний CDP') :
          !running ? tr('Asleep', 'Спит') : chrome.background ? tr('In the background', 'В фоне') : tr('Open', 'Открыт')),
        h('div', { className: 'dots-hint' }, tr(
          'Chrome keeps site data on this Mac. Granted Dots can start it for a task. Automatic launches close after 90 seconds of inactivity. Owner windows close after 10 minutes.',
          'Chrome хранит данные сайтов на этом Mac. Боты с доступом могут запустить его для задачи. При автозапуске Chrome закроется через 90 секунд простоя, при ручном запуске через 10 минут.')),
        chrome.canPersist && chrome.resources ? h('div', { className: 'dots-hint', role: 'status' },
          tr('Background limits', 'Ограничения в фоне'), ' · ', chrome.resources.maxTasks,
          tr(' tasks', ' задачи'), ' · ', chrome.resources.rssLimitMiB, tr(' MiB', ' МиБ'),
          ' · CPU ', chrome.resources.cpuLimitPercent, '%',
          chrome.resources.rssMiB != null ? h('div', null, tr('Latest estimate', 'Последняя оценка'),
            ' · ', chrome.resources.rssMiB, tr(' MiB', ' МиБ'), chrome.resources.cpuPercent != null ? ' · CPU ' + chrome.resources.cpuPercent + '%' : null) : null,
          chrome.resources.limitedBy ? h('div', null, tr('Chrome stopped after sustained load. Automatic launches resume within a minute.',
            'Chrome закрыт из-за высокой нагрузки. Автозапуск возобновится в течение минуты.')) :
            h('div', null, tr('Sustained excess closes background Chrome. 100% CPU equals one core.',
              'При длительном превышении лимита фоновый Chrome закроется. 100% CPU соответствует одному ядру.'))) : null,
        chrome.canPersist && (!running || chrome.background) ? button(tr('Open window', 'Открыть окно'), async () =>
          await dotsBrowserProfile(owner, 'open') ? tr('Chrome opened.', 'Chrome открыт.') : tr('Cannot open Chrome. Check running tasks and pause.', 'Не удалось открыть Chrome. Проверьте задачи и паузу.')) : null,
        running ? button(tr('Close Chrome now', 'Закрыть Chrome сейчас'), async () =>
          await dotsBrowserProfile(owner, 'close') ? tr('Closed. Access is saved.', 'Закрыто. Доступ сохранён.') : tr('Cannot confirm shutdown.', 'Закрытие не подтверждено.')) : null,
        button(armed === '@profile' ? tr('Confirm profile removal', 'Подтвердить удаление профиля') : tr('Remove profile', 'Удалить профиль'), async () => {
          if (armed !== '@profile') {
            setArmed('@profile');
            return tr('Removes cookies, history and grants for this profile. Saved passwords remain in the vault.',
              'Удалятся cookies, история и разрешения этого профиля. Пароли в сейфе останутся.');
          }
          setArmed('');
          return await dotsBrowserProfile(owner, 'forget') ? tr('Profile removed.', 'Профиль удалён.') :
            tr('Close Dots Chrome and try again.', 'Закройте Chrome для Dots и повторите.');
        }, false, 'dots-btn-danger'));
      return h('div', { className: 'dots-auth-card' },
        h('div', { className: 'dots-hint' }, tr(
          'Chrome uses a temporary profile. Closing it or restarting Dots ends these sessions and grants. Saved logins stay in the vault.',
          'Chrome использует временный профиль. После закрытия или перезапуска Dots нужно войти и выдать права заново. Данные в сейфе сохранятся.')),
        button(running ? tr('Close separate Chrome', 'Закрыть отдельный Chrome') : tr('Open separate Chrome', 'Открыть отдельный Chrome'),
          async post => {
            const data = await post({ action: running ? 'close_managed_chrome' : 'open_managed_chrome' });
            if (!data?.result?.ok) return running
              ? tr('Could not confirm shutdown and profile removal.', 'Не удалось подтвердить закрытие и удаление профиля.')
              : tr('Could not start Chrome. Check the installation and the global pause.', 'Не удалось запустить Chrome. Проверьте установку и общую паузу.');
            return running ? tr('Chrome closed.', 'Chrome закрыт.')
              : tr('Chrome is ready. Choose or add a site.', 'Chrome открыт. Выберите или добавьте сайт.');
          }, false, running ? '' : 'dots-btn-primary'),
        chrome.canPersist && !running ? h(Fragment, null,
          h('div', { className: 'dots-hint' }, tr(
            'To keep sessions after restarts, create a separate profile on this Mac. Chrome saves cookies, history and site data. Dots with access may start Chrome for a task.',
            'Чтобы сохранить вход после перезапуска, создайте отдельный профиль на этом Mac. Chrome сохранит cookies, историю и данные сайтов. Боты с доступом смогут запустить Chrome для задачи.')),
          button(tr('Create saved profile', 'Создать постоянный профиль'), async () => await dotsBrowserProfile(owner, 'enable')
            ? tr('Ready. Add a site and sign in.', 'Готово. Добавьте сайт и войдите.') : tr('Cannot create the profile.', 'Не удалось создать профиль.'))) : null);
    }

    function SiteAccessPanel({ store, snap, t, defaultOpenAdd = false, hiddenHeading = false }) {
      const owner = useSiteOwner(store, t, snap.vaultSites);
      const { view, info, button } = owner;
      const [adding, setAdding] = useState(defaultOpenAdd);
      const [armed, setArmed] = useState('');
      const tr = (en, ru) => dotsText(t, en, ru);
      const sites = view?.sites ?? [];
      return h('div', { className: 'dots-profile-block' },
        h('div', { className: 'dots-card-head', style: hiddenHeading ? { justifyContent: 'flex-end' } : undefined },
          hiddenHeading ? null : h('strong', null, t('auth.vaultTitle')),
          h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => setAdding(v => !v) },
            adding ? t('auth.cancelBtn') : t('auth.addSite'))),
        h(DedicatedChrome, { owner, armed, setArmed }),
        adding ? h(SiteSignIn, { owner, onSaved: () => setAdding(false) }) : null,
        h(BrowserPermissions, { owner, botId: snap.selectedBotId }),
        info,
        !sites.length && view ? h('div', { className: 'dots-hint' }, t('auth.vaultEmpty')) : null,
        ...sites.map(site => h('details', { key: site.siteId, className: 'dots-auth-card' },
          h('summary', { style: { cursor: 'pointer', overflowWrap: 'anywhere' } }, site.domain, ' · ',
            site.sessionActive && site.sessionStatus?.method?.startsWith('persistent_') && !view?.configured?.chrome?.running
              ? tr('Saved · checked on use', 'Вход сохранён · проверим при запросе')
              : site.sessionActive ? tr('Session detected', 'Сессия найдена') : site.hasSecret ? t('auth.statusSaved') : t('auth.statusExpired'),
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
        sites.length ? button(armed === '*' ? tr('Confirm removal of all site logins and API keys', 'Подтвердить удаление всех входов и API-ключей')
          : tr('Clear site logins and API keys', 'Удалить входы на сайты и API-ключи'),
          async post => {
            if (armed !== '*') {
              setArmed('*');
              return tr('All saved site logins, API keys and grants will be removed. Chrome data remains until you remove its profile.',
                'Из сейфа удалятся все данные входа на сайты, API-ключи и разрешения. Данные Chrome сохранятся до удаления профиля.');
            }
            setArmed('');
            await post({ action: 'wipe_vault' });
            return t('toast.saved');
          }, false, 'dots-btn-danger') : null);
    }

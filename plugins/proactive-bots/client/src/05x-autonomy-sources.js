    function DotsSources({ store, snap, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [view, setView] = useState(null);
      const [confirm, setConfirm] = useState(false);
      const [posting, setPosting] = useState(false);
      const [unavailable, setUnavailable] = useState(false);
      const seq = useRef(0);
      const path = '/api/proactive-bots/autonomy';
      const suspended = snap?.globalPaused || snap?.settings?.dotsEnabled === false;
      const working = view?.phase === 'loading' || view?.phase === 'downloading';
      const request = async action => {
        if (action && posting) return;
        const id = ++seq.current;
        if (action) setPosting(true);
        setUnavailable(false);
        let timer;
        try {
          const result = await Promise.race([
            action ? store.api(path, { method: 'POST', body: { area: 'sources', action, version: view.version,
              ...(action === 'install' && { confirmDownload: true }) } })
              : store.api(path + '?area=sources'),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), 12000); }),
          ]);
          if (id !== seq.current) return;
          if (!result?.version) throw new Error();
          setView(result);
          setConfirm(false);
        } catch {
          if (id === seq.current) setUnavailable(true);
        } finally {
          clearTimeout(timer);
          if (id === seq.current) setPosting(false);
        }
      };
      useEffect(() => {
        void request();
        return () => { seq.current++; };
      }, [store, suspended, snap?.resetEpoch]);
      useEffect(() => {
        if (!working || posting || unavailable) return;
        const timer = setTimeout(() => void request(), 700);
        return () => clearTimeout(timer);
      }, [view, posting, unavailable]);

      const title = tr('Semantic ranking · experimental', 'Смысловая сортировка · эксперимент');
      const button = (label, run, primary = false) => h('button', {
        type: 'button', className: 'dots-btn dots-btn-sm' + (primary ? ' dots-btn-primary' : ''),
        disabled: posting, onClick: run,
      }, label);
      const refresh = button(tr('Refresh', 'Обновить'), () => void request());
      const errors = {
        storage: tr('Could not access private storage. Check disk permissions.', 'Нет доступа к локальному хранилищу. Проверьте права на запись.'),
        space: tr('Not enough disk space. Free at least 76 MB and retry.', 'Освободите на диске не менее 76 МБ и попробуйте снова.'),
        network: tr('Download failed. Check your connection to Hugging Face.', 'Не удалось скачать модель. Проверьте доступ к Hugging Face.'),
        redirect: tr('Unexpected download address. Dots stopped the download.', 'Неожиданный адрес загрузки. Dots остановил скачивание.'),
        timeout: tr('Download timed out. Check your connection and retry.', 'Время загрузки истекло. Проверьте соединение и повторите попытку.'),
        missing: tr('Model files are missing. Install the model to continue.', 'Файлы модели не найдены. Установите модель заново.'),
        integrity: tr('Model did not pass verification. You can reinstall it.', 'Модель не прошла проверку. Её можно установить заново.'),
        paused: tr('Download interrupted while Dots is paused.', 'Загрузка остановлена из-за паузы Dots.'),
        managed: tr('The administrator’s model is unavailable.', 'Не удалось открыть модель, заданную администратором.'),
      };
      const paused = suspended || view?.paused;
      const status = unavailable ? tr('Could not confirm the change. Refresh the status.', 'Не удалось проверить состояние. Обновите данные.')
        : !view ? tr('Checking…', 'Проверяю…')
          : !view.available ? tr('Local storage is unavailable.', 'Локальное хранилище недоступно.')
            : view.phase === 'failed' ? errors[view.error] || tr('The model could not start.', 'Модель не запустилась.')
              : view.phase === 'downloading' ? tr('Downloading… ', 'Скачивание… ') + Math.floor(100 * view.downloaded / view.total) + '%'
                : view.phase === 'loading' ? tr('Verifying and loading…', 'Проверяю и загружаю модель…')
                  : view.enabled ? tr('On · local processing', 'Включено · обработка на устройстве')
                    : paused ? tr('Dots is paused.', 'Dots на паузе.')
                      : view.installed ? tr('Off · model saved for offline use', 'Выключено · модель сохранена для работы без сети')
                        : tr('Off · model not installed', 'Выключено · модель не установлена');
      const canChange = view?.available && !view.managed && !posting && !unavailable;
      return h('section', { className: 'dots-card dots-sources' },
        h('div', { className: 'dots-toggle-row' },
          h('strong', { className: 'dots-card-title' }, title),
          h(Switch, { label: title, checked: Boolean(view?.enabled),
            disabled: !canChange || working || confirm || (!!paused && !view?.enabled),
            onChange: on => {
              if (on && !view.installed) setConfirm(true);
              else void request(on ? 'enable' : 'disable');
            } })),
        h('div', { className: 'dots-hint' }, tr(
          'All Dots on this installation. Ranks matching messages by meaning without changing saved facts. An older message can outrank a newer one.',
          'Для всех ботов этой установки Dots. Помогает выбрать из найденных сообщений близкие по смыслу. Иногда старая реплика оказывается выше новой. Сохранённые факты не меняются.')),
        h('div', { className: 'dots-hint' }, tr(
          'About 94 MiB of extra memory when enabled, measured on a Mac. Ranking runs locally.',
          'При включении используется около 94 МиБ дополнительной памяти по замеру на Mac. Сортировка работает локально.')),
        h('div', { role: 'status', className: 'dots-hint' }, status),
        view?.phase === 'downloading' && h('progress', { max: view.total, value: view.downloaded,
          'aria-label': tr('Model download', 'Скачивание модели'), style: { width: '100%' } }),
        view?.managed && h('div', { className: 'dots-hint' }, tr('Managed by the administrator.', 'Режим задаёт администратор.')),
        unavailable && refresh,
        canChange && working && button(tr('Cancel', 'Отменить'), () => void request('disable')),
        canChange && view.selected && !view.enabled && !working && button(
          tr('Disable on startup', 'Не включать при запуске'), () => void request('disable')),
        canChange && confirm && !paused && !working && h('div', { className: 'dots-field' },
          h('div', { className: 'dots-hint' }, tr(
            'Download Blink from Hugging Face? The two files total 76 MB. No conversation text is sent. The files stay on this device when disabled.',
            'Скачать Blink с Hugging Face? Два файла займут 76 МБ на диске. Переписка не отправляется. После выключения файлы останутся на устройстве.')),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
            button(tr('Install and enable', 'Установить и включить'), () => void request('install'), true),
            button(tr('Cancel', 'Отменить'), () => setConfirm(false)))));
    }

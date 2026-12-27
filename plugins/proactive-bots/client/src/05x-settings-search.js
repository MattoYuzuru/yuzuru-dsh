    // Search only public UI copy. Never index a rendered form, its values, a bot,
    // a provider catalogue or a conversation. Both languages work in either UI.
    const dotsSettingsWords = text => text.toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu) || [];

    function dotsSettingsIndex(t) {
      const language = detectLocaleLang(t) === 'ru' ? 1 : 0;
      const names = key => [en[key], ru[key]];
      const index = [];
      const sections = new Map();
      for (const [pos, translator] of [DOTS_TRANSLATORS.en, DOTS_TRANSLATORS.ru].entries()) {
        for (const [id, , name] of dotsSettingsCategories(translator)) {
          if (!sections.has(id)) sections.set(id, []);
          sections.get(id)[pos] = name;
        }
      }
      const add = (section, anchor, titles, hint, aliases, context = []) => {
        if (!sections.has(section)) return;
        index.push({
          section, anchor, title: titles[language], hint,
          titles: dotsSettingsWords(titles.join(' ')),
          aliases: dotsSettingsWords(aliases),
          context: dotsSettingsWords(context.join(' ')),
        });
      };
      const topic = (section, english, russian, aliases = '') => {
        add(section, '', sections.get(section), dotsText(t, english, russian), [english, russian, aliases].join(' '));
      };
      const field = (section, key, aliases = '', titles = names(key), group) => {
        if (!sections.has(section)) return;
        const path = [sections.get(section)];
        if (group) path.push(names(group.key));
        add(section, key, titles, path.map(pair => pair[language]).join(' › '), aliases, [...path.flat(), group?.aliases]);
      };
      const group = (section, key, aliases, fields) => {
        field(section, key, aliases);
        for (const [label, words] of Object.entries(fields)) field(section, label, words, names(label), { key, aliases });
      };

      topic('general', 'Appearance and chat preferences', 'Оформление и общение с ботом');
      field('general', 'settings.dotsEnabled', 'sidebar hide enable disable show боковая панель скрыть убрать вернуть значок расписание задачи отключить выключить включить');
      field('general', 'language', 'ru en русский английский russian english перевод локализация', ['Interface language', 'Язык интерфейса']);
      field('general', 'settings.ambientTheme', 'appearance dark light colours colors фон цвет цвета тёмная светлая тему оформление');
      field('general', 'settings.fontSize', 'font larger zoom шрифт шрифта крупнее увеличить масштаб');
      field('general', 'settings.defaultBrevity', 'brevity concise short detailed response короткие кратко подробнее подробно длину ответа');
      field('general', 'settings.defaultTone', 'style warm direct playful calm стиль общения ответы ответа ответов характер настроение');

      topic('autonomy', 'Deadline reminders, learning and semantic ranking',
        'Сроки, подсказки, сны и поиск по смыслу',
        'initiative assignments alerts suggestions dreams memory reminders commitments promises drafts anticipate инициатива предвидеть обещание обещания обещаниям обещаний черновик черновики предупреждения напоминания напоминать дедлайны память обучение сортировка смысловая');
      topic('dive', 'Teach a skill by sharing a window or video', 'Обучение на примере окна или видео',
        'deep dive recording practice demonstration skills screen дипдайв дип дайв научить запись экрана показ окна навыки практика пример обучение навыкам шаги правка исправить подсказки шагов corrections steps feedback');
      topic('trust', 'Bot permissions and API keys', 'Права бота и ключи API',
        'permissions access vault tokens secrets files folders shell terminal browser apps mac mcp telegram безопасность разрешения секреты хранилище токены ключ файлы файлам папки папкам команды терминал браузер приложения компьютером');
      topic('remote', 'Link Telegram or move a bot to the cloud', 'Подключить Telegram или перенести бота в облако',
        'tg botfather token device transfer phone sync телеграм телеграмм тг телега токен телефона телефон облачный облака устройство перенос синхронизация');

      topic('surfaces', 'Try a poll, a comparison or a choice in chat', 'Примеры опросов, сравнений и выбора в чате',
        'poll compare prices options form buttons опрос голосование сравнить цены варианты кнопки форма');

      topic('models', 'Choose a model and manage costs', 'Выбор модели и контроль затрат');
      field('models', 'settings.defaultChatModel', 'chatbot pin routing provider default llm auto закрепить провайдер модель модели чата умолчанию автоматически');
      field('models', 'effort', 'thinking levels think рассуждений мышление думать',
        ['Reasoning effort for supported models', 'Глубина рассуждения у моделей с выбором уровня']);
      field('models', 'config.billingPolicy', 'billing subscription free paid подписка подписке бесплатно платные оплата');
      group('models', 'settings.billingSection', 'бюджет деньги траты расходы стоимость ограничить budget price cash guard', {
        'settings.hardCapUsd': 'daily cap дневной суточный бюджет сутки',
        'settings.monthlyCapUsd': 'monthly cap месячный ежемесячный бюджет',
        'settings.softCapUsd': 'soft cap warning дневной мягкий уведомление',
        'settings.perTurnConfirmUsd': 'confirmation approval price per turn подтверждение цена запрос лимит',
      });
      topic('performance', 'Response times and token usage', 'Скорость ответов и расход токенов',
        'speed timings metrics latency slow статистика замеры задержка медленно тормозит производительность токены отклик');

      topic('voice', 'Speech and call preferences', 'Настройки разговора с ботом');
      field('voice', 'settings.defaultTts', 'tts synthesis engine silero qwen голосовой озвучка синтез речи движок');
      field('voice', 'voice', 'voices listen preview samples compare звук голоса озвучить послушать сравнить пример бота', ['Voice', 'Голос']);
      field('voice', 'microphone', 'mic input device звук запись микрофон микрофона устройство', ['Microphone', 'Микрофон']);
      field('voice', 'settings.autoDeepDefault', 'auto deep автоподключение');
      group('voice', 'settings.voiceModels', 'call models', {
        'settings.defaultFastBrain': 'fast brain быстрая модель',
        'settings.defaultDeepBrain': 'deep brain глубокая модель',
      });

      topic('alerts', 'When Dots can notify you', 'Когда бот может вам написать', 'оповещения');
      field('alerts', 'config.quietHours',
        'quiet hours mute silence do not disturb sleep night schedule time тихие часы тихий режим тишина тишины не беспокоить ночь ночью отключить уведомления расписание время начало конец',
        ['Quiet hours · ' + en['config.quietHours'], 'Тихие часы · ' + ru['config.quietHours']]);
      field('alerts', 'settings.allowUrgent', 'emergency urgent срочно важные исключения');
      field('alerts', 'settings.timezone', 'timezone utc iana clock время региона таймзона часового пояса');

      topic('integrations', 'Sites, tools and local services', 'Сайты, инструменты и локальные сервисы', 'integrations интеграции');
      field('integrations', 'auth.vaultTitle', 'sites sign login password credentials vault пароли пароль вход логин сайтов сайт авторизация');
      group('integrations', 'settings.integrationBrowser', 'chrome profile хром профиль', {
        'settings.cdpUrl': 'cdp url',
        'settings.agentChromeBin': 'chrome binary путь хром',
      });
      group('integrations', 'settings.integrationIdentity', 'instance computer компьютер', {
        'settings.instanceName': 'name имя',
        'settings.nodeId': 'node id',
        'settings.cloudBridgeUrl': 'cloud bridge',
        'settings.cloudEndpoint': 'endpoint',
        'settings.workspaceRoots': 'workspace roots directories projects каталоги папка папки проектов директории',
        'settings.shellAllowlist': 'terminal shell allowlist терминал список команд',
      });
      group('integrations', 'settings.integrationLms', 'университет учеба лмс university', {
        'settings.lmsEnabled': 'enabled подключение',
        'settings.lmsDomain': '', 'settings.lmsLabel': '', 'settings.lmsLoginUrl': 'login',
        'settings.lmsScriptPath': '', 'settings.lmsPythonBin': '', 'settings.lmsStorageStatePath': 'storage state',
        'settings.lmsCdpUrl': '', 'settings.lmsSsoHosts': '',
      });
      group('integrations', 'settings.integrationMcp', 'мсп', {
        'settings.mcpScopeServiceName': '', 'settings.mcpRouterConfigPath': 'router роутер',
        'settings.mcpDefaultServers': 'default умолчанию', 'settings.mcpExcludedServers': 'blocked запретить исключения',
      });
      group('integrations', 'settings.integrationModels', 'local runtime', {
        'settings.ollamaBaseUrl': 'оллама', 'settings.sessionsCliPath': 'agent sessions cli',
        'settings.ttsPythonPath': 'tts', 'settings.modelCatalog': 'catalogue routes список модели',
      });
      topic('reset', 'Start over and review what will be deleted', 'Начать заново и узнать, что будет удалено',
        'reset onboarding delete clear data удалить очистить сбросить данные');
      return index;
    }

    function dotsFindSettings(index, query) {
      const words = dotsSettingsWords(query).filter(word =>
        !/^(?:в|и|к|с|на|по|для|у|где|как|мне|настроить|поменять|сменить|изменить|выбрать|the|to|a|for|how|where|change|choose|select|set|my)$/u.test(word));
      if (!words.length) return [];
      // Match all words in any order. Prefer the actual label to a synonym.
      // A section name may qualify a field but should not list every child.
      const score = item => {
        let rank = 0;
        for (const word of words) {
          const prefix = candidate => candidate.startsWith(word);
          if (item.titles.includes(word)) rank += 6;
          else if (item.titles.some(prefix)) rank += 4;
          else if (item.aliases.some(prefix)) rank += 2;
          else if (!item.context.some(prefix)) return 0;
        }
        return rank;
      };
      return index.map(item => ({ item, rank: score(item) })).filter(hit => hit.rank)
        .sort((a, b) => b.rank - a.rank).map(hit => hit.item);
    }

    function dotsFocusSetting(panel, { section, anchor }) {
      // Only resolve allowlisted anchors in this instance after navigation. A
      // conditional field may be absent. Focus its prerequisite without changing it.
      const pane = panel.querySelector('[data-dots-pane="' + section + '"]');
      if (!pane || pane.hidden) return;
      const field = key => pane.querySelector('[data-dots-setting="' + key + '"]');
      let target = anchor && field(anchor);
      if (anchor === 'language') target = pane.querySelector('.dots-language');
      if (anchor === 'voice') target = pane.querySelector('.dots-voice-row') || field('settings.defaultTts');
      if (anchor === 'effort') target = pane.querySelector('.dots-effort-field') || field('settings.defaultChatModel');
      if (anchor === 'settings.allowUrgent' && !target) target = field('config.quietHours');

      // Never mount the site credentials panel, move focus to a destructive
      // action or click a control as a side effect of search.
      const details = target && target.closest('details');
      if (details && anchor !== 'auth.vaultTitle') details.open = true;
      const control = target && (target.querySelector(':scope > summary')
        || target.querySelector('[aria-selected=true], [role=radio][aria-checked=true]')
        || target.querySelector('input, select, textarea, [role=switch]'));
      const destination = control && !control.matches(':disabled') ? control : pane;
      destination.focus({ preventScroll: true });
      destination.scrollIntoView?.({ block: destination === pane ? 'start' : 'center' });
    }

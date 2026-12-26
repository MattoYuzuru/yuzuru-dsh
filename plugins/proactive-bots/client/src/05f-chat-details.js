    function dotsEmptyChatDescription(bot, manifest, templates, t) {
      const description = String(manifest?.description || bot.description || '').trim();
      const stock = 'Chief Meta-Bot & Personal Bot Architect — translates natural language (RU/EN) into proactive bots, schedules, memory governance, multi-model swarms, MCP automation, and self-configuration.';
      const defaultSuffix = ' — personal Chief Meta-Dot for proactive automation, cognitive memory, multi-model swarms, and daily workflows.';
      const starterRu = 'Помогаю составить план на день, следить за сроками и не забывать о важном.';
      const starterEn = 'I can help plan your day, keep track of deadlines and remind you about important tasks.';
      if (description === starterRu || description === starterEn) return dotsText(t, starterEn, starterRu);
      if (!description || description === stock || description === (manifest?.name || bot.name) + defaultSuffix) {
        return t('chat.emptyHint');
      }
      const template = templates?.find(template => description === template.description || description === template.descriptionRu);
      if (template) return dotsText(t, template.description, template.descriptionRu || template.description);
      return description;
    }

    function dotsActivityName(t, raw) {
      const titles = {
        started: ['Started', 'Начато'], waiting_local_bridge: ['Waiting for this device', 'Ждёт подключения'],
        blocked: ['Blocked', 'Заблокировано'], paused: ['Paused', 'Пауза'], running: ['In progress', 'В работе'],
        active: ['Active', 'Активно'], executing: ['In progress', 'В работе'], planned: ['Planned', 'Запланировано'],
        pending: ['Pending', 'В ожидании'], queued: ['Queued', 'В очереди'], draft: ['Draft', 'Черновик'],
        completed: ['Completed', 'Готово'], failed: ['Failed', 'Ошибка'], skipped: ['Skipped', 'Пропущено'],
        cancelled: ['Cancelled', 'Отменено'], stalled: ['Stalled', 'Приостановлено'],
        awaiting_approval: ['Awaiting approval', 'Ждёт подтверждения'], cron: ['Schedule', 'По расписанию'],
        heartbeat: ['Regular check', 'Периодическая проверка'], tick: ['Check', 'Проверка'], interval: ['Interval', 'По таймеру'],
        one_shot: ['One-time check', 'Разовая проверка'], event_bus: ['Event', 'По событию'],
        condition_poll: ['Condition check', 'Проверка условия'], manual: ['Manual run', 'Ручной запуск'],
        user_chat: ['Chat', 'Чат'], manual_run: ['Manual run', 'Ручной запуск'],
      };
      return Object.hasOwn(titles, raw) ? dotsText(t, ...titles[raw]) : String(raw ?? '').replaceAll('_', ' ');
    }

    function dotsProgressLabel(activity, botName, t) {
      const stages = {
        preparing: ['Preparing the task', 'Готовлю запуск'],
        reply: ['Waiting for the model', 'Жду ответ модели'],
        browser: ['Page requested', 'Запрошено открытие страницы'],
        working: ['Task in progress', 'Задача выполняется'],
        search: ['Search requested', 'Запрошен поиск'],
        read: ['Data read requested', 'Запрошено чтение данных'],
        change: ['File change requested', 'Запрошено изменение файлов'],
        command: ['Command requested', 'Запрошен запуск команды'],
        tool: ['Tool requested', 'Запрошен инструмент'],
      };
      if (Object.hasOwn(stages, activity?.stage)) {
        const label = dotsText(t, ...stages[activity.stage]);
        const count = Number(activity.toolCount);
        return count > 0 ? label + dotsText(t, ' · tool requests ', ' · запросов к инструментам ') + count : label;
      }
      // A legacy heartbeat may include elapsed time. The visible timer ticks
      // locally, without re-announcing seconds to assistive technology.
      const label = String(activity?.label || '').trim();
      const raw = activity?.startedAtMs ? label.replace(/ · \d+\s*(?:s|с|мин|min)$/, '') : label;
      return !raw || /^(?:Typing|Печатает|Думает и проверяет|Thinking & using tools)[.…]*$/i.test(raw)
        ? tpl(t('panel.thinking'), { name: botName }) : raw;
    }

    function DotsResponsiveness({ routing, t }) {
      const stats = routing?.responsiveness;
      if (!stats) return null;
      const rows = [
        [dotsText(t, 'First update', 'Первый отклик'), stats.feedback],
        [dotsText(t, 'Quick reply', 'Быстрый ответ'), stats.direct],
        [dotsText(t, 'Full answer', 'Развёрнутый ответ'), stats.worker],
      ].filter(([, values]) => values?.count > 0);
      if (!rows.length) return null;
      const ms = value => {
        if (!Number.isFinite(value)) return '—';
        const seconds = (value / 1000).toLocaleString(detectLocaleLang(t), { maximumFractionDigits: 2 });
        return value < 1000 ? Math.round(value) + dotsText(t, ' ms', ' мс') : seconds + dotsText(t, ' s', ' с');
      };
      return h('details', { className: 'dots-response-details' },
        h('summary', null, dotsText(t, 'Response times', 'Время ответа')),
        h('div', { className: 'dots-md-table-wrap' },
          h('table', { className: 'dots-md-table' },
            h('thead', null, h('tr', null,
              h('th', null, dotsText(t, 'Stage', 'Этап')),
              h('th', null, dotsText(t, 'Median', 'Медиана')),
              h('th', null, 'P95'),
              h('th', null, dotsText(t, 'Within target', 'В срок')))),
            h('tbody', null, ...rows.map(([label, row]) =>
              h('tr', { key: label }, h('th', { scope: 'row' }, label),
                h('td', null, ms(row.p50Ms)), h('td', null, ms(row.p95Ms)),
                h('td', null, row.withinTarget + '/' + row.count + ' (≤ ' + ms(row.targetMs) + ')')))))),
        h('p', { className: 'dots-hint' }, dotsText(t,
          'Server times for up to 128 recent chats in this session. The first update is a status or a result. 95% of responses took at most P95.',
          'Данные сервера за последние 128 запросов в этом сеансе. Первый отклик — статус работы или результат. 95% ответов заняли не больше времени, чем указано в P95.')),
        stats.failed || stats.timedOut
          ? h('p', { className: 'dots-hint' }, dotsText(t, 'Errors ', 'Ошибки ') + Number(stats.failed || 0)
              + dotsText(t, ' · Timed out ', ' · Вышло время ') + Number(stats.timedOut || 0))
          : null);
    }

[English](README.md) | Русский

# План дня (`@local/dsh-daily-tasks` v0.3.0)

Персональный ежедневный чек-лист и планировщик задач для **DeepSeek Harness `0.3.0-rc.1`** с мгновенной (O(1) индексированной) долгосрочной историей по датам, синхронизацией с агентами в реальном времени (DSH Remote), нативной темизацией `--dsw-*`, UTF-8 копированием с перечёркиванием (Telegram, Time, Notes, Notion, Docs), безопасным экспортом в **Obsidian (`.md`)** и календарями с часовыми поясами (**Яндекс.Календарь, Google Calendar, Outlook**).

События поступают по `localDailyTasks/follow` через общий канал DSH. Подпиской и переподключением управляет API Gateway. При каждом новом подключении клиент сверяет дату с хостом и загружает сегодняшний и выбранный дни. История запрашивается только при открытой панели. Шесть коротких HTTP-маршрутов доступны только владельцу через `connection.fetch`. После завершения запросов панель не мешает штатному обновлению DSH.


## Куда встраивается в DeepSeek Harness (гибридная схема A)

1. **Вкладка в правой док-панели** (`ctx.sidebarRightTabs` + `sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`) + карточка на экране Guide: компактный режим рядом с чатом (нативный ресайз, split-pane, fullscreen, `float`, всплывающие действия по наведению, делегирование и заметки).
2. **Глобальная страница в левом меню** (`sidebar.panellist` + `main`): полноразмерный дневной план, **интерактивный календарь по месяцам** с индикаторами активности, **поиск по всей истории** (с `AbortController`) и перенос старых задач на сегодня.
3. **Быстрый триггер `✓ done/total` в шапке чата + поповер** (`conversation.session.header.utilities` + `shell.overlay`): 2-секундное добавление, быстрые галочки и копирование в буфер без сдвига разметки чата.
4. **Настройки плагина** (`plugins.bundle.config` → *Плагины → План дня* / *Plugins → Daily Plan*) и **глобальный хоткей** (`ctx.shortcuts`, по умолчанию `Cmd/Ctrl+Shift+D` в десктопном приложении и `Cmd/Ctrl+Alt+D` в веб-версии, настраивается в *Settings → Shortcuts*).

## Ключевые возможности (`v0.3.0`)

- **Локализованное делегирование агенту (`Delegate` / `Делегировать`)**: кнопка на каждой открытой задаче открывает новый чат через `ctx.uiWorkspace.startSession` в подходящем воркспейсе и подставляет готовый препромпт на языке интерфейса (EN или RU) с координатами задачи (`date`, `#index`, `id`) для автоматической отметки через `daily_tasks_update`.
- **Персистентность на годы вперёд и O(1) индекс**: `@deepseek-ai/dsh-storage-domain` (`local_daily_tasks`, `layout: 'per-record'`) + ленивый инкрементальный `HistoryIndex` (мгновенный `/days` и `listTags()` без перечитки всех дней, автоматическое удаление пустых tombstones через `deleteDay`).
- **Надёжный многодневный перенос (`Rollover`)**: собирает все незавершённые задачи за последние 30 дней с подавлением уже закрытых дублей, по умолчанию переносит (`move`, с краш-безопасной записью назначения ДО источника и 1 инкрементом `revision`), поддерживает режим `copy` с отметкой `carriedToDate` и скрытие баннера (`dismiss`).
- **3 компактных инструмента агента (`ctx.tools`) + `toolStep.declarations`-гейтинг промпта**:
  - `daily_tasks_list` — день, диапазон дат, помесячные сводки (`daysSummaryOnly` / `month`), поиск по всей истории (`query`).
  - `daily_tasks_update` — единый инструмент мутаций: `add`, `done`, `open`, `edit`, `move`/`copy` (требуют явный `targetDate`), `reorder`, `delete`, `rollover`.
  - `daily_tasks_export` — форматирование списков, копирование в буфер, сохранение в Obsidian (по умолчанию безопасный `append`), `.ics` и ссылки Google/Outlook.
  - Короткая статическая секция `ctx.systemPrompt.section` (`interpolate: false`) отдаёт **0 токенов** субагентам без доступа к `daily_tasks_*`, а `output.render` возвращает сжатый текст вместо сырого JSON.
- **Slash-команды без траты токенов**: `/today` и `/todo` (`+ задача`, `done 1 2`, `open 1`, `copy numbered unicode`, `rollover [copy|move] [date]`, `search текст`, `2026-11-15`).
- **Копирование в буфер с реальным перечёркиванием**:
  - **Rich (HTML + Markdown)**: UTF-8 `<meta charset="utf-8">` в `public.html` (без кракозябр кириллицы на macOS) + `public.utf8-plain-text` через JXA `NSPasteboard` без перезаписи браузерным API и без очистки буфера на пустом фильтре.
  - **Unicode (`TG / Time`)**: графемно-безопасное комбинирующее зачёркивание `U+0336` (`Intl.Segmenter`), не ломающее эмодзи, ZWJ-последовательности и пробелы.
  - **Markdown (`~~`)**: чистый Markdown.
- **Безопасный Obsidian (`.md`)**: по умолчанию режим `append` (обновляет fenced-секцию, сохраняя ваши заметки; выбор `append`/`overwrite` в UI), защита от `$&`-инъекций, symlink-файлов и выбора корня ФС/`~`/системных папок.
- **Календари с часовыми поясами (Яндекс, Google, Outlook)**:
  - Универсальный RFC 5545 `.ics` с `X-WR-TIMEZONE`, `VTIMEZONE`, `TZID`-метками и ограничением авто-слотов до `24:00` (переполнение переводится в all-day события текущего дня).
  - Ссылки `+ Google` с параметром `ctz=<IANA timezone>` и `+ Outlook`.

## Архитектура

```text
daily-tasks/
├── index.js                         # Host entry (Cordis 4.2 lifecycle, sync-first dispose)
├── client/src/                      # Модульные исходники UI (редактируйте здесь и запускайте `npm run build:client`)
├── client.js                        # Собранный браузерный бандл (5 поверхностей + DailyTasksStore + DSH Remote)
├── scripts/build-client.mjs         # Детерминированная сборка клиента + проверка паритета локалей EN/RU
├── cordis.patch.yml                 # Подключение бандла и дефолтная конфигурация
├── package.json                     # DSH manifest v1
├── icon.svg
├── locale/{en,ru}.json
├── docs/{DETAIL.md,DETAIL.ru.md}
├── core/
│   ├── shared/                      # Cordis 4.2 safe optional-service helpers
│   ├── domain/                      # TaskItem, ChecklistDay, date-key, errors
│   ├── storage/                     # ChecklistRepository, DomainChecklistRepository, HistoryIndex
│   ├── service/                     # ChecklistService (CRUD, history, search, rollover, prune) + EventBus
│   ├── export/                      # ExportRegistry, ClipboardFormatter, ObsidianMarkdownExporter, IcsCalendarExporter, CalendarLinkBuilder, HostClipboardBridge
│   ├── agent/                       # 3 инструмента ctx.tools, slash-команды /today & /todo, toolStep.declarations-gated prompt section
│   └── transport/                   # DailyTasksHttpController (REST /api/daily-tasks*)
└── test/                            # Модульные, интеграционные, клиентские, E2E-тесты и бенчмарки (node --test)
```

## Проверка и тесты

```bash
npm run check
npm test
```

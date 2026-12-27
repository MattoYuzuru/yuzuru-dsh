# Verified Ralph для DeepSeek Harness 0.3.0-rc.1

[English](README.md) | Русский

`@local/dsh-verified-ralph` **0.5.2** — отдельный Cordis bundle для проверяемых итераций в Git. Основной сценарий — исправление бага с известным тестом или изменение с измеримыми критериями. Для мультиагентской оркестрации, параллельных worktrees, не-кодовых задач и живого графа используй соседний `@local/dsh-agent-factory`.

В версии 0.5.2 плагин подключает инструмент через `ctx.tools.include()` с фильтрацией по агенту и рабочему каталогу. Для запуска используется штатный провайдер `spawn` с `continuable: true` и `inheritsParentContext: false`.

## Возможности

- **Реальные контракты DSH `0.3.0-rc.1`:**
  - `extractOutputTail()` корректно читает `CollectedOutput` (`{ text, truncated, spillPath }`) из `ctx.shell.execute(spec).result()` (а также строки и `Buffer`), передавая реальные хвосты логов упавших проверок и ссылки на spill-файлы; для зелёных проверок вывод не раздувает контекст ревьюера.
  - `resolveOutputBudget()` учитывает `defaultMaxTokens`, `maxTokens` и `maxOutputTokens`, гарантируя, что динамическое масштабирование под `reasoningEffort` никогда не превысит реальный лимит модели (8K/16K и др.).
  - `prepareAgentOptions()` читает живой маршрут родителя через `parent.model.current()` → `parent.session.requestHeader()?.config` → `parent.options` (с жёсткой защитой Cordis 4.2.0 `ctx.get`), сохраняет активный `reasoningEffort` родителя в режиме `auto` и снимает неподдерживаемый effort на не-reasoning моделях.
- **Устойчивость к `max-tokens` и отменам:**
  - Объектные причины отмены DSH (`{ kind: 'user' | 'parent' | 'hook' | 'disposed' }`) преобразуются в читаемый `AbortError` вместо `Error: [object Object]`.
  - При `stopReason: 'max-tokens'` контроллер сохраняет всю учтённую телеметрию токенов и выполняет до **1 адаптивного повтора** с увеличенным `maxTokens` и подсказкой осмотреть уже внесённые правки на диске. При неисправимом сбое возвращается структурированный терминальный результат (`max-tokens` / `stage-error` / `refusal`) со всеми раундами и токенами вместо обрыва исключением.
  - Префлайт-проверка обеих ролей (`worker` и `reviewer`) заранее блокирует внешние CLI-оркестраторы (`agent-hub` ACP / Claude Code / Codex / `cli-exec`), которые обходят изоляцию инструментов и `structured_output`, с подсказкой выбрать нативный API-маршрут.
- **Изолированный дельта-снапшот для грязных деревьев, unborn-репо и worktrees:**
  - Захват baseline-дерева через временные `GIT_INDEX_FILE` и `GIT_OBJECT_DIRECTORY` в `os.tmpdir()` (0 байт записи в `.git/index` и `.git/objects`).
  - В режиме `allowDirtyBaseline: true` ревьюер и `Git whitespace` видят **только дельту воркера** поверх существующего WIP; случайный откат пользовательского WIP к `HEAD` сразу попадает в дифф.
  - Поддержка unborn-репозиториев (без `HEAD`), linked worktrees (`git worktree add`), внутренних и висячих внутренних симлинков (с жёсткой блокировкой выхода за пределы worktree), явное обнаружение конфликтов слияния, точная детекция бинарников/сабмодулей через `--numstat`/`--raw` (без base85-мусора и ложных срабатываний) и автоматическая фильтрация временных артефактов тестов (`.pytest_cache`, `__pycache__`, `*.pyc`, `coverage/`, `test-results/`).
  - Опциональный безопасный откат `rollbackOnFailure` (по умолчанию `false`): восстанавливает только дельту воркера, сохраняя пользовательский WIP и пропуская откат при `workspace-changed` или смене `HEAD`.
- **Расширенный авто-детект проверок и защита от «пустой зелёной»:**
  - `detectWorkspaceChecks()` определяет `pnpm`/`yarn`/`bun`/`npm` (включая подпакеты монорепозиториев), Python (`.venv/bin/pytest`, `uv`, `poetry`, `pytest`), `cargo`, `go`, `swift`, `gradlew`/`gradle`, `mvnw`/`mvn` и `Makefile`.
  - При `requireAcceptanceChecks: true` (по умолчанию) контроллер не засчитывает `verified-complete` по одному `Git whitespace` без реальных тестов (если вызывающий явно не передал `allowWhitespaceOnly: true`).
  - `isolate-tools.js` применяет фильтр `tools.names(agent).restrictable`, ставит монотонный `tools.guard` против `cua_*` / `cua_run_code` и при наличии `@local/dsh-mcp-router` привязывает политики `ctx.localMcpScope`.
  - Хостовые вызовы Git нейтрализуют локальные `.git/config` хуки, fsmonitor, драйверы diff/merge/filter и credential-помощники; авто-детект проверок защищён от зависания на FIFO/специальных файлах, а откат проверяет канонические пути перед удалением.
  - `verified_ralph` не предлагается в директориях вне Git, а ревьюер теперь получает проектные инструкции `AGENTS.md`/`CLAUDE.md` через `@deepseek-ai/dsh-agent-instructions`.
- **Полный Settings UI и читаемый вывод инструмента:**
  - В **Plugins → Verified Ralph** доступны все 18 настроек (бюджеты, переопределения провайдера/модели/effort с валидацией пар, переключатели политик worktree и безопасности).
  - Инструмент `verified_ralph` возвращает компактную Markdown-сводку и структурированный JSON-блок.

## Значения по умолчанию (v0.5.2)

| Параметр | По умолчанию | Диапазон / описание |
|---|---:|---|
| `maxRounds` | `4` | `1–12` раундов свежего воркера и независимого ревьюера |
| `maxWallTimeMs` | `1_800_000` (30 мин) | `1_000–3_600_000` мс на весь запуск |
| `maxDelegatedTokens` | `500_000` | `1_000–10_000_000` суммарных токенов подагентов (включая кэш) |
| `workerOutputTokens` / `reviewerOutputTokens` | `0` (`auto`) | `0–131_072` (`0` = динамически под effort и `defaultMaxTokens` модели) |
| `checkOutputBytes` | `16_384` | `1_024–131_072` байт хвоста логов упавших проверок |
| `reviewExcerptBytes` | `131_072` | `16_384–2_097_152` байт инлайн-диффа (SHA-256 покрывает всё) |
| `allowDirtyBaseline` | `true` | Работа от грязного дерева через изолированную дельту от baseline |
| `allowAutoWorkspace` | `true` | Авто-детект проверок + слияние `args.checks` со статическим профилем |
| `allowBinary` | `false` | Допуск новых/изменённых бинарных файлов и сабмодулей в дельте |
| `requireAcceptanceChecks` | `true` | Запрет `verified-complete` без реальных проверок (кроме `allowWhitespaceOnly: true`) |
| `rollbackOnFailure` | `false` | Откат только дельты воркера при неуспешном завершении |
| `workerProvider` / `workerModel` / `workerReasoningEffort` | `""` / `""` / `"auto"` | Опциональное переопределение маршрута и effort исполнителя |
| `reviewerProvider` / `reviewerModel` / `reviewerReasoningEffort` | `""` / `""` / `"auto"` | Опциональное переопределение маршрута и effort ревьюера |

## Использование

Открой **Plugins → Verified Ralph** для настройки бюджетов, маршрутов и политик. При желании можно задать статические профили проверок в пользовательском слое профиля:

```yaml
- id: verified-ralph
  config:
    maxRounds: 4
    maxDelegatedTokens: 500000
    allowDirtyBaseline: true
    allowAutoWorkspace: true
    workspaces:
      - root: /absolute/path/to/worktree
        checks:
          - name: Regression suite
            command: npm test
            timeoutMs: 120000
```

> Примечание: если в родительской сессии выбран внешний CLI-оркестратор из `@local/dsh-agent-hub` (например ACP, Claude Code или Codex), задай в настройках Verified Ralph нативный API-маршрут (`workerProvider`/`workerModel` и `reviewerProvider`/`reviewerModel`), поддерживающий изоляцию инструментов и `structured_output`.

## Проверки

- `npm run check` — синтаксическая проверка всех исходных и тестовых модулей.
- `npm test` — модульные и регрессионные тесты (`runner`, `workspace`, `v04-upgrades`, `v05-upgrades`).
- `npm run test:e2e` — реальные end-to-end тесты в изолированных временных Git-репозиториях и linked worktrees.
- `node tests/native-smoke.mjs /path/to/bundle.tgz` — end-to-end прогон реального DSH `0.3.0-rc.1` (headless + изолированный Web-профиль) поверх локального SSE-сервера.

[Upstream](https://github.com/cofy-x/dsh-verified-ralph/tree/v0.2.2)

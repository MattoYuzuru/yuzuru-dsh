[English](README.md) | Русский

# `@local/dsh-mcp-router`

Универсальный прогрессивный meta-MCP шлюз (`dsh-mcp-router`) и сопутствующий Cordis-страж областей доступа и подтверждения записи (`@local/dsh-mcp-scope` / `ctx.localMcpScope`) для DeepSeek Harness.

## Возможности

- **Без внешних runtime-зависимостей** — чистый ESM для Node 24+.
- **<900 статических токенов** — заменяет N MCP-серверов на **3 статических мета-инструмента** (`catalog`, `search_tools`, `call`) + краткий статический каталог серверов (~350 токенов на инструменты + ~250 токенов каталога).
- **100% стабильность префикса KV-кэша** — `header.tools` никогда не меняется посреди сессии; схемы и `instructions` серверов загружаются лениво в append-only результатах инструментов.
- **Ленивое пуление upstream-серверов + сборщик простаивающих stdio-процессов через 10 мин** — поддерживает `stdio` (завершение группы процессов и лимит кадра 16 МБ) и `streamable-http` (JSON и SSE, `Mcp-Session-Id`, автоматическую реинициализацию при HTTP 404/session-expired, безопасный `headersCommand` через асинхронный `execFile` без shell).
- **Гибридный RU/EN поиск BM25 + локальная валидация** — двуязычные доменные синонимы, пользовательские `tags` / `searchAliases`, нечёткое/префиксное совпадение, сжатие JSON Schema (`compact` / `full`) и самокоррекция аргументов за 1 ход.
- **Нативный мультимодальный passthrough** — возвращает upstream `CallToolResult` дословно (`content`, изображения, `structuredContent`, `isError`), чтобы `dsh-mcp-client` сохранял настоящие вложения-изображения.
- **Ограничение возможностей для каждого агента (`ctx.localMcpScope`) и живая перезагрузка конфига** — применяет `allowServers`, `denyServers`, `read-only`, `ask-writes` (`ctx.approval`), `denyToolPatterns`, `runWithPolicy`, `evaluateToolExecution`, `listConfiguredServers`, CLI-флаги (`--allow-servers`, `--deny-servers`, `--mode`), панель диагностики в настройках плагина (`/api/mcp-router/status`) и предварительный прогрев на первом ходу (Turn-1) быстрее `<1ms` в режиме fire-and-forget без изменения инструментов и промптов.

## Быстрый старт

```bash
# Предпросмотр миграции из DSH cordis.patch.yml (dry-run, ничего не записывает):
node scripts/migrate-from-cordis.mjs --cordis ~/.dsh/profiles/desktop/cordis.patch.yml --dry-run

# Создать ~/.dsh/mcp-router.json, не трогая cordis.patch.yml:
node scripts/migrate-from-cordis.mjs --cordis ~/.dsh/profiles/desktop/cordis.patch.yml

# Прогреть/обновить дисковый кэш схем (~/.dsh/cache/mcp-router/schemas.json):
node bin/mcp-router.js --refresh-cache

# Запустить тесты и проверки синтаксиса:
npm run check
npm test
```

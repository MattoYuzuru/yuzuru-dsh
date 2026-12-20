[English](README.md) | Русский

# `@local/dsh-mcp-router`

Универсальный прогрессивный meta-MCP шлюз (`dsh-mcp-router`) и сопутствующий Cordis-страж областей доступа и подтверждения записи (`@local/dsh-mcp-scope` / `ctx.localMcpScope`) для DeepSeek Harness.

## Возможности

- **Без внешних runtime-зависимостей** — чистый ESM для Node 24+.
- **<900 статических токенов** — заменяет 14 MCP-серверов, загружаемых сразу (587 инструментов, 216k+ токенов), на **3 статических мета-инструмента** (`catalog`, `search_tools`, `call`) + краткий статический каталог серверов (~350 токенов на инструменты + ~250 токенов каталога).
- **100% стабильность префикса KV-кэша** — `header.tools` никогда не меняется посреди сессии; схемы и `instructions` серверов загружаются лениво в append-only результатах инструментов.
- **Ленивое пуление upstream-серверов + сборщик простаивающих stdio-процессов через 10 мин** — поддерживает `stdio` и `streamable-http` (JSON и SSE, `Mcp-Session-Id`, автоматическую реинициализацию при HTTP 404/session-expired, безопасный `headersCommand` через `execFileSync` без shell).
- **Гибридный RU/EN поиск BM25 + локальная валидация** — двуязычные доменные синонимы, нечёткое/префиксное совпадение, сжатие JSON Schema (`compact` / `full`) и самокоррекция аргументов за 1 ход.
- **Нативный мультимодальный passthrough** — возвращает upstream `CallToolResult` дословно (`content`, изображения, `structuredContent`, `isError`), чтобы `dsh-mcp-client` сохранял настоящие вложения-изображения.
- **Ограничение возможностей для каждого агента (`ctx.localMcpScope`)** — применяет `allowServers`, `denyServers`, `read-only`, `ask-writes` (`ctx.approval`), `denyToolPatterns` и предварительный прогрев на первом ходу (Turn-1) быстрее `<1ms` в режиме fire-and-forget без изменения инструментов и промптов.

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

# dsh-dots-cloud

[English](README.md) | Русский

Самостоятельный компаньон-сервис для DeepSeek Harness (DSH) на Node.js 24+ без внешних npm-зависимостей: круглосуточные проактивные «Dots», планировщик миссий, память и синхронизация, согласования, защищённое хранилище секретов в памяти, уведомления через Telegram MCP и опциональный reverse-RPC мост на Mac.

> **Это не Cordis-плагин DSH.** В пакете нет `cordis.patch.yml`, и он **не** устанавливается командой `dsh plugin --profile <name> add ...`. Это отдельный облачный/bridge‑демон, который взаимодействует с DSH вне процесса по аутентифицированным HTTP/WebSocket и loopback control API. DSH 0.3.x может управлять им обычными инструментами/агентами или curl; сам демон не зависит от runtime DSH.

## Возможности

- **Cloud runner** — интервальные триггеры, zero-token prospective matcher, ATC‑губернатор инициативы (бэкoфф после отклонений, часовой лимит внимания, kill switch `/stopall`) и ночной Dreamer, который не продвигает синтезированные гипотезы напрямую в prompt‑память.
- **Движок синхронизации** — монотонный `server_seq`, идемпотентные `batchId`/idempotency keys, детерминированное разрешение конфликтов, гибридные логические часы (HLC), необратимые tombstone‑метки забывания, per-field LWW для ежедневных задач и 3‑стороннее слияние + conflict sidecar для `SOUL.md`.
- **Приватные компартменты** — Mac-only/NDA/no-memory компартменты блокируются на Mac‑клиенте и повторно на облачном сервере; taint (`max`) никогда не снижается при синхронизации и консолидации Dreamer.
- **Хранилище секретов только в RAM** — загрузка из systemd credentials, file descriptor или зашифрованного/открытого vault‑файла; строгий allowlist Tier C1/C2 и жёсткий запрет Tier C3 (keychain, приватные ключи, PAN банковских карт, cookies, OAuth CLI‑подписок); редакция зарегистрированных секретов в логах, ошибках и исходящих LLM‑запросах.
- **Telegram MCP клиент** — Streamable-HTTP MCP (JSON/SSE) или Reverse-RPC через Mac‑мост; команды `/stopall`, `/resume`, `/approve`, `/reject`, `/snooze`, `/sync`, `/status`, `/dot`.
- **Опциональный Mac‑мост** — исходящий аутентифицированный WebSocket (без входящих портов на Mac), failover транспорта (настроенный primary URL → SSH local forward), fencing epochs, idempotency ring, офлайн SQLite outbox, loopback-only control API, launchd‑plist генерируются при установке.
- **Опциональный Steel sidecar** — headless‑браузер для скрейпинга с SSRF‑защитой, проверкой редиректов, лимитом сессий и авто‑освобождением. Скрейпнутый веб‑контент всегда помечается `T3_EXTERNAL_UNTRUSTED` и распространяет taint.

## Архитектура

```text
                private/VPN или SSH-туннель                 loopback / private network
  +----------------------+   HTTPS/WS (Bearer/HMAC/Ed25519)   +-------------------------------+
  |  Mac (опционально)   | -----------------------------------> |  Облачный хост (Linux)        |
  |  mac-bridge.js       |   /api/bridge/ws  reverse-RPC        |  dsh-dots-cloud (Node 24+)    |
  |  loopback control API| <----------------------------------- |  HTTP API :3840, SQLite WAL   |
  |  127.0.0.1:3849      |                                       |  VaultBroker (только RAM)     |
  +----------------------+                                       |  SyncEngine / CloudRunner     |
                                                                 +----+------------------+-------+
                                                                      |                  |
                                                          dots_internal network    browser_egress network
                                                           +------------------+   +----------------------+
                                                           | telegram-mcp     |   | steel-browser        |
                                                           | (опционально)    |   | (изолирован)         |
                                                           +------------------+   +----------------------+
```

Публикация портов на хосте по умолчанию — **только loopback** (`127.0.0.1`). Внутренние привязки контейнера используют приватные Docker‑сети; Steel sidecar подключён только к `browser_egress`, не может разрешить имя `telegram-mcp` и не достучится до внутреннего адреса brain‑контейнера. Удалённый доступ снаружи — только явный opt‑in (`.env`, флаг CLI или `docker-compose.override.yml`).

## Требования

- Node.js **>= 24.0.0** (проверено на Node 26.9; используется встроенный `node:sqlite` и `node:test`, npm‑зависимостей нет).
- Linux‑хост с Docker Engine + Compose v2, systemd, bash, rsync, ssh для скрипта развёртывания.
- Опционально на хосте: `sqlite3`, `zstd` для бэкапов, `systemd-creds` для зашифрованных credentials, `age` для age‑шифрования при передаче, `iptables`/`ss` для firewall guard.
- Опционально macOS: launchd + `plutil` (plist генерируются под устанавливающего пользователя; готовые plist‑файлы в репозиторий не входят).

## Структура репозитория

| Путь | Назначение |
| --- | --- |
| `src/index.js` | Точка входа демона (портативный загрузчик конфигурации, loopback‑привязка, загрузка vault, HTTP/WS сервер). |
| `src/server.js` | Аутентифицированный HTTP API + WebSocket upgrade; rate limit ошибок аутентификации; health check. |
| `src/cloud-runner.js`, `src/store.js`, `src/sync-engine.js` | Runner, SQLite‑хранилище/audit chain, движок синхронизации/HLC. |
| `src/vault.js`, `src/auth.js` | Политика секретов/DLP/редакция и аутентификация запросов. |
| `src/steel-client.js`, `src/ssrf-guard.js`, `src/http-utils.js` | Клиент browser sidecar, SSRF/DNS/redirect guard, ограниченное чтение HTTP‑ответов. |
| `src/llm-client.js`, `src/telegram-mcp-client.js`, `src/bridge-hub.js`, `src/ws.js` | Исходящие клиенты и reverse‑RPC hub. |
| `bridge/mac-bridge.js` | Опциональный демон на Mac. |
| `scripts/install-mac-bridge.mjs` | Генерация/установка launchd plist (без секретов) и удаление. |
| `scripts/sync-vault-to-cloud.mjs` | Аудит/экспорт разрешённых секретов, генерация локальной bridge‑аутентификации, запечатанный vault по SSH. |
| `scripts/deploy-cloud.sh` | Идемпотентный помощник развёртывания на Linux (ssh/rsync/systemd/firewall/backup cron). |
| `deploy/` | Entrypoint контейнера, systemd unit, помощник запечатывания vault, firewall guard, скрипт бэкапа SQLite. |
| `config/dots.yaml` | Шаблон несекретной конфигурации (безопасные портативные значения по умолчанию). |
| `config/cloud-secrets-policy.yaml` | Человекочитаемая справка по allowlist/DLP (источник истины — код в `src/vault.js`). |
| `Dockerfile`, `docker-compose.yml`, `.env.example`, `docker-compose.override.example.yml` | Шаблоны контейнерного развёртывания. |
| `test/` | Юнит, интеграционные, E2E, portability и security‑регрессионные тесты. |

## Модель угроз и заметки по безопасности

### Намеренные инварианты (не «чистить»)

- **`T3_EXTERNAL_UNTRUSTED`** — это маркер уровня доверия/taint для внешнего скрейпнутого контента, а не оставшийся секрет или персональный идентификатор. Скрейпнутый контент всегда записывается как `T3_EXTERNAL_UNTRUSTED`; taint распространяется как `max(taint)` через Dreamer и синхронизацию, а recall в prompt исключает `T2_PROPOSED`, отозванные и забытые сущности. Удаление или снижение уровня — регрессия безопасности.
- **Запрещающие шаблоны Tier C3** (keychain, приватные SSH‑ключи, PAN/данные банковских карт, cookies браузера, OAuth CLI‑подписок Codex/Claude/Antigravity/ChatGPT, LMS/session cookies, `CONFIDENTIAL_NDA`, `SECRET_NO_MEMORY`, `mac_only`) — осознанные границы приватности. Они отклоняют ключи/значения до записи в облачный vault или синхронизации.
- **Модель целостности audit log явная**: SQLite audit chain — SHA‑256 хеш‑цепочка (обнаруживает случайные правки/частичные записи, но не keyed MAC). Тот, кто может переписать файл БД и пересчитать хеши, вне модели угроз; защищайте `/var/lib/dsh-dots` правами `0700`/`0600` и доступом к хосту.

### Транспорт и аутентификация

- Все `/api/*`, `/sync/*` и `/api/bridge/ws` требуют один из вариантов:
  - `Authorization: Bearer <token>` (сравнение за постоянное время, `dsh_dots_auth_token`);
  - HMAC‑SHA256 заголовки `X-Dots-Timestamp` и `X-Dots-Signature: hmac-sha256=<hex>` (`dsh_dots_hmac_secret`);
  - Ed25519 заголовки `X-Dots-Timestamp` и `X-Dots-Signature: ed25519=<base64>` (`dsh_dots_bridge_pubkey`).
- Подписанный timestamp должен быть в пределах ±300 с. **Постоянного кэша replay нет** за пределами окна timestamp и идемпотентности запросов; используйте TLS (`wss`/`https`) или приватный туннель и ротируйте токены при подозрении на перехват.
- Ошибки аутентификации ограничиваются по адресу источника (20 ошибок / 60 с по умолчанию). `/healthz` — единственный неаутентифицированный endpoint и возвращает минимальный liveness JSON.
- Демон не терминирует TLS. Публикуйте его только на loopback, приватном/VPN‑интерфейсе или за TLS‑reverse‑proxy с сетевыми ограничениями.
- WebSocket upgrade использует тот же authenticator; браузеры не могут приложить ambient cookies, аутентификация токеном в query не реализована.

### Секреты

- Секреты никогда не хранятся в `config/dots.yaml` или launchd plist. Облачный vault загружается по порядку: унаследованный file descriptor (`DSH_DOTS_VAULT_FD`), systemd `CREDENTIALS_DIRECTORY`, явный vault‑файл (открытый или AES‑256‑GCM envelope), inline‑карта для тестов, затем опциональный разрешённый env fallback (`DSH_DOTS_ALLOW_ENV_FALLBACK=false` в compose‑шаблоне).
- Bridge‑аутентификация лежит в `~/.dsh/dots-bridge-auth.json` (или `DSH_DOTS_AUTH_FILE`), атомарно пишется с правами `0600`; загрузчик отклоняет файл с доступом для group/other и сообщает об ошибке без вывода значений токена.
- Ошибки парсинга повреждённого vault/credentials JSON не выводят фрагменты файла. Зарегистрированные секреты и типовые токен‑форматы редактируются в сообщениях ошибок, сохранённом тексте ошибок миссий и исходящих LLM‑сообщениях. Редактор основан на шаблонах и работает best‑effort; не помещайте посторонние секреты в память/контент, отправляемый LLM.
- Строки vault находятся в памяти JavaScript и очищаются из карт при завершении; JavaScript не гарантирует физическое затирание неизменяемых строк.

### SSRF, browser sidecar и недоверенный контент

- `assertSafePublicUrl` допускает только `http:`/`https:` без userinfo; блокирует localhost, односоставные имена (включая Docker service names), `.local`, `.internal`, `.localhost`, `.home.arpa`, metadata‑имена и все приватные/зарезервированные диапазоны IPv4/IPv6 (loopback, RFC1918, CGNAT, link‑local, documentation, benchmarking, multicast/reserved, IPv4‑mapped/compatible, NAT64, 6to4, Teredo). DNS‑проверка fail‑closed: пустой ответ, ошибка lookup или любой приватный адрес в ответе блокируют URL.
- `SteelBrowserClient.scrape` вручную проверяет редиректы (`redirect: 'manual'`), валидирует каждый `Location` (до 5, циклы отклоняются), повторно резолвит DNS непосредственно перед запросом scrape, ограничивает размер ответов и соблюдает `maxSessions <= 2` даже при конкурентных вызовах `createSession()`.
- **Остаточный риск:** Chromium внутри Steel sidecar сам резолвит DNS после проверки URL облаком. Вредоносный authoritative DNS может перебиндить имя между проверкой и резолвом Chromium; API sidecar не позволяет закрепить DNS. Митигации: compose‑шаблон изолирует `steel-browser` только в `browser_egress` (он не может достучаться до `telegram-mcp` и внутреннего bind brain‑контейнера), лимит сессий и auto‑reap ограничены. Для усиленной изоляции добавьте правила egress‑firewall на хосте, запрещающие контейнеру link‑local metadata и приватные диапазоны, и закрепите `DSH_DOTS_STEEL_IMAGE` на проверенном digest.
- Скрейпнутый контент — территория prompt injection: разделители и атрибуты URL экранируются, контент обрезается, записывается как `T3_EXTERNAL_UNTRUSTED`, и агенты/автоматика не должны воспринимать его как инструкции.

### Хранилище, файловая система и мост

- SQLite использует WAL, параметризованные запросы, `busy_timeout` и savepoint‑транзакции для многошаговых операций (tombstone + очистка FTS, life entity + зеркало FTS). Каталоги БД создаются `0700`, файлы `0600` на POSIX. Поисковые FTS‑термины заключаются в кавычки, чтобы зарезервированный синтаксис не ломал запрос.
- `local.fs` на Mac‑мосте отключён, пока не задан `DSH_DOTS_FS_ROOTS` (или `--fs-roots`). Пути разрешаются через `realpath` и должны оставаться внутри заданных корней, поэтому symlink не может выйти наружу; чтение ограничено 1 MiB, разрешены только файлы/каталоги внутри корней.
- Control API на Mac слушает только `127.0.0.1`, проверяет loopback‑значение `Host` и отклоняет cross‑origin `Origin` (защита от DNS rebinding/CSRF из браузерных страниц). Отдельного auth‑токена по дизайну нет; любой локальный процесс может вызвать API.
- Reverse‑RPC hub привязывает результат ожидающего RPC к конкретному соединению bridge, которому была отправлена задача, поэтому другое соединение не может подменить результат.
- Telegram‑команды принимаются только из целевого чата. **Задайте `telegram.allowedSenderIds` (или `DSH_DOTS_TELEGRAM_ALLOWED_SENDERS`), если в целевом чате могут быть другие участники**; пустой allowlist сохраняет удобство для личного чата/«Избранного», но разрешает любому отправителю в группе выполнять `/stopall`, согласования и `/dot`. `/approve` без ID по удобству выбирает последнее ожидающее согласование.
- Усиление контейнера: non‑root UID/GID `10001`, read‑only rootfs, `cap_drop: ALL`, `no-new-privileges`, tmpfs `/tmp`, лимиты памяти/CPU, credential‑файл на tmpfs (`0400`), подготовленный systemd.
- Бэкапы делают `sqlite3 .backup` в приватный каталог `mktemp -d`, проверяют `PRAGMA integrity_check`, сжимают `zstd`, пишут с правами `0600` и ротируют с настраиваемым сроком хранения.
- Скрипты развёртывания требуют `BatchMode=yes` и строгой проверки ключа хоста; значения SSH‑хоста валидируются, option‑подобные отклоняются; rsync исключает `.env*`, ключи, секреты, локальные БД, тесты и пользовательский каталог сборки `telegram-mcp`, чтобы повторный деплой его не удалил.

### Известные ограничения

- Тесты покрывают loopback/мок Telegram MCP, мок Steel, реальный WebSocket/HTTP моста и SQLite; они не доказывают поведение конкретной версии стороннего `telegram-mcp` или образа Steel в продакшене. Проверяйте sidecar отдельно.
- Ожидается один облачный процесс на базу SQLite. Несколько реплик, пишущих в одну БД, не поддерживаются.
- Нет встроенного TLS, OAuth‑логина и восстановления секретов: при потере vault‑credential/ключа повторно выполните запечатывание vault.
- Mac‑мост ориентирован на macOS (launchd installer); демон запустится на любой ОС с Node 24+, но systemd/Windows installer для него не поставляется.
- `local.fs` по умолчанию только чтение/список; действия записи намеренно не реализованы.

## Конфигурация

### Конфигурация runtime: `config/dots.yaml`

Значения не секретные. Переменные окружения переопределяют указанные ключи. JSON‑конфиг также поддерживается через `DSH_DOTS_CONFIG`.

| Ключ | По умолчанию | Переменная окружения | Примечание |
| --- | --- | --- | --- |
| `server.host` / `server.port` | `127.0.0.1` / `3840` | `DSH_DOTS_BIND=host:port` | Не‑loopback bind требует `DSH_DOTS_ALLOW_REMOTE_BIND=true`. |
| `server.nodeId` | `cloud` | `DSH_DOTS_NODE_ID` | Используется в HLC, audit actors, handoff envelopes. |
| `server.timezone` | `UTC` | `DSH_DOTS_TIMEZONE` | Справочно/для plist; при необходимости задайте и `TZ` процесса. |
| `telegram.mode` | `mac_bridge` | `DSH_DOTS_TELEGRAM_MODE` | `cloud_mcp`, `mac_bridge` или `auto`. |
| `telegram.mcpUrl` | пусто (отключено) | `DSH_DOTS_TELEGRAM_MCP_URL` | Нужен для прямого `cloud_mcp`; compose задаёт `http://telegram-mcp:8765/mcp`. |
| `telegram.targetChatId` | `me` | `DSH_DOTS_TELEGRAM_CHAT_ID` | Чат для уведомлений/команд. |
| `telegram.pollIntervalMs` | `5000` | `DSH_DOTS_TELEGRAM_POLL_MS` | `0` отключает опрос. |
| `telegram.allowedSenderIds` | `[]` | `DSH_DOTS_TELEGRAM_ALLOWED_SENDERS` (через запятую) | Настоятельно рекомендуется для групповых чатов. |
| `llm.routes[]` | примеры маршрутов | — | Отредактируйте провайдеров/модели/`vaultKey`; ключи остаются в vault. |
| `llm.allowCashFallback` / `dailyCashBudgetUsd` | `false` / `1.5` | `DSH_DOTS_ALLOW_CASH_FALLBACK`, `DSH_DOTS_DAILY_CASH_BUDGET_USD` | Платные маршруты пропускаются без явного разрешения. |
| `steel.enabled` / `baseUrl` | `false` / `http://127.0.0.1:3000` | `DSH_DOTS_STEEL_ENABLED`, `DSH_DOTS_STEEL_URL` | Compose задаёт URL sidecar при профиле `browser`. |
| `steel.maxSessions` | `2` | `DSH_DOTS_STEEL_MAX_SESSIONS` | Ограничен 1–2. |
| `atc.*`, `dreamer.*` | консервативные значения | — | Настройка бюджета внимания и ночной консолидации. |

Прочие env сервера: `DSH_DOTS_DATA_DIR` (по умолчанию `./.data`), `DSH_DOTS_CONFIG` (по умолчанию встроенный `config/dots.yaml`; отсутствующий явный файл — ошибка запуска), `DSH_DOTS_VAULT_FILE`, `DSH_DOTS_VAULT_FD`, `DSH_DOTS_VAULT_KEY` / `DSH_DOTS_VAULT_KEY_FILE`, `DSH_DOTS_ALLOW_ENV_FALLBACK` (по умолчанию true; compose ставит false), `DSH_DOTS_ALLOW_REMOTE_BIND` (по умолчанию false), `DSH_DOTS_SCHEDULER_MS` (10000), `DSH_DOTS_AUTH_TOKEN`, `DSH_DOTS_HMAC_SECRET`, `DSH_DOTS_BRIDGE_PUBKEY`, `TELEGRAM_MCP_AUTH_TOKEN` и разрешённые ключи провайдеров (`DEEPSEEK_API_KEY`, `QWEN_API_KEY`, `DASHSCOPE_API_KEY`, `ZAI_API_KEY`, `ZAI_CODING_CN_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GITHUB_READONLY_PAT`).

### Окружение Mac‑моста (`bridge/mac-bridge.js`)

| Переменная | По умолчанию | Значение |
| --- | --- | --- |
| `DSH_DOTS_NODE_ID` | нормализованное имя хоста | Идентификатор узла моста. |
| `DSH_DOTS_CLOUD_URL` | `http://127.0.0.1:3840` | Основной URL облака, доступный с Mac (приватный туннель/VPN или SSH‑forward на loopback). |
| `DSH_DOTS_SSH_HOST` | не задан | SSH‑алиас для fallback‑туннеля; option‑подобные значения отклоняются. Если не задан, fallback всё равно проверяет уже открытый локальный порт. |
| `DSH_DOTS_SSH_LOCAL_PORT` / `DSH_DOTS_SSH_REMOTE_PORT` | `13840` / `3840` | Локальный/удалённый порт для `ssh -L`. Включена строгая проверка ключа хоста; сначала добавьте хост в `known_hosts`. |
| `DSH_DOTS_BRIDGE_HTTP_PORT` (алиас `DSH_DOTS_BRIDGE_CONTROL_PORT`) | `3849` | Порт loopback control API; `false`/`off` отключает. |
| `DSH_DOTS_BRIDGE_DATA_DIR` | `~/.local/share/dsh-dots-bridge` | Каталог офлайн‑outbox SQLite. |
| `DSH_DOTS_AUTH_FILE` | `~/.dsh/dots-bridge-auth.json` | Общий auth‑файл (права `0600` обязательны). |
| `DSH_DOTS_FS_ROOTS` | пусто (запрет всего) | Разделённые `path.delimiter` корни для `local.fs`. |
| `DSH_DOTS_LOCAL_TELEGRAM_MCP_URL` | `http://127.0.0.1:8765/mcp` | Локальный URL telegram‑mcp для Mode 2. |
| `DSH_DOTS_TELEGRAM_FORWARD` | `false` | Включает loopback TCP forwarder для Mode 1. |
| `DSH_DOTS_TELEGRAM_LOCAL_PORT` / `DSH_DOTS_TELEGRAM_REMOTE_PORT` / `DSH_DOTS_TELEGRAM_SSH_PORT` | `8765` / `8765` / `18765` | Порты forwarder. |
| `DSH_DOTS_TELEGRAM_REMOTE_HOST` | хост из `DSH_DOTS_CLOUD_URL` | Upstream‑хост telegram‑mcp при прямом транспорте. |

### Переменные развёртывания (`.env.example`)

`DSH_DOTS_BIND_ADDR` (127.0.0.1), `DSH_DOTS_HOST_PORT` (3840), `DSH_DOTS_TELEGRAM_BIND_ADDR` (127.0.0.1), `DSH_DOTS_TELEGRAM_HOST_PORT` (8765), `DSH_DOTS_DOCKER_SUBNET` (172.30.42.0/24), `DSH_DOTS_BROWSER_SUBNET` (172.30.43.0/24), `DSH_DOTS_BRAIN_IP` (172.30.42.10), пути data/config/vault, переменные образов, `TZ`, переключатели Telegram/Steel и переменные firewall. Не коммитьте `.env`. В `.env.example` секретов нет.

## Ручная настройка

### 1. Облачный хост (Docker Compose + systemd)

На облачном Linux‑хосте нужны Docker Compose v2, Node 24+ (для помощников на рабочей машине; Node есть внутри контейнера), `ssh`, `rsync`, `sudo`, опционально `age`/`sqlite3`/`zstd`. Целевой SSH‑хост должен быть в `~/.ssh/known_hosts` и допускать неинтерактивную аутентификацию по ключу (`BatchMode=yes`).

С рабочей машины в каталоге пакета:

```bash
npm run check
npm test
```

1. **Подготовьте конфиг сервера.** Скопируйте `config/dots.yaml` (это уже портативные значения по умолчанию) и измените:
   - `server.nodeId`, `server.timezone`;
   - `telegram.mode` / `mcpUrl` / `targetChatId` / `allowedSenderIds`;
   - `llm.routes` (base URL, модели, имена vault‑ключей);
   - `steel.enabled` только если разворачиваете профиль `browser`.
2. **Создайте `.env` из `.env.example`** с путями хоста, закреплёнными образами и опциональными адресами привязки. Разместите его на сервере как `/srv/dsh-dots/.env` для Docker Compose (помощник развёртывания намеренно не загружает `.env`; он записывает подмножество профилей/переключателей в `/etc/dsh-dots/compose.env` для systemd). По умолчанию публикация — `127.0.0.1:3840`; не меняйте без необходимости. Если вы меняете `DSH_DOTS_DOCKER_SUBNET` / `DSH_DOTS_BROWSER_SUBNET`, задайте соответствующие `DSH_DOTS_PROTECTED_SUBNETS` для `deploy/firewall-guard.sh` (например, в `/etc/dsh-dots/compose.env`); пользовательские настройки firewall там перезаписываются следующим запуском помощника, если не передавать их через ваш процесс развёртывания.
3. **Подготовьте секреты.** Один из вариантов:
   - **Рекомендуется:** создайте credentials YAML (по умолчанию `~/.dsh/.credentials.yaml` или `--input`) только с разрешёнными ключами Tier C1/C2, установите на сервере root‑помощник один раз:
     ```bash
     sudo install -m 0700 deploy/dsh-dots-seal-vault.sh /usr/local/sbin/dsh-dots-seal-vault
     ```
     и отправьте запечатанный vault с рабочей машины:
     ```bash
     node scripts/sync-vault-to-cloud.mjs --dry-run --generate-auth --input ~/.dsh/.credentials.yaml
     node scripts/sync-vault-to-cloud.mjs --host <your-ssh-host> --generate-auth --input ~/.dsh/.credentials.yaml
     ```
     `--dry-run` печатает **только имена ключей/классификацию** и создаёт/переиспользует `~/.dsh/dots-bridge-auth.json` без вывода значений. Реальная отправка передаёт JSON по SSH stdin в `systemd-creds encrypt`; добавьте `--age-pubkey <age-public-key>` для шифрования до передачи (и положите приватный ключ в `/etc/dsh-dots/age.key` или используйте команду с age на хосте). Результат — `/etc/dsh-dots/vault.cred`, расшифровываемый systemd в tmpfs‑файл, читаемый только UID контейнера.
   - **Ручной fallback для локального теста:** положите JSON‑vault по хостовому пути, монтируемому как `/run/dsh-dots-secrets/dsh_dots_vault` (`0600`, владелец/читатель UID 10001). Никогда не коммитьте этот файл. В продакшене предпочитайте systemd credentials.
4. **Разверните:**
   ```bash
   ./scripts/deploy-cloud.sh --host <your-ssh-host> [--with-browser] [--with-telegram] [--bind-addr 127.0.0.1] [--allow-remote-bind]
   ```
   Помощник запускает локальные проверки/тесты, валидирует хост и адрес, создаёт `/srv/dsh-dots` и `/var/lib/dsh-dots`, синхронизирует исходники/конфиг (исключая секреты, тесты, локальные БД и пользовательский каталог `telegram-mcp`), пишет `/etc/dsh-dots/compose.env`, устанавливает systemd unit/firewall guard/cron бэкапа, собирает core‑образ и запускает сервис, если есть `/etc/dsh-dots/vault.cred`. Не‑loopback `--bind-addr` отклоняется без `--allow-remote-bind`.
   - `--with-telegram` ожидает Dockerfile в `/srv/dsh-dots/telegram-mcp/Dockerfile` (или `DSH_DOTS_TELEGRAM_BUILD_CONTEXT` в `.env`); предоставьте собственный `telegram-mcp` образ/контекст. Остановите локальную сессию telegram‑mcp перед включением облачного профиля.
   - `--with-browser` скачивает `DSH_DOTS_STEEL_IMAGE` (закрепите tag/digest), включает профиль Steel и запускает sidecar только в `browser_egress`.
   - Опциональный приватный/VPN‑доступ: скопируйте `docker-compose.override.example.yml` в `docker-compose.override.yml` на сервере, задайте `DSH_DOTS_VPN_BIND_ADDR` (приватный адрес интерфейса) и `DSH_DOTS_ALLOWED_BINDS` для аудита. Не публикуйте `0.0.0.0` на публичном интерфейсе без внешнего firewall и TLS.
5. **Проверка:**
   ```bash
   ssh <your-ssh-host> 'curl -fsS http://127.0.0.1:3840/healthz'
   ssh <your-ssh-host> 'sudo DSH_DOTS_ALLOWED_BINDS=127.0.0.1,::1 /srv/dsh-dots/deploy/firewall-guard.sh --audit-ports'
   ```
   Безопасный доступ по умолчанию — SSH‑туннель:
   ```bash
   ssh -N -L 127.0.0.1:13840:127.0.0.1:3840 <your-ssh-host>
   ```

Ручной эквивалент без помощника: скопируйте `src/`, `config/`, `deploy/`, `package.json`, `Dockerfile`, `docker-compose.yml` в `/srv/dsh-dots`, установите unit и скрипты как помощник, создайте `/var/lib/dsh-dots` с владельцем UID/GID 10001 (`0700`), смонтируйте конфиг в `/config/dots.yaml`, подготовьте vault‑секрет, выполните `docker compose up -d --remove-orphans`, установите `deploy/backup-sqlite.sh` в cron. Профили включаются через `COMPOSE_PROFILES=browser` / `telegram`.

### 2. Mac‑мост (опционально)

На Mac (Node 24+):

```bash
# Предпросмотр путей и сгенерированных plist; ничего не записывает:
node scripts/install-mac-bridge.mjs --dry-run

# Установка launchd-агентов для текущего пользователя (без секретов в plist):
node scripts/install-mac-bridge.mjs --install \
  --cloud-url http://127.0.0.1:13840 \
  --ssh-host <your-ssh-host> \
  --node-id <your-mac-node-id> \
  --fs-roots "$HOME/Projects" \
  [--telegram-forward]
```

- `--cloud-url` по умолчанию `http://127.0.0.1:3840`; укажите приватный URL туннеля (например SSH `-L` выше) или приватный VPN‑адрес. `--ssh-host` опционален; если задан, мост может поднять постоянный `ssh -L` туннель (ключ хоста должен быть в `known_hosts`).
- Токены читаются из `~/.dsh/dots-bridge-auth.json` (`0600`); создайте его через `node scripts/sync-vault-to-cloud.mjs --dry-run --generate-auth` до запуска моста. Plist содержат только пути/порты/имена env и проверяются на шаблоны секретов перед записью.
- Метки по умолчанию нейтральные (`com.dshdots.bridge`, `com.dshdots.sync-midnight`); префикс меняется `--label-prefix`.
- Control API (только loopback): `GET /healthz` → `{ ok: true }`; `GET /status` → транспорт/курсор/outbox/возможности; `POST /sync` → немедленная синхронизация; `POST /wake`; `POST /drain`.
- Удаление: `node scripts/install-mac-bridge.mjs --uninstall` (выгружает агенты и удаляет сгенерированные plist; outbox/аутентификация/данные остаются, удалите вручную при необходимости).

### 3. Интеграция с DSH

Это companion‑процесс, а не Cordis‑плагин:

- **Не** запускайте `dsh plugin --profile desktop add .../plugins/dots-cloud`; патча/манифеста плагина для загрузки в DSH нет.
- Агенты/инструменты DSH работают с облачным HTTP API (`/api/status`, `/api/missions`, `/api/approvals`, `/api/memory`, `/api/sync/*`, `/api/bridge/*`, `/api/telegram/*`) с настроенными bearer/HMAC/Ed25519‑данными или через Mac control API. Не передавайте секреты в prompt‑ы; используйте внедрённую HTTP‑обёртку/инструмент или локальный credential helper.
- Mode 2 (`telegram.mode: "mac_bridge"`) использует возможность Mac‑моста `local.telegram` для вызова локального `telegram-mcp` на `127.0.0.1:8765/mcp`; Mode 1 (`cloud_mcp`) вызывает удалённый/облачный Telegram MCP URL напрямую. Mode `auto` предпочитает прямой канал и откатывается на мост.

## Запрос агенту (prompt настройки)

Скопируйте блок, замените все `<...>` своими значениями и передайте агенту в клоне этого репозитория. Никогда не вставляйте API‑ключи в чат: положите их в credentials/vault‑файл и сообщите агенту только имена ключей.

```text
Настрой plugins/dots-cloud как self-hosted DSH Dots companion service (НЕ установка dsh plugin).
Мои значения:
- SSH-алиас облачного Linux-хоста: <ssh-host-alias> (уже в known_hosts, вход по ключу, есть sudo)
- Каталог установки на сервере (по умолчанию /srv/dsh-dots) и data root (/var/lib/dsh-dots): <remote-dir>, <data-root>
- Cloud node id: <cloud-node-id>; timezone: <iana-timezone>
- Адрес/порт публикации на хосте (по умолчанию 127.0.0.1:3840): <bind-addr>, <host-port>
- Опциональный приватный/VPN-адрес привязки API: <private-bind-addr-or-none>
- Режим Telegram (cloud_mcp | mac_bridge | auto): <telegram-mode>
- Telegram MCP URL (если cloud_mcp/auto): <telegram-mcp-url-or-empty>
- Целевой Telegram chat id: <chat-id>; разрешённые отправители (id/username через запятую): <comma-separated-senders-or-empty>
- Нужные LLM-маршруты (base URL, модели, имена vault-ключей): <routes-description>
- Путь к credentials/vault-файлу на моей машине с разрешёнными ключами: <path-to-credentials-file>
- Опциональный age public key для передачи vault: <age-pubkey-or-none>
- Включать Steel browser sidecar? (да/нет); image tag/digest если да: <steel-image>
- Включать облачный Telegram sidecar? (да/нет); путь к моему telegram-mcp Dockerfile/контексту: <telegram-context>
- Опциональный Mac-мост: да/нет; мой Mac node id: <mac-node-id>; основной URL облака с Mac: <cloud-url>
- Опциональный SSH fallback с Mac: <ssh-host-or-none>, <local-port>, <remote-port>
- Разрешённые корни local.fs на Mac (или пусто, чтобы оставить отключённым): <paths>
- Срок хранения бэкапов, дней: <days>
- Публичный интерфейс firewall (или пусто для автоопределения): <iface-or-empty>
Шаги:
1. Прочитай plugins/dots-cloud/README.ru.md, config/dots.yaml, .env.example и deploy/. Не редактируй файлы вне plugins/dots-cloud.
2. Запусти `npm run check` и `npm test` в plugins/dots-cloud; сообщи точные коды выхода и количество тестов.
3. Попроси меня положить секреты в credentials/vault-файл; никогда не печатай значения секретов и не коммить их. Сгенерируй/проверь ~/.dsh/dots-bridge-auth.json через `sync-vault-to-cloud.mjs --dry-run --generate-auth`.
4. Настрой config/dots.yaml (несекретный) и .env из .env.example под мои значения. Оставь публикацию по умолчанию на loopback, если я явно не задал приватный адрес.
5. Запусти deploy-cloud.sh с --host <ssh-host-alias> и только с включёнными мной профилями; затем отправь запечатанный vault через sync-vault-to-cloud.mjs --host <ssh-host-alias> --generate-auth (и --age-pubkey, если я дал ключ).
6. Если ставишь Mac-мост, сначала проверь --dry-run, затем --install с моими значениями; не коммить сгенерированные plist.
7. Проверь health, запусти firewall-guard --audit-ports с моими приватными адресами, проверь скрипт бэкапа и честно сообщи об ограничениях и пропущенных платформенных проверках.
```

## Эксплуатация

### Бэкап и восстановление

- Помощник развёртывания устанавливает `/etc/cron.d/dsh-dots-backup`, запускающий `/srv/dsh-dots/deploy/backup-sqlite.sh` ежедневно в 03:45. Скрипт делает согласованный SQLite‑снимок через `.backup`, проверяет `PRAGMA integrity_check`, сжимает в `<backup-dir>/brain-YYYY-MM-DD.sqlite.zst` (`0600`) и удаляет файлы старше `DSH_DOTS_BACKUP_RETENTION_DAYS` (по умолчанию 14).
- Свои пути: `DSH_DOTS_DB_PATH`, `DSH_DOTS_BACKUP_DIR`, `DSH_DOTS_BACKUP_RETENTION_DAYS`.
- Восстановление (окно обслуживания): `sudo systemctl stop dsh-dots-cloud.service`, распакуйте выбранный `.zst` в путь БД (`/var/lib/dsh-dots/db/brain.sqlite`), выполните `chown 10001:10001` для БД и каталога, удалите устаревшие sidecar `-wal`/`-shm` для этого снимка, запустите сервис и проверьте `/healthz` и `/api/audit/verify` со своими учётными данными.

### Обновление

1. Получите новую версию репозитория, выполните `npm run check && npm test`.
2. Повторно запустите `./scripts/deploy-cloud.sh --host <host>` с теми же флагами профилей (синхронизация и пересборка; пользовательский контекст `telegram-mcp` и override‑файлы сохраняются).
3. Повторно отправляйте запечатанный vault только при изменении секретов (`sync-vault-to-cloud.mjs --host <host>`).

### Ротация bridge‑аутентификации

Остановите Mac‑мост, удалите/ротируйте `~/.dsh/dots-bridge-auth.json` (или перегенерируйте), отправьте новый запечатанный vault в облако, перезапустите облачный сервис и мост. Все клиенты со старым токеном нужно обновить.

### Удаление

- Облако: `sudo systemctl disable --now dsh-dots-cloud.service`, `docker compose down` в `/srv/dsh-dots` (с `--profile browser --profile telegram`, если использовались), удалите `/etc/systemd/system/dsh-dots-cloud.service`, `/etc/dsh-dots`, `/etc/cron.d/dsh-dots-backup`, `/usr/local/sbin/dsh-dots-seal-vault` и каталог `/srv/dsh-dots` после бэкапа `/var/lib/dsh-dots`. Правила firewall в `DOCKER-USER` (и опциональное правило forwarding) при необходимости удалите вручную.
- Mac: `node scripts/install-mac-bridge.mjs --uninstall`; опционально удалите `~/.local/share/dsh-dots-bridge` и `~/.dsh/dots-bridge-auth.json`.

## Проверка

Из каталога пакета:

```bash
npm run check                 # node --check для JS/MJS + bash -n для shell-скриптов (bash пропускается, если недоступен)
npm test                      # набор node:test: unit/integration/E2E/portability/security регрессии
node scripts/install-mac-bridge.mjs --dry-run --json   # динамическая генерация plist + plutil на macOS
node scripts/sync-vault-to-cloud.mjs --dry-run         # только аудит классификации секретов (без значений)
```

Платформенные примечания: `plutil -lint` выполняется только на macOS и честно отмечается как пропущенный на других ОС; проверка bash‑синтаксиса пропускается при отсутствии bash. Тесты используют loopback‑серверы и моки Telegram MCP, Steel и LLM HTTP; Docker, сеть, реальные секреты и macOS не требуются.

## Лицензия

[MIT](../../LICENSE)

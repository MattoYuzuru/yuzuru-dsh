# dsh-dots-cloud

[English](README.md) | Русский

Самостоятельный компаньон-сервис для DeepSeek Harness (DSH) на Node.js 24+ без внешних npm-зависимостей: круглосуточные проактивные «Dots», планировщик миссий, память и синхронизация, согласования, защищённое хранилище секретов в памяти, уведомления через Telegram MCP и опциональный reverse-RPC мост на Mac.

> **Это не Cordis-плагин DSH.** В пакете нет `cordis.patch.yml`, и он **не** устанавливается командой `dsh plugin --profile <name> add ...`. Это отдельный облачный/bridge‑демон, который взаимодействует с DSH вне процесса по аутентифицированным HTTP/WebSocket и loopback control API. DSH 0.3.x может управлять им обычными инструментами/агентами или curl; сам демон не зависит от runtime DSH.

## Возможности

- **Cloud runner** — интервальные триггеры, zero-token prospective matcher, ATC‑губернатор инициативы (бэкoфф после отклонений, часовой лимит внимания, kill switch `/stopall`) и ночной Dreamer, который не продвигает синтезированные гипотезы напрямую в prompt‑память.
- **Движок синхронизации** — монотонный `server_seq`, идемпотентные `batchId`/idempotency keys, детерминированное разрешение конфликтов, гибридные логические часы (HLC), необратимые tombstone‑метки забывания, per-field LWW для ежедневных задач и 3‑стороннее слияние + conflict sidecar для `SOUL.md`.
- **Приватные компартменты** — Mac-only/NDA/no-memory компартменты блокируются на Mac‑клиенте и повторно на облачном сервере; taint (`max`) никогда не снижается при синхронизации и консолидации Dreamer.
- **Хранилище секретов только в RAM** — загрузка из systemd credentials, file descriptor или зашифрованного/открытого vault‑файла; строгий allowlist Tier C1/C2 и жёсткий запрет Tier C3 (keychain, приватные ключи, PAN банковских карт, cookies, OAuth CLI‑подписок); редакция зарегистрированных секретов в логах, ошибках и исходящих LLM‑запросах.
- **Telegram Bot API** — [переписка при выключенном Mac](docs/telegram-remote.ru.md). Доступ только владельцу. Можно выбирать собеседника, модель и глубину рассуждения, отправлять фото, голосовые и кружки. По умолчанию выключен. При включении заменяет встроенный клиент Telegram MCP.
- **[Озвучка ответов на русском](docs/telegram-readback.ru.md)** — нажмите «Слушать» или отправьте `/listen` в течение пяти минут. Голосовое создаётся на сервере без повторного запроса к модели. Требует отдельной сборки с Piper.
- **Telegram MCP клиент** — Streamable-HTTP MCP (JSON/SSE) или Reverse-RPC через Mac‑мост; команды `/stopall`, `/resume`, `/approve`, `/reject`, `/snooze`, `/sync`, `/status`, `/dot`.
- **Опциональный Mac‑мост** — исходящий аутентифицированный WebSocket (без входящих портов на Mac), failover транспорта (настроенный primary URL → SSH local forward), fencing epochs, idempotency ring, офлайн SQLite outbox, loopback-only control API, launchd‑plist генерируются при установке.
- **[Команда /browse в Telegram](docs/telegram-browser.ru.md)** открывает публичную страницу с JavaScript в отдельном контексте Steel и возвращает пересказ со ссылкой. Разрешите конкретные сайты для выбранного собеседника. Пересказ не попадает в историю Dots и переносы.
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

- **`T3_EXTERNAL_UNTRUSTED`** — это маркер уровня доверия/taint для внешнего скрейпнутого контента, а не оставшийся секрет или персональный идентификатор. Скрейпнутый контент всегда записывается как `T3_EXTERNAL_UNTRUSTED`; taint распространяется как `max(taint)` через Dreamer и синхронизацию, а recall в prompt исключает `T2_PROPOSED`, `T3_EXTERNAL_UNTRUSTED`/taint‑4, отозванные и забытые сущности, сохраняя T3‑записи для аудита. Строки уровня доверия нормализуются без учёта регистра; неизвестные/вариантные значения fail‑closed становятся `T3_EXTERNAL_UNTRUSTED` с taint 4. Уровень доверия и taint монотонны при слиянии sync и прямом overwrite в store (нельзя снизить T3/T2_PROPOSED или floor taint; только явное подтверждение `T2_PROPOSED -> T2_CONFIRMED` повышает). Удаление или снижение уровня — регрессия безопасности.
- **Запрещающие шаблоны Tier C3** (keychain, приватные SSH‑ключи, PAN/данные банковских карт, cookies браузера, OAuth CLI‑подписок Codex/Claude/Antigravity/ChatGPT, LMS/session cookies, `CONFIDENTIAL_NDA`, `SECRET_NO_MEMORY`, `mac_only`) — осознанные границы приватности. Они отклоняют ключи/значения до записи в облачный vault или синхронизации.
- **Приватные компартменты канонизируются**: варианты разделителей/регистра `CONFIDENTIAL-NDA`, `SECRET NO MEMORY`, `MAC-ONLY`, `mac.only`, `syncPolicy: "mac-only"` и truthy‑строки `ownerLocalOnly` считаются теми же запрещёнными компартментами и в Mac‑outbox, и в облачном sync‑движке.
- **Модель целостности audit log явная**: SQLite audit chain — SHA‑256 хеш‑цепочка (обнаруживает случайные правки/частичные записи, но не keyed MAC). Тот, кто может переписать файл БД и пересчитать хеши, вне модели угроз; защищайте `/var/lib/dsh-dots` правами `0700`/`0600` и доступом к хосту.

### Транспорт и аутентификация

- Все `/api/*`, `/sync/*`, `/v1/browser/read` и `/api/bridge/ws` требуют один из вариантов:
  - `Authorization: Bearer <token>` (сравнение за постоянное время, `dsh_dots_auth_token`);
  - HMAC‑SHA256 заголовки `X-Dots-Timestamp` и `X-Dots-Signature: hmac-sha256=<hex>` (`dsh_dots_hmac_secret`);
  - Ed25519 заголовки `X-Dots-Timestamp` и `X-Dots-Signature: ed25519=<base64>` (`dsh_dots_bridge_pubkey`).
- Подписанный timestamp должен быть в пределах ±300 с. **Постоянного кэша replay нет** за пределами окна timestamp и идемпотентности запросов; перехваченный подписанный запрос (например `/api/bridge/invoke` без явного `idempotencyKey`) можно повторно отправить в этом окне, повторив побочные эффекты. Используйте TLS (`wss`/`https`) или приватный туннель, обязательные idempotency keys для изменяющих bridge‑вызовов и ротируйте токены при подозрении на перехват.
- Ошибки аутентификации ограничиваются по адресу источника (20 ошибок / 60 с по умолчанию) и используют один общий бюджет для HTTP‑endpoint‑ов и WebSocket upgrade. `/healthz` — единственный неаутентифицированный endpoint и возвращает минимальный liveness JSON.
- Демон не терминирует TLS. Публикуйте его только на loopback, приватном/VPN‑интерфейсе или за TLS‑reverse‑proxy с сетевыми ограничениями.
- WebSocket upgrade использует тот же authenticator; браузеры не могут приложить ambient cookies, аутентификация токеном в query не реализована.

### Секреты

- Секреты никогда не хранятся в `config/dots.yaml` или launchd plist. Облачный vault загружается по порядку: унаследованный file descriptor (`DSH_DOTS_VAULT_FD`), systemd `CREDENTIALS_DIRECTORY`, явный vault‑файл (открытый или AES‑256‑GCM envelope), inline‑карта для тестов, затем опциональный разрешённый env fallback (`DSH_DOTS_ALLOW_ENV_FALLBACK=false` в compose‑шаблоне).
- Bridge‑аутентификация лежит в `~/.dsh/dots-bridge-auth.json` (или `DSH_DOTS_AUTH_FILE`), атомарно пишется с правами `0600`; загрузчик отклоняет файл с доступом для group/other и сообщает об ошибке без вывода значений токена.
- Ошибки парсинга повреждённого vault/credentials JSON не выводят фрагменты файла. Зарегистрированные секреты — включая вложенные токены OAuth‑grant (`payload.refresh_token`/`access_token`) — и типовые токен‑форматы рекурсивно редактируются в сообщениях ошибок, сохранённом тексте ошибок миссий и исходящих LLM‑сообщениях. Редактор основан на шаблонах и работает best‑effort; не помещайте посторонние секреты в память/контент, отправляемый LLM.
- Строки vault находятся в памяти JavaScript и очищаются из карт при завершении; JavaScript не гарантирует физическое затирание неизменяемых строк.

### Чтение публичных страниц по запросу Dots

Включите Steel по инструкции ниже. Адрес WebSocket для CDP браузера должен вести на тот же хост, что и `steel.baseUrl`, на порт API или 9223. Для HTTPS нужен WSS. Есть одно исключение для внутреннего адреса `http://steel-browser:3000`. Если Steel вернул IPv4 своей контейнерной сети из частного диапазона RFC 1918, Dots сверяет его с текущими DNS-адресами `steel-browser`. При несовпадении соединение отклоняется. Правила доступа к публичным страницам при этом сохраняются. На сервере должен быть включён бот с `locality`, равным `CloudAutonomous` или `HybridPreferLocal`. В его настройках задайте `config.capabilities.browser` через защищённый `POST /api/bots`. При обновлении сохраните остальные поля бота. Для **нового** бота достаточно такого тела запроса

```json
{"id":"bot_news","enabled":true,"config":{"capabilities":{"browser":{"mode":"cloud_browser","allowedDomains":["news.example"],"maxConcurrentTabs":1}}}}
```

Отправьте `POST /v1/browser/read` с заголовком `Content-Type: application/json` и только двумя полями `{"botId":"bot_news","url":"https://news.example/latest"}`. В обоих примерах замените домен на разрешённый публичный адрес. Для HMAC передайте в `signHmacRequest` из `src/auth.js` точное тело запроса после сериализации, метод и путь. Ключи демона дают доступ и к административным операциям. Храните их в доверенном клиенте, не передавайте модели и скриптам страницы.

- Допустимые режимы — `cloud_browser` и `hybrid`. Пустой или отсутствующий список доменов закрывает доступ. Перед выдачей текста сервер повторно проверяет права бота, ограничения конфиденциальности и аварийную остановку.
- Каждое чтение запускается в отдельном временном контексте Steel. Разрешён только публичный HTTPS на порту 443 при точном совпадении имени хоста. До открытия страницы сервер проверяет до пяти перенаправлений в пределах одного origin. Chromium получает ограниченные по размеру ответы на GET по проверенным IP. Заголовки клиента и браузера, cookies и данные входа на сайт не пересылаются. Сервер блокирует сторонние ресурсы, повторную навигацию и запросы на запись. Сайты с CDN, авторизацией или долгой загрузкой скриптов могут отображаться частично.
- Максимальная длина URL — 2048 символов. Логин, пароль и фрагмент запрещены. Допускаются до восьми разных параметров из списка `q, query, search, page, lang, limit, offset, sort, order, category, id, filter, view`, значения — до 180 символов. Не передавайте секреты и личные данные в URL. Автоматическая проверка распознаёт только часть таких данных.
- При успехе сервер возвращает `{ok:true, text, origin, trustTier:"T3_EXTERNAL_UNTRUSTED"}`. Если текст превышает 16 КиБ, добавляется `truncated:true`. Считайте содержимое страницы недоверенными данными. При отключённом Steel сервер отвечает HTTP 503. Если CDP не поддерживает изоляцию, запрос завершится ошибкой. Проверить подписанный HTTP и имитацию CDP на loopback можно командой `node --test test/browser-read.test.mjs`.

### SSRF, browser sidecar и недоверенный контент

- `assertSafePublicUrl`/`resolveSafePublicUrl` допускают только `http:`/`https:` без userinfo; блокируют localhost, односоставные имена (включая Docker service names), `.local`, `.internal`, `.localhost`, `.home.arpa`, metadata‑имена и все приватные/зарезервированные диапазоны IPv4/IPv6 (loopback, RFC1918, CGNAT, link‑local, documentation, benchmarking, multicast/reserved, IPv4‑mapped/compatible, NAT64, 6to4, Teredo, ORCHID‑диапазоны, IP‑литералы с завершающей точкой). DNS‑проверка fail‑closed: пустой ответ, ошибка lookup или любой приватный адрес в ответе блокируют URL.
- `SteelBrowserClient.scrape` валидирует каждый redirect‑hop (до 5, циклы отклоняются) и выполняет проверку через **DNS‑pinned запросы**: пользовательский `lookup` зонда может вернуть только уже проверенные публичные IP, поэтому сам зонд нельзя перенаправить rebinding‑ом. Непосредственно перед запросом scrape DNS резолвится и проверяется повторно; размеры ответов ограничены, а `maxSessions <= 2` соблюдается даже при конкурентных `createSession()`.
- **Остаточный риск и сетевое ограничение:** Chromium внутри Steel sidecar всё равно сам выполняет навигацию и DNS‑резолв; динамический ответ, meta‑refresh или JS‑редирект могут отличаться от preflight‑GET. Compose‑шаблон изолирует `steel-browser` только в `browser_egress` (нет маршрута к `telegram-mcp`, brain слушает только свой адрес в `dots_internal`), а `deploy/firewall-guard.sh` добавляет IPv4 DOCKER-USER DROP‑правила для browser‑подсети в сторону loopback, RFC1918, CGNAT, link‑local metadata, documentation/benchmarking и reserved/multicast (включено по умолчанию через `DSH_DOTS_BROWSER_EGRESS_GUARD=true`), разрешает conntrack `ESTABLISHED,RELATED`‑ответы выше DROP‑правил для запросов, инициированных brain, и добавляет host `INPUT` DROP‑правило для browser‑подсети, поэтому bridge gateway, host LAN/VPN и host‑local listeners на `0.0.0.0` недоступны даже при DNS rebinding. Это блокирует forwarded и host‑local SSRF‑адреса даже при rebinding резолвера Chromium. Встроенные правила только IPv4; при включении IPv6 для browser‑сети добавьте эквивалентные `ip6tables`/nftables‑правила. Проверьте правила на своём хосте и закрепите `DSH_DOTS_STEEL_IMAGE` на проверенном digest; стандартный образ Steel публикует только `latest`.
- Скрейпнутый контент — территория prompt injection: разделители и атрибуты URL экранируются, контент обрезается, записывается как `T3_EXTERNAL_UNTRUSTED`, и агенты/автоматика не должны воспринимать его как инструкции.

### Хранилище, файловая система и мост

- SQLite использует WAL, параметризованные запросы, `busy_timeout` и savepoint‑транзакции для многошаговых операций (tombstone + очистка FTS, life entity + зеркало FTS). Tombstone забывания действует по ID сущности во всех изменяемых таблицах и связанному владению: очищает life entities (content, abstract, metadata включая conflict sidecars, source events, хеши), удаляет точно совпадающие производные карантинные proposals (регистрозависимый `startsWith`, без SQL wildcard), удаляет совпадающие SOUL‑документы (включая conflict sidecars) и их `soul_proposal`‑согласования, ежедневные задачи, ботов и все принадлежащие/связанные с ботом триггеры, prospective triggers, миссии, runs, handoff envelopes, согласования и доставки, life edges (по ID или endpoint) и forensic events для забытых/связанных ID; payload‑ы audit events, ссылающиеся на сущность, заменяются на `{"forgotten":true}` с пересчётом SHA‑256 цепочки, так что проверка остаётся валидной. Исторические payload‑ы `sync_log` (включая связанные edge/mission/run/bot‑строки) переписываются в `{"forgotten":true}`, а закэшированные результаты `sync_batches`, ссылающиеся на сущность, структурно удаляются/очищаются (JSON парсится; экранированные ID, `ackedKeys` и ссылки того же batch очищаются; live‑ответ синхронизации всё ещё подтверждает текущий batch). Методы записи store (включая audit event ID и вычисленные edge ID), sync‑engine, HTTP API (410 `ENTITY_FORGOTTEN`) и cloud runner/bridge hub блокируют пересоздание/обновление после tombstone для всех типов сущностей, включая миссии, забытые во время выполнения. Результаты batch никогда не сохраняют сырой `incomingContent` из conflict sidecar; Mac‑мост удаляет закэшированные pulled/outbox‑строки, ссылающиеся на забытые сущности (включая edges, чей payload ссылается на сущность), при удалённом и локально поставленном в очередь tombstone. Копии, уже сохранённые на офлайн‑пирах вне облачной БД, удалить удалённо невозможно. Каталоги БД создаются `0700`, файлы `0600` на POSIX. Поисковые FTS‑термины заключаются в кавычки, чтобы зарезервированный синтаксис не ломал запрос.
- `local.fs` на Mac‑мосте отключён, пока не задан `DSH_DOTS_FS_ROOTS` (или `--fs-roots`). Пути разрешаются через `realpath` и должны оставаться внутри заданных корней, поэтому symlink не может выйти наружу; чтение ограничено 1 MiB, разрешены только файлы/каталоги внутри корней. Стандартные placeholder‑обработчики `local.siyuan`, `local.agent_chrome`, `local.cua`, `local.voice`, `local.cli_agents` рекламируются как `healthy: false` и выбрасывают «not implemented» вместо ложного успеха; для их использования задайте собственные обработчики/возможности.
- Control API на Mac слушает только `127.0.0.1`, проверяет loopback‑значение `Host` и отклоняет cross‑origin `Origin` (защита от DNS rebinding/CSRF из браузерных страниц). Отдельного auth‑токена по дизайну нет; любой локальный процесс может вызвать API.
- Reverse‑RPC hub привязывает результат ожидающего RPC к конкретному соединению bridge, которому была отправлена задача, поэтому другое соединение не может подменить результат.
- Telegram‑команды принимаются только из целевого чата. **Задайте `telegram.allowedSenderIds` (или `DSH_DOTS_TELEGRAM_ALLOWED_SENDERS`), если в целевом чате могут быть другие участники**; пустой allowlist сохраняет удобство для личного чата/«Избранного», но разрешает любому отправителю в группе выполнять `/stopall`, согласования и `/dot`. Allowlist сравнивает только неизменяемые числовые ID отправителя (`sender_id`/`senderId`, `from_id`/`fromId`, `from.id`, `sender.id`, `user_id`/`userId`) или явные поля username (`username`, `sender_username`, `from.username`, `sender.username`); изменяемые отображаемые имена (`sender`, `from.name`, `name`) игнорируются. Предпочитайте числовые ID. `/approve` без ID и без reply по удобству выбирает последнее ожидающее согласование; явный неизвестный ID отклоняется и никогда не одобряет другое согласование. `/sync` просит онлайн‑узлы моста синхронизироваться и запускает flush отложенных миссий. Отложенные (`snoozed`) согласования возвращаются в `pending` по истечении `snoozeUntilMs`.
- Усиление контейнера: non‑root UID/GID `10001`, read‑only rootfs, `cap_drop: ALL`, `no-new-privileges`, tmpfs `/tmp`, лимиты памяти/CPU, credential‑файл на tmpfs (`0400`), подготовленный systemd.
- Бэкапы делают `sqlite3 .backup` в приватный каталог `mktemp -d`, проверяют `PRAGMA integrity_check`, сжимают `zstd`, пишут с правами `0600` и ротируют с настраиваемым сроком хранения.
- Скрипты развёртывания требуют `BatchMode=yes` и строгой проверки ключа хоста; значения SSH‑хоста валидируются, option‑подобные отклоняются; пути нормализуются (повторные/завершающие слэши сворачиваются), а rsync защищает от `--delete` `.env*`, ключи, секреты, локальные БД, тесты, настроенный контекст сборки Telegram (по умолчанию `telegram-mcp`) и любые пользовательские config/data/Telegram‑data каталоги внутри `/srv/dsh-dots`, чтобы повторный деплой их не удалил. Существующие файлы в пользовательском каталоге конфигурации сохраняются (недостающие значения по умолчанию копируются); пользовательские `DSH_DOTS_VAULT_HOST_PATH` / `DSH_DOTS_TELEGRAM_ENV_FILE` должны быть различными прямыми файлами под tmpfs `/run/dsh-dots-secrets/`, чтобы systemd не записывал открытые credentials на диск; data/config‑пути не могут совпадать с самим каталогом установки.
- Триггеры планировщика срабатывают только по реальному расписанию: `spec.intervalMs` / `intervalMs` бота (интервал) или `spec.oneShot:true` / `kind:"once"` (однократный запуск с последующим отключением). Cron‑подобные триггеры без интервала игнорируются (cron‑парсер не поставляется), что предотвращает шторм миссий на каждом тике.

### Известные ограничения

- Тесты покрывают loopback/мок Telegram MCP, мок Steel, реальный WebSocket/HTTP моста и SQLite; они не доказывают поведение конкретной версии стороннего `telegram-mcp` или образа Steel в продакшене. Проверяйте sidecar отдельно.
- Ожидается один облачный процесс на базу SQLite. Несколько реплик, пишущих в одну БД, не поддерживаются.
- Нет встроенного TLS, OAuth‑логина и восстановления секретов: при потере vault‑credential/ключа повторно выполните запечатывание vault.
- Mac‑мост ориентирован на macOS (launchd installer); демон запустится на любой ОС с Node 24+, но systemd/Windows installer для него не поставляется.
- `local.fs` по умолчанию только чтение/список; действия записи намеренно не реализованы.
- Остаточные trust assumptions: `local.fs` проверяет реальные пути и открывает файл с `O_NOFOLLOW`/`fstat`/лимитом размера, но конкурентный локальный писатель, способный подменить родительские каталоги или увеличить файл во время чтения, остаётся вне модели; привязка Telegram‑команд к целевому чату полагается на ответ настроенного Telegram MCP (сервер применяет allowlist, но независимо не проверяет upstream chat ID); SSH fallback доверяет процессу, отвечающему на `/healthz` локального fallback‑порта, прежде чем отправить credentials, поэтому не открывайте этот порт другим недоверенным локальным пользователям.
- Mac‑мост рекламирует placeholder‑возможности (`local.siyuan`, `local.agent_chrome`, `local.cua`, `local.voice`, `local.cli_agents`) как unhealthy, а стандартные обработчики выбрасывают «not implemented»; задайте собственные обработчики/возможности. `screen_unlocked`, батарея и питание сообщаются клиентом и не отслеживаются демоном по умолчанию из macOS, поэтому не полагайтесь на locked‑screen guard без собственного мониторинга.
- Бюджет платных LLM считается за UTC‑сутки и хранится в SQLite `kv_state`; завершения сериализуются на клиента, чтобы параллельные вызовы не проскочили проверку бюджета, неизвестные tier и платные маршруты без цен исключаются, невалидный/нечисловой бюджет fail‑closed становится нулём, любая неоднозначная ошибка платного маршрута (HTTP‑ошибка, timeout/abort, повреждённое тело) останавливает все последующие платные кандидаты в этом завершении, а ответ платного провайдера без валидного usage дополнительно исчерпывает дневной бюджет. Один запрос всё ещё может превысить остаток бюджета, так как стоимость известна только после ответа провайдера; маршрут блокируется при следующем выборе.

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
| `llm.routes[]` | примеры маршрутов | — | Отредактируйте провайдеров/модели/`vaultKey`; ключи остаются в vault. Каждый маршрут `tier: "cash"` должен задавать числовые `costPer1kIn`/`costPer1kOut`, иначе он исключается. |
| `llm.allowCashFallback` / `dailyCashBudgetUsd` | `false` / `1.5` | `DSH_DOTS_ALLOW_CASH_FALLBACK`, `DSH_DOTS_DAILY_CASH_BUDGET_USD` | Платные траты включаются только серверной конфигурацией (`allowCashFallback`); payload миссии не может это переопределить. Расход хранится по UTC‑дням в SQLite и сбрасывается на следующий день. |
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

`DSH_DOTS_BIND_ADDR` (127.0.0.1), `DSH_DOTS_HOST_PORT` (3840), `DSH_DOTS_PROTECTED_PORTS` (host‑порт, 3841, 8765), `DSH_DOTS_TELEGRAM_BIND_ADDR` (127.0.0.1), `DSH_DOTS_TELEGRAM_HOST_PORT` (8765), `DSH_DOTS_DOCKER_SUBNET` (172.30.42.0/24), `DSH_DOTS_BROWSER_SUBNET` (172.30.43.0/24), `DSH_DOTS_BRAIN_IP` (172.30.42.10), `DSH_DOTS_PROTECTED_SUBNETS` (обе подсети), `DSH_DOTS_BROWSER_EGRESS_GUARD` (true), пути data/config/vault, переменные образов, `TZ`, переключатели Telegram/Steel и переменные firewall. Помощник развёртывания принимает их как переменные окружения (или `--bind-addr`) и записывает в `/etc/dsh-dots/compose.env` на сервере; `.env` на сервере при использовании помощника необязателен для Compose. Не коммитьте `.env`. В `.env.example` секретов нет, и он отслеживается в git.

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
2. **Настройте портативные значения `.env`.** Скопируйте `.env.example` в `.env` в каталоге пакета (игнорируется git) или экспортируйте переменные; оставьте `DSH_DOTS_BIND_ADDR=127.0.0.1`. Помощник развёртывания разбирает локальный `.env` без выполнения shell (только ключи `DSH_DOTS_*` и `TZ`; экспортированные переменные окружения имеют приоритет; проверка: `./scripts/deploy-cloud.sh --host <host> --print-config`) и передаёт пути хоста (`DSH_DOTS_DATA_ROOT`, `DSH_DOTS_CONFIG_DIR`, `DSH_DOTS_TELEGRAM_DATA_DIR`, `DSH_DOTS_VAULT_HOST_PATH`, `DSH_DOTS_TELEGRAM_ENV_FILE`), подсети (`DSH_DOTS_DOCKER_SUBNET`, `DSH_DOTS_BROWSER_SUBNET`, `DSH_DOTS_BRAIN_IP`, `DSH_DOTS_PROTECTED_SUBNETS`), browser egress guard, переменные firewall (`DSH_DOTS_PUBLIC_IF`, `DSH_DOTS_ALLOWED_BINDS`, `DSH_DOTS_NFT_*`), закреплённые образы, `TZ`, `DSH_DOTS_HOST_PORT`, `DSH_DOTS_PROTECTED_PORTS`, `DSH_DOTS_NODE_ID`, Telegram bind/port/chat/allowed-senders и `DSH_DOTS_BACKUP_RETENTION_DAYS` в `/etc/dsh-dots/compose.env` и использует их для сборки/firewall/аудита/бэкапа/systemd. `.env` намеренно не загружается rsync; для ручной работы с Compose без помощника разместите `.env` в `/srv/dsh-dots/.env` на сервере. По умолчанию публикация — `127.0.0.1:3840`; не меняйте без необходимости.
3. **Подготовьте секреты.** Создайте credentials YAML (по умолчанию `~/.dsh/.credentials.yaml` или `--input`) только с разрешёнными ключами Tier C1/C2 и сгенерируйте общую bridge‑аутентификацию:
   ```bash
   node scripts/sync-vault-to-cloud.mjs --dry-run --generate-auth --input ~/.dsh/.credentials.yaml
   ```
   `--dry-run` печатает **только имена ключей/классификацию** и создаёт/переиспользует `~/.dsh/dots-bridge-auth.json` (`0600`) без вывода значений. Помощник развёртывания устанавливает `/usr/local/sbin/dsh-dots-seal-vault` на хосте; запечатанный vault отправляется после первого запуска помощника (шаг 5). Если хотите отправить до первого деплоя, сначала установите root‑помощник на хосте (`sudo install -m 0700 /srv/dsh-dots/deploy/dsh-dots-seal-vault.sh /usr/local/sbin/dsh-dots-seal-vault` после синхронизации файлов).
   - **Ручной fallback для локального теста:** положите JSON‑vault по хостовому пути, монтируемому как `/run/dsh-dots-secrets/dsh_dots_vault` (`0600`, владелец/читатель UID 10001). Никогда не коммитьте этот файл. В продакшене предпочитайте systemd credentials.
4. **Разверните стек на хосте:**
   ```bash
   ./scripts/deploy-cloud.sh --host <your-ssh-host> [--with-browser] [--with-telegram] [--bind-addr 127.0.0.1] [--allow-remote-bind]
   ```
   Помощник запускает локальные проверки/тесты, валидирует все аргументы путей/хоста/подсетей/firewall/образов, создаёт настроенные каталоги data/config, синхронизирует исходники/конфиг (исключая секреты, тесты, локальные БД и пользовательский каталог `telegram-mcp`), пишет `/etc/dsh-dots/compose.env`, устанавливает seal‑помощник/systemd unit/firewall guard/cron бэкапа, собирает core‑образ и запускает сервис, если `/etc/dsh-dots/vault.cred` уже существует. Не‑loopback `--bind-addr` отклоняется без `--allow-remote-bind`.
   - `--with-telegram` ожидает Dockerfile в `DSH_DOTS_TELEGRAM_BUILD_CONTEXT/Dockerfile` (по умолчанию `/srv/dsh-dots/telegram-mcp/Dockerfile`); предоставьте собственный `telegram-mcp` образ/контекст. Остановите локальную сессию telegram‑mcp перед включением облачного профиля.
   - `--with-browser` скачивает `DSH_DOTS_STEEL_IMAGE` (закрепите tag/digest), включает профиль Steel и запускает sidecar только в `browser_egress`.
   - Опциональный приватный/VPN‑доступ: скопируйте `docker-compose.override.example.yml` в `docker-compose.override.yml` на сервере, задайте `DSH_DOTS_VPN_BIND_ADDR` (и опционально `DSH_DOTS_VPN_HOST_PORT` / `DSH_DOTS_TELEGRAM_VPN_BIND_ADDR`) в приватный адрес(а) интерфейса и `DSH_DOTS_ALLOWED_BINDS` для аудита. Помощник принимает эти переменные из окружения или локального `.env`, передаёт их в `/etc/dsh-dots/compose.env` и использует этот файл через `docker compose --env-file`; задание VPN‑адреса — явный opt-in для такой приватной привязки. Не публикуйте `0.0.0.0` на публичном интерфейсе без внешнего firewall и TLS.
5. **Отправьте запечатанные секреты и запустите сервис** (пропустите отправку, если vault уже подготовлен):
   ```bash
   node scripts/sync-vault-to-cloud.mjs --host <your-ssh-host> --generate-auth --input ~/.dsh/.credentials.yaml
   # опционально: --age-pubkey <age-public-key> (приватный ключ в /etc/dsh-dots/age.key)
   ssh <your-ssh-host> 'sudo systemctl enable --now dsh-dots-cloud.service'
   ```
   Отправка передаёт JSON по SSH stdin в `systemd-creds encrypt`; результат — `/etc/dsh-dots/vault.cred`, расшифровываемый systemd в tmpfs‑файл, читаемый только UID контейнера. Повторный запуск помощника при наличии vault также включает/перезапускает сервис. Проверьте health и аудит портов:
   ```bash
   ssh <your-ssh-host> 'curl -fsS http://127.0.0.1:3840/healthz'
   ssh <your-ssh-host> 'sudo DSH_DOTS_ALLOWED_BINDS=127.0.0.1,::1 /srv/dsh-dots/deploy/firewall-guard.sh --audit-ports'
   ```
   **Опциональные помощники для credentials/транспорта** (явные, не создаются автоматически):
   - Age‑транспорт: создайте ключ хоста один раз: `sudo age-keygen -o /etc/dsh-dots/age.key` (`chmod 0400`), скопируйте напечатанный публичный ключ и передайте `--age-pubkey <age1...>` в `sync-vault-to-cloud.mjs`. Удалённый seal‑помощник расшифровывает через `/etc/dsh-dots/age.key` перед `systemd-creds encrypt`.
   - Окружение Telegram MCP: systemd unit расшифровывает `/etc/dsh-dots/telegram-mcp.cred` (если файл есть) в настроенный tmpfs env‑путь, иначе создаёт пустой файл. Создайте его из stdin: `sudo systemd-creds encrypt --name=telegram_mcp_env - /etc/dsh-dots/telegram-mcp.cred` (передайте строки `KEY=VALUE`; например учётные данные Telegram MCP API), режим `0600`.
   - Envelope‑key транспорт (`--envelope-key-env <ENV_VAR>` в `sync-vault-to-cloud.mjs`) шифрует payload vault локально через AES‑256‑GCM паролем из указанной переменной окружения. Серверу затем нужен `DSH_DOTS_VAULT_KEY` (или `DSH_DOTS_VAULT_KEY_FILE`) в runtime‑окружении для расшифровки; поставляемые compose/systemd‑шаблоны его не передают, поэтому этот режим предназначен для продвинутых/ручных развёртываний. Предпочитайте systemd-creds (по умолчанию) или age‑транспорт.
   Безопасный доступ по умолчанию — SSH‑туннель:
   ```bash
   ssh -N -L 127.0.0.1:13840:127.0.0.1:3840 <your-ssh-host>
   ```

Ручной эквивалент без помощника: скопируйте `src/`, `config/`, `deploy/`, `package.json`, `Dockerfile`, `docker-compose.yml` в `/srv/dsh-dots`, установите `.env`/переменные окружения для своих путей/firewall, установите unit и скрипты как помощник, создайте настроенный data‑каталог (по умолчанию `/var/lib/dsh-dots`) с владельцем UID/GID 10001 (`0700`), смонтируйте конфиг в `/config/dots.yaml`, подготовьте vault‑секрет, выполните `docker compose up -d --remove-orphans`, запустите `deploy/firewall-guard.sh`, установите `deploy/backup-sqlite.sh` в cron. Профили включаются через `COMPOSE_PROFILES=browser` / `telegram`.

### 2. Mac‑мост (опционально)

На Mac (Node 24+):

```bash
# Предпросмотр путей и сгенерированных plist; ничего не записывает:
node scripts/install-mac-bridge.mjs --dry-run

# Установка launchd-агентов для текущего пользователя (без секретов в plist):
node scripts/install-mac-bridge.mjs --install \
  --cloud-url http://127.0.0.1:13840 \
  --ssh-host <your-ssh-host> \
  --ssh-remote-port 3840 \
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
- Data root (по умолчанию /var/lib/dsh-dots), config dir (/srv/dsh-dots/config), Telegram data dir и vault host path: <data-root>, <config-dir>, <telegram-data-dir>, <vault-host-path> (каталог установки на сервере фиксирован помощником как /srv/dsh-dots)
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
- Разрешённые адреса привязки / защищаемые подсети / browser egress guard (по умолчанию 127.0.0.1,::1,localhost / обе подсети compose / true): <allowed-binds>, <protected-subnets>, <browser-egress-guard>
Шаги:
1. Прочитай plugins/dots-cloud/README.ru.md, config/dots.yaml, .env.example и deploy/. Не редактируй файлы вне plugins/dots-cloud, кроме пользовательских локальных auth/config-файлов и удалённого развёртывания, выполняемого помощником; никогда не редактируй живой профиль DSH.
2. Запусти `npm run check` и `npm test` в plugins/dots-cloud; сообщи точные коды выхода и количество тестов.
3. Попроси меня положить секреты в credentials/vault-файл; никогда не печатай значения секретов и не коммить их. Сгенерируй/проверь ~/.dsh/dots-bridge-auth.json через `sync-vault-to-cloud.mjs --dry-run --generate-auth`.
4. Настрой config/dots.yaml (несекретный) и .env/переменные окружения из .env.example под мои значения. Оставь публикацию по умолчанию на loopback, если я явно не задал приватный адрес.
5. Запусти deploy-cloud.sh с --host <ssh-host-alias> и только с включёнными мной профилями; он установит seal-помощник, systemd unit, правила firewall и соберёт образы (предупредит, если vault ещё не создан).
6. Отправь запечатанный vault через sync-vault-to-cloud.mjs --host <ssh-host-alias> --generate-auth (и --age-pubkey, если я дал ключ), затем запусти сервис: `ssh <ssh-host-alias> 'sudo systemctl enable --now dsh-dots-cloud.service'`.
7. Если ставишь Mac-мост, сгенерируй/проверь --dry-run, затем --install с моими значениями; не коммить сгенерированные plist.
8. Проверь health, запусти firewall-guard --audit-ports с моими приватными адресами, проверь скрипт бэкапа и честно сообщи об ограничениях и пропущенных платформенных проверках.
```

## Эксплуатация

### Бэкап и восстановление

- Помощник развёртывания устанавливает `/etc/cron.d/dsh-dots-backup`, запускающий `/srv/dsh-dots/deploy/backup-sqlite.sh` ежедневно в 03:45; cron подключён через `/etc/dsh-dots/backup.env` (`0600`) к настроенному `DSH_DOTS_DATA_ROOT`, каталогу бэкапов и `DSH_DOTS_BACKUP_RETENTION_DAYS` (по умолчанию 14). Скрипт делает согласованный SQLite‑снимок через `.backup`, проверяет `PRAGMA integrity_check`, сжимает в `<backup-dir>/brain-YYYY-MM-DD.sqlite.zst` (`0600`) и удаляет файлы старше срока хранения.
- Свои пути: `DSH_DOTS_DATA_ROOT` (пути БД/бэкапов по умолчанию выводятся из него) или явные `DSH_DOTS_DB_PATH`, `DSH_DOTS_BACKUP_DIR`, `DSH_DOTS_BACKUP_RETENTION_DAYS`.
- Восстановление (окно обслуживания): `sudo systemctl stop dsh-dots-cloud.service`, распакуйте выбранный `.zst` в путь БД (`/var/lib/dsh-dots/db/brain.sqlite`), выполните `chown 10001:10001` для БД и каталога, удалите устаревшие sidecar `-wal`/`-shm` для этого снимка, запустите сервис и проверьте `/healthz` и `/api/audit/verify` со своими учётными данными.

### Обновление

1. Получите новую версию репозитория, выполните `npm run check && npm test`.
2. Повторно запустите `./scripts/deploy-cloud.sh --host <host>` с теми же флагами профилей (синхронизация и пересборка; пользовательский контекст `telegram-mcp` и override‑файлы сохраняются).
3. Повторно отправляйте запечатанный vault только при изменении секретов (`sync-vault-to-cloud.mjs --host <host>`).

### Ротация bridge‑аутентификации

Остановите Mac‑мост, удалите/ротируйте `~/.dsh/dots-bridge-auth.json` (или перегенерируйте), отправьте новый запечатанный vault в облако, перезапустите облачный сервис и мост. Все клиенты со старым токеном нужно обновить.

### Удаление

- Облако: `sudo systemctl disable --now dsh-dots-cloud.service`, `docker compose down` в `/srv/dsh-dots` (с `--profile browser --profile telegram`, если использовались), удалите `/etc/systemd/system/dsh-dots-cloud.service`, `/etc/dsh-dots`, `/etc/cron.d/dsh-dots-backup`, `/usr/local/sbin/dsh-dots-seal-vault` и каталог `/srv/dsh-dots` после бэкапа вашего data root. Правила firewall в `DOCKER-USER`, host `INPUT` DROP‑правило для browser‑подсети и опциональное правило forwarding при необходимости удалите вручную.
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

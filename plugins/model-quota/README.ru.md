[English](README.md) | Русский

# @local/dsh-model-quota — универсальные лимиты моделей и подписок

Независимый от конкретного провайдера событийный бандл DeepSeek Harness (версия пакета `0.5.3`, требуется DSH `^0.3.0-rc.1`), который показывает актуальные лимиты подписок, окна лимитов запросов, балансы API и учитываемые бюджеты API прямо в **панели ввода рядом с выбором модели** — и при этом предоставляет расширяемый сервис Cordis `localModelQuota` для смежных плагинов, таких как `@local/dsh-agent-factory`.

## Архитектура

1. **Независимый от провайдеров конвейер обнаружения (`core/discovery.js`)**: находит настроенные маршруты через `ctx.llm.listConfigurableProviders()`, `ctx.llm.listProviders()`, топологию учётных данных без секретов (`ctx.credentials.listRecords()`), публичный read-only `ctx.localAgentHub.listProviders()`, `@deepseek-ai/dsh-llm-pi-ai` (строки и в форме словаря, и в форме `@deepseek-ai/dsh-llm-pi-ai/provider`), `@deepseek-ai/dsh-llm-deepseek-api-key` и внешние колбэки `registerDiscoverySource(fn)`.
2. **Самоописываемый динамический реестр (`core/registry.js`, `core/providers/registry.js`)**: каждый адаптер инкапсулирует собственный `match(descriptor)` с оценкой уверенности, `cacheKey(target)`, `shortLabel`, хуки инвалидации учётных данных и сериализатор проекции для дискового кэша. Сторонние плагины могут динамически регистрировать новые адаптеры во время работы через `localModelQuota.registerAdapter(adapter)`.
3. **Событийные обновления и колбэки (`core/stream-observer.js`, `index.js`)**:
   - **Upstream → Host**: наблюдатель waterfall `llm/stream` только для чтения запускает отложенное (с дебаунсом) обновление лимитов после хода, отслеживает расход токенов/USD (включая `reasoningTokens` через необязательный `ctx.modelPricing`) в `UsageLedger` и немедленно показывает оповещения `429 RATE_LIMIT` / `QUOTA_EXCEEDED`. Пробуждения на границе сброса обновляют окна сразу после `nextResetTime`.
   - **Host → соседние плагины**: `localModelQuota.subscribe(cb)`, `registerAdapter(adapter)`, `registerDiscoverySource(fn)`, `reportTelemetry(providerId, data)`, `setBudget(providerId, spec)` и `listAdapters()`.
   - **Host → браузер**: живой поток DSH Remote (`localModelQuotaStream/follow`) с автоматическим переподключением и резервным опросом только при отключении потока.

## Поддерживаемые провайдеры (определяются автоматически)

| Провайдер | Маршруты / пресеты | Источник данных | Что показано |
|---|---|---|---|
| **Google Antigravity** | `antigravity` (`agy`) | `agy usage --json` | Подбор пула с учётом модели, сводка по самому узкому пулу, оставшийся процент за 5 ч и за неделю, обратные отсчёты до сброса |
| **OpenAI Codex** | `codex`, `openai-codex` | ChatGPT `wham/usage` + запасной вариант `codex app-server` | Тариф (`Pro Lite`, `Plus`, `Pro`, `Team`), окна 5 ч / неделя, лимиты ревью кода, кредиты на сброс лимитов |
| **OpenAI API** | `openai`, `OPENAI_API_KEY`, `OPENAI_ADMIN_KEY` | Официальный `/v1/organization/costs` (admin-ключ), проверка `/v1/models` + заголовки rate-limit, расход из живого `llm/stream` и необязательный предоплаченный/периодический бюджет в USD (например, `$200`) | Разбивка расходов, полоса оставшегося баланса и `%` при заданном бюджете, оповещения 429/исчерпания, проба баланса шлюза для прокси |
| **Claude Code / Anthropic OAuth** | `claude-code`, `anthropic` (OAuth-грант) | API использования Anthropic OAuth | Тариф, 5-часовая сессия, 7-дневный общий лимит + бакеты Opus/Sonnet, дополнительное использование |
| **Z.AI GLM Coding Plan** | `zai`, `zai-54`, `zai-coding-cn`, `hub-zai-glm` | Z.AI (`api.z.ai`) / BigModel (`open.bigmodel.cn`) | Тариф, окна 5 ч и неделя, использование кредитов и обратные отсчёты до сброса |
| **Qwen Token Plan** | `qwen-token-plan-*`, `qwencloud` | Разрешённый шлюз OneConsole `home.qwencloud.com` / сессия macOS WebKit | Тариф, месячное / 5-часовое / недельное использование кредитов и обратный отсчёт до сброса |
| **DeepSeek API** | `deepseek`, `deepseek-official`, `hub-deepseek` | `api.deepseek.com/user/balance` | Доступный баланс (`$...`), разбивка на пополненные и предоставленные средства |
| **OpenRouter** | `openrouter`, `hub-openrouter` | `openrouter.ai/api/v1/key` и `/credits` | Окно лимита ключа, кредиты или расход + необязательный локальный бюджет в USD |
| **GitHub Copilot** | `github-copilot` | `api.github.com/copilot_internal/user` | Тариф, оставшийся процент premium-взаимодействий, месячный сброс |
| **Kimi For Coding** | `kimi-coding`, `kimi` | `api.kimi.com/coding/v1/usages` | Оставшиеся кредиты за 5 ч и неделю и обратные отсчёты до сброса |
| **Moonshot AI** | `moonshotai`, `moonshotai-cn` | `api.moonshot.{ai,cn}/v1/users/me/balance` | Доступный баланс, разбивка на пополненные средства и ваучеры |
| **MiniMax Coding Plan** | `minimax`, `minimax-cn` | API остатков MiniMax Coding Plan | Оставшаяся квота 5-часового интервала и обратный отсчёт до сброса |
| **Любой удалённый провайдер с API-ключом** (`metered-api`) | Anthropic API, Gemini API, Groq, xAI, Mistral, пользовательские HTTPS-шлюзы | Живой учёт расхода/токенов `llm/stream` + необязательный бюджет в USD + однократная безопасная проба баланса шлюза + оповещения 429/исчерпания | Учитываемый расход, необязательное кольцо предоплаченного/периодического бюджета, статус rate-limit (отключается через `trackMeteredApis: false`) |

Локальные loopback-серверы (Ollama / LM Studio) и ненастроенные маршруты не отображаются.

## Настройка (интерфейс настроек Harness и `cordis.patch.yml`)

- `refreshMs` (по умолчанию `180000`, `30000..2147483647`): интервал фонового опроса.
- `timeoutMs` (по умолчанию `10000`, `100..120000`): таймаут HTTP-запроса / CLI-запроса на провайдера.
- `minRefreshCooldownMs` (по умолчанию `12000`, `0..300000`): минимальная пауза между автоматическими обновлениями при открытии поповера/вкладки/после хода.
- `startupDelayMs` (по умолчанию `300`, `0..60000`): задержка отложенного фонового обновления при старте.
- `postTurnRefreshDelayMs` (по умолчанию `2000`, `0..60000`): задержка дебаунса после завершения хода LLM перед автоматическим обновлением лимитов.
- `trackMeteredApis` (по умолчанию `true`): автоматически отслеживать подключённых удалённых API-key-провайдеров без нативного API баланса.
- `allowCodexRpc` (по умолчанию `true`): разрешить запасной вариант `codex app-server --stdio`, когда кэшированные OAuth-токены истекли.
- `allowKeychain` (по умолчанию `false`): включаемый по желанию (opt-in) поиск учётных данных Claude Code в Связке ключей macOS.
- `diskCache` (по умолчанию `true`): сохранять санитизированные снимки без секретов и журнал использования в `~/.dsh/cache/model-quota/` (`0o600`).
- `disabledProviders` (по умолчанию `[]`): ID маршрутов или ID адаптеров, исключаемые из опроса и UI.
- `providers`: необязательные переопределения для отдельных маршрутов (`budgetUsd`, `budgetPeriod`, `adminKeyEnv`, `region`, `cookieEnv`, `quotaHost`, `command`, `enabled`, `adapter`, `rates` и т. д.).
- `apiKeyEnv`, `baseURL`: необязательные устаревшие переопределения для Z.AI.

## Тестирование и бенчмарки

```bash
npm run check
npm test
npm run test:e2e
npm run bench
```

Необязательный контрактный тест `E2E #4` запускается, когда в этом же репозитории присутствует соседний плагин `agent-factory`; иначе он пропускается. Во время работы `model-quota` от него не зависит.

### Qwen Cloud на Apple Silicon

В разделе «Лимиты моделей» выберите Qwen Token Plan и нажмите **Войти в Qwen Cloud**. Завершите вход в отдельном окне WebKit. Окно закроется после получения действительных данных о лимитах. Последующие проверки используют это выделенное хранилище данных сайта, пока вход не истечёт. Чтобы собрать локальный помощник из исходников, запустите `npm run build:mac` перед сборкой пакета.

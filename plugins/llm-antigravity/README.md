# Antigravity agents as models

Плагин добавляет в DeepSeek Harness маршрут моделей `antigravity` — агенты Google Antigravity появляются в списке моделей рядом с GLM и другими: **Orchestrator (Carbon / Neon / Argon)**, **Gemini 4 Hydrogen / Neon / Carbon** (уровень рассуждений Low…XHigh выбирает вариант Antigravity) и **Claude Opus / Sonnet 5.5** из Antigravity.

Сессия, выбравшая такую модель, работает с агентом напрямую, без делегирования через `subagent_antigravity`: каждое сообщение уходит по Agent Client Protocol в постоянный процесс `agy acp --sandbox` в рабочей папке сессии. Агент планирует и работает своими инструментами, его мысли и действия показываются в трассе рассуждений, итоговый ответ становится сообщением ассистента. Инструменты Harness в этом режиме не используются.

Нужны установленный и авторизованный Antigravity CLI (`agy`). Плагин ищет его в `AGY_BIN`, затем в `~/.local/bin/agy`, затем в `PATH`.

Настройки строки `llm-antigravity` (все необязательные):

| Ключ | По умолчанию | Значение |
|---|---|---|
| `command` | `~/.local/bin/agy` | Путь к `agy` |
| `args` | `['acp', '--sandbox']` | Аргументы запуска ACP-сервера |
| `permissions` | `auto` | `auto` — спрашивать через диалог согласия Harness при политике сессии `ask`, разрешать при `never`; `ask`, `allow`, `reject` — принудительно |
| `idleTimeoutMs` | `1800000` | Закрывать процесс сессии после простоя |
| `includeClaude` | `true` | Показывать агентов Claude из Antigravity |
| `graceMs` | `5000` | Пауза перед принудительным завершением процесса |

Установка: `dsh plugin --profile desktop add file:/путь/к/llm-antigravity`, затем перезапуск Harness. Проверки: `npm test` (модульные тесты и прогон против сценарного ACP-агента).

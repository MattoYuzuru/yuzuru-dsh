<p align="center">
  <a href="README.md">English</a> · <a href="README.ru.md">Русский</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="YUZURU — плагины для DeepSeek Harness" src="./assets/banner-light.svg" width="100%">
</picture>

<p align="center">
  <strong>Независимые плагины для DeepSeek Harness.</strong><br>
  Берите только то, что нужно. Каждый плагин самостоятелен, документирован на английском и русском и устанавливается из этого репозитория.
</p>

<p align="center">
  <sub>Неофициальный проект сообщества. Не связан с DeepSeek и не одобрен ею.</sub>
</p>

<p align="center">
  <img alt="Плагины" src="https://img.shields.io/badge/plugins-14-4D6BFE?style=flat-square&labelColor=0b1220">
  <img alt="DeepSeek Harness" src="https://img.shields.io/badge/DSH-0.3.x-7C96FF?style=flat-square&labelColor=0b1220">
  <img alt="Node" src="https://img.shields.io/badge/Node-22%2B%20%2F%2024%2B-CBD5E1?style=flat-square&labelColor=0b1220">
  <img alt="Лицензия" src="https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square&labelColor=0b1220">
</p>

<p align="center">
  <img alt="Слои плагинов" src="./assets/architecture.svg" width="100%">
</p>

## Плагины

Все бандлы DSH ниже рассчитаны на `engines.dsh: ^0.3.0-rc.1` и проверены на DeepSeek Harness `0.3.0-rc.5`. В каждой папке плагина лежат `README.md` (английский) и `README.ru.md` (русский).

### Интерфейс и повседневная работа

| Плагин | DSH | Что делает |
| --- | --- | --- |
| [`chat-ui`](plugins/chat-ui) `0.3.3` | `0.3.x` | Визуальные блоки в чате: редакционные заметки, песочница Mermaid, графики, интерактивные калькуляторы и формы A2UI. |
| [`daily-tasks`](plugins/daily-tasks) `0.3.0` | `0.3.x` | Постоянный дневной чек-лист и планировщик с историей по месяцам, экспортом в Obsidian и ссылками для календарей `.ics` / Google / Outlook. |
| [`session-notify`](plugins/session-notify) `0.4.1` | `0.3.x` | Уведомления о завершении и запросе внимания с переходом по клику и встроенными звуками (помощники macOS + HTTP `<audio>` фолбэк для удалённого веба и других ОС). |
| [`accent-theme`](plugins/accent-theme) `0.1.0` | `0.3.x` | Минимальная правка веб-интерфейса: точки завершения сессий в сайдбаре окрашиваются в акцентный синий. |

### Стоимость и лимиты

| Плагин | DSH | Что делает |
| --- | --- | --- |
| [`session-cost`](plugins/session-cost) `1.2.3` | `0.3.x` | Считает токены, экономию на кэше промптов и примерную стоимость в USD по сессии и дереву сабагентов. |
| [`model-quota`](plugins/model-quota) `0.5.3` | `0.3.x` | Живые окна лимитов, балансы и индикатор бюджета прямо в строке ввода. В комплекте исходник необязательного помощника для macOS. |

### Агенты и рабочие процессы

| Плагин | DSH | Что делает |
| --- | --- | --- |
| [`agent-hub`](plugins/agent-hub) `0.3.7` | `0.3.x` | Подключает ACP-агентов (Antigravity, Gemini CLI, OpenCode), Claude Code, Codex, OpenAI-совместимые API и CLI-инструменты как оркестраторов или сабагентов. |
| [`agent-factory`](plugins/agent-factory) `0.8.0` | `0.3.x` | Графы мультиагентных процессов: Ralph Loop v2, слепые критики, детерминированные проверки, изолированные Git-worktree, живая Studio и явный allowlist MCP-серверов. |
| [`verified-ralph`](plugins/verified-ralph) `0.5.2` | `0.3.x` | Раунды «свежий исполнитель → независимый ревьюер только на чтение» в Git-worktree с допуском по критериям приёмки. |

### Исследования и проактивная автоматизация

| Плагин | DSH | Что делает |
| --- | --- | --- |
| [`web-smart`](plugins/web-smart) `0.3.2` | `0.3.x` | Защищённые веб-поиск, загрузка и извлечение по фокусу: SSRF-защита с DNS-пиннингом, кэш, адаптеры документов и отдельный MCP-мост. |
| [`mcp-router`](plugins/mcp-router) `0.1.0` | `0.3.x` | Прогрессивный мета-MCP-шлюз: сжимает большие наборы схем в три статических инструмента с ленивым пулом и ограничением области доступа. |
| [`proactive-bots`](plugins/proactive-bots) `0.2.0` | `0.3.x` | Dots: проактивные боты с памятью DendrEM, губернатором инициативы, бюджетной маршрутизацией, шифрованным хранилищем и переносимыми настройками браузера, LMS, облака и MCP. |

### Облако и аудио

| Плагин | DSH | Что делает |
| --- | --- | --- |
| [`dots-cloud`](plugins/dots-cloud) `1.0.0` | `сервис` | Самостоятельный облачный демон для Node.js 24+: раннер Dots 24/7, двувременная синхронизация, запечатанное хранилище, Telegram MCP и необязательный reverse-RPC-мост на Mac. Это не Cordis-бандл DSH. |
| [`voice-whisper`](plugins/voice-whisper) `0.7.1` | `0.3.x` | Локальная диктовка с самообучающимся словарём и необязательной очисткой текста через LLM. |

## Установка

Склонируйте репозиторий один раз и добавьте в нужный профиль только те DSH-плагины, которые вам нужны:

```bash
git clone https://github.com/MattoYuzuru/yuzuru-dsh.git
cd yuzuru-dsh

dsh plugin --profile desktop add "file:$PWD/plugins/agent-hub"
dsh plugin --profile desktop add "file:$PWD/plugins/proactive-bots"
```

Замените `desktop` на имя своего профиля (`web`, `headless` или другой), затем перезапустите DeepSeek Harness. `dots-cloud` — самостоятельный сервис, а не бандл DSH: следуйте [его README](plugins/dots-cloud/README.ru.md), а не команде `dsh plugin add`.

Проверка плагина перед установкой:

```bash
cd plugins/agent-factory
npm run check && npm test
```

Каждый не-DOTS плагин проходит автономную проверку `npm run check && npm test` из коробки без `npm ci` (`npm ci` в `chat-ui` нужен только при пересборке вендорных бандлов через `npm run build`). Диапазон совместимости каждого DSH-плагина указан в `package.json` в поле `engines.dsh`, а проверки уровня репозитория находятся в `tools/dsh-upgrade-audit.mjs` и `tools/check-shared-primitives.mjs`.

## Установка и настройка через агента

Передайте любому агенту для программирования файл [`AGENTS.md`](AGENTS.md) и попросите обычными словами:

> Склонируй `MattoYuzuru/yuzuru-dsh`, сверь его с моей версией DeepSeek Harness и профилем, затем проверь и установи `agent-hub` и `proactive-bots`. Для `proactive-bots` прочитай блок настройки, спроси у меня мои значения, заполни их и проверь результат.

Личные данные — облачные адреса, VPN-адреса, пути к браузеру, LMS-помощники, области MCP, имена экземпляров, часовые пояса — не зашиты в исходники. Указывайте их в интерфейсе настроек плагина, конфигурации или переменных окружения, как описано в README. Никогда не кладите пароли и API-токены в обычный конфиг: используйте учётные данные DSH или Secret Vault плагина.

## Переход со старых версий

- **Плагины Antigravity удалены.** `antigravity-acp` и `llm-antigravity` были рассчитаны на DSH 0.2.2 и удалены из репозитория. [`agent-hub`](plugins/agent-hub/README.ru.md) заменяет оба: Google Antigravity по ACP работает и как оркестратор/модель, и как `subagent_antigravity`. Если старый бандл ещё установлен, удалите его командой `dsh plugin --profile <profile> remove <package-name>`.
- **`schedule-models` выведен из использования.** Он патчил внутренние модули DSH 0.3.0-rc.1 по точному хешу и здесь не публикуется. Не устанавливайте его; удалите, если он остался в старом профиле.

## Безопасность и качество

- В репозитории нет учётных данных, токенов, личных адресов и абсолютных путей владельца.
- Каждый плагин устанавливается самостоятельно; необязательные интеграции с соседними плагинами корректно отключаются при их отсутствии.
- Релизы проходят проверку синтаксиса, автотесты, сканирование секретов и персональных данных, а новые плагины — независимое ревью с чистым контекстом.
- `dots-cloud` — самостоятельный демон: перед открытием сетевых интерфейсов прочитайте его заметки по развёртыванию и безопасности.

## Документация и бренд

У каждого плагина есть документация на двух языках: `README.md` на английском и `README.ru.md` на русском.

Силуэт кита DeepSeek и словесный знак являются товарными знаками их владельца и используются только для обозначения совместимости. Репозиторий независим и не связан с DeepSeek и не одобрен ею. Атрибуция и примечания о товарных знаках — в [`assets/BRAND.md`](assets/BRAND.md).

## Связанные проекты

- [yuzuru-skills](https://github.com/MattoYuzuru/yuzuru-skills) — переносимые Agent Skills и компактные hook-плагины для Codex, Claude Code, DeepSeek Harness и Antigravity.

## Лицензия

[MIT](LICENSE) для оригинального кода и графики репозитория; товарные знаки не входят в лицензию.

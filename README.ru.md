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
  <img alt="Плагины" src="https://img.shields.io/badge/plugins-19-4D6BFE?style=flat-square&labelColor=0b1220">
  <img alt="DeepSeek Harness" src="https://img.shields.io/badge/DSH-0.3.x%20%2F%200.4.x-7C96FF?style=flat-square&labelColor=0b1220">
  <img alt="Node" src="https://img.shields.io/badge/Node-22%2B%20%2F%2024%2B-CBD5E1?style=flat-square&labelColor=0b1220">
  <img alt="Лицензия" src="https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square&labelColor=0b1220">
</p>

<p align="center">
  <img alt="Слои плагинов" src="./assets/architecture.svg" width="100%">
</p>

## Плагины

Проверяйте совместимость по полю `engines.dsh` в каждом пакете. У плагинов есть документация на английском и русском языках.

### Интерфейс и повседневная работа

| Плагин | DSH | Что делает |
| --- | --- | --- |
| <img src="plugins/chat-ui/icon.svg" width="22" alt=""> [Intelligent UI](plugins/chat-ui) `0.3.3` | `0.3.x` | Визуальные блоки в чате: редакционные заметки, песочница Mermaid, графики, интерактивные калькуляторы и формы A2UI. |
| <img src="plugins/daily-tasks/icon.svg" width="22" alt=""> [Daily Plan](plugins/daily-tasks) `0.3.0` | `0.3.x` | Постоянный дневной чек-лист и планировщик с историей по месяцам, экспортом в Obsidian и ссылками для календарей `.ics` / Google / Outlook. |
| <img src="plugins/session-notify/icon.svg" width="22" alt=""> [Chat Notifications](plugins/session-notify) `0.4.1` | `0.3.x` | Уведомления о завершении и запросе внимания с переходом по клику и встроенными звуками (помощники macOS + HTTP `<audio>` фолбэк для удалённого веба и других ОС). |
| [Accent Completion Dot](plugins/accent-theme) `0.1.0` | `0.3.x` | Минимальная правка веб-интерфейса: точки завершения сессий в сайдбаре окрашиваются в акцентный синий. |

### Стоимость и лимиты

| Плагин | DSH | Что делает |
| --- | --- | --- |
| <img src="plugins/session-cost/icon.svg" width="22" alt=""> [Session Cost](plugins/session-cost) `1.2.3` | `0.3.x` | Считает токены, экономию на кэше промптов и примерную стоимость в USD по сессии и дереву сабагентов. |
| <img src="plugins/model-quota/icon.svg" width="22" alt=""> [Model Quota](plugins/model-quota) `0.5.3` | `0.3.x` | Живые окна лимитов, балансы и индикатор бюджета прямо в строке ввода. В комплекте исходник необязательного помощника для macOS. |

### Агенты и рабочие процессы

| Плагин | DSH | Что делает |
| --- | --- | --- |
| <img src="plugins/agent-hub/icon.svg" width="22" alt=""> [Agent Hub](plugins/agent-hub) `0.3.7` | `0.3.x` | Подключает ACP-агентов (Antigravity, Gemini CLI, OpenCode), Claude Code, Codex, OpenAI-совместимые API и CLI-инструменты как оркестраторов или сабагентов. |
| <img src="plugins/agent-factory/icon.svg" width="22" alt=""> [Agent Factory](plugins/agent-factory) `0.8.0` | `0.3.x` | Графы мультиагентных процессов: Ralph Loop v2, слепые критики, детерминированные проверки, изолированные Git-worktree, живая Studio и явный allowlist MCP-серверов. |
| <img src="plugins/mode-subagents/icon.svg" width="22" alt=""> [Subagents](plugins/mode-subagents) `0.1.0` | `0.3.x / 0.4.x` | Делегируйте задачи агентам с отдельным контекстом и при необходимости с отдельной рабочей копией Git. |
| <img src="plugins/boost/icon.svg" width="22" alt=""> [Boost](plugins/boost) `0.1.0` | `0.3.x / 0.4.x` | Запускайте задачи с исполнителем, критиком и независимой итоговой проверкой. |
| <img src="plugins/dynamic-workflows/icon.svg" width="22" alt=""> [Dynamic Workflows](plugins/dynamic-workflows) `0.1.0` | `0.3.x / 0.4.x` | Управляйте параллельными и последовательными задачами агентов через одобренные скрипты Python. |
| <img src="plugins/swarm/icon.svg" width="22" alt=""> [Swarm](plugins/swarm) `0.4.0` | `0.3.x / 0.4.x` | Координируйте агентов через общие каналы и адресные упоминания. |
| <img src="plugins/teamwork/icon.svg" width="22" alt=""> [Teamwork](plugins/teamwork) `0.4.0` | `0.3.x / 0.4.x` | Планируйте этапы, передавайте задачи между агентами и проверяйте результаты. |
| <img src="plugins/verified-ralph/icon.svg" width="22" alt=""> [Verified Ralph](plugins/verified-ralph) `0.5.2` | `0.3.x` | Раунды «свежий исполнитель → независимый ревьюер только на чтение» в Git-worktree с допуском по критериям приёмки. |

### Исследования и проактивная автоматизация

| Плагин | DSH | Что делает |
| --- | --- | --- |
| <img src="plugins/web-smart/icon.svg" width="22" alt=""> [Smart Web Research](plugins/web-smart) `0.3.2` | `0.3.x` | Защищённые веб-поиск, загрузка и извлечение по фокусу: SSRF-защита с DNS-пиннингом, кэш, адаптеры документов и отдельный MCP-мост. |
| <img src="plugins/mcp-router/icon.svg" width="22" alt=""> [MCP Router](plugins/mcp-router) `0.1.0` | `0.3.x` | Прогрессивный мета-MCP-шлюз: сжимает большие наборы схем в три статических инструмента с ленивым пулом и ограничением области доступа. |
| <img src="plugins/proactive-bots/icon.svg" width="22" alt=""> [Dots](plugins/proactive-bots) `0.4.1` | `0.3.x`, `0.4.x` | В Dots есть голосовые звонки, DeepDive, интерактивные формы, долгосрочные поручения и управление памятью. Отдельный облачный сервис работает с Telegram. |
| <img src="plugins/deep-dive/icon.svg" width="22" alt=""> [DeepDive](plugins/deep-dive) `0.1.0` | `0.3.x`, `0.4.x` | Полноэкранный ИИ-ассистент рабочего стола (класс Skydive / OpenSky): оверлей-рисование, перетаскиваемая капсула, голосовой дуплекс, полное управление вводом и связь с памятью DendrEM. |

### Облако и аудио

| Плагин | DSH | Что делает |
| --- | --- | --- |
| [`dots-cloud`](plugins/dots-cloud) `1.0.0` | `сервис` | Самостоятельный облачный демон для Node.js 24+: раннер Dots 24/7, двувременная синхронизация, запечатанное хранилище, Telegram MCP и необязательный reverse-RPC-мост на Mac. Это не Cordis-бандл DSH. |
| <img src="plugins/voice-whisper/icon.svg" width="22" alt=""> [Local Voice Dictation](plugins/voice-whisper) `0.7.1` | `0.3.x` | Локальная диктовка с самообучающимся словарём и необязательной очисткой текста через LLM. |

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

Перед полным прогоном установите зависимости командой `npm ci --prefix plugins/chat-ui`. Запустите `node tools/verify-all.mjs --target 0.3.0-rc.5` для базовой версии DSH. Команда `python3 tools/check-presentation.py` отдельно проверяет локализации, экспорт ресурсов и SVG.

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

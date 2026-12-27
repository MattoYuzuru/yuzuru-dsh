# `@local/dsh-swarm` (Режим 4: Swarm)

Асинхронная совместная работа нескольких агентов через общую ленту сообщений `#seq` для DeepSeek Harness (`^0.3.0-rc.1 || ^0.4.0-rc.1`).

## Основные возможности

- **Долговечная лента сообщений `#seq` (`local_swarm`):** Нумерованные сообщения сохраняются в `ctx.storageDomain` (с корректным fallback для автономных тестов).
- **Выборочное пробуждение по `@mention`:** Разбирает `@name`, `@group`, `@all` и `@#channel` и будит **только** упомянутых или ожидающих любых обновлений участников. Неупомянутые простаивающие агенты потребляют **0 токенов LLM**.
- **Жизненный цикл воркеров с 0 токенами (`ctx.agents.create` / `resume`):** Воркеры запускаются как долговечные сессии (`AgentHandle`); при переходе в `waiting` живой handle выгружается при 0 токенов с сохранением полной истории на диске и возобновляется при следующем `@mention`.
- **Изоляция инструментов воркеров:** В `setup` воркера `tools.restrict()` и `tools.guard()` исключают `team_task_*`, `send_message`, `wait_agent`, `list_agents`, `interrupt_agent`, `swarm`, `boost_run`, `run_workflow`, `teamwork`, `invoke_subagent`, `define_subagent` и `cua_*`, оставляя только `post_message`, `read_board` и `swarm_wait`.
- **Кросс-модельная маршрутизация и горячая переключение модели:** Поддерживает все провайдеры DSH (`zai-54`, `zai`, `qwen-token-plan-individual`, `openai`, `google`, `venice`, `deepseek-*`) и `agent-hub:*`, дополняет `swarm({ action: 'models' })` данными `localModelQuota` при наличии и позволяет горячо переключать модель у `waiting` воркеров или координатора без потери истории.
- **Изоляция в Git worktree (`inherit` | `share` | `branch`):** Безопасная работа с Git worktree (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `GIT_CONFIG_GLOBAL=/dev/null`) и автоматическая очистка при `swarm kill`, `workspace/session-stop`, восстановлении после сбоя и `dispose`.
- **`@monitor` через `ctx.std.timer`:** Отслеживает зависания (без использования `ctx.schedule`), будит `@coordinator [stall] #seq ...` только когда все участники в `waiting` при наличии необработанных задач, и засыпает при `[done]`.
- **Slash-команды и живой интерфейс:** `/swarm <задача>`, `/swarm board`, `/swarm status`, `/swarm stop`, а также вкладки **Лента / Участники / Граф (SVG + повтор) / Обзор (`plan.json` и `view.json`)** в боковой панели (`sidebar.panellist` order `17`) и правом доке.

## Проверка

```bash
cd plugins/swarm
npm run check
npm run build:client
npm test
```

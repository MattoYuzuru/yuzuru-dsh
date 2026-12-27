# `@local/dsh-workflows` — Динамические воркфлоу (Режим 3)

Повторяемые Python 3-скрипты оркестрации для DeepSeek Harness (`^0.3.0-rc.1 || ^0.4.0-rc.1`), управляющие субагентами со строгим JSON-выводом, параллельными и последовательными этапами, бюджетами токенов/агентов/времени, инспекцией траектории сессии и вызовами инструментов через аутентифицированный локальный IPC-мост.

## Возможности

- **Инструмент `run_workflow`** (только для корневых сессий, скрыт в пресетах `chat`/`minimal` и дочерних воркерах, совместим с native и PTC `run_code`, без ограничения `timeoutMs`).
- **Python 3 DSL с top-level `await` (`python3 >= 3.8`)**:
  - `phase(name)`, `log(*values)`
  - `agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None)` — одиночный вызов (`await agent(...)`) и многоходовой диалог (`a = agent(...); await a(...)`, `a.conversation_id`, `del a`) со строгой проверкой JSON Schema на всех провайдерах DSH и маршрутах `agent-hub`.
  - `parallel(items, fn)` (при сбое отменяет соседние задачи и дочерние сессии DSH) и `pipeline(items, fn)`.
  - `tokens_used(agent_or_scope=None)`, `with_budget(awaitable_or_fn, max_tokens=None, max_agents=None, max_seconds=None, *, timeout=None)` и `BudgetExceeded`.
  - `trajectory(last=None, types=None, tools=None, min_index=None, max_index=None)` для чтения событий сессии до начала шага.
  - `call_tool(name, **args)` и `ToolError` с проверкой `tools.guard` и пресета прав DSH.
  - Глобальные переменные: `args`, `CONVERSATION_ID`, `STEP_INDEX`, `WORKSPACES`.
  - Точные номера строк исходного скрипта в traceback благодаря AST-компенсации смещений.
- **Шлюз подтверждения**:
  - Сохранённые скрипты в `.agents/workflows/` и `~/.dsh/workflows/` (с опциональной схемой аргументов `workflow.json`) запускаются напрямую.
  - Inline/несохранённые скрипты запрашивают подтверждение через `ctx.userQuestions`, если не действует пресет `danger-full-access`, разрешённый SHA-256 хеш в `.dsh/workflows/approved.json`, разрешение на сессию или внутренний флаг хоста `programmaticApproved: true`.
  - В headless-режиме (`NO_PROVIDER`) неподтверждённые inline-скрипты отклоняются (fail-closed).
- **Slash-команды**: `/run-workflow list`, `/run-workflow status`, `/run-workflow stop`, `/run-workflow <путь/к/script.py>`, `/run-workflow <задача>`.
- **Сервис Cordis**: `provide = ['dshWorkflows']` (`runWorkflow(opts, signal)`).
- **Интерфейс**: вкладка правой панели, полноэкранный раздел (`Воркфлоу`, order `16`), поповер в шапке (`57`), уведомления (`97`), раздел настроек (`48`) и поток Typert `localDshWorkflows/follow` с хранением в `local_workflows`.

## Проверка и установка

```bash
cd plugins/dynamic-workflows
npm run check
npm run build:client
npm test
```

Установка в профиль DSH:

```bash
dsh plugin --profile desktop add "file:/path/to/yuzuru-dsh/plugins/dynamic-workflows"
```

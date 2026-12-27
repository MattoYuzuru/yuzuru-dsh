# `@local/dsh-mode-subagents` — Режим 1: Подагенты (Subagents)

Оркестрация подагентов в чистом контексте для DeepSeek Harness `^0.3.0-rc.1 || ^0.4.0-rc.1`.

## Возможности

- **`invoke_subagent({ Prompt, Role?, TypeName?, Model?, Workspace? })`**
  - Встроенные `TypeName`: `self` (наследует инструменты родителя), `research` (только чтение и поиск), `browser` (CUA и веб-поиск).
  - Автообнаружение пользовательских агентов из `.agents/agents/<name>.md`, `.agents/agents/<name>/agent.md` и `~/.dsh/agents/<name>.md`.
  - Режимы `Workspace`: `inherit` (по умолчанию), `branch` (изолированный Git worktree на временной ветке), `share` (лёгкий detached worktree) с автоматическим diff-отчётом и очисткой.
  - Выбор `Model`: `inherit`, `flash_lite`, `flash`, `pro`, `<provider>/<model>` или `agent-hub:<id>` для всех провайдеров DSH.
- **`define_subagent({ Name, Description, SystemPrompt, Tools?, Model?, Workspace? })`**
  - Регистрирует временный тип подагента на текущую сессию.
- Slash-команда **`/agents`** (0 токенов LLM): список активных/завершённых подагентов и доступных типов.
- **Совместимость с 0.4.0-rc.1**: строгие `output.schema`, без `timeoutMs`, скрытие от `chat`/`minimal` и дочерних воркеров, поддержка PTC (`run_code` + `tools.names`), секция промпта (`order: 2580`), безопасный headless-режим без `agentPresets`.

## Проверка

```bash
cd plugins/mode-subagents
npm run check
npm test
```

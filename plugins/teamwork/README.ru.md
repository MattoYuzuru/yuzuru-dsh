# `@local/dsh-teamwork` — Режим Teamwork для DeepSeek Harness

Teamwork (`Mode 5`) — двухфазный плагин оркестрации для крупных многоэтапных проектов (часы–дни) с явным интервью Фазы 1, отдельной папкой проекта, передачей этапов в свежий контекст, раздельным владением файлами и 4 независимыми проверками качества.

## Архитектура

### Фаза 1 — Интервью («Что сделать, а не как»)
- Структурированное интервью через `ctx.userQuestions` (или структурированный неинтерактивный режим), фиксирующее 7 пунктов:
  1. Область и цель (Scope & purpose)
  2. Требования
  3. Объективная проверка каждого требования
  4. Критерии приёмки
  5. **Режим целостности (`Integrity Mode`)**: `development` (по умолчанию — строгий, отклоняет пропущенные/заглушенные тесты), `demo` или `benchmark`
  6. **Путь выполнения (`Execution Path`)**: `general` | `iterative` | `document-review` | `math-proof` | `math-proof-large`
  7. **Выделенная папка проекта**: `~/teamwork_projects/<project_name>` (через `os.homedir()`) или выбранный путь
- Создаёт `ORIGINAL_REQUEST.md`, `SPEC.md`, `PROJECT_PLAN.md` и `STATE.json` в `<projectDir>/.teamwork/` и требует явного подтверждения перед запуском Фазы 2.

### Фаза 2 — Автономная оркестрация этапов и 4 независимые проверки
- **Sentinel**: фиксирует исходный запрос, публикует обновления и запускает **Success Auditor** перед финальной сдачей.
- **Project Orchestrator**: разбивает план на этапы с непересекающимися `ownedPaths` и отдельными scratch-папками агентов, передавая состояние на диск (`HANDOFF_M<n>.md`) **новому чистому оркестратору** между этапами для защиты от деградации контекста.
- **Explorers** (только чтение) и **Workers** (изолированное владение файлами через `tools.restrict()` + `tools.guard()`, опциональные git worktree).
- **4 независимые проверки качества** (свежие сессии без логов реализации воркеров, с кросс-модельной маршрутизацией):
  1. **Critic** — корректность, надёжность, соответствие интерфейсам
  2. **Challenger** — состязательные крайние случаи и стресс-тесты
  3. **Auditor** — контроль выбранного `Integrity Mode` и реальных выводов команд
  4. **Success Auditor** — сквозная приёмка перед формированием `FINAL_REPORT.md`

## Сборка и проверка

```bash
cd plugins/teamwork
npm run build:client
npm run check
npm test
```

Установка в профиль DSH:
```bash
dsh plugin --profile desktop add "file:/path/to/yuzuru-dsh/plugins/teamwork"
```

## Команды и инструмент
- `/teamwork <цель>` — запустить Фазу 1
- `/teamwork status [id]` — статус проектов и гейтов
- `/teamwork approve [id]` — одобрить спецификацию Фазы 1 и запустить Фазу 2
- `/teamwork resume [id]` — возобновить выполнение
- `/teamwork stop [id]` — остановить и очистить дочерние ресурсы и worktree
- Инструмент: `teamwork` (`interview` | `launch` | `approve` | `status` | `control`)
- Сервис Cordis: `dshTeamwork` (`startTeamwork`, `getProject`, `listProjects`, `approveProject`, `controlProject`)

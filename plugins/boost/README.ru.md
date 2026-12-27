# `@local/dsh-boost` — Режим 2: Boost (включая функциональность `verified-ralph`)

3-фазный цикл DeepCoder / DeepInvestigator + Break-It Challenger + независимая верификация для DeepSeek Harness `^0.3.0-rc.1 || ^0.4.0-rc.1`.

## Фазы выполнения

1. **Фаза 1 — Постановка цели и стратегии:** выбирает режим `deep-coder` или read-only `deep-investigator`, снимает изолированный дельта-снапшот Git (или файловый манифест для не-Git папок) и определяет проверки проекта.
2. **Фаза 2 — Начальная реализация + состязательный Break-It Challenger:** свежий воркер -> реальные проверки с `CollectedOutput` -> Break-It Challenger (предпочитает другое семейство моделей, запускает провокационные проверки) -> воркер доработки при вердикте `broken`.
3. **Фаза 3 — Финальная независимая верификация:** проверяет выполнение критериев и чистоту рабочей области (с опциональным `rollbackOnFailure`).

## Команды и инструменты

- `/boost <задача>` — запуск сразу без интервью
- `/boost status` — статус активных и недавних запусков
- `/boost stop` — остановка активного запуска
- `/boost help` — справка
- `boost_run({ objective, criteria?, mode?, maxRounds?, checks?, rollbackOnFailure? })` — инструмент корневой сессии (`standard` и `ptc`)

## Проверка

```bash
cd plugins/boost
npm run check
npm test
```

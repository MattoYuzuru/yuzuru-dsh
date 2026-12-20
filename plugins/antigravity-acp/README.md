# Antigravity ACP

Плагин добавляет `subagent_antigravity` в DeepSeek Harness 0.2.2-rc.5. В чате можно написать: «Вызови `subagent_antigravity` для независимого ревью плана». Antigravity выполняет отдельную задачу в рабочей папке сессии и возвращает итог. Вызов виден во вкладке **Trajectory**.

Нужен официальный Antigravity CLI с выполненным входом в Google. Плагин ищет `agy` в стандартном каталоге `~/.local/bin` на macOS и Linux или в `PATH` на Windows. Для установки в другом месте передайте путь через `AGY_BIN` в окружении Harness. Адаптер запускает `agy acp --sandbox` и отклоняет запросы, требующие дополнительного разрешения.

Для выбора Gemini основной моделью в Harness добавьте **Gemini API** в **Settings → Models** и сохраните ключ Google AI Studio. Запросы этого провайдера учитываются в Gemini API. Плагин использует вход Antigravity при делегировании задач.

Установите каталог пакета через `dsh plugin --profile desktop add file:/путь/к/antigravity-acp` и перезапустите Harness. При переносе из ручной настройки сначала сохраните резервную копию профиля и удалите старые записи `subagent-antigravity-acp` и `tool-subagent-antigravity`, чтобы эти идентификаторы появились в конфигурации только один раз.

[Antigravity CLI и ACP](https://antigravity.google/docs/cli/acp/) · [Настройки моделей Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md)

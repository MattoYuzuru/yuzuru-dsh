# Silero RU 5.6 для Dots / Silero RU 5.6 for Dots

[По-русски](#ru) · [English](#en)

<a id="ru"></a>
## Установка на Mac

[Silero RU 5.6 от Silero Team](https://github.com/snakers4/silero-models#v5) даёт пять русских голосов. Синтез идёт на процессоре Mac. Для этой модели ключи и оплата за озвучивание не нужны. Другие части звонка, например выбранная языковая модель, могут использовать сеть и платные сервисы.

1. **Проверьте Mac.** Нужны Apple Silicon, macOS 14 или новее и Node.js 24+ для arm64. Ограничение версии macOS связано с [пакетом PyTorch](https://pypi.org/project/torch/2.15.0/#files). Оставьте около 2 ГБ свободного места на время установки. Готовая папка занимает около 800 МиБ.
2. **Подготовьте Python.** Нужны [uv](https://docs.astral.sh/uv/getting-started/installation/) в `/opt/homebrew/bin/uv` или `/usr/local/bin/uv` и CPython 3.13 в стандартной папке uv. Если есть Homebrew и не хватает этих компонентов, выполните только нужные команды.

   ```sh
   brew install uv
   uv python install 3.13
   ```

3. **Прочитайте [условия Silero](https://github.com/snakers4/silero-models/blob/master/LICENSE).** Установщик предназначен для бесплатного личного некоммерческого использования. [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.ru) запрещает коммерческое использование. При распространении укажите авторов, ссылку на лицензию и внесённые изменения. Распространяйте переработки на тех же условиях. Если вам нужны другие права, обратитесь к авторам модели.
4. **Откройте Терминал в папке плагина Dots** с файлом `package.json`. В исходном репозитории это `plugins/proactive-bots`. Справка работает без загрузки. Выполняйте вторую команду, только если согласны с условиями. Флаг `--personal` подтверждает этот выбор.

   ```sh
   node scripts/setup-silero.mjs --help
   node scripts/setup-silero.mjs --personal
   ```

5. **Заново откройте настройки голоса** в Dots, выберите **Silero v5 · RU (CPU)** и голос. Для проверки начните звонок на русском. По желанию, если установлен ffmpeg, подготовьте местные образцы голосов командой `node scripts/prepare-silero-samples.mjs`.

### Если установка прервалась

- Пакеты загружаются с PyPI, а [модель](https://models.silero.ai/models/tts/ru/v5_6_ru.pt) объёмом 147 664 410 байт с сайта Silero. Для отмены нажмите Ctrl+C. При обычной отмене временная папка удаляется. После принудительной остановки может остаться скрытая папка `.setup-silero-…` рядом с местом установки.
- При ошибке загрузки проверьте доступ к PyPI и Silero. При несовпадении SHA-256 проверьте версию плагина. Не отключайте проверку сертификатов или контрольных сумм.
- Установщик создаёт отдельную папку `~/.local/share/dsh-proactive-bots/silero-ru-v5.6` с моделью и окружением `venv`. Если место уже занято, содержимое сохраняется. Сначала проверьте голос в Dots. Для переустановки закройте Dots, убедитесь, что папка принадлежит вам, и сохраните её под другим именем. Символические ссылки в пути установки не поддерживаются.
- Оставьте установленный через uv CPython 3.13 на месте. Для запуска используется его интерпретатор. Скрипт не устанавливает Python, не меняет чужие окружения и не включает голос в настройках.

<a id="en"></a>
## Install on Mac

[Silero RU 5.6 by Silero Team](https://github.com/snakers4/silero-models#v5) provides five Russian voices. Speech synthesis runs on your Mac’s CPU, with no API key or per-utterance fee. Other parts of your call, such as the selected language model, may still use the network and incur charges.

1. **Check your Mac.** Use Apple Silicon, macOS 14 or later and native arm64 Node.js 24+. The [pinned PyTorch wheel](https://pypi.org/project/torch/2.15.0/#files) sets the macOS minimum. Allow roughly 2 GB of free space during setup. The resulting directory takes about 800 MiB.
2. **Prepare Python.** You need [uv](https://docs.astral.sh/uv/getting-started/installation/) at `/opt/homebrew/bin/uv` or `/usr/local/bin/uv` and CPython 3.13 in uv’s default installation directory. If you have Homebrew, run only the commands you need.

   ```sh
   brew install uv
   uv python install 3.13
   ```

3. **Review the [Silero license](https://github.com/snakers4/silero-models/blob/master/LICENSE).** This installer is for free personal, non-commercial use. [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) prohibits commercial use. When sharing, credit the authors, link to the license and indicate changes. Share adaptations under the same terms. Contact the model authors if you need additional rights.
4. **Open Terminal in the Dots plugin directory** containing `package.json`, at `plugins/proactive-bots` in the source repository. Help works offline. Run the second command only if you agree. The `--personal` flag confirms that choice.

   ```sh
   node scripts/setup-silero.mjs --help
   node scripts/setup-silero.mjs --personal
   ```

5. **Reopen Voice settings** in Dots and select **Silero v5 · RU (CPU)** and a voice. Start a Russian call to try it. Optionally, if ffmpeg is installed, run `node scripts/prepare-silero-samples.mjs` to prepare local voice previews.

### Troubleshooting

- Setup downloads packages from PyPI and a [147,664,410-byte model from Silero](https://models.silero.ai/models/tts/ru/v5_6_ru.pt). Press Ctrl+C to cancel. A normal cancellation removes the temporary directory. A forced shutdown may leave a hidden `.setup-silero-…` folder next to the destination.
- If a download fails, check access to PyPI and Silero. If a SHA-256 check fails, check for a plugin update. Keep TLS and integrity checks enabled.
- The model and its `venv` live in `~/.local/share/dsh-proactive-bots/silero-ru-v5.6`. Setup never replaces an existing destination. Check the voice in Dots first. To reinstall, close Dots, verify ownership and keep the old directory under another name. Symlinks in the destination path are unsupported.
- Keep the uv-managed CPython 3.13 interpreter in place. Setup leaves other environments and Dots voice settings unchanged.

### Проверка / Verification

| Файл / File | SHA-256 |
| --- | --- |
| `core/voice-call/tts/silero-macos-arm64.lock` | `016a8091c332417ffa661a81f8a15b37945fae2c4a87209ee126f1b804081269` |
| `v5_6_ru.pt` | `04cc9b1d08ce38bcaa9d02c488d80d3e6806d17f7eaa7c95982f36a3cbf50b2e` |

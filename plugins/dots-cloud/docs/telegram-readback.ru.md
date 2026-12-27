# Как послушать последний ответ в Telegram

В личном чате с настроенным Dots Cloud нажмите **Слушать · 5 мин** под ответом или отправьте отдельным сообщением `/listen` или `/голос`. Бот тихо пришлёт защищённое голосовое в ответ на исходное сообщение. Команда `/stop` прерывает подготовку. Уже доставленное аудио останется в Telegram.

- Озвучить можно один раз в течение пяти минут. Читается русский текст обычного ответа. До 1 200 знаков после обработки, без заголовка, расшифровки вопроса, ссылок и размеченного кода. Для длинного ответа кнопка и подпись предупреждают, что это начало. Сверяйте имена, числа и ударения с текстом.
- Обработка идёт на CPU сервера. Mac может быть выключен. Дополнительные ключи и повторный запрос к модели чата не нужны. Внешней службе синтеза текст не отправляется. Аудио уходит в Telegram через [sendVoice](https://core.telegram.org/bots/api#sendvoice) в Ogg/Opus. Telegram хранит переписку и голосовые по своим правилам.
- Служебные сообщения, архив, временные диалоги, карточки, задачи, веб-ответы и запросы без сохранения озвучить нельзя. Функция работает в основном личном чате владельца без тем, пересылок и цитирования. Вложение с подписью `/listen` не принимается.
- Текст для озвучки доступен только в оперативной памяти. Обычная история Dots работает как прежде. При новом вопросе, смене собеседника, модели или глубины, `/new`, отключении, остановке либо перезапуске доступ к прежнему ответу прекращается. Если Telegram не подтвердил доставку, бот не повторяет попытку. При удалении исходного сообщения отдельно голосовое не отправляется.

После использования, нового вопроса или истечения срока бот старается убрать только кнопку «Слушать». «Меню» и «Модель» остаются. Бот обновляет [клавиатуру Telegram](https://core.telegram.org/bots/api#editmessagereplymarkup) в фоновом режиме. Если клавиатура изменилась, связь прервалась или Telegram ограничил частоту запросов, старая кнопка может остаться видимой. Ещё одно нажатие не отправит запись повторно.

## Дополнительная сборка для Linux x86-64

По умолчанию озвучка выключена. Используйте [Dockerfile.readback](../Dockerfile.readback) поверх собственного образа из того же исходного кода. [Dockerfile.cpu](../Dockerfile.cpu) сохраняет [распознавание речи](cloud-speech.ru.md) и требует AVX2, FMA, F16C. Если нужно только чтение ответов, первым соберите обычный `Dockerfile`. Сборка поддерживает Debian Bookworm и Trixie с Python 3.11 или 3.13. Проверьте и закрепите версию базового образа для своего сервера.

Выполните из каталога `plugins/dots-cloud` с BuildKit. Выберите один голос и новый каталог только для его файлов. [Загрузчик](../deploy/readback/download.sh) проверяет ONNX и JSON по [SHA-256](../deploy/readback/voices.sha256) из закреплённой ревизии. Он не заменяет существующий каталог. Не размещайте веса в репозитории. Дайте UID 10001 доступ только на чтение.

```bash
set -eu
voice=natasha
dir="$(mktemp -d)"
bash deploy/readback/download.sh "$voice" "$dir/voice"
docker build -f Dockerfile.cpu -t localhost/dsh-dots-cpu:readback-base .
docker build -f Dockerfile.readback -t localhost/dsh-dots:readback .
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user 10001:10001 --cpus=1 --memory=1536m --memory-swap=1536m \
  --mount "type=bind,source=$dir/voice,target=/opt/dots-voices,readonly" \
  --entrypoint node localhost/dsh-dots:readback /opt/dots-readback/probe.mjs "$voice" >"$dir/sample.ogg"
printf '%s\n' "$dir/sample.ogg"
```

Прослушайте пример и проверьте, как звучат время 14:30 и сумма 1 270 рублей. Для длинной записи добавьте `long` после `"$voice"` в последней команде Docker. Диагностика в stderr содержит длительность обработки, размер и доступный на cgroup v2 пик памяти контейнера. Перенесите проверенные файлы в новый постоянный каталог на хосте, например `/opt/dots-voices`. Оставьте ему права 0755, файлам 0444, владельцем сделайте root.

Добавьте поля к существующему сервису в локальном `docker-compose.override.yml`. Сохраните остальные тома и настройки распознавания. Здесь указаны начальные лимиты для проверки. При существующем более высоком лимите памяти оставьте его прежним. Для другого имени локального базового образа укажите `build.args.DOTS_BASE_IMAGE`.

```yaml
services:
  dsh-dots-cloud:
    build:
      dockerfile: Dockerfile.readback
    image: localhost/dsh-dots:readback
    cpus: 1.5
    mem_limit: 1536m
    memswap_limit: 1536m
    volumes:
      - /opt/dots-voices:/opt/dots-voices:ro
```

В существующий раздел `telegramRemote` добавьте только блок `readback`. Укажите выбранный голос, `natasha` или `denis`.

```yaml
telegramRemote:
  readback:
    enabled: true
    voice: "natasha"
```

После перезапуска проверьте `telegramRemote.readback` в защищённом `/api/status` и меню `/help`. Если модель недоступна или проверка SHA-256 не прошла, пункт озвучки не появляется. Для отключения верните `enabled: false` и перезапустите сервис. Перед откатом на более старую версию Dots сначала выключите озвучку в текущей версии, чтобы бот обновил меню.

Синтез запускается только по запросу, один за раз. [ONNX Runtime](https://onnxruntime.ai/docs/performance/tune-performance/threading.html) использует один поток. Следом [ffmpeg](https://ffmpeg.org/ffmpeg-codecs.html#libopus-1) кодирует моно в Opus 32 кбит/с. Текст передаётся по stdin. PCM и Ogg остаются в памяти. Ограничения составляют 45 секунд на обработку и отправку, 180 секунд аудио и 1 МиБ Ogg. При превышении лимита останется исходный текст.

## Источники и лицензии

- [Piper 1.9.2](https://pypi.org/project/piper-tts/1.9.2/) — GPL-3.0-or-later, [исходный код](https://github.com/OHF-Voice/piper1-gpl/tree/v1.9.2). Движок запускается отдельным процессом. [Зависимости сборки](../deploy/readback/requirements.txt) закреплены по версиям и SHA-256. Веса скачиваются отдельно, в образ не входят.
- [Голоса Rhasspy / Piper](https://huggingface.co/rhasspy/piper-voices/tree/6992629d6fdfcf57cbf19cae34e747a532a390f6/ru/ru_RU) — репозиторий с пометкой MIT. В карточках ниже указаны условия для данных обучения. Оба голоса — medium, 22 050 Гц, ONNX по 63 221 984 байта. Веса не изменены.
- [Natasha](https://huggingface.co/rhasspy/piper-voices/blob/6992629d6fdfcf57cbf19cae34e747a532a390f6/ru/ru_RU/natasha/medium/MODEL_CARD) обучена на [SOVA TTS, Virtual Assistant, LLC](https://sova.ai/dataset/), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Базовая модель Hi-Fi TTS, голос Cori Samuel, reader 92. Озвучка синтезируется из текста, затем кодируется в Opus.
- [Denis](https://huggingface.co/rhasspy/piper-voices/blob/6992629d6fdfcf57cbf19cae34e747a532a390f6/ru/ru_RU/denis/medium/MODEL_CARD) — [OHF Voice](https://github.com/OHF-Voice/voice-datasets), набор и база rdh под CC0.
- Для распространения собранного образа или весов отдельно проверьте условия компонентов. [Silero](https://github.com/snakers4/silero-models#v5-cis-base-models) здесь не используется. Русская модель с автоматическими ударениями требует PyTorch и имеет ограничение NC. Вариант CIS Base под MIT требует разметки ударений.

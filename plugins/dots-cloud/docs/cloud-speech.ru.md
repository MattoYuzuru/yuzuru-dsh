# Распознавание речи на CPU сервера Dots Cloud

В режиме `telegramRemote.localSpeech` сервер сам расшифровывает звук из Ogg и MP4. Модель диалога, например DeepSeek, получает текст. Для этой операции нужен только уже настроенный ключ Telegram и ключ модели чата. При ошибке распознавания внешний сервис не вызывается, даже если раньше был настроен `transcriptionRouteId`. Настройки отправки кадров из видео относятся к отдельной функции.

## Выбор модели

[whisper.cpp](https://github.com/ggml-org/whisper.cpp#memory-usage) указывает около 388 МБ памяти для Base и 852 МБ для Small без квантования. Для Q5 потребление обычно меньше, но зависит от сборки и звука. На сервере с 2 ГБ ОЗУ начните с Base и 1 потока. На 4 ГБ и более можно попробовать Small и 2 потока. Оставьте запас для ОС, Node.js и других служб. Приведённые ниже лимиты контейнера — ориентиры для проверки под нагрузкой.

В таблице приведены многоязычные модели из репозитория [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp/tree/5359861c739e955e79d9a303bcbc70fb988958b1). Варианты с `.en` предназначены только для английского.

| Файл | Байт | SHA-256 |
| --- | ---: | --- |
| [ggml-base-q5_1.bin](https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q5_1.bin) | 59 707 625 | `422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898` |
| [ggml-small-q5_1.bin](https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin) | 190 085 487 | `ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb` |

Загрузите модель на сервер вне репозитория и проверьте контрольную сумму **до** подключения к контейнеру. Пример для Bash на Ubuntu использует только публичные файлы. Укажите выделенный каталог модели и выберите `base` или `small`. Каталог должен быть доступен для прохода UID 10001, а файл — для чтения. Не давайте процессу Dots права менять модель.

```bash
set -eu
model=base
case "$model" in
  base) sha=422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898 ;;
  small) sha=ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb ;;
  *) exit 1 ;;
esac
revision=5359861c739e955e79d9a303bcbc70fb988958b1
file="ggml-${model}-q5_1.bin"
tmp="$(mktemp)"
trap 'rm -f -- "$tmp"' EXIT
curl -qfsSL --proto '=https' --proto-redir '=https' --max-time 300 \
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/$revision/$file" -o "$tmp"
printf '%s  %s\n' "$sha" "$tmp" | sha256sum --check -
sudo install -d -o root -g root -m 0755 /opt/dots-speech
sudo install -o root -g root -m 0444 "$tmp" "/opt/dots-speech/$file"
```

## Отдельная сборка

Стандартный образ остаётся прежним. Для Linux x86-64 с AVX2, FMA и F16C используйте [Dockerfile.cpu](../Dockerfile.cpu) и Docker BuildKit. При сборке проверяется SHA-256 архива [whisper.cpp v1.9.6](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.9.6) до распаковки. Образ содержит ffmpeg, whisper-cli и prlimit. Веса подключаются только во время работы.

Добавьте в локальный `docker-compose.override.yml` настройки существующего сервиса. Согласуйте путь с выбранной моделью. Для Base на небольшом сервере начните с `1280m` для обоих лимитов памяти и `cpus: 1.0`.

```yaml
services:
  dsh-dots-cloud:
    build:
      dockerfile: Dockerfile.cpu
    user: "10001:10001"
    cpus: 2.0
    mem_limit: 1536m
    memswap_limit: 1536m
    volumes:
      - /opt/dots-speech:/models:ro
```

Сохраните унаследованные ограничения `read_only`, `no-new-privileges`, `cap_drop` и tmpfs для `/tmp`. Не запускайте демон от root. Соберите обновлённый сервис с этим override и примените его при штатном перезапуске из [инструкции](../README.ru.md). Загрузка модели при старте отсутствует. Для установки без Docker подготовьте заранее собранный CPU-вариант [whisper-cli](https://github.com/ggml-org/whisper.cpp/blob/v1.9.6/examples/cli/README.md), ffmpeg, `/usr/bin/prlimit` и приватный временный каталог, желательно в tmpfs. Запускайте демон от выделенного непривилегированного пользователя.

## Настройка и проверка

В уже заполненный блок [telegramRemote](telegram-remote.ru.md) добавьте следующий вложенный объект. Сохраните `ownerId`, `routeIds` и остальные параметры чата.

```yaml
  localSpeech:
    enabled: true
    ffmpegPath: "/usr/bin/ffmpeg"
    binaryPath: "/usr/local/bin/whisper-cli"
    modelPath: "/models/ggml-base-q5_1.bin"
    threads: 2
    language: "auto"
    timeoutMs: 120000
```

Если все записи на русском, можно задать `language: "ru"`. Для Small измените имя файла на `ggml-small-q5_1.bin`. Внешний маршрут распознавания можно убрать. После перезапуска отправьте короткую контрольную запись в личный чат и сравните текст с произнесённой фразой. При ошибке проверьте доступ к файлам от UID 10001, совместимость процессора и лимит памяти. Затем повторите проверку с Base и короткой записью.

Один процесс Dots одновременно обрабатывает одну запись до 12 МиБ и 180 секунд. [FFmpeg](https://ffmpeg.org/ffmpeg-formats.html) принимает только Ogg и MOV/MP4 из приватного каталога. Длительность повторно проверяется после декодирования в PCM 16 кГц, 16 бит, моно. Временный файл и WAV удаляются после успеха, сбоя или отмены. На Linux [prlimit](https://man7.org/linux/man-pages/man1/prlimit.1.html) ограничивает виртуальное адресное пространство ffmpeg до 768 МиБ, whisper-cli до 1280 МиБ. Ограничение всего контейнера действует отдельно. Декодирование ограничено 15 секундами, весь этап распознавания — 120 секундами. На медленном CPU длинное сообщение может не успеть обработаться.

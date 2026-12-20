# Adapter & Model Extension Guide (`@local/dsh-voice-whisper`)

Эта инструкция предназначена для разработчиков и ИИ-агентов, которым нужно подключить новую локальную STT-модель, новый движок распознавания речи или новый локальный LLM пост-процессор без поломок и костылей.

---

## 1. Быстрый случай: новая модель уже поддерживаемого семейства (0 строк адаптера)

Если модель использует один из существующих адаптеров (`whisper-server`, `mlx-sidecar`, `gigaam-sidecar`):

1. Откройте [core/model-catalog.js](core/model-catalog.js).
2. Добавьте запись в массив `defaultModelCatalog()`:
   ```js
   {
     id: 'my-model-id',                // уникальный slug (ASCII, дефисы)
     name: 'My Model Display Name',
     family: 'whisper',                // 'whisper' | 'parakeet' | 'gigaam' | '<new-family>'
     adapter: 'whisper-server',        // ID адаптера из RuntimeManager
     languages: ['auto', 'ru', 'en'],
     capabilities: { prompt: true, boost: false, warmServer: true, cleanMode: false, punctuation: true },
     sizeLabel: '1.2 GB',
     ramEstimateMb: 1500,
     speedLabel: '~40×',
     recommendedFor: 'Короткое описание назначения',
     artifact: {
       kind: 'ggml',                   // 'ggml' | 'mlx-hf' | 'gigaam-hf'
       cliPath: whisperCli,
       serverPath: whisperServer,
       paths: [join(home, 'path/to/model.bin')]
     }
   }
   ```
3. Запустите `node --test tests/*.test.js` и проверьте через `node tools/benchmark.mjs`.

---

## 2. Подключение нового нестандартного STT-движка (например, Qwen3-ASR, Canary, Voxtral)

### Шаг 1. Создайте loopback HTTP-сайдкар (или прямой JS-адаптер)

Для Python / Rust / C++ движков рекомендуется переиспользовать [core/adapters/http-sidecar-adapter.js](core/adapters/http-sidecar-adapter.js) — он уже берёт на себя:
- выделение свободного loopback-порта (`127.0.0.1`),
- генерацию per-process токена в переменной окружения `DSH_STT_TOKEN` (никогда в `argv`),
- ожидание готовности `/health`, таймауты, отмену (`AbortSignal`) и гарантированный `SIGTERM` → `SIGKILL` при `unload()` / `dispose()`.

Ваш сервер в `sidecars/<engine>_stt_server.py` обязан реализовать 4 эндпоинта на `127.0.0.1`:

| Метод и путь | Тело запроса | Ответ `200 OK` |
|---|---|---|
| `GET /health` | — | `{"ok": true, "model": "<id\|null>"}` |
| `POST /load` | `{"modelId", "hfRepo", "revision", "backend", ...}` | `{"ok": true, "model": "<id>", "loadSeconds": 0.5}` |
| `POST /transcribe` | `{"audioBase64", "audioSeconds", "language", "prompt", "hints", ...}` | `{"ok": true, "text": "...", "inferenceSeconds": 0.3, "meta": {}}` |
| `POST /unload` | `{}` | `{"ok": true}` |

### Шаг 2. Обязательные инварианты безопасности и качества

- **Loopback-only:** биндиться строго на `127.0.0.1`, проверять заголовок `Authorization: Bearer <DSH_STT_TOKEN>` через `hmac.compare_digest`.
- **Холодный старт:** `health()` и `discoverCatalog()` — только `stat` файлов/venv. **Никакой загрузки весов при открытии Settings или старте плагина.**
- **Приватность аудио:** временный WAV писать в `mkdtemp` с правами `0o700` (файл `0o600`), удалять в `finally`, не логировать распознанный текст в stdout/stderr.
- **Один активный рантайм:** не спавнить дочерние процессы в обход `RuntimeManager`; при `unload()` освобождать GPU/MLX кэш (`mx.clear_cache()` / `torch.mps.empty_cache()`).
- **Чистый фолбэк:** при падении стороннего адаптера `RuntimeManager` автоматически откатится на `whisper-turbo`, чтобы не потерять диктовку пользователя.

### Шаг 3. Зарегистрируйте адаптер

1. В [runtime/runtime-manager.js](runtime/runtime-manager.js) в `createDefaultAdapters()` добавьте запись в `new Map([...])`:
   ```js
   ['my-sidecar', new HttpSidecarAdapter({
     id: 'my-sidecar',
     displayName: 'My Engine Sidecar',
     scriptPath: fileURLToPath(new URL('../sidecars/my_stt_server.py', import.meta.url)),
     capabilities: { prompt: false, boost: false, warmServer: true, cleanMode: false, punctuation: true },
     timeoutMs
   })]
   ```
2. Добавьте модель(и) в `core/model-catalog.js` с `adapter: 'my-sidecar'`.
3. Если у движка есть специфичные настройки (как `parakeetDecodeMode`), добавьте их в:
   - `settingsDefaults` + `updateSettings` в [runtime/service.js](runtime/service.js),
   - блок опций выбранной модели в [ui/module.js](ui/module.js),
   - одинаковые ключи в [locale/ru.json](locale/ru.json) и [locale/en.json](locale/en.json).

### Шаг 4. Проверьте контракты и опубликуйте

```bash
cd /path/to/yuzuru-dsh/plugins/voice-whisper
node dev/build.mjs
node --check index.js && node --check client.js
node --test tests/*.test.js
node tools/benchmark.mjs /path/to/voice.ogg
node dev/runtime.mjs publish
node dev/runtime.mjs route-smoke
```

---

## 3. Подключение нового бэкенда для Super-Edit (локальная LLM пост-обработка)

Все бэкенды пост-обработки живут в [runtime/llm-runtime.js](runtime/llm-runtime.js).
Обязательные требования к любому новому бэкенду (например, `mlx-lm` server):
1. Отключать thinking/reasoning токены (`think: false` / `--reasoning-budget 0` / `/no_think`), использовать `temperature: 0`.
2. Всегда пропускать ответ модели через `validatePolishedOutput(input, candidate, mode)` из [core/post-processor.js](core/post-processor.js) — это защищает от «ответа ассистента вместо редактуры» и галлюцинаций.
3. Реализовать `unload()` и автовыгрузку по простою, чтобы LLM не накапливалась в RAM.

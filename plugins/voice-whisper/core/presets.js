import { fail } from './errors.js';
import { foldText, safeTerm } from './normalization.js';
import { termKey, validateCandidate } from './vocabulary-model.js';

const BENCHMARK_TIMESTAMP = '2026-01-01T00:00:00.000Z';

const entry = (canonical, aliases = [], kind = aliases.length ? 'correction' : 'term') => Object.freeze({
  canonical,
  aliases: Object.freeze([...aliases]),
  kind: aliases.length ? 'correction' : kind,
});

const pack = (id, name, nameRu, description, descriptionRu, entries) => Object.freeze({
  id,
  name,
  nameRu,
  description,
  descriptionRu,
  entries: Object.freeze(entries),
});

/**
 * Curated, collision-free Russian+English vocabulary packs across IT, business,
 * finance, design/media, and everyday apps/devices.
 * Every alias is a genuine Russian transliteration, Whisper/Parakeet mishearing,
 * or unambiguous casing/spacing variant. Everyday Russian and English words are
 * never aliased; ambiguous terms remain alias-free glossary hints for ASR prompts.
 */
export const PRESET_PACKS = Object.freeze([
  pack(
    'ai-ml',
    'AI, LLMs & Speech',
    'ИИ, LLM и распознавание речи',
    'Foundation models, agentic coding tools, STT/TTS engines, and ML frameworks.',
    'Языковые модели, агентские IDE, движки распознавания и синтеза речи, ML-фреймворки.',
    [
      entry('DeepSeek', ['дипсик', 'дип сик', 'deep seek', 'deepseek']),
      entry('DeepSeek Harness', ['дипсик харнес', 'дипсик харнесс', 'дип сик харнес', 'дип сик харнесс', 'deepseek harness']),
      entry('Antigravity', ['антигравити', 'анти гравити']),
      entry('OpenAI', ['опенаи', 'опен аи', 'оупенаи', 'оупен аи', 'опен эй ай', 'open ai', 'openai']),
      entry('ChatGPT', ['чатгпт', 'чат гпт', 'чатджипити', 'чат джипити', 'чат джи пи ти', 'chat gpt', 'chatgpt']),
      entry('Codex', [], 'proper_name'),
      entry('Anthropic', ['антропик', 'энтропик']),
      entry('Claude', ['клод']),
      entry('Claude Code', ['клод код', 'клауд код', 'claude code']),
      entry('Gemini', ['джемини', 'гемини', 'джеминай', 'геминай']),
      entry('Qwen', ['квен', 'квэн', 'куэн']),
      entry('Qwen3', ['квен 3', 'квен три', 'квен3', 'квэн 3', 'квэн три', 'qwen 3', 'qwen3']),
      entry('Llama', ['ллама']),
      entry('Mistral', ['мистрал', 'мистраль аи']),
      entry('Grok', [], 'proper_name'),
      entry('Whisper', ['виспер', 'уиспер', 'виспэр']),
      entry('SuperWhisper', ['супервиспер', 'супер виспер', 'суперуиспер', 'super whisper', 'superwhisper']),
      entry('Parakeet Ultra', ['паракит ультра', 'паракет ультра', 'parakeet ultra']),
      entry('GigaAM', ['гигааэм', 'гига ам', 'гигаам', 'giga am', 'gigaam']),
      entry('Ollama', ['оллама', 'олама']),
      entry('vLLM', ['вллм', 'виэлэлэм', 'ви ллм', 'vllm']),
      entry('MLX', ['эмэлэкс', 'эм эл экс', 'млекс']),
      entry('llama.cpp', ['лама спп', 'ллама спп', 'лама сипипи', 'ллама сипипи', 'llamacpp']),
      entry('whisper.cpp', ['виспер спп', 'виспер сипипи', 'уиспер спп', 'whispercpp']),
      entry('GGUF', ['ггуф', 'джиджиюэф']),
      entry('ONNX', ['оннкс', 'оникс рантайм']),
      entry('Hugging Face', ['хаггинг фейс', 'хаггингфейс', 'хагинг фейс', 'хагингфейс', 'huggingface', 'hugging face']),
      entry('PyTorch', ['пайторч', 'питорч', 'пай торч', 'pytorch']),
      entry('TensorFlow', ['тензорфлоу', 'тенсорфлоу', 'тензор флоу', 'tensor flow', 'tensorflow']),
      entry('Transformers', [], 'term'),
      entry('scikit-learn', ['сайкит лерн', 'сайкитлерн', 'сайкит лёрн', 'склерн', 'scikitlearn']),
      entry('CatBoost', ['катбуст', 'кэтбуст', 'catboost']),
      entry('XGBoost', ['эксджибуст', 'иксджибуст', 'иксгбуст', 'xgboost']),
      entry('LightGBM', ['лайтгбм', 'лайтджибиэм', 'лайт гбм', 'lightgbm']),
      entry('LangChain', ['лангчейн', 'лэнгчейн', 'ланг чейн', 'lang chain', 'langchain']),
      entry('LangGraph', ['лангграф', 'лэнгграф', 'ланг граф', 'lang graph', 'langgraph']),
      entry('LlamaIndex', ['ламаиндекс', 'лама индекс', 'лламаиндекс', 'ллама индекс', 'llama index', 'llamaindex']),
      entry('MCP', ['эмсипи', 'эм си пи', 'мцп']),
      entry('RAG', [], 'acronym'),
      entry('LoRA', [], 'acronym'),
      entry('QLoRA', ['кьюлора', 'кулора', 'qlora']),
      entry('Fine-tuning', ['файнтюнинг', 'файн тюнинг', 'файнтюн', 'файн тюн']),
      entry('RLHF', ['эрэлэйчэф', 'рлхф']),
      entry('Embeddings', ['эмбеддинги', 'эмбединги']),
      entry('Prompt', [], 'term'),
      entry('Subagent', ['сабагент', 'собагент', 'субагент']),
      entry('Cursor', [], 'proper_name'),
      entry('Windsurf', [], 'proper_name'),
      entry('Copilot', ['копайлот', 'копилот']),
      entry('Perplexity', ['перплексити', 'пэрплексити']),
      entry('Midjourney', ['миджорни', 'мидджорни', 'мид джорни', 'миджёрни']),
      entry('ElevenLabs', ['элевенлабс', 'илевенлабс', 'элевен лабс', 'eleven labs', 'elevenlabs']),
      entry('ComfyUI', ['комфиюай', 'комфи юай', 'комфиуай', 'comfy ui', 'comfyui']),
      entry('Stable Diffusion', ['стейбл дифьюжн', 'стэйбл дифьюжн', 'стейбл диффужн', 'stable diffusion']),
      entry('CUDA', [], 'acronym'),
      entry('TensorRT', ['тензоррт', 'тензор рт', 'тензорэрте', 'tensorrt']),
      entry('Deepgram', ['дипграм', 'дипграмм', 'дип грам']),
      entry('Qdrant', ['кюдрант', 'кудрант', 'квадрант дб']),
      entry('Pinecone', ['пайнкон', 'пайнкоун']),
      entry('Milvus', ['милвус', 'мильвус']),
    ],
  ),

  pack(
    'backend-data',
    'Backend, Data & APIs',
    'Бэкенд, данные и API',
    'Programming languages, backend frameworks, databases, message brokers, data pipelines, and protocols.',
    'Языки программирования, бэкенд-фреймворки, базы данных, брокеры сообщений, пайплайны данных и протоколы.',
    [
      entry('TypeScript', ['тайпскрипт', 'тайп скрипт', 'type script', 'typescript']),
      entry('JavaScript', ['джаваскрипт', 'джава скрипт', 'яваскрипт', 'java script', 'javascript']),
      entry('Python', ['пайтон']),
      entry('Kotlin', ['котлин']),
      entry('Rust', [], 'proper_name'),
      entry('Golang', ['голанг', 'го лэнг', 'голэнг']),
      entry('Java', ['джава']),
      entry('Node.js', ['нод джс', 'нода джс', 'нодджс', 'ноуджс', 'nodejs']),
      entry('FastAPI', ['фастапи', 'фаст апи', 'фастапиай', 'fast api', 'fastapi']),
      entry('Django', ['джанго']),
      entry('Flask', ['фласк']),
      entry('Spring Boot', ['спринг бут', 'спрингбут', 'springboot', 'spring boot']),
      entry('NestJS', ['нестджс', 'нест джс', 'нэстджс', 'nest js', 'nestjs']),
      entry('Express', ['экспресс джс', 'экспрессджс']),
      entry('PostgreSQL', ['постгрес', 'постгре', 'постгрескьюэл', 'постгрес кьюэл', 'postgres', 'postgresql']),
      entry('MySQL', ['майэскьюэл', 'май эскьюэл', 'майсиквел', 'майскл', 'mysql']),
      entry('ClickHouse', ['кликхаус', 'клик хаус', 'click house', 'clickhouse']),
      entry('Greenplum', ['гринплам', 'грин плам']),
      entry('Redis', ['рэдис']),
      entry('Kafka', ['апач кафка', 'апачи кафка']),
      entry('RabbitMQ', ['рэббитмкью', 'рэбитмкью', 'раббитмкью', 'рэббит эм кью', 'rabbit mq', 'rabbitmq']),
      entry('NATS', [], 'acronym'),
      entry('Elasticsearch', ['эластиксерч', 'эластик серч', 'эластиксёрч', 'эластик сёрч', 'elastic search']),
      entry('OpenSearch', ['опенсерч', 'опенсёрч', 'опен серч', 'оупенсерч', 'open search', 'opensearch']),
      entry('MongoDB', ['монгодб', 'монго дб', 'монгодиби', 'mongo db', 'mongodb']),
      entry('SQLite', ['эскьюлайт', 'сиквеллайт', 'скьюлайт', 'sqlite']),
      entry('DuckDB', ['дакдб', 'дак дб', 'дакдиби', 'duck db', 'duckdb']),
      entry('DynamoDB', ['динамодб', 'динамо дб', 'дайнемодб', 'dynamo db', 'dynamodb']),
      entry('BigQuery', ['бигквери', 'биг квери', 'бигкуэри', 'big query', 'bigquery']),
      entry('Trino', ['трино']),
      entry('GraphQL', ['графкьюэл', 'граф кьюэл', 'графкуэл', 'графкл', 'graphql']),
      entry('gRPC', ['джиарписи', 'джи ар пи си', 'грпц', 'grpc']),
      entry('WebSocket', ['вебсокет', 'веб сокет', 'вэбсокет', 'web socket', 'websocket']),
      entry('OAuth', ['оаут', 'оаус', 'о аут', 'oauth']),
      entry('JWT', ['джейдаблвти', 'дживити', 'джвт']),
      entry('Protobuf', ['протобаф', 'протобуф']),
      entry('OpenAPI', ['опенапи', 'опен апи', 'оупенапи', 'open api', 'openapi']),
      entry('Swagger', ['сваггер', 'свагер']),
      entry('Airflow', ['эйрфлоу', 'эирфлоу', 'аирфлоу', 'эйр флоу']),
      entry('Spark', ['апач спарк', 'апачи спарк']),
      entry('PySpark', ['пайспарк', 'пай спарк', 'писпарк', 'pyspark']),
      entry('dbt', ['дибити', 'дбт']),
      entry('Parquet', [], 'term'),
      entry('Iceberg', ['апач айсберг']),
      entry('Pydantic', ['пайдантик']),
      entry('SQLAlchemy', ['эскьюэл алхимия', 'склалхимия', 'эскьюэлалхимия', 'sqlalchemy']),
      entry('Alembic', ['алембик']),
      entry('Prisma', [], 'proper_name'),
      entry('Drizzle', ['дризл', 'дриззл']),
      entry('Celery', ['селери', 'сэлери']),
      entry('Temporal', [], 'proper_name'),
      entry('Polars', ['поларс']),
      entry('Pandas', ['пандас']),
      entry('NumPy', ['нампай', 'нумпай', 'numpy']),
      entry('Uvicorn', ['ювикорн', 'увикорн']),
    ],
  ),

  pack(
    'devops-cloud',
    'DevOps, Cloud & CLI',
    'DevOps, облака и CLI',
    'Containers, orchestration, infrastructure as code, cloud providers, networking, observability, and Unix tools.',
    'Контейнеры, оркестрация, инфраструктура как код, облачные провайдеры, сети, наблюдаемость и CLI-инструменты.',
    [
      entry('Docker', ['докер']),
      entry('Dockerfile', ['докерфайл', 'докер файл']),
      entry('Kubernetes', ['кубернетес', 'кубернэтис', 'кубернетис', 'кубер']),
      entry('K8s', ['к8с', 'кавосемьэс', 'кейэйтэс', 'k8s']),
      entry('Helm', ['хелм', 'хэлм']),
      entry('Terraform', ['терраформ', 'тераформ']),
      entry('Ansible', ['ансибл', 'энсибл']),
      entry('Nginx', ['нжинкс', 'энджинкс', 'инжинкс', 'нгинкс', 'энджиникс']),
      entry('Caddy', [], 'proper_name'),
      entry('GitHub', ['гитхаб', 'гит хаб', 'github']),
      entry('GitLab', ['гитлаб', 'гит лаб', 'gitlab']),
      entry('GitHub Actions', ['гитхаб экшенс', 'гитхаб экшнс', 'гитхаб экшены', 'github actions']),
      entry('GitLab CI', ['гитлаб сиай', 'гитлаб си ай', 'gitlab ci']),
      entry('CI-CD', ['сиайсиди', 'си ай си ди', 'сиай сиди']),
      entry('ArgoCD', ['аргосиди', 'арго сиди', 'арго си ди', 'argo cd', 'argocd']),
      entry('AWS', ['эйдабльюэс', 'эй дабл ю эс']),
      entry('S3', [], 'acronym'),
      entry('EC2', ['иситу', 'и си ту', 'исидва']),
      entry('GCP', ['джисипи', 'джи си пи']),
      entry('Azure', ['эжур']),
      entry('Cloudflare', ['клаудфлер', 'клаудфлеер', 'клаудфлэр', 'клаудфлейр', 'клауд флер']),
      entry('Vercel', ['версел', 'версель', 'вёрсел']),
      entry('Supabase', ['супабейз', 'супабейс', 'супабэйз', 'супабаза']),
      entry('Firebase', ['файрбейз', 'файрбейс', 'фаербейз', 'фаербейс']),
      entry('VPS', ['впска', 'випиэс']),
      entry('SSH', ['эсэсэйч', 'эс эс эйч', 'эсэсаш']),
      entry('TLS', ['тиэлэс', 'ти эл эс']),
      entry('SSL', ['эсэсэл', 'эс эс эл']),
      entry('DNS', ['диэнэс', 'ди эн эс']),
      entry('Prometheus', ['прометеус']),
      entry('Grafana', ['графана']),
      entry('Datadog', ['датадог', 'дэйтадог', 'дата дог']),
      entry('Sentry', ['сентри', 'сэнтри']),
      entry('OpenTelemetry', ['опентелеметри', 'опен телеметри', 'оупентелеметри', 'opentelemetry']),
      entry('Jaeger', [], 'proper_name'),
      entry('Loki', [], 'proper_name'),
      entry('Traefik', ['траефик', 'траэфик']),
      entry('HAProxy', ['эйчэйпрокси', 'хапрокси', 'ха прокси', 'haproxy']),
      entry('Vault', ['хашикорп волт']),
      entry('Homebrew', ['хоумбрю', 'хомбрю', 'хоум брю']),
      entry('htop', ['эйчтоп', 'аштоп', 'хтоп']),
      entry('nvtop', ['энвитоп', 'нвтоп']),
      entry('ffmpeg', ['эфэфмпег', 'ффмпег', 'эф эф эм пег']),
      entry('tmux', ['тимакс', 'тмакс', 'тимукс']),
      entry('Linux', ['линукс']),
      entry('Ubuntu', ['убунту']),
      entry('macOS', ['макос', 'макось', 'мак ос', 'macos']),
      entry('Podman', ['подман', 'подмэн']),
      entry('WireGuard', ['вайргард', 'вайергард', 'вайр гард', 'wireguard']),
      entry('Tailscale', ['тейлскейл', 'тэилскейл', 'тейл скейл']),
    ],
  ),

  pack(
    'frontend-product',
    'Frontend, Design & Product',
    'Фронтенд, дизайн и продукт',
    'Web and mobile UI frameworks, design workspaces, product trackers, analytics, and testing tools.',
    'Веб- и мобильные UI-фреймворки, инструменты дизайна, трекеры задач, аналитика и тестирование.',
    [
      entry('React', ['реакт']),
      entry('Next.js', ['некстджс', 'некст джс', 'нэкстджс', 'nextjs', 'next js']),
      entry('Vite', ['витджс', 'вит джс', 'вайт джс']),
      entry('Vue', ['вьюджс', 'вью джс', 'vuejs', 'vue js']),
      entry('Nuxt', ['накст', 'нукст', 'накстджс']),
      entry('Svelte', ['свелт', 'свэлт']),
      entry('Angular', ['ангуляр', 'ангулар', 'энгуляр']),
      entry('Tailwind', ['тейлвинд', 'тайлвинд', 'тэилвинд']),
      entry('WebGL', ['вебджиэл', 'веб джи эл', 'вебгл', 'webgl']),
      entry('WebGPU', ['вебджипию', 'веб джи пи ю', 'вебгпу', 'webgpu']),
      entry('WebAssembly', ['вебассембли', 'веб ассембли', 'васм', 'webassembly']),
      entry('Canvas', [], 'term'),
      entry('Electron', ['электрон джс', 'электронджс']),
      entry('Tauri', ['таури']),
      entry('SwiftUI', ['свифтюай', 'свифт юай', 'свифтуай', 'swift ui', 'swiftui']),
      entry('Xcode', ['икскод', 'экскод', 'икс код', 'xcode']),
      entry('React Native', ['реакт нейтив', 'реакт нэйтив', 'реакт натив', 'react native']),
      entry('Flutter', ['флаттер', 'флатер']),
      entry('Figma', ['фигма']),
      entry('UniDraw', ['юнидро', 'унидро', 'юнидроу', 'юни дро', 'unidraw']),
      entry('Miro', [], 'proper_name'),
      entry('Linear', ['линеар', 'линиар']),
      entry('Jira', ['джира']),
      entry('Notion', ['ноушн', 'ноушен']),
      entry('Confluence', ['конфлюенс', 'конфлюэнс', 'конфлуенс']),
      entry('Slack', ['слак', 'слэк']),
      entry('Telegram', ['телеграм']),
      entry('Discord', ['дискорд']),
      entry('Stripe', ['страйп']),
      entry('Paywall', ['пейвол', 'пейволл', 'пэйвол', 'пэйволл']),
      entry('Webhook', ['вебхук', 'вэбхук', 'веб хук']),
      entry('PostHog', ['постхог', 'пост хог', 'posthog']),
      entry('Mixpanel', ['микспанел', 'микспанель', 'микспэнел', 'микс панель']),
      entry('Amplitude', ['амплитьюд']),
      entry('Storybook', ['сторибук', 'стори бук']),
      entry('Playwright', ['плейрайт', 'плэйрайт']),
      entry('Vitest', ['витест', 'вайтест']),
      entry('Cypress', ['сайпресс', 'сайпрес']),
      entry('ESLint', ['еслинт', 'иэслинт', 'ес линт', 'eslint']),
      entry('Prettier', ['приттиер', 'притиер', 'преттиер']),
      entry('Webpack', ['вебпак', 'вэбпак']),
      entry('Turborepo', ['турборепо', 'турбо репо']),
      entry('pnpm', ['пиэнпиэм', 'пнпм']),
      entry('Zustand', ['зустанд', 'цустанд']),
      entry('Redux', ['редакс', 'ридакс']),
    ],
  ),

  pack(
    'companies',
    'Tech Companies & Providers',
    'Техкомпании и провайдеры',
    'Major global and Russian technology companies, AI labs, hardware makers, and cloud platforms.',
    'Крупные глобальные и российские техкомпании, ИИ-лаборатории, производители железа и провайдеры.',
    [
      entry('Google', ['гугл']),
      entry('DeepMind', ['дипмайнд', 'дип майнд', 'deep mind', 'deepmind']),
      entry('Meta', [], 'proper_name'),
      entry('Apple', ['эппл', 'эпл']),
      entry('Microsoft', ['майкрософт', 'микрософт']),
      entry('Amazon', ['амазон']),
      entry('Nvidia', ['нвидиа', 'нвидия', 'энвидиа', 'энвидия']),
      entry('AMD', ['амд', 'аэмдэ', 'эйэмди']),
      entry('Intel', ['интел', 'интэл']),
      entry('Qualcomm', ['квалком', 'квалкомм', 'куалком', 'куалкомм']),
      entry('TSMC', ['тиэсэмси', 'тсмс', 'тсмц']),
      entry('JetBrains', ['джетбрейнс', 'джетбрейнз', 'джет брэйнс', 'jet brains', 'jetbrains']),
      entry('Atlassian', ['атлассиан', 'атласиан']),
      entry('Databricks', ['датабрикс', 'дэйтабрикс', 'дата брикс']),
      entry('Snowflake', ['сноуфлейк', 'сноуфлэйк', 'сноу флейк']),
      entry('OpenRouter', ['опенроутер', 'опенраутер', 'оупенроутер', 'опен роутер', 'open router', 'openrouter']),
      entry('Groq', [], 'proper_name'),
      entry('Together AI', ['тугезер аи', 'тугеза аи', 'together ai']),
      entry('Fireworks AI', ['файрворкс аи', 'фаерворкс аи', 'fireworks ai']),
      entry('Replicate', ['репликейт', 'репликэйт']),
      entry('Scale AI', ['скейл аи', 'скэйл аи', 'scale ai']),
      entry('HashiCorp', ['хашикорп', 'хаши корп', 'hashicorp']),
      entry('Palantir', ['палантир']),
      entry('Salesforce', ['сейлсфорс', 'сэйлсфорс', 'сейлзфорс']),
      entry('Oracle', ['оракл']),
      entry('SAP', [], 'acronym'),
      entry('Cisco', ['циско', 'сиско']),
      entry('IBM', ['айбиэм', 'ай би эм']),
      entry('DigitalOcean', ['диджитал оушен', 'диджиталоушен', 'диджитал оушн', 'digital ocean', 'digitalocean']),
      entry('Hetzner', ['хетцнер', 'хетзнер', 'гетцнер']),
      entry('Yandex', ['яндекс']),
      entry('Sber', ['сбер']),
      entry('GigaChat', ['гигачат', 'гига чат', 'giga chat', 'gigachat']),
      entry('T-Bank', ['т-банк', 'тбанк', 'тибанк']),
      entry('Avito', ['авито']),
      entry('Ozon', [], 'proper_name'),
      entry('Wildberries', ['вайлдберриз', 'вайлдбериз', 'вайлдберис', 'валдберис', 'валберис']),
      entry('VK', [], 'acronym'),
      entry('Selectel', ['селектел', 'селектэл']),
      entry('Timeweb', ['таймвеб', 'тайм веб', 'таймвэб']),
    ],
  ),

  pack(
    'business-product',
    'Product, Marketing & Business',
    'Продукт, маркетинг и бизнес',
    'Product metrics, growth, marketing, and startup terms (Cross-sell, LTV, CAC, CJM, OKR, Roadmap)',
    'Продуктовые метрики, маркетинг и бизнес-термины (Cross-sell, LTV, CAC, CJM, OKR, Roadmap)',
    [
      entry('Cross-sell', ['кроссел', 'кросселл', 'кросс сел', 'кросс селл', 'кросс-селл', 'cross sell', 'crosssell']),
      entry('Upsell', ['апсел', 'апселл', 'ап селл', 'ап-селл']),
      entry('Retention', ['ретеншн', 'ретеншен', 'ритеншн', 'ритеншен']),
      entry('Churn', [], 'term'),
      entry('LTV', ['элтиви', 'эл ти ви', 'лтв']),
      entry('CAC', ['сиэйси', 'си эй си']),
      entry('ROI', ['эроай', 'эр о ай']),
      entry('ROAS', ['роас']),
      entry('CTR', ['ситиар', 'си ти ар']),
      entry('CPC', ['сиписи', 'си пи си']),
      entry('CPM', ['сипиэм', 'си пи эм']),
      entry('GMV', ['джиэмви', 'джи эм ви']),
      entry('MRR', ['эмэрар', 'эм эр ар']),
      entry('ARR', ['эйэрар', 'эй эр ар']),
      entry('KPI', ['кипиай', 'кейпиай', 'ки пи ай', 'кей пи ай']),
      entry('OKR', ['окиар', 'окейар', 'оукейар', 'окей ар', 'оу кей ар']),
      entry('CRM', ['сиэрэм', 'сиарэм', 'си эр эм', 'црм', 'срм', 'црмка', 'срмка']),
      entry('ERP', ['иэрпи', 'иарпи', 'и эр пи', 'ерп']),
      entry('SaaS', ['саас', 'saas']),
      entry('B2B', ['битуби', 'би ту би', 'би-ту-би', 'би2би', 'b2b']),
      entry('B2C', ['битуси', 'би ту си', 'би-ту-си', 'би2си', 'b2c']),
      entry('MVP', ['эмвипи', 'эм ви пи', 'мвп']),
      entry('PMF', ['пиэмэф', 'пи эм эф']),
      entry('CJM', ['сиджейэм', 'си джей эм', 'сиджиэм', 'си джи эм', 'сджм']),
      entry('JTBD', ['джейтибиди', 'джей ти би ди']),
      entry('Onboarding', ['онбординг']),
      entry('Freemium', ['фримиум']),
      entry('Benchmark', ['бенчмарк', 'бэнчмарк']),
      entry('Roadmap', ['роадмап', 'роадмэп', 'родмап', 'родмэп', 'роудмап', 'роудмэп', 'роуд мэп', 'роад мап']),
      entry('Backlog', ['бэклог', 'беклог']),
      entry('Stakeholder', ['стейкхолдер', 'стэйкхолдер']),
      entry('Pitch Deck', ['питчдек', 'питч дек', 'питч-дек', 'питчдэк', 'питч дэк']),
      entry('Go-to-Market', ['гоу ту маркет', 'гоу-ту-маркет', 'го ту маркет', 'го-ту-маркет']),
      entry('North Star', ['норс стар', 'норз стар']),
      entry('Cohort', [], 'term'),
      entry('Outreach', ['аутрич', 'аут рич']),
      entry('Follow-up', ['фоллоуап', 'фолоуап', 'фоллоу ап', 'фолоу ап', 'фоллоу-ап', 'фолоу-ап', 'фоллоап', 'фолоап']),
      entry('CustDev', ['кастдев', 'кастдэв', 'каздев', 'каст дев', 'custdev']),
      entry('Unit-экономика', ['юнит экономика', 'юнит-экономика', 'юнитэкономика']),
      entry('AB-тест', ['аб тест', 'аб-тест', 'эйби тест', 'эй би тест', 'эйби-тест', 'ab тест', 'ab-тест']),
      entry('Funnel', [], 'term'),
      entry('Conversion', [], 'term'),
      entry('NPS', ['энпиэс', 'эн пи эс']),
      entry('CSAT', ['сисат', 'си сат', 'сисэт']),
      entry('HubSpot', ['хабспот', 'хаб спот', 'hubspot']),
    ],
  ),

  pack(
    'finance-crypto',
    'Finance, Investing & Crypto',
    'Финансы, инвестиции и крипто',
    'Finance, banking, VC, and crypto terms (EBITDA, Cashflow, IPO, SWIFT, ETF, Bitcoin, USDT)',
    'Финансы, банкинг, венчур и крипто (EBITDA, Cashflow, IPO, SWIFT, ETF, Bitcoin, USDT)',
    [
      entry('EBITDA', ['ебитда', 'ибитда', 'эбитда', 'ебида', 'ибида', 'ebitda']),
      entry('Cashflow', ['кешфлоу', 'кэшфлоу', 'кеш флоу', 'кэш флоу', 'кешфло', 'кэшфло']),
      entry('IPO', ['айпио', 'ай пи о']),
      entry('Cap Table', ['каптейбл', 'кэптейбл', 'кап тейбл', 'кэп тейбл', 'кэптэйбл']),
      entry('Valuation', ['валюэйшн', 'валюейшн', 'вэльюэйшн', 'вельюэйшн', 'валюэйшен']),
      entry('Runway', [], 'term'),
      entry('Burn Rate', ['бёрнрейт', 'бернрейт', 'бёрн рейт', 'берн рейт', 'бёрнрэйт', 'бернрэйт']),
      entry('Fintech', ['финтех']),
      entry('SWIFT', [], 'acronym'),
      entry('SEPA', [], 'acronym'),
      entry('IBAN', ['айбан', 'айбэн']),
      entry('KYC', ['кейвайси', 'кей вай си', 'кьювайси']),
      entry('AML', ['эйэмэл', 'эй эм эл']),
      entry('Compliance', ['комплаенс', 'комплайнс']),
      entry('Escrow', ['эскроу', 'ескроу']),
      entry('ETF', ['итиэф', 'и ти эф', 'етф']),
      entry('NASDAQ', ['насдак', 'наздак', 'nasdaq']),
      entry('MOEX', ['моекс', 'моэкс', 'moex']),
      entry('Bitcoin', ['биткоин', 'биткойн']),
      entry('Ethereum', ['эфириум', 'этериум']),
      entry('USDT', ['юсдт', 'юэсдити', 'ю эс ди ти', 'юсдти', 'usdt']),
      entry('USDC', ['юсдс', 'юэсдиси', 'ю эс ди си', 'юсдси', 'usdc']),
      entry('DeFi', ['дефай', 'дифай', 'дэфаи', 'defi']),
      entry('Web3', ['веб3', 'вэб3', 'веб три', 'веб-три', 'web3']),
      entry('MetaMask', ['метамаск', 'мета маск', 'meta mask', 'metamask']),
      entry('Binance', ['бинанс', 'байнанс']),
      entry('Bybit', ['байбит', 'бай бит']),
      entry('TON', [], 'acronym'),
      entry('TradingView', ['трейдингвью', 'трейдинг вью', 'трэйдингвью', 'трэйдинг вью', 'trading view', 'tradingview']),
      entry('Bloomberg', ['блумберг']),
      entry('PayPal', ['пейпал', 'пэйпал', 'пей пал', 'пайпал', 'paypal']),
      entry('Revolut', ['револют']),
      entry('Wise', [], 'proper_name'),
      entry('Solana', ['солана']),
      entry('Coinbase', ['коинбейс', 'коинбейз', 'коинбэйс', 'коинбэйз', 'койнбейс', 'койнбейз', 'коин бейс']),
      entry('Due Diligence', ['дью дилидженс', 'дьюдилидженс', 'дью-дилидженс', 'дьюдилиженс', 'дью дилиженс']),
      entry('Term Sheet', ['термшит', 'тёрмшит', 'терм шит', 'тёрм шит', 'терм-шит']),
      entry('P&L', ['пиэнэл', 'пи эн эл', 'пиэндэл', 'пи энд эл']),
      entry('S&P 500', ['эс энд пи пятьсот', 'сипи пятьсот', 'сипи500', 'sp500']),
      entry('Stablecoin', ['стейблкоин', 'стэйблкоин', 'стейблкойн', 'стейбл коин']),
    ],
  ),

  pack(
    'content-media',
    'Design, Media & Content',
    'Дизайн, медиа и контент',
    'Social platforms, creative suites, video & design terms (YouTube, Photoshop, DaVinci, Blender, Mockup)',
    'Соцсети, видео, графика и дизайн (YouTube, Photoshop, DaVinci, Blender, Mockup)',
    [
      entry('YouTube', ['ютуб', 'ютьюб', 'ю туб', 'youtube']),
      entry('TikTok', ['тикток', 'тик ток', 'тик-ток', 'tiktok', 'tik tok']),
      entry('Instagram', ['инстаграм']),
      entry('LinkedIn', ['линкедин', 'линкдин', 'линкт ин', 'линкд ин', 'linkedin']),
      entry('Reddit', ['реддит', 'редит']),
      entry('Medium', [], 'proper_name'),
      entry('Substack', ['сабстек', 'сабстэк', 'сабстак']),
      entry('Behance', ['биханс', 'бихэнс', 'беханс']),
      entry('Dribbble', ['дрибл', 'дриббл']),
      entry('Pinterest', ['пинтерест', 'пинтэрэст']),
      entry('Canva', [], 'proper_name'),
      entry('Photoshop', ['фотошоп']),
      entry('Illustrator', [], 'proper_name'),
      entry('After Effects', ['афтер эффектс', 'афтерэффектс', 'афтер ефектс']),
      entry('Premiere Pro', ['премьер про', 'примьер про', 'премьера про', 'premiere pro']),
      entry('DaVinci Resolve', ['давинчи резолв', 'да винчи резолв', 'давинчи резольв', 'да винчи резольв', 'davinci resolve']),
      entry('Blender', [], 'proper_name'),
      entry('Cinema 4D', ['синема 4д', 'синема 4d', 'синема четыре д', 'синема фор ди', 'cinema 4d']),
      entry('CapCut', ['капкат', 'кэпкат', 'кап кат', 'кэп кат', 'cap cut', 'capcut']),
      entry('OBS Studio', ['обс студио', 'оубиэс студио', 'обс студия', 'obs studio']),
      entry('Twitch', ['твич']),
      entry('Spotify', ['спотифай']),
      entry('Apple Music', ['эппл мьюзик', 'эпл мьюзик', 'эппл мюзик', 'эпл мюзик', 'apple music']),
      entry('Podcast', [], 'term'),
      entry('Thumbnail', ['тамбнейл', 'тамбнэйл', 'самбнейл', 'самбнэйл', 'тумбнейл']),
      entry('Storytelling', ['сторителлинг', 'сторителинг']),
      entry('Copywriting', ['копирайтинг']),
      entry('Brandbook', ['брендбук', 'брэндбук']),
      entry('Mockup', ['мокап']),
      entry('Wireframe', ['вайрфрейм', 'вайрфрэйм', 'уайрфрейм']),
      entry('Prototype', [], 'term'),
      entry('Design System', [], 'term'),
      entry('Auto Layout', ['автолейаут', 'авто лейаут', 'аутолейаут', 'ауто лейаут']),
      entry('Dark Mode', ['даркмод', 'дарк мод']),
      entry('Motion Design', ['моушн дизайн', 'моушен дизайн', 'моушн-дизайн', 'моушен-дизайн']),
      entry('Framer', ['фреймер', 'фрэймер']),
      entry('Webflow', ['вебфлоу', 'вэбфлоу', 'веб флоу', 'webflow']),
      entry('Lightroom', ['лайтрум', 'лайт рум']),
      entry('Procreate', ['прокриэйт', 'прокриейт', 'прокрейт']),
      entry('SoundCloud', ['саундклауд', 'саунд клауд', 'sound cloud', 'soundcloud']),
    ],
  ),

  pack(
    'everyday-apps',
    'Everyday Apps & Devices',
    'Сервисы, гаджеты и работа',
    'Daily apps, Apple/Google ecosystem, and communication tools (MacBook, iCloud, Zoom, Gmail, Obsidian, Raycast)',
    'Повседневные приложения и устройства (MacBook, iCloud, Zoom, Gmail, Obsidian, Raycast)',
    [
      entry('iPhone', ['айфон', 'iphone']),
      entry('iPad', ['айпад', 'айпэд', 'ipad']),
      entry('MacBook', ['макбук', 'мак бук', 'mac book', 'macbook']),
      entry('AirPods', ['эйрподс', 'эирподс', 'аирподс', 'эйр подс', 'air pods', 'airpods']),
      entry('Apple Watch', ['эппл вотч', 'эпл вотч', 'эппл воч', 'эпл воч', 'эппл уотч', 'apple watch']),
      entry('iCloud', ['айклауд', 'ай клауд', 'icloud']),
      entry('Face ID', ['фейс айди', 'фэйс айди', 'фейсайди', 'фэйсайди', 'face id', 'faceid']),
      entry('App Store', ['аппстор', 'апп стор', 'эппстор', 'эпп стор', 'апстор', 'ап стор', 'app store', 'appstore']),
      entry('Google Play', ['гугл плей', 'гугл плэй', 'гуглплей', 'google play']),
      entry('Google Drive', ['гугл драйв', 'google drive']),
      entry('Google Docs', ['гугл докс', 'гуглдокс', 'google docs']),
      entry('Google Sheets', ['гугл шитс', 'гуглшитс', 'google sheets']),
      entry('Google Calendar', ['гугл календарь', 'google calendar']),
      entry('Gmail', ['джимейл', 'джимэйл', 'гмейл', 'гмэйл', 'gmail']),
      entry('WhatsApp', ['ватсап', 'вотсап', 'ватсапп', 'вотсапп', 'ватцап', 'вотцап', 'whatsapp']),
      entry('Zoom', [], 'proper_name'),
      entry('Google Meet', ['гугл мит', 'гуглмит', 'google meet']),
      entry('Microsoft Teams', ['майкрософт тимс', 'микрософт тимс', 'майкрософт тимз', 'microsoft teams']),
      entry('FaceTime', ['фейстайм', 'фэйстайм', 'фейс тайм', 'face time', 'facetime']),
      entry('Airbnb', ['эйрбиэнби', 'аирбиэнби', 'эйрбнб', 'аирбнб', 'эрбнб', 'эрбиэнби', 'airbnb']),
      entry('Booking', [], 'proper_name'),
      entry('Uber', ['убер']),
      entry('Netflix', ['нетфликс', 'нэтфликс']),
      entry('Steam', ['стим']),
      entry('PlayStation', ['плейстейшн', 'плейстейшен', 'плэйстейшн', 'плэйстейшен', 'плей стейшн', 'play station', 'playstation']),
      entry('Nintendo', ['нинтендо', 'нинтэндо']),
      entry('Kindle', ['киндл']),
      entry('Obsidian', ['обсидиан']),
      entry('Raycast', ['рейкаст', 'рэйкаст', 'рей каст']),
      entry('Chrome', [], 'proper_name'),
      entry('Safari', [], 'proper_name'),
      entry('Firefox', ['файрфокс', 'фаерфокс', 'файерфокс']),
      entry('1Password', ['ванпасворд', 'ван пасворд', 'ванпассворд', 'ван пассворд', '1password']),
      entry('Bitwarden', ['битварден', 'битворден', 'бит варден']),
      entry('iMac', ['аймак', 'imac']),
      entry('Apple Pay', ['эппл пей', 'эпл пей', 'эппл пэй', 'эпл пэй', 'apple pay']),
      entry('Dropbox', ['дропбокс', 'дроп бокс']),
      entry('OneDrive', ['вандрайв', 'ван драйв', 'уандрайв', 'one drive', 'onedrive']),
      entry('Outlook', ['аутлук']),
      entry('Xbox', ['иксбокс', 'икс бокс', 'xbox']),
    ],
  ),
]);

const PACK_BY_ID = new Map(PRESET_PACKS.map(item => [item.id, item]));

export function listPresetPacks() {
  return PRESET_PACKS.map(({ id, name, nameRu, description, descriptionRu, entries }) => ({
    id,
    name,
    nameRu,
    description,
    descriptionRu,
    count: entries.length,
  }));
}

export function presetEntriesByPack() {
  return Object.fromEntries(PRESET_PACKS.map(selected => [selected.id, selected.entries]));
}

export function getPresetCanonicalMap() {
  const map = new Map();
  for (const selected of PRESET_PACKS) {
    for (const item of selected.entries) {
      const key = termKey(item.canonical);
      if (!map.has(key)) {
        map.set(key, {
          packId: selected.id,
          canonical: item.canonical,
          aliases: item.aliases,
          kind: item.kind,
        });
      }
    }
  }
  return map;
}

export function getPresetItems(packIds = 'all') {
  let selectedPacks;
  if (packIds === 'all') {
    selectedPacks = PRESET_PACKS;
  } else if (Array.isArray(packIds)) {
    const seenPacks = new Set();
    selectedPacks = [];
    for (const id of packIds) {
      if (typeof id !== 'string' || !PACK_BY_ID.has(id)) {
        fail('INVALID_PRESET', `Unknown preset pack: ${String(id)}`);
      }
      if (!seenPacks.has(id)) {
        seenPacks.add(id);
        selectedPacks.push(PACK_BY_ID.get(id));
      }
    }
  } else {
    fail('INVALID_PRESET', 'packIds must be "all" or an array of preset pack ids');
  }

  const seenCanonicals = new Set();
  const seenAliases = new Set();
  const items = [];

  for (const selected of selectedPacks) {
    for (const item of selected.entries) {
      const canonicalKey = termKey(item.canonical);
      if (seenCanonicals.has(canonicalKey)) continue;
      seenCanonicals.add(canonicalKey);

      const aliases = [];
      for (const alias of item.aliases) {
        const aliasKey = foldText(alias);
        if (seenAliases.has(aliasKey)) continue;
        seenAliases.add(aliasKey);
        aliases.push(alias);
      }

      items.push({
        scope: { global: true },
        canonical: item.canonical,
        aliases,
        kind: aliases.length ? 'correction' : item.kind,
        status: 'confirmed',
        evidenceStrength: 'user_edit',
        sourceRefs: [`preset:${selected.id}`],
      });
    }
  }

  return items;
}

const SYNTHETIC_PREFIXES = Object.freeze([
  ['Kube', 'куб'],
  ['Proto', 'прото'],
  ['Hyper', 'хайпер'],
  ['Chrono', 'хроно'],
  ['Vortex', 'вортекс'],
  ['Vector', 'вектор'],
  ['Metric', 'метрик'],
  ['Neural', 'нейрал'],
  ['Quantum', 'квантум'],
  ['Strato', 'страто'],
  ['Helio', 'хелио'],
  ['Cypher', 'сайфер'],
  ['Nexus', 'нексус'],
  ['Flux', 'флакс'],
  ['Apex', 'апекс'],
  ['Orbit', 'орбит'],
  ['Velo', 'вело'],
  ['Synth', 'синт'],
  ['Aero', 'аэро'],
  ['Nova', 'нова'],
  ['Pyro', 'пиро'],
  ['Cryo', 'крио'],
  ['Omni', 'омни'],
  ['Tera', 'тера'],
  ['Peta', 'пета'],
  ['Exa', 'экза'],
  ['Zetta', 'зетта'],
  ['Nano', 'нано'],
  ['Pico', 'пико'],
  ['Quark', 'кварк'],
  ['Axion', 'аксион'],
  ['Baryon', 'барион'],
  ['Photon', 'фотон'],
  ['Gluon', 'глюон'],
  ['Cortex', 'кортекс'],
  ['Aether', 'эфир'],
]);

const SYNTHETIC_SUFFIXES = Object.freeze([
  ['Mesh', 'меш'],
  ['Shard', 'шард'],
  ['Forge', 'фордж'],
  ['Vault', 'волт'],
  ['Loom', 'лум'],
  ['Relay', 'релей'],
  ['Spire', 'спайр'],
  ['Grid', 'грид'],
  ['Gate', 'гейт'],
  ['Flow', 'флоу'],
  ['Core', 'кор'],
  ['Link', 'линк'],
  ['Dock', 'док'],
  ['Sync', 'синк'],
  ['Wave', 'вейв'],
  ['Node', 'нод'],
  ['Cast', 'каст'],
  ['Beam', 'бим'],
  ['Rack', 'рэк'],
  ['Pipe', 'пайп'],
  ['Stack', 'стек'],
  ['Scale', 'скейл'],
  ['Pulse', 'пульс'],
  ['Craft', 'крафт'],
  ['Labs', 'лабс'],
  ['Base', 'бейз'],
  ['Store', 'стор'],
  ['Trace', 'трейс'],
  ['Graph', 'граф'],
  ['Proxy', 'прокси'],
]);

const SYNTHETIC_TIERS = Object.freeze([
  ['', ''],
  ['DB', 'дб'],
  ['MQ', 'мкью'],
  ['AI', 'аи'],
  ['OS', 'ос'],
  ['VM', 'вм'],
  ['IO', 'айо'],
  ['Kit', 'кит'],
  ['Hub', 'хаб'],
  ['Ops', 'опс'],
]);

function toBenchmarkEntry(item, index) {
  const validated = validateCandidate(item);
  return {
    id: `bench-${String(index + 1).padStart(4, '0')}`,
    scope: { global: true },
    canonical: validated.canonical,
    aliases: [...validated.aliases],
    kind: validated.kind,
    status: 'confirmed',
    evidenceStrength: validated.evidenceStrength,
    sourceRefs: [...validated.sourceRefs],
    risk: validated.risk,
    createdAt: BENCHMARK_TIMESTAMP,
    updatedAt: BENCHMARK_TIMESTAMP,
  };
}

/**
 * Builds a deterministic vocabulary of exact size `targetCount` for benchmarking
 * and stress testing (e.g. 20, 200, 1000). Starts from PRESET_PACKS and appends
 * collision-free synthetic IT entries when `targetCount` exceeds preset count.
 */
export function buildBenchmarkVocabulary(targetCount) {
  if (!Number.isSafeInteger(targetCount) || targetCount < 0 || targetCount > 10000) {
    fail('INVALID_BENCHMARK', 'targetCount must be an integer between 0 and 10000');
  }
  if (targetCount === 0) return [];

  const presetItems = getPresetItems('all');
  const entries = [];
  const usedCanonicals = new Set();
  const usedAliases = new Set();

  const register = (item) => {
    const canonicalKey = termKey(item.canonical);
    if (usedCanonicals.has(canonicalKey) || !safeTerm(item.canonical)) return false;
    const foldedAliases = [];
    for (const alias of item.aliases) {
      const aliasKey = foldText(alias);
      if (!safeTerm(alias) || usedAliases.has(aliasKey) || foldedAliases.includes(aliasKey)) return false;
      foldedAliases.push(aliasKey);
    }
    usedCanonicals.add(canonicalKey);
    for (const aliasKey of foldedAliases) usedAliases.add(aliasKey);
    entries.push(toBenchmarkEntry(item, entries.length));
    return true;
  };

  for (const item of presetItems) {
    if (entries.length >= targetCount) return entries;
    register(item);
  }

  for (const [tierLat, tierCyr] of SYNTHETIC_TIERS) {
    for (const [prefixLat, prefixCyr] of SYNTHETIC_PREFIXES) {
      for (const [suffixLat, suffixCyr] of SYNTHETIC_SUFFIXES) {
        if (entries.length >= targetCount) return entries;
        if (prefixLat === suffixLat) continue;
        const canonical = `${prefixLat}${suffixLat}${tierLat}`;
        const cyrAlias = `${prefixCyr}${suffixCyr}${tierCyr}`;
        const latAlias = canonical.toLowerCase();
        const aliases = latAlias !== canonical ? [cyrAlias, latAlias] : [cyrAlias];
        register({
          scope: { global: true },
          canonical,
          aliases,
          kind: 'correction',
          status: 'confirmed',
          evidenceStrength: 'user_edit',
          sourceRefs: ['preset:synthetic'],
        });
      }
    }
  }

  return entries;
}

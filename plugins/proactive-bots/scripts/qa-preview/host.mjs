import { readFile, mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const deps = resolve(process.argv[2] || '.');
const { build } = createRequire(join(deps, 'package.json'))('esbuild');
// Point DOTS_QA_PACKAGE at a second checkout to run the same harness there.
const plugin = process.env.DOTS_QA_PACKAGE
  ? pathToFileURL(resolve(process.env.DOTS_QA_PACKAGE) + '/')
  : new URL('../../', import.meta.url);
const readClient = () => readFile(new URL('client.js', plugin), 'utf8');
const [shell, style, client] = await Promise.all([
  readFile(new URL('shell.js', import.meta.url), 'utf8'),
  readFile(new URL('shell.css', import.meta.url), 'utf8'),
  readClient(),
]);
const bundle = await build({
  stdin: { contents: shell, resolveDir: deps }, bundle: true,
  write: false, format: 'iife', define: { 'process.env.NODE_ENV': '"production"' },
});
const dataDir = await mkdtemp(join(tmpdir(), 'dots-ui-'));
// Opt-in local synthetic previews, read only through the same fixed-name
// validation as the product. No model files or user recordings.
const sampleIds = new Set(['local-qwen3-tts-0.6b']);
if (process.argv.includes('--voices')) {
  const { speechExamples, speechExample } = await import(new URL('core/voice-call/tts/examples.js', plugin));
  const path = join(dataDir, '.local/share/dsh-proactive-bots/silero-ru-v5.6/examples');
  await mkdir(path, { recursive:true, mode:0o700 });
  for (const { id, engineId } of await speechExamples()) {
    if (engineId !== 'local-silero-v5' || !/^ru-[a-z]+$/.test(id)) continue;
    const { audioBase64 } = await speechExample(id);
    await writeFile(join(path, id + '.mp3'), Buffer.from(audioBase64, 'base64'), { mode:0o600, flag:'wx' });
    sampleIds.add(engineId);
  }
}
process.env.HOME = dataDir;
for (const key of Object.keys(process.env)) if (key.startsWith('DSH_')) delete process.env[key];
const { createProactiveBotsRuntime, buildFollowBaseline } = await import(new URL('index.js', plugin));
const { frames } = await import(new URL('core/transport/follow.js', plugin));
const routes = new Map();
let providerCalls = 0;
export const countProviderCalls = () => providerCalls;
const models = {
  'deepseek-official': ['deepseek-flash'],
  'qwen-token-plan-individual': ['qwen3.8-flash', 'qwen4-max'],
  'zai': ['glm-5.3-flash', 'glm-5.4'],
};
const ctx = {
  get(name) { return this[name]; },
  on() { return () => {}; },
  tools: { register() { return () => {}; }, getAll() { return []; } },
  connection: { fetch: { register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } } },
  llm: {
    listProviders: () => Object.keys(models),
    listModels: name => models[name].map(id => ({ id, supportsImages: true })),
    prepareCall: async () => ({
      async *stream({ system } = {}) {
        providerCalls++;
        await delay(800);
        if (process.argv.includes('--selection') && typeof system === 'string' && system.includes('Only the selected excerpts')) {
          yield { type: 'text-delta', text: process.argv.includes('--english')
            ? 'Demo reply. Open “What the bot saw” below to check which messages you selected.'
            : 'Демоответ. Откройте «Что видел бот» под ответом, чтобы сверить выбранные сообщения.' };
          yield { type: 'usage', usage: { inputTokens: 140, outputTokens: 24 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        if (typeof system === 'string' && system.includes('owner_question')) {
          yield { type: 'text-delta', text: 'Тестовый ответ. Временный диалог работает.' };
          yield { type: 'usage', usage: { inputTokens: 72, outputTokens: 13 } };
          return;
        }
        yield { type: 'text-delta', text: '{"mode":"direct"}\n**Проверка связи** прошла успешно.\n\n' };
        await delay(250);
        yield { type: 'text-delta', text: '1. Сообщение получено.\n2. Ответ сохранён в тестовом чате.' };
        yield { type: 'usage', usage: { inputTokens: 72, outputTokens: 32 } };
      },
    }),
  },
};
const runtime = await createProactiveBotsRuntime(ctx, {
  dataDir, skipDefaultPrimeBootstrap: process.argv.includes('--empty'),
}, {
  ...(process.argv.includes('--alert-preview') ? { clock: () => new Date('2026-03-08T10:00:00Z') } : {}),
  env: {}, dbPath: ':memory:', forensicJsonlPath: null,
  fetchImpl: async () => { throw new Error('Offline preview'); },
});

// Picker fixtures only. Calls on the preview server stay on Web Speech.
if (process.argv.includes('--voices') || process.argv.includes('--all-tracks')) {
  const list = runtime.ttsRouter.listEngines.bind(runtime.ttsRouter);
  runtime.ttsRouter.listEngines = async options => {
    const catalog = await list(options);
    return { ...catalog, engines:catalog.engines.map(engine => sampleIds.has(engine.id)
      ? { ...engine, configured:true, available:true, ramCheck:{ allowed:true } } : engine) };
  };
}
if (process.argv.includes('--web-evidence')) {
  const { seedWebEvidence } = await import('./web-evidence.mjs');
  await seedWebEvidence(runtime, process.argv.includes('--english'));
}
if (process.argv.includes('--gallery')) {
  const { seedGallery } = await import('./scenario.mjs');
  await seedGallery(runtime, plugin, {
    english: process.argv.includes('--english'), questions: process.argv.includes('--questions'),
  });
}
const shellBundle = bundle.outputFiles[0].text;
const follow = signal => frames(runtime.eventBus, () => buildFollowBaseline(runtime), signal);
async function dispose() {
  try { await runtime.dispose(); }
  finally { await rm(dataDir, { recursive: true, force: true }); }
}
export { deps, plugin, routes, client, readClient, shellBundle, style, follow, runtime, dispose };

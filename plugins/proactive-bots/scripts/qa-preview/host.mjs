import { readFile, mkdtemp, rm } from 'node:fs/promises';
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
  env: {}, dbPath: ':memory:', forensicJsonlPath: null,
  fetchImpl: async () => { throw new Error('Offline preview'); },
});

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

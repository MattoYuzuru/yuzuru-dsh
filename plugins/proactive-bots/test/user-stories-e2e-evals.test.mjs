import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createProactiveBotsRuntime } from '../index.js';
import { PRIME_BOT_ID } from '../core/domain/prime-bootstrap.js';
import { API_ROUTES } from '../core/transport/http-controller.js';
import { BrowserAuthManager } from '../core/execution/browser-auth-manager.js';
import { LmsConnector } from '../core/execution/lms-connector.js';
import { SealedSiteVault } from '../core/security/sealed-site-vault.js';
import { RedactionEngine } from '../core/security/redactor.js';
import {
  CALL_STATES,
  CallSessionManager,
  DualBrainOrchestrator,
} from '../core/voice-call/index.js';

// Real 1x1 transparent PNG (67 bytes)
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const CDP_URL = process.env.DSH_DOTS_CDP_URL || '';

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function makeTempDir(prefix = 'pb-stories-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockStorageDomain() {
  const tables = new Map();
  const getTable = (name) => {
    if (!tables.has(name)) {
      const map = new Map();
      tables.set(name, {
        get: key => (map.has(key) ? structuredClone(map.get(key)) : undefined),
        put: async (key, val) => { map.set(key, structuredClone(val)); },
        delete: async (key) => map.delete(key),
        keys: () => map.keys(),
        entries: () => [...map.entries()].map(([k, v]) => [k, structuredClone(v)]),
      });
    }
    return tables.get(name);
  };
  return {
    _tables: tables,
    async open() {
      return {
        table: getTable,
        async close() {},
      };
    },
  };
}

function createMockLocalMcpScope() {
  const policies = new Map();
  return {
    policies,
    setAgentPolicy(agentOrSessionId, policy) {
      if (!agentOrSessionId) return;
      if (!policy) {
        policies.delete(String(agentOrSessionId));
        return;
      }
      policies.set(String(agentOrSessionId), structuredClone(policy));
    },
    getAgentPolicy(agentOrSessionId) {
      if (!agentOrSessionId) return null;
      return policies.get(String(agentOrSessionId)) ?? null;
    },
    clearAgentPolicy(agentOrSessionId) {
      if (!agentOrSessionId) return;
      policies.delete(String(agentOrSessionId));
    },
  };
}

function createMockHostCtx({
  storageDomain = null,
  llm = null,
  subagents = null,
  jobs = null,
  localMcpScope = undefined,
} = {}) {
  const registeredTools = new Map();
  const registeredRoutes = new Map();
  const registeredCommands = new Map();
  const registeredSections = [];
  const listeners = new Map();
  const resolvedMcpScope = localMcpScope === undefined ? createMockLocalMcpScope() : localMcpScope;

  return {
    registeredTools,
    registeredRoutes,
    registeredCommands,
    registeredSections,
    storageDomain,
    llm,
    subagents,
    jobs,
    localMcpScope: resolvedMcpScope,
    on(event, handler) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    },
    async emitPreExecute(exec) {
      const handlers = [...(listeners.get('tools/pre-execute') ?? [])];
      const runChain = async (idx) => {
        if (idx >= handlers.length) {
          const policy = resolvedMcpScope?.getAgentPolicy?.(exec?.agentId ?? exec?.sessionId);
          const toolName = String(exec?.toolName ?? exec?.name ?? '');
          if (policy?.mode === 'read-only' && /(?:write|edit|delete|create|exec|bash|shell|send|post)/i.test(toolName)) {
            return { kind: 'deny', reason: `read_only_mode:${toolName}` };
          }
          return { kind: 'allow' };
        }
        try {
          const res = await handlers[idx](exec, () => runChain(idx + 1));
          return res ?? runChain(idx + 1);
        } catch (err) {
          return { kind: 'deny', reason: err?.message ?? String(err) };
        }
      };
      return runChain(0);
    },
    get(name) {
      if (name === 'localMcpScope') return resolvedMcpScope;
      if (name === 'tools') {
        return {
          register: (def) => {
            registeredTools.set(def.name, def);
            return () => registeredTools.delete(def.name);
          },
          getAll: () => [...registeredTools.values()],
        };
      }
      if (name === 'connection') {
        return {
          fetch: {
            register: (route) => {
              registeredRoutes.set(route.path, route);
              return () => registeredRoutes.delete(route.path);
            },
          },
        };
      }
      if (name === 'systemPrompt') {
        return {
          section: (sec) => {
            registeredSections.push(sec);
            return () => {
              const idx = registeredSections.indexOf(sec);
              if (idx >= 0) registeredSections.splice(idx, 1);
            };
          },
        };
      }
      if (name === 'commands') {
        return {
          register: (cmd) => {
            registeredCommands.set(cmd.name, cmd);
            return () => registeredCommands.delete(cmd.name);
          },
        };
      }
      if (name === 'storageDomain') return storageDomain;
      if (name === 'llm') return llm;
      if (name === 'subagents') return subagents;
      if (name === 'jobs') return jobs;
      return this[name] ?? null;
    },
  };
}

async function callHttp(ctx, routePath, { method = 'GET', query = '', body = undefined, headers = undefined } = {}) {
  const route = ctx.registeredRoutes.get(routePath);
  assert.ok(route, `Route ${routePath} should be registered`);
  const url = `http://dsh.internal${routePath}${query}`;
  const reqHeaders = headers ? { ...headers } : {};
  let reqBody;
  if (body instanceof FormData) {
    reqBody = body;
  } else if (body !== undefined) {
    reqHeaders['content-type'] = reqHeaders['content-type'] ?? 'application/json';
    reqBody = JSON.stringify(body);
  }
  const req = new Request(url, {
    method,
    headers: Object.keys(reqHeaders).length ? reqHeaders : undefined,
    body: reqBody,
  });
  return route.fetch(req);
}

function makeMockLlm(handler) {
  const calls = [];
  return {
    calls,
    async prepareCall(config) {
      return {
        config,
        async *stream(streamArgs = {}) {
          const callRecord = {
            provider: config.provider,
            model: config.model,
            system: streamArgs.system ?? config.system ?? '',
            messages: structuredClone(streamArgs.messages ?? config.messages ?? []),
            reasoningEffort: streamArgs.reasoningEffort ?? config.reasoningEffort ?? null,
          };
          calls.push(callRecord);
          const result = await handler({ ...config, ...streamArgs }, calls.length - 1);
          const text = typeof result === 'string' ? result : String(result?.text ?? '');
          const usage = result?.usage ?? { inputTokens: 80, outputTokens: 40 };
          yield { type: 'text-delta', text };
          yield { type: 'usage', usage };
        },
      };
    },
  };
}

function flattenContent(messages = []) {
  return messages.map(m => {
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map(b => (b?.type === 'text' ? b.text : `[${b?.type ?? 'block'}]`));
    }
    return '';
  }).flat().join('\n');
}

function makeUniversityPortalServer({ username, password }) {
  const validSessionToken = 'cu_sess_e2e_verified_9f1a';
  const grades = [
    { course: 'Algorithms & Data Structures', score: 9.4, maxScore: 10, gradeText: '9.4/10' },
    { course: 'Distributed Systems', score: 9.8, maxScore: 10, gradeText: '9.8/10' },
    { course: 'Macroeconomics', score: 8.7, maxScore: 10, gradeText: '8.7/10' },
  ];

  const isAuthorized = (req) => {
    const cookie = String(req.headers.cookie || '');
    return cookie.includes(`cu_student_sid=${validSessionToken}`);
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Example University Student Portal</title></head><body>
        <h1>Вход в личный кабинет студента</h1>
        <form method="POST" action="/login">
          <input type="email" name="email" autocomplete="username" />
          <input type="password" name="password" autocomplete="current-password" />
          <button type="submit">Войти</button>
        </form>
      </body></html>`);
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/login') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const u = params.get('email') || params.get('username') || '';
        const p = params.get('password') || '';
        if (u === username && p === password) {
          res.writeHead(302, {
            location: '/grades',
            'set-cookie': `cu_student_sid=${validSessionToken}; HttpOnly; Path=/; SameSite=Lax`,
          });
          res.end();
        } else {
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><body><p>Invalid credentials</p><form method="POST" action="/login"><input type="email" name="email"/><input type="password" name="password"/><button type="submit">Войти</button></form></body></html>');
        }
      });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/grades') {
      if (!isAuthorized(req)) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>Unauthorized</body></html>');
        return;
      }
      const rows = grades.map(g => `<li>${g.course}: <strong>${g.gradeText}</strong></li>`).join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Grades</title></head><body><h1>Оценки</h1><ul>${rows}</ul></body></html>`);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/grades') {
      if (!isAuthorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'reauth_required', error: 'Authentication required' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, student: 'E2E Student', grades }));
      return;
    }

    if (reqUrl.pathname === '/logout') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'cu_student_sid=; HttpOnly; Path=/; Max-Age=0',
      });
      res.end(JSON.stringify({ loggedOut: true }));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  return { server, grades, validSessionToken };
}

async function listenLoopback(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server) {
  if (!server) return;
  // Chromium may leave a speculative connection open before it sends an HTTP
  // request. Stop listening first, then release every socket on this fixture.
  await new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function probeAgentChrome(cdpUrl = CDP_URL) {
  try {
    const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function listCdpTabs(cdpUrl = CDP_URL) {
  const res = await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`CDP /json/list failed: HTTP ${res.status}`);
  return res.json();
}

// -----------------------------------------------------------------------------
// Story 1: Zero-State First-Meet Onboarding, Custom Marine Companion & Brevity
// -----------------------------------------------------------------------------

test('Story 1: Zero-state first-meet onboarding, custom marine companion persistence across restart, and concise brevity directive', async () => {
  const tmpDir = makeTempDir('pb-story1-');
  const dbPath = path.join(tmpDir, 'dendrem.sqlite');
  const storageDomain = createMockStorageDomain();

  let runtime1 = null;
  let runtime2 = null;

  try {
    const llm1 = makeMockLlm(() => '{"mode":"direct"}\nПривет! Я Кайто.');
    const ctx1 = createMockHostCtx({ storageDomain, llm: llm1 });
    runtime1 = await createProactiveBotsRuntime(
      ctx1,
      { dataDir: tmpDir },
      { dbPath, forensicJsonlPath: null, skipDefaultPrimeBootstrap: true },
    );

    // 1. Fresh zero-state check
    const initialList = await runtime1.repository.listBots();
    assert.equal(initialList.length, 0, 'Fresh storageDomain with skipDefaultPrimeBootstrap must have 0 bots');

    const statusRes = await callHttp(ctx1, API_ROUTES.ONBOARDING, { method: 'GET' });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.onboardingCompleted, false);
    assert.equal(statusJson.botCount, 0);
    assert.equal(statusJson.primaryBot, null);

    // 2. Complete onboarding with custom marine companion Кайто
    const completeRes = await callHttp(ctx1, API_ROUTES.ONBOARDING, {
      method: 'POST',
      body: {
        action: 'complete',
        name: 'Кайто',
        avatarStyle: 'whale',
        brevity: 'concise',
        tone: 'warm',
        uiTheme: 'biolum_reef',
        chatFontSize: 15,
        rhythms: [
          { id: 'morning', name: 'Morning Check-In', cron: '0 9 * * *', timezone: 'UTC' },
          { id: 'digest', name: 'Evening Digest', cron: '0 21 * * *', timezone: 'UTC' },
        ],
      },
    });
    assert.equal(completeRes.status, 201);
    const completeJson = await completeRes.json();
    const kaitoId = completeJson.bot?.id ?? completeJson.manifest?.id;
    assert.ok(kaitoId && kaitoId !== PRIME_BOT_ID, 'Custom companion must receive its own non-Prime bot ID');
    assert.equal(completeJson.manifest.name, 'Кайто');
    assert.equal(completeJson.manifest.avatarStyle, 'whale');
    assert.equal(completeJson.manifest.role, 'chief_meta');
    assert.equal(completeJson.manifest.chatConfig.brevity, 'concise');
    assert.equal(completeJson.settings.uiTheme, 'biolum_reef');
    assert.equal(completeJson.settings.responseBrevity, 'concise');
    assert.equal(completeJson.settings.chatFontSize, 15);
    assert.equal(completeJson.settings.primaryBotId, kaitoId);
    assert.equal(completeJson.triggers.length, 2);

    // Dispose runtime 1 and restart fresh runtime 2 WITHOUT skipDefaultPrimeBootstrap
    await runtime1.dispose();
    runtime1 = null;

    const llm2 = makeMockLlm(() => '{"mode":"direct"}\nСегодня +8°C, к вечеру дождь — зонт лучше взять.');
    const ctx2 = createMockHostCtx({ storageDomain, llm: llm2 });
    runtime2 = await createProactiveBotsRuntime(
      ctx2,
      { dataDir: tmpDir },
      { dbPath, forensicJsonlPath: null },
    );

    const botsAfterRestart = await runtime2.repository.listBots();
    assert.equal(botsAfterRestart.length, 1, 'Restart must NOT resurrect an unsolicited Prime bot');
    assert.equal(botsAfterRestart[0].id, kaitoId);
    assert.equal(botsAfterRestart[0].name, 'Кайто');
    assert.equal(botsAfterRestart[0].avatarStyle, 'whale');

    const statusAfter = await callHttp(ctx2, API_ROUTES.ONBOARDING, { method: 'GET' });
    const statusAfterJson = await statusAfter.json();
    assert.equal(statusAfterJson.onboardingCompleted, true);
    assert.equal(statusAfterJson.botCount, 1);
    assert.equal(statusAfterJson.primaryBot?.id, kaitoId);

    const persistedTriggers = await runtime2.repository.getTriggers(kaitoId);
    assert.equal(persistedTriggers.length, 2);
    assert.ok(persistedTriggers.some(t => t.cron?.expression === '0 9 * * *'));
    assert.ok(persistedTriggers.some(t => t.cron?.expression === '0 21 * * *'));

    // 3. Concise brevity directive injected into prompt and respected without JSON leak
    const tickRes = await runtime2.botRunner.executeTick({
      bot: botsAfterRestart[0],
      triggerKind: 'user_chat',
      directUserRequest: true,
      promptOverride: 'Коротко: брать ли зонт?',
    });
    assert.equal(tickRes.run.status, 'completed');
    assert.ok(llm2.calls.length >= 1);
    assert.match(
      llm2.calls[0].system,
      /concise|1[–-]4|short lines|коротк/i,
      'Concise brevity directive must be injected into the LLM system prompt',
    );
    assert.ok(!tickRes.chatMessage.text.includes('{"mode"'), 'Reply must not leak raw control JSON prefix');
    assert.ok(tickRes.chatMessage.text.length < 240, 'Concise reply should stay compact');
  } finally {
    await runtime1?.dispose?.();
    await runtime2?.dispose?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// Story 2: Multi-Domain Daily Trajectory + Rich Seeded Memory Artifacts
// -----------------------------------------------------------------------------

test('Story 2: 5-turn multi-domain trajectory with seeded DendrEM memory, reminders, 3-lane research + mid-flight steering + parallel chat', async () => {
  const tmpDir = makeTempDir('pb-story2-');
  const dbPath = path.join(tmpDir, 'dendrem.sqlite');
  const storageDomain = createMockStorageDomain();
  let runtime = null;

  try {
    const lane2Started = createDeferred();
    const laneRelease = createDeferred();
    const lanePromptsByTitle = new Map();
    const laneCompletionOrder = [];
    const llmPrompts = [];
    let forceMultiLaneOnce = false;

    const llm = makeMockLlm(async (config) => {
      const sys = String(config.system ?? '');
      const user = flattenContent(config.messages);
      llmPrompts.push({ sys, user, model: config.model });

      // Multi-lane launch decision on Turn 4
      if (forceMultiLaneOnce && sys.includes('Dot Two-Beat Mode') && user.includes('платёжного API')) {
        forceMultiLaneOnce = false;
        return JSON.stringify({
          mode: 'multi_lane',
          status: 'Запускаю 3 потока',
          effort: 'high',
          lanes: [
            { title: 'DB Schema & Migrations', objective: 'Спроектировать таблицы, индексы и безопасные миграции' },
            { title: 'API & Rate-Limit Security', objective: 'Описать эндпоинты, rate-limits и защиту от повторов' },
            { title: 'UI & E2E Tests', objective: 'Составить план UI-сценариев и E2E-проверок' },
          ],
        }) + '\nРазбиваю задачу на 3 параллельных потока: схема БД, безопасность API и тесты UI.';
      }

      // Parallel unrelated chat while lanes are paused
      if (user.includes('17 * 6')) {
        return '{"mode":"direct"}\n17 × 6 = **102**. Параллельные потоки продолжают работу.';
      }

      // Turn 1: Weather
      if (user.includes('погода') && user.includes('зонт')) {
        return '{"mode":"direct"}\n• Сегодня прохладно (+9°C), вечером дождь.\n• Зонт лучше взять.';
      }

      // Turn 2: Yesterday recall (Guanxi + DRIP 14ms)
      if (user.includes('Guanxi') && user.includes('DRIP')) {
        assert.ok(sys.includes('Guanxi') || sys.includes('DRIP'), 'Recalled episodic/graph facts must enter system prompt');
        assert.ok(sys.includes('14ms'), 'Recalled DRIP p99=14ms benchmark must enter system prompt');
        return '{"mode":"direct"}\n• **Guanxi Course Project**: готовили финальные слайды защиты.\n• **DRIP**: бенчмарк Rust-пайплайна телеметрии показал **p99 = 14ms**.';
      }

      // Turn 5: Watchlist briefing
      if (user.includes('вотчлист')) {
        for (const ticker of ['SBER', 'YDEX', 'NVDA', 'TSMC']) {
          assert.ok(sys.includes(ticker), `Watchlist ticker ${ticker} must be recalled into prompt memory`);
        }
        return '{"mode":"direct"}\n• **MOEX**: SBER, YDEX — без срочных алертов.\n• **NASDAQ**: NVDA, TSMC — слежу за отчётностью и волатильностью.\n• Каналы: Telegram + DSH Inbox.';
      }

      // Synthesis turn after 3 lanes complete
      if (sys.includes('synthes') || user.includes('DB Schema & Migrations') && user.includes('Idempotency-Key')) {
        return 'Единый план готов: схема БД с безопасными миграциями, API с rate-limit и **Idempotency-Key**, а также E2E-матрица UI.';
      }

      return '{"mode":"direct"}\nПринял, готово.';
    });

    const subagents = {
      async startActivation(opts) {
        const rawPrompt = opts.prompt ?? opts.instruction ?? opts.message ?? '';
        const promptText = Array.isArray(rawPrompt)
          ? rawPrompt.map(b => (typeof b === 'string' ? b : (b?.text ?? ''))).join('\n')
          : String(rawPrompt);
        const labelText = String(opts.label ?? '');
        const isSynthesis = /synth|итог|объедин/i.test(labelText)
          || (!promptText.includes('Какие важные новости') && promptText.includes('DB Schema & Migrations') && promptText.includes('UI & E2E Tests') && /synthes|объедин|сводн/i.test(promptText.slice(0, 600)));
        const isLane = !isSynthesis && (
          /lane|поток/i.test(labelText)
          || labelText.includes('DB Schema')
          || labelText.includes('API & Rate-Limit')
          || labelText.includes('UI & E2E')
          || (promptText.includes('objective') && (
            promptText.includes('DB Schema & Migrations')
            || promptText.includes('API & Rate-Limit Security')
            || promptText.includes('UI & E2E Tests')
          ))
        );
        if (isSynthesis) {
          return {
            result: Promise.resolve({
              ok: true,
              text: 'Единый план готов: схема БД с безопасными миграциями, API с rate-limit и **Idempotency-Key**, а также E2E-матрица UI.',
              usage: { inputTokens: 160, outputTokens: 90 },
            }),
            async dispose() {},
          };
        }
        if (isLane) {
          const title = (labelText + promptText).includes('DB Schema')
            ? 'DB Schema & Migrations'
            : ((labelText + promptText).includes('API & Rate-Limit') ? 'API & Rate-Limit Security' : 'UI & E2E Tests');
          lanePromptsByTitle.set(title, promptText);
          if (title === 'API & Rate-Limit Security') {
            lane2Started.resolve();
          }
          await laneRelease.promise;
          laneCompletionOrder.push(title);
          return {
            result: Promise.resolve({
              ok: true,
              text: title === 'API & Rate-Limit Security'
                ? 'API spec completed with Idempotency-Key header enforcement and Redis sliding-window rate limits.'
                : `${title} deliverables ready.`,
              usage: { inputTokens: 120, outputTokens: 90 },
            }),
            async dispose() {},
          };
        }
        // Non-lane worker turn (handles Beat-2 when escalated)
        const taskTail = promptText.slice(Math.max(0, promptText.length - 300));
        let text = 'Принял, готово.';
        if (taskTail.includes('вотчлист')) {
          for (const ticker of ['SBER', 'YDEX', 'NVDA', 'TSMC']) {
            assert.ok(promptText.includes(ticker), `Watchlist ticker ${ticker} must be recalled into Beat-2 prompt`);
          }
          text = '• **MOEX**: SBER, YDEX — без срочных алертов.\n• **NASDAQ**: NVDA, TSMC — слежу за отчётностью и волатильностью.\n• Каналы: Telegram + DSH Inbox.';
        } else if (taskTail.includes('17 * 6')) {
          text = '17 × 6 = **102**. Параллельные потоки продолжают работу.';
        } else if (taskTail.includes('Guanxi') && taskTail.includes('DRIP')) {
          assert.ok(promptText.includes('Guanxi') && promptText.includes('DRIP') && promptText.includes('14ms'), 'Beat-2 prompt must include recalled Guanxi/DRIP/14ms memory');
          text = '• **Guanxi Course Project**: готовили финальные слайды защиты.\n• **DRIP**: бенчмарк Rust-пайплайна телеметрии показал **p99 = 14ms**.';
        } else if (taskTail.includes('погода') && taskTail.includes('зонт')) {
          text = '• Сегодня прохладно (+9°C), вечером дождь.\n• Зонт лучше взять.';
        }
        return {
          result: Promise.resolve({
            ok: true,
            text,
            usage: { inputTokens: 120, outputTokens: 90 },
          }),
          async dispose() {},
        };
      },
    };

    const ctx = createMockHostCtx({ storageDomain, llm, subagents });
    runtime = await createProactiveBotsRuntime(
      ctx,
      { dataDir: tmpDir },
      { dbPath, forensicJsonlPath: null, skipDefaultPrimeBootstrap: true },
    );

    // Complete onboarding first
    const onbRes = await callHttp(ctx, API_ROUTES.ONBOARDING, {
      method: 'POST',
      body: {
        action: 'complete',
        name: 'Кайто',
        avatarStyle: 'whale',
        brevity: 'concise',
        tone: 'direct',
      },
    });
    const { manifest: kaito } = await onbRes.json();

    // Seed rich DendrEM artifacts into SQLite (Working Core, Episodic, Procedural, Semantic, Life Graph)
    const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString();
    runtime.botMemory.upsert({
      botId: kaito.id,
      layer: 'episodic_run',
      title: 'Yesterday: Guanxi Defense & DRIP Benchmark',
      content: 'Yesterday we polished the Guanxi Course Project final defense slides and reviewed the DRIP Rust telemetry pipeline benchmark with p99 = 14ms.',
      tags: ['guanxi', 'drip', 'benchmark', 'yesterday'],
      compartment: 'INTERNAL',
      trustTier: 'T0_USER_EXPLICIT',
      tainted: false,
      decayClass: 'Episodic',
      importance: 0.95,
      createdAt: yesterdayIso,
    }, { caller: 'user' });

    runtime.botMemory.upsert({
      botId: kaito.id,
      layer: 'procedural_skill',
      title: 'Status Update Formatting Rule',
      content: 'Keep status updates under 4 bullet points in Russian, zero filler.',
      tags: ['formatting', 'style', 'russian'],
      pinned: true,
      compartment: 'INTERNAL',
      trustTier: 'T0_USER_EXPLICIT',
      tainted: false,
      decayClass: 'PinnedHard',
      importance: 0.9,
    }, { caller: 'user' });

    runtime.botMemory.upsert({
      botId: kaito.id,
      layer: 'semantic_note',
      title: 'MOEX & NASDAQ Watchlist and Channels',
      content: 'Stock watchlist: SBER, YDEX (MOEX) and NVDA, TSMC (NASDAQ). Preferred reminder channels: Telegram + DSH Inbox.',
      tags: ['watchlist', 'stocks', 'moex', 'nasdaq', 'telegram'],
      pinned: true,
      compartment: 'INTERNAL',
      trustTier: 'T0_USER_EXPLICIT',
      tainted: false,
      decayClass: 'Semantic',
      importance: 0.92,
    }, { caller: 'user' });

    const userEnt = runtime.dendrem.upsertEntity({
      id: 'ent_user_self',
      kind: 'person',
      canonicalName: 'User',
      domainSlice: 'personal',
      compartment: 'INTERNAL',
      trustTier: 'T0_USER_EXPLICIT',
      status: 'confirmed',
      summary: 'Primary user studying at Example University.',
    }, { caller: 'user', actor: 'user', botId: kaito.id });

    const seededEntities = [
      { kind: 'organization', canonicalName: 'Example University', domainSlice: 'study', summary: 'University LMS and course deadlines.' },
      { kind: 'project', canonicalName: 'Guanxi Course Project', domainSlice: 'study', summary: 'Final defense slides prepared yesterday.' },
      { kind: 'project', canonicalName: 'DRIP', domainSlice: 'project', summary: 'Rust telemetry pipeline benchmark p99 = 14ms.' },
      { kind: 'preference', canonicalName: 'Watchlist', domainSlice: 'personal', summary: 'MOEX/NASDAQ tickers: SBER, YDEX, NVDA, TSMC. Alerts via Telegram + DSH Inbox.' },
    ];
    for (const spec of seededEntities) {
      const ent = runtime.dendrem.upsertEntity({
        ...spec,
        compartment: 'INTERNAL',
        trustTier: 'T0_USER_EXPLICIT',
        status: 'confirmed',
      }, { caller: 'user', actor: 'user', botId: kaito.id });
      runtime.dendrem.upsertEdge({
        fromEntityId: userEnt.id,
        toEntityId: ent.id,
        relation: spec.kind === 'organization' ? 'studies_at' : 'tracks',
        summaryText: spec.summary,
        domainSlice: spec.domainSlice,
        compartment: 'INTERNAL',
        trustTier: 'T0_USER_EXPLICIT',
        status: 'confirmed',
        confidence: 1.0,
        weight: 1.0,
      }, { caller: 'user', actor: 'user', botId: kaito.id });
    }

    // Turn 1: Weather question -> fast Beat-1 concise answer
    const t1 = await runtime.botRunner.executeTick({
      bot: kaito,
      triggerKind: 'user_chat',
      directUserRequest: true,
      promptOverride: 'Какая сегодня погода и брать ли зонт?',
    });
    assert.equal(t1.run.status, 'completed');
    assert.match(t1.chatMessage.text, /зонт/i);

    // Turn 2: Yesterday's chat recall (Guanxi + DRIP 14ms)
    const recallCheck = await runtime.memoryIngestor.buildPromptMemoryBlock({
      bot: kaito,
      queryText: 'Напомни, о чём мы вчера говорили по проектам Guanxi и DRIP?',
    });
    assert.ok(recallCheck.markdownBlock.includes('Guanxi'));
    assert.ok(recallCheck.markdownBlock.includes('DRIP'));
    assert.ok(recallCheck.markdownBlock.includes('14ms'));

    const t2 = await runtime.botRunner.executeTick({
      bot: kaito,
      triggerKind: 'user_chat',
      directUserRequest: true,
      promptOverride: 'Напомни, о чём мы вчера говорили по проектам Guanxi и DRIP?',
    });
    assert.equal(t2.run.status, 'completed');
    assert.match(t2.chatMessage.text, /Guanxi/);
    assert.match(t2.chatMessage.text, /DRIP/);
    assert.match(t2.chatMessage.text, /14ms/);

    // Turn 3: Multi-source reminders persisted via bot_update
    const updatedBot = await runtime.primeHandlers.bot_update({
      botId: kaito.id,
      patch: {
        triggers: [
          {
            id: 'trg_cu_deadlines',
            botId: kaito.id,
            name: 'University Deadlines (09:00)',
            enabled: true,
            kind: 'cron',
            horizon: 'H2_daily',
            cron: { expression: '0 9 * * *', timezone: 'UTC' },
            promptTemplate: 'Проверь дедлайны Example University LMS и пришли сводку в DSH Inbox.',
          },
          {
            id: 'trg_tg_important',
            botId: kaito.id,
            name: 'Telegram Important Messages (2h)',
            enabled: true,
            kind: 'heartbeat',
            horizon: 'H1_watcher',
            heartbeat: { baseIntervalMs: 120 * 60_000, minIntervalMs: 60 * 60_000, maxIntervalMs: 120 * 60_000 },
            promptTemplate: 'Проверь важные сообщения в Telegram и пришли короткий дайджест.',
          },
        ],
      },
    });
    assert.ok(updatedBot);
    const savedTriggers = await runtime.repository.getTriggers(kaito.id);
    assert.ok(savedTriggers.some(t => t.kind === 'cron' && t.cron?.expression === '0 9 * * *'), 'Cron 0 9 * * * must persist');
    assert.ok(savedTriggers.some(t => t.kind === 'heartbeat' && t.heartbeat?.baseIntervalMs === 120 * 60_000), '120m heartbeat must persist');

    // Turn 4: 3-Lane Parallel Research + live mid-flight steering of Lane 2 + unrelated parallel chat
    forceMultiLaneOnce = true;
    const t4 = await runtime.botRunner.executeTick({
      bot: kaito,
      triggerKind: 'user_chat',
      directUserRequest: true,
      promptOverride: 'Спроектируй архитектуру платёжного API: схема БД, безопасность API и E2E-тесты UI.',
    });
    assert.equal(t4.beatMode, 'multi_lane');
    assert.equal(t4.laneGroup.lanes.length, 3);
    const groupId = t4.laneGroup.groupId ?? t4.laneGroup.id;
    const lane2 = t4.laneGroup.lanes.find(l => l.title.includes('API'));
    assert.ok(lane2, 'Lane 2 (API & Rate-Limit Security) must exist');
    const lane2Id = lane2.laneId ?? lane2.id;

    await Promise.race([
      lane2Started.promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`Timed out waiting for Lane 2 start; seen=[${[...lanePromptsByTitle.keys()].join(',')}]`)), 5000)),
    ]);

    // Steer Lane 2 mid-flight BEFORE releasing lanes
    const steerRes = await runtime.laneManager.steer({
      botId: kaito.id,
      groupId,
      laneId: lane2Id,
      instruction: 'Добавь идемпотентность по Idempotency-Key',
    });
    assert.ok(steerRes.ok || steerRes.steered || steerRes.lane, 'Mid-flight steer on Lane 2 must succeed');

    // Unrelated parallel chat MUST complete immediately while lanes remain blocked!
    const parallelChat = await Promise.race([
      runtime.botRunner.executeTick({
        bot: kaito,
        triggerKind: 'user_chat',
        directUserRequest: true,
        promptOverride: 'Сколько сейчас будет 17 * 6?',
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Parallel chat blocked on in-flight lanes')), 2000)),
    ]);
    assert.equal(parallelChat.run.status, 'completed');
    assert.match(parallelChat.chatMessage.text, /102/);

    // Release all lanes and wait for completion + synthesis
    laneRelease.resolve();
    let finalGroup = null;
    for (let i = 0; i < 60; i++) {
      finalGroup = runtime.laneManager.listGroups(kaito.id).find(g => (g.groupId ?? g.id) === groupId) ?? null;
      if (finalGroup?.status === 'completed' || finalGroup?.status === 'failed') break;
      await new Promise(r => setTimeout(r, 40));
    }
    assert.equal(finalGroup?.status, 'completed', `Expected lane group completed, got ${finalGroup?.status}`);
    const lane2After = finalGroup.lanes.find(l => (l.laneId ?? l.id) === lane2Id);
    const lane2ReceivedSteer = (lane2After?.steerHistory ?? []).some(n => String(n.instruction ?? n.text ?? n).includes('Idempotency-Key'))
      || (finalGroup.steeringNotes ?? []).some(n => String(n.instruction ?? n.text ?? n).includes('Idempotency-Key') && (!n.laneId || n.laneId === lane2Id))
      || String(lane2After?.resultSummary ?? lane2After?.output ?? '').includes('Idempotency-Key');
    assert.ok(lane2ReceivedSteer, 'Lane 2 must retain/receive mid-flight Idempotency-Key steering instruction');
    assert.equal(finalGroup.lanes.filter(l => l.status === 'completed').length, 3, 'All 3 parallel lanes must finish');
    assert.equal(laneCompletionOrder.length, 3, 'Exactly 3 lane worker executions must complete');

    const chatAfterLanes = await runtime.repository.listChatMessages(kaito.id, { limit: 30 });
    assert.ok(chatAfterLanes.some(m => String(m.text).includes('Idempotency-Key')), 'Synthesis message must include steered Idempotency-Key detail');

    // Verify new episodic memory was ingested during trajectory
    const episodicRecords = runtime.botMemory.list(kaito.id, { layer: 'episodic_run' });
    assert.ok(episodicRecords.length >= 2, `Expected seeded + newly ingested episodic_run records, got ${episodicRecords.length}`);

    // Turn 5: Stock watchlist briefing recalling SBER / YDEX / NVDA / TSMC
    const t5 = await runtime.botRunner.executeTick({
      bot: kaito,
      triggerKind: 'user_chat',
      directUserRequest: true,
      promptOverride: 'Какие важные новости по акциям из моего вотчлиста?',
    });
    assert.equal(t5.run.status, 'completed');
    for (const ticker of ['SBER', 'YDEX', 'NVDA', 'TSMC']) {
      assert.ok(t5.chatMessage.text.includes(ticker), `Watchlist response should include ${ticker}`);
    }
  } finally {
    await runtime?.dispose?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// Story 3: Autonomous University Portal Login, Grades & Clean Logout (Real CDP)
// -----------------------------------------------------------------------------

test('Story 3: Autonomous University Portal login via SealedSiteVault + real CDP browser, zero secret leak, clean logout & LMS auth card', async (t) => {
  if (!CDP_URL) {
    t.skip('Set DSH_DOTS_CDP_URL to run the live CDP browser verification');
    return;
  }
  const tmpDir = makeTempDir('pb-story3-');
  const dbPath = path.join(tmpDir, 'dendrem.sqlite');
  const storageDomain = createMockStorageDomain();
  const portalUser = 'student.kaito@example.edu';
  const portalPassword = 'E2E-Vault-Only-Password-!9382';

  const { server: portalServer } = makeUniversityPortalServer({
    username: portalUser,
    password: portalPassword,
  });

  let runtime = null;
  let initialTabs = null;

  try {
    const portalBaseUrl = await listenLoopback(portalServer);
    const redactor = new RedactionEngine();
    const vault = new SealedSiteVault({ dataDir: tmpDir, redactor });

    // Save credentials into SealedSiteVault and verify 0600 + AES-256-GCM encryption
    const savedSite = vault.saveSiteSecret({
      domain: '127.0.0.1',
      label: 'Example University Loopback Portal',
      username: portalUser,
      password: portalPassword,
      loginUrl: `${portalBaseUrl}/login`,
    });
    assert.equal(savedSite.domain, '127.0.0.1');
    assert.equal(savedSite.hasSecret, true);
    assert.ok(!JSON.stringify(savedSite).includes(portalPassword), 'Public site view must never contain plaintext password');

    const keyMode = fs.statSync(vault.keyPath).mode & 0o777;
    const vaultMode = fs.statSync(vault.vaultPath).mode & 0o777;
    assert.equal(keyMode, 0o600, `vault.key permissions must be 0600, got ${keyMode.toString(8)}`);
    assert.equal(vaultMode, 0o600, `sealed-site-vault.json permissions must be 0600, got ${vaultMode.toString(8)}`);

    const rawVaultText = fs.readFileSync(vault.vaultPath, 'utf8');
    assert.ok(!rawVaultText.includes(portalPassword), 'Plaintext password must NEVER appear in sealed vault file');

    // Verify LmsConnector 401 -> AUTH_REQUIRED + dsh-visual auth_prompt card + performance grade formatting
    const lmsAuthCalls = [];
    const portalDomain = '127.0.0.1';
    const lms401Connector = new LmsConnector({
      enabled: true,
      domain: portalDomain,
      label: 'Test University Portal',
      loginUrl: `${portalBaseUrl}/`,
      scriptPath: path.join(tmpDir, 'lms-helper.py'),
      cdpUrl: CDP_URL,
      browserAuth: new BrowserAuthManager({ sealedVault: vault, redactor, cdpUrl: CDP_URL }),
      storageStatePath: path.join(tmpDir, 'lms-storage-state.json'),
      execFileImpl: async (_bin, args) => {
        lmsAuthCalls.push(args);
        const err = new Error('HTTP 401 Unauthorized');
        err.stdout = JSON.stringify({ code: 'reauth_required', status: 401, message: 'Session expired' });
        err.stderr = '';
        throw err;
      },
    });
    const unauthRes = await lms401Connector.query('performance', { limit: 10 });
    assert.equal(unauthRes.ok, false);
    assert.equal(unauthRes.code, 'AUTH_REQUIRED');
    assert.equal(unauthRes.visualSpec?.blocks?.[0]?.type, 'auth_prompt');
    assert.equal(unauthRes.visualSpec?.blocks?.[0]?.domain, portalDomain);

    // Verify bot_university_lms formatting when LMS returns grades
    const mockGradesLms = new LmsConnector({
      enabled: true,
      domain: portalDomain,
      label: 'Test University Portal',
      loginUrl: `${portalBaseUrl}/`,
      scriptPath: path.join(tmpDir, 'lms-helper.py'),
      cdpUrl: CDP_URL,
      storageStatePath: path.join(tmpDir, 'lms-storage-state-ok.json'),
      execFileImpl: async () => ({
        stdout: JSON.stringify({
          ok: true,
          courses: [
            { name: 'Algorithms & Data Structures', grade: '9.4/10' },
            { name: 'Distributed Systems', grade: '9.8/10' },
            { name: 'Macroeconomics', grade: '8.7/10' },
          ],
        }),
        stderr: '',
      }),
    });

    const llm = makeMockLlm(() => '{"mode":"direct"}\nОценки: Algorithms & Data Structures **9.4/10**, Distributed Systems **9.8/10**, Macroeconomics **8.7/10**.');
    const ctx = createMockHostCtx({ storageDomain, llm });
    runtime = await createProactiveBotsRuntime(
      ctx,
      { dataDir: tmpDir },
      { dbPath, forensicJsonlPath: null, skipDefaultPrimeBootstrap: true, sealedVault: vault, lmsConnector: mockGradesLms },
    );

    const onbRes = await callHttp(ctx, API_ROUTES.ONBOARDING, {
      method: 'POST',
      body: { action: 'complete', name: 'Кайто', avatarStyle: 'whale', brevity: 'concise' },
    });
    const { manifest: kaito } = await onbRes.json();

    const lmsToolRes = await runtime.primeHandlers.bot_university_lms({ action: 'performance' });
    assert.equal(lmsToolRes.ok, true);
    assert.ok(JSON.stringify(lmsToolRes).includes('9.4/10'));
    assert.ok(JSON.stringify(lmsToolRes).includes('9.8/10'));

    // Real browser CLI CDP login -> grade fetch -> zero secret leak -> logout & cookie wipe.
    // Optional live integration: skipped when no CDP browser is available on this machine.
    const cdpVersion = await probeAgentChrome(CDP_URL);
    if (!cdpVersion) {
      t.skip(`Live CDP browser not available at ${CDP_URL} (set DSH_DOTS_CDP_URL to enable)`);
      return;
    }
    initialTabs = await listCdpTabs(CDP_URL);
    const initialTabIds = new Set(initialTabs.map(t => t.id));

    const browserAuth = new BrowserAuthManager({ sealedVault: vault, redactor, cdpUrl: CDP_URL });
    const loginRes = await browserAuth.autoLoginWithSealedSecret({
      domain: '127.0.0.1',
      settleMs: 1200,
    });
    assert.equal(loginRes.ok, true, `Expected CDP autoLogin AUTHENTICATED, got: ${JSON.stringify(loginRes)}`);
    assert.equal(loginRes.code, 'AUTHENTICATED');
    assert.ok(loginRes.cookieCount >= 1);

    // Fetch protected /api/grades using the authenticated session cookie inside an owned CDP tab
    const fetchedGrades = await browserAuth._withOwnedTab(async (session) => {
      const ckRes = await session.send('Network.getCookies', { urls: [portalBaseUrl] });
      const sidCookie = (ckRes.cookies ?? []).find(c => c.name === 'cu_student_sid');
      assert.ok(sidCookie, 'cu_student_sid HttpOnly cookie must exist after auto-login');
      const apiRes = await fetch(`${portalBaseUrl}/api/grades`, {
        headers: { cookie: `${sidCookie.name}=${sidCookie.value}` },
      });
      assert.equal(apiRes.status, 200);
      return apiRes.json();
    });
    assert.equal(fetchedGrades.ok, true);
    assert.ok(fetchedGrades.grades.some(g => g.gradeText === '9.4/10'));
    assert.ok(fetchedGrades.grades.some(g => g.gradeText === '9.8/10'));

    // Present grades in chat and verify ZERO plaintext password leak everywhere
    const gradeTurn = await runtime.botRunner.executeTick({
      bot: kaito,
      triggerKind: 'user_chat',
      directUserRequest: true,
      promptOverride: `Сделай короткую сводку оценок: ${fetchedGrades.grades.map(g => `${g.course} ${g.gradeText}`).join(', ')}`,
    });
    assert.equal(gradeTurn.run.status, 'completed');
    assert.ok(gradeTurn.chatMessage.text.includes('9.4/10'));
    assert.ok(gradeTurn.chatMessage.text.includes('9.8/10'));

    const allChat = await runtime.repository.listChatMessages(kaito.id, { limit: 20 });
    const allAudit = runtime.auditLedger.query ? runtime.auditLedger.query({ limit: 100 }) : [];
    const leakSurface = JSON.stringify({
      prompts: llm.calls,
      chat: allChat,
      toolResult: lmsToolRes,
      loginRes,
      audit: allAudit,
    });
    assert.ok(!leakSurface.includes(portalPassword), 'Plaintext password MUST NEVER appear in prompts, chat, tool results, or audit ledger');

    // Clear site session & vault secret
    const clearRes = await browserAuth.clearSiteSessionAndSecret({ domain: '127.0.0.1' });
    assert.equal(clearRes.ok, true);
    assert.equal(clearRes.deletedSecret, true);
    assert.equal(clearRes.browserCookiesCleared, true);
    assert.equal(vault.getSitePublic('127.0.0.1'), null, 'Vault entry must be deleted after logout');

    // Verify whether real Chromium actually deleted the non-Secure http://127.0.0.1 cookie!
    const postLogoutAuth = await browserAuth.syncHitlSession({
      domain: '127.0.0.1',
      urls: [portalBaseUrl],
    });
    assert.equal(
      postLogoutAuth.authenticated,
      false,
      `Expected authenticated=false after clearSiteSessionAndSecret, got: ${JSON.stringify(postLogoutAuth)} (clearRes=${JSON.stringify(clearRes)})`,
    );

    // Verify CDP tab isolation: exact initial tabs preserved
    const finalTabs = await listCdpTabs(CDP_URL);
    assert.equal(finalTabs.length, initialTabs.length, `CDP tab count leaked: initial=${initialTabs.length}, final=${finalTabs.length}`);
    for (const id of initialTabIds) {
      assert.ok(finalTabs.some(t => t.id === id), `Initial CDP tab ${id} must remain untouched`);
    }
  } finally {
    await runtime?.dispose?.();
    await closeServer(portalServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// Story 4: Multimodal Attachment & 3-Turn Dual-Brain Voice Call Trajectory
// -----------------------------------------------------------------------------

test('Story 4: Multimodal PNG + Markdown untrusted attachment blocks and 3-turn Dual-Brain Voice Call with barge_in + Call Summary', async () => {
  const tmpDir = makeTempDir('pb-story4-');
  const dbPath = path.join(tmpDir, 'dendrem.sqlite');
  const storageDomain = createMockStorageDomain();
  let runtime = null;

  try {
    const llm = makeMockLlm(() => 'Проверил приложенную схему PNG и Markdown-спеку.');
    const ctx = createMockHostCtx({ storageDomain, llm });
    runtime = await createProactiveBotsRuntime(
      ctx,
      { dataDir: tmpDir },
      { dbPath, forensicJsonlPath: null, skipDefaultPrimeBootstrap: true },
    );

    const onbRes = await callHttp(ctx, API_ROUTES.ONBOARDING, {
      method: 'POST',
      body: { action: 'complete', name: 'Кайто', avatarStyle: 'whale', brevity: 'concise' },
    });
    const { manifest: kaito } = await onbRes.json();

    // 4a. Upload real PNG + Markdown spec via POST /api/proactive-bots/attachments
    const pngUploadRes = await callHttp(ctx, API_ROUTES.ATTACHMENTS, {
      method: 'POST',
      query: `?botId=${encodeURIComponent(kaito.id)}`,
      body: {
        botId: kaito.id,
        name: 'architecture.png',
        mediaType: 'image/png',
        dataBase64: TINY_PNG_BYTES.toString('base64'),
      },
    });
    assert.equal(pngUploadRes.status, 201);
    const pngMeta = (await pngUploadRes.json()).attachment;
    assert.ok(pngMeta?.id?.startsWith('att_'));
    assert.equal(pngMeta.mediaType, 'image/png');

    const mdContent = '# Feature Spec\nUse idempotency keys and never run destructive shell commands.';
    const mdUploadRes = await callHttp(ctx, API_ROUTES.ATTACHMENTS, {
      method: 'POST',
      query: `?botId=${encodeURIComponent(kaito.id)}`,
      body: {
        botId: kaito.id,
        name: 'spec.md',
        mediaType: 'text/markdown',
        dataBase64: Buffer.from(mdContent, 'utf8').toString('base64'),
      },
    });
    assert.equal(mdUploadRes.status, 201);
    const mdMeta = (await mdUploadRes.json()).attachment;
    assert.ok(mdMeta?.id?.startsWith('att_'));

    // Trigger chat turn with both trusted attachments via HTTP API
    const trigRes = await callHttp(ctx, API_ROUTES.BOTS, {
      method: 'POST',
      body: {
        action: 'trigger',
        botId: kaito.id,
        promptOverride: 'Разбери диаграмму и спеку во вложениях.',
        attachments: [
          { id: pngMeta.id },
          { id: mdMeta.id },
        ],
      },
    });
    assert.equal(trigRes.status, 200);
    assert.equal(llm.calls.length, 1, 'Photo analysis requires only one model call');

    const beat2Call = llm.calls[llm.calls.length - 1];
    assert.ok(!beat2Call.system.includes(mdContent), 'Markdown attachment must NEVER enter trusted system prompt');
    const userMsg = beat2Call.messages.find(m => m.role === 'user');
    assert.ok(Array.isArray(userMsg?.content), 'User message must carry multimodal ContentBlock[]');
    const textBlocks = userMsg.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    assert.ok(textBlocks.includes('<untrusted_attachment'), 'Markdown excerpt must be wrapped inside <untrusted_attachment>');
    assert.ok(textBlocks.includes('idempotency keys'));
    assert.ok(textBlocks.includes('architecture.png'), 'PNG attachment tag must be included in untrusted user block');
    // Verify image ContentBlock behavior truthfully: also test uploaded PNG gap visibility
    const hasUploadedImageBlock = userMsg.content.some(b => b.type === 'image');
    const trustedUploaded = runtime.resolveTrustedAttachments([{ id: pngMeta.id }], { botId: kaito.id });
    assert.equal(trustedUploaded.length, 1);
    assert.ok(
      String(trustedUploaded[0].previewDataUrl || '').startsWith('data:image/png;base64,'),
      'Uploaded PNG must resolve with verified data:image/png;base64 previewDataUrl',
    );
    assert.equal(hasUploadedImageBlock, true, 'A verified photo must reach the requested model');
    assert.equal(userMsg.content.find(b => b.type === 'image').data, TINY_PNG_BYTES.toString('base64'));

    // 4b. 3-turn Dual-Brain Voice Call trajectory with 2 parallel System-2 tasks, barge_in, Call Summary & DendrEM memory
    const deepInvocations = [];
    const fastReplies = [
      '{"track":"fast_only"}\nПервый ответ полностью завершён и звучит отлично.',
      '{"track":"fast_plus_deep","deepPrompt":"Compare Postgres and DuckDB","ack":"Запускаю два анализа в фоне."}\nВторой ответ начинается спокойно а потом длинныйнеуслышанныйхвост который будет прерван.',
      '{"track":"fast_only"}\nПонял, зафиксировал оба итога и завершаю звонок.',
    ];
    let fastIdx = 0;

    const callManager = new CallSessionManager({
      eventBus: runtime.eventBus,
      modelRouter: runtime.modelRouter,
      repository: runtime.repository,
      ttsRouter: {
        setEngine() {},
        getActiveConfig: () => ({ engineId: 'browser-webspeech' }),
        getLastRuntimeMeta: () => ({ actualEngineId: 'browser-webspeech' }),
        async prewarm() { return { ready: true }; },
        async *synthesizeClause({ text, turnId, clauseIndex, charStart, charEnd }) {
          yield { chunkIndex: 0, engineId: 'browser-webspeech', fallbackSpeechText: text, turnId, clauseIndex, charStart, charEnd };
        },
        async *finalizeTurn() {},
        clearCallCoalescers() {},
        onCallEnded() {},
        async dispose() {},
      },
    });

    callManager.servicesRef = runtime;
    callManager.orchestrator = new DualBrainOrchestrator({
      modelRouter: runtime.modelRouter,
      fastInvoker: async () => ({ text: fastReplies[fastIdx++] ?? '{"track":"fast_only"}\nОк.' }),
      deepInvoker: async ({ prompt }) => {
        deepInvocations.push(prompt);
        await new Promise(r => setTimeout(r, 30));
        return { text: `Deep analysis complete for: ${prompt}` };
      },
    });

    const started = await callManager.startCall({ botId: kaito.id, language: 'ru' });
    assert.equal(started.state, CALL_STATES.LISTENING);

    // Turn 1: completes normally
    await callManager.handleAudioChunk({
      callId: started.callId,
      turnId: 'turn_1',
      text: 'Привет, слышно меня хорошо?',
    });
    await callManager.handleControl({
      callId: started.callId,
      action: 'playback_ended',
      turnId: 'turn_1',
    });

    // Turn 2: triggers deep task 1 + mid-playback barge_in truncating Turn 2 cleanly
    await callManager.handleAudioChunk({
      callId: started.callId,
      turnId: 'turn_2',
      text: 'Сравни Postgres и DuckDB подробно',
    });
    const bargeRes = await callManager.handleControl({
      callId: started.callId,
      action: 'barge_in',
      turnId: 'turn_2',
      spokenCharOffset: 24,
    });
    assert.equal(bargeRes.ok, true);
    assert.ok(!bargeRes.record.spokenText.includes('длинныйнеуслышанныйхвост'));

    // Also launch a second parallel System-2 lane via runDeepTrack
    const turn2Deep = callManager.orchestrator.runDeepTrack({
      callId: started.callId,
      turnId: 'turn_2_b',
      bot: kaito,
      transcript: 'Audit API rate limits',
      policy: kaito.modelRouting,
    });
    const turn2Deep1 = callManager.orchestrator.runDeepTrack({
      callId: started.callId,
      turnId: 'turn_2_a',
      bot: kaito,
      transcript: 'Compare Postgres and DuckDB',
      policy: kaito.modelRouting,
    });
    await Promise.all([turn2Deep, turn2Deep1]);

    // Turn 3: completes cleanly
    await callManager.handleAudioChunk({
      callId: started.callId,
      turnId: 'turn_3',
      text: 'Отлично, запомни выводы и закругляемся',
    });
    await callManager.handleControl({
      callId: started.callId,
      action: 'playback_ended',
      turnId: 'turn_3',
    });

    // End call -> Call Summary Card persisted + voice memory ingested
    const endRes = await callManager.endCall(started.callId, { reason: 'user_hangup' });
    assert.equal(endRes.state, CALL_STATES.ENDED);
    assert.ok(endRes.callRecord, 'endCall must return callRecord summary');

    // Verify Turn 1 completed message is NOT marked interrupted, while Turn 2 IS truncated & interrupted!
    const transcript = endRes.callRecord.transcript ?? [];
    const turn1Assistant = transcript.find(e => e.role !== 'user' && e.turnId === 'turn_1');
    const turn2Assistant = transcript.find(e => e.role !== 'user' && e.turnId === 'turn_2');
    assert.ok(turn1Assistant, 'Turn 1 assistant transcript entry must exist');
    assert.notEqual(turn1Assistant.interrupted, true, 'Completed Turn 1 MUST NOT be marked interrupted');
    assert.ok(turn2Assistant, 'Turn 2 assistant transcript entry must exist');
    assert.equal(turn2Assistant.interrupted, true, 'Barged-in Turn 2 MUST be marked interrupted');
    assert.ok(!String(turn2Assistant.text).includes('длинныйнеуслышанныйхвост'), 'Turn 2 unheard tail must be stripped');
    assert.ok(deepInvocations.length >= 2, `Expected 2 System-2 deep tasks invoked, got ${deepInvocations.length}`);

    const chatAfterCall = await runtime.repository.listChatMessages(kaito.id, { limit: 30 });
    assert.ok(
      chatAfterCall.some(m => m.role === 'call_summary' || m.metadata?.kind === 'call_summary'),
      'Call Summary Card must be saved in bot chat history',
    );

    const callMem = runtime.botMemory.list(kaito.id);
    assert.ok(callMem.length >= 1, 'Voice call trajectory should persist memory into DendrEM');

    await callManager.dispose();
  } finally {
    await runtime?.dispose?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

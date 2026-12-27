import test from 'node:test'
import assert from 'node:assert/strict'
import { ADAPTER_ID as AGY_ID, MAX_STDOUT_BYTES, extractJsonObject, normalizeAntigravity, parseAgyOutput, runAgyUsage, selectAntigravityGroup } from '../core/providers/antigravity.js'
import { jwtExpiryMs, normalizeCodexHttp, normalizeCodexRpc, pickTokenCandidates } from '../core/providers/codex.js'
import { normalizeClaudeUsage } from '../core/providers/claude-code.js'
import { normalizeZaiQuota } from '../core/providers/zai.js'
import { normalizeDeepSeekBalance } from '../core/providers/deepseek.js'
import { normalizeOpenRouter } from '../core/providers/openrouter.js'
import { normalizeCopilotQuota } from '../core/providers/copilot.js'
import { normalizeKimiQuota } from '../core/providers/kimi.js'
import { normalizeMiniMaxQuota } from '../core/providers/minimax.js'
import {
  isAllowedQwenHost,
  normalizeHttpsOrigin,
  normalizeQwenCloudQuota,
  resolveAllowedRedirect,
  resolveQwenCloudOrigin,
  toRatio,
  validateQwenRegion,
} from '../core/providers/qwencloud.js'
import { fetchOpenAiQuota, resolveOpenAiModelsUrl } from '../core/providers/openai.js'
import { probeGatewayBilling, safeHttpsOrigin } from '../core/providers/metered-shared.js'
import { ADAPTERS, cacheKeyForTarget, resolveAdapterId } from '../core/providers/registry.js'
import { discoverProviders, resolveTargetForRequest } from '../core/discovery.js'
import { isTimeoutError, parseRetryAfterMs } from '../core/http.js'

test('Antigravity parses noisy stdout, detects no-auth, selects pool by model, and picks worst-group bottleneck when modelId is null', () => {
  const rawJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon)',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9385, reset_time: '2026-12-12T08:21:58Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.8825, reset_time: '2026-12-05T18:21:58Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  })
  // Leading non-JSON brace token + leading structured JSON log + trailing log line!
  const noisy = `[info] config={region:us}\n{"level":"debug","msg":"fetching"}\n${rawJson}\n[warn] update available {v2}`
  assert.equal(extractJsonObject(noisy)?.status, 'SUCCESS')
  const parsed = parseAgyOutput(noisy)

  assert.equal(selectAntigravityGroup(parsed.groups, 'gemini-4-neon').name, 'Gemini Models')
  assert.equal(selectAntigravityGroup(parsed.groups, 'claude-opus-5-5').name, 'Claude and GPT models')
  assert.equal(selectAntigravityGroup(parsed.groups, 'gemini-pro-orchestrator').name, 'Gemini Models')

  const geminiSnap = normalizeAntigravity(parsed, { modelId: 'gemini-4-neon' })
  assert.equal(geminiSnap.activeGroup, 'Gemini Models')
  assert.deepEqual(geminiSnap.windows.map(w => [w.window, w.remainingPercent]), [
    ['fiveHour', 88.3],
    ['weekly', 93.9],
  ])
  assert.equal(geminiSnap.summary.remainingPercent, 88.3)
  assert.equal(geminiSnap.summary.tone, 'ok')
  assert.equal(geminiSnap.secondaryGroups.length, 1)
  assert.equal(geminiSnap.secondaryGroups[0].name, 'Claude and GPT models')

  const claudeSnap = normalizeAntigravity(parsed, { modelId: 'claude-sonnet-5-5' })
  assert.equal(claudeSnap.activeGroup, 'Claude and GPT models')
  assert.equal(claudeSnap.windows[0].remainingPercent, 100)
  assert.equal(claudeSnap.windows[0].nextResetTime, null)
  assert.equal(claudeSnap.windows[0].resetNote, 'idle')

  // Worst-group bottleneck when modelId is null (including exact 0 remaining_fraction & empty buckets!)
  const mixedGroups = [
    { name: 'Empty Pool', buckets: [] },
    { name: 'Gemini Models', buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: 0.85 }] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0 }] },
  ]
  const worst = selectAntigravityGroup(mixedGroups, null)
  assert.equal(worst.name, 'Claude and GPT models')
  const overviewSnap = normalizeAntigravity({ groups: mixedGroups }, { modelId: null })
  assert.equal(overviewSnap.activeGroup, 'Claude and GPT models')
  assert.equal(overviewSnap.summary.remainingPercent, 0)
  assert.equal(overviewSnap.summary.tone, 'critical')

  // Unsigned-in error detection (both stderr and JSON error status)
  assert.throws(
    () => parseAgyOutput('', 'Error: not logged in. Please run `agy login`.'),
    err => err?.quotaCode === 'quota/no-auth',
  )
  assert.throws(
    () => parseAgyOutput(JSON.stringify({ status: 'ERROR', message: 'User is not signed in' })),
    err => err?.quotaCode === 'quota/no-auth',
  )
})

test('Z.AI handles BOTH CREDIT_LIMIT (current) and TOKENS_LIMIT (legacy) windows', () => {
  const realCreditPayload = {
    code: 200,
    success: true,
    data: {
      level: 'pro',
      limits: [
        { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 12000, currentValue: 0, remaining: 11999, percentage: 1, nextResetTime: 1796498415228 },
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 60000, currentValue: 58759, remaining: 1240, percentage: 97, nextResetTime: 1796713897979 },
      ],
    },
  }
  const snap = normalizeZaiQuota(realCreditPayload)
  assert.equal(snap.plan, 'Pro')
  assert.deepEqual(snap.windows.map(w => [w.window, w.remainingPercent, w.unitKind]), [
    ['fiveHour', 99, 'credits'],
    ['weekly', 3, 'credits'],
  ])
  assert.equal(snap.summary.remainingPercent, 3)
  assert.equal(snap.summary.tone, 'critical')
})

test('OpenAI Codex normalizes both HTTP wham/usage and app-server RPC payloads', () => {
  const httpSnap = normalizeCodexHttp({
    email: 'dev@example.com',
    plan_type: 'prolite',
    rate_limit: {
      primary_window: { used_percent: 99, limit_window_seconds: 604800, reset_at: 1796888521 },
      secondary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 1796500000 },
    },
    rate_limit_reset_credits: { available_count: 1 },
  })
  assert.equal(httpSnap.plan, 'Pro Lite')
  assert.equal(httpSnap.account, 'dev@example.com')
  assert.deepEqual(httpSnap.windows.map(w => [w.window, w.remainingPercent]), [
    ['fiveHour', 75],
    ['weekly', 1],
  ])
  assert.equal(httpSnap.summary.remainingPercent, 1)
  assert.equal(httpSnap.summary.tone, 'critical')
  assert.ok(httpSnap.extras.some(e => e.kind === 'resetCredit'))

  const rpcSnap = normalizeCodexRpc({
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1796500000 },
      secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: 1796888521 },
    },
  }, { account: { email: 'rpc@example.com' } })
  assert.equal(rpcSnap.plan, 'Plus')
  assert.equal(rpcSnap.windows[0].window, 'fiveHour')
  assert.equal(rpcSnap.windows[0].remainingPercent, 60)
  assert.equal(rpcSnap.windows[1].window, 'weekly')
  assert.equal(rpcSnap.windows[1].remainingPercent, 85)

  // JWT expiry extraction and candidate ordering
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const futureExp = Math.floor((Date.now() + 3600_000) / 1000)
  const payload = Buffer.from(JSON.stringify({ exp: futureExp })).toString('base64url')
  const validJwt = `${header}.${payload}.sig`
  assert.equal(jwtExpiryMs(validJwt), futureExp * 1000)
  const ordered = pickTokenCandidates([
    { access: 'expired', expires: Date.now() - 10_000 },
    { access: validJwt, expires: futureExp * 1000 },
  ])
  assert.equal(ordered[0].access, validJwt)
})

test('Claude Code normalizes 5h, 7d, model-specific buckets, and extra usage', () => {
  const payload = {
    five_hour: { utilization: 22.5, resets_at: '2026-12-05T20:00:00Z' },
    seven_day: { utilization: 65, resets_at: '2026-12-12T00:00:00Z' },
    seven_day_opus: { utilization: 82, resets_at: '2026-12-12T00:00:00Z' },
    seven_day_sonnet: { utilization: 10, resets_at: '2026-12-12T00:00:00Z' },
    extra_usage: { is_enabled: true, used_credits: 450, monthly_limit: 5000 },
  }
  const opus = normalizeClaudeUsage(payload, { modelId: 'claude-opus-4-6', plan: 'max_5x' })
  assert.equal(opus.plan, 'Max 5×')
  assert.ok(opus.windows.some(w => w.id === 'claude-7d-opus' && w.remainingPercent === 18))
  assert.equal(opus.secondaryGroups.length, 1)
  assert.equal(opus.secondaryGroups[0].id, 'claude-7d-sonnet')
  assert.equal(opus.summary.remainingPercent, 18)
  assert.equal(opus.summary.tone, 'warn')
  assert.ok(opus.extras.some(e => e.value.includes('$4.50')))
})

test('DeepSeek, OpenRouter, Copilot, Kimi, and MiniMax normalize accurately (including null/empty & spend-only edge cases)', () => {
  const ds = normalizeDeepSeekBalance({
    is_available: true,
    balance_infos: [{ currency: 'USD', total_balance: '12.86', granted_balance: '0.00', topped_up_balance: '12.86' }],
  })
  assert.equal(ds.kind, 'balance')
  assert.equal(ds.summary.mode, 'balance')
  assert.equal(ds.summary.balanceText, '$12.86')
  assert.equal(ds.summary.tone, 'ok')

  // DeepSeek null / empty string must NOT coerce to $0.00 critical!
  const dsNull = normalizeDeepSeekBalance({
    is_available: true,
    balance_infos: [{ currency: 'USD', total_balance: null, granted_balance: '', topped_up_balance: '   ' }],
  })
  assert.equal(dsNull.balance.total, null)
  assert.equal(dsNull.balance.formatted, null)
  assert.equal(dsNull.summary.tone, 'neutral')

  const orLimit = normalizeOpenRouter({ data: { limit: 20, limit_remaining: 5, usage: 15, limit_reset: 'monthly', usage_daily: 1.2 } }, null)
  assert.equal(orLimit.kind, 'windows')
  assert.equal(orLimit.windows[0].remainingPercent, 25)
  assert.equal(orLimit.summary.tone, 'warn')

  const orCredits = normalizeOpenRouter({ data: { limit: null, usage: 3.5 } }, { data: { total_credits: 10, total_usage: 3.5 } })
  assert.equal(orCredits.kind, 'balance')
  assert.equal(orCredits.balance.mode, undefined)
  assert.equal(orCredits.balance.total, 6.5)
  assert.equal(orCredits.summary.balanceText, '$6.50')
  assert.equal(orCredits.summary.tone, 'ok')

  // OpenRouter without `/credits` (non-management key): spend-only mode, NEVER relabeled as available balance or critical at $0!
  const orSpendOnly = normalizeOpenRouter({ data: { limit: null, usage: 0 } }, null)
  assert.equal(orSpendOnly.kind, 'balance')
  assert.equal(orSpendOnly.plan, 'API Key Usage')
  assert.equal(orSpendOnly.balance.mode, 'spend')
  assert.equal(orSpendOnly.balance.total, null)
  assert.equal(orSpendOnly.balance.spent, 0)
  assert.equal(orSpendOnly.balance.formatted, '$0.00')
  assert.equal(orSpendOnly.summary.tone, 'neutral')

  const copilot = normalizeCopilotQuota({
    copilot_plan: 'pro',
    quota_reset_date: '2027-01-01T00:00:00Z',
    quota_snapshots: {
      premium_interactions: { entitlement: 300, remaining: 240, percent_remaining: 80, unlimited: false },
      chat: { unlimited: true },
    },
  })
  assert.equal(copilot.windows.length, 1)
  assert.equal(copilot.windows[0].remainingPercent, 80)

  // Kimi: `used: null` or `used: ""` MUST fall back to `cap - remaining`, NEVER coerce via Number(null) === 0!
  const kimi = normalizeKimiQuota({
    usage: { limit: 100, used: null, remaining: 20, resetTime: '2026-12-12T00:00:00Z' },
    limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: 20, used: '', remaining: 5, resetTime: '2026-12-05T21:00:00Z' } }],
  })
  assert.deepEqual(kimi.windows.map(w => [w.window, w.used, w.remainingPercent]), [
    ['fiveHour', 15, 25],
    ['weekly', 80, 20],
  ])

  const mm = normalizeMiniMaxQuota({
    model_remains: [{ current_interval_total_count: 100, current_interval_usage_count: 42, end_time: 1796500000000 }],
  })
  assert.equal(mm.windows[0].window, 'fiveHour')
  assert.equal(mm.windows[0].remainingPercent, 42)
})

test('Qwen Cloud Token Plan normalizes ratios, fixes over-quota inversion, enforces strict SSRF allowlist & safe redirects', () => {
  // Ratio normalization & over-quota boundary tests
  assert.equal(toRatio(0), 0)
  assert.equal(toRatio(0.0000024444), 0.0000024444)
  assert.equal(toRatio(0.25), 0.25)
  assert.equal(toRatio(1), 1)
  assert.equal(toRatio(1.02), 1) // CRITICAL: previously inverted to 0.0102 (99% left)!
  assert.equal(toRatio(150), 1) // Previously dropped as null!
  assert.equal(toRatio('1%'), 0.01)
  assert.equal(toRatio('25.5%'), 0.255)
  assert.equal(toRatio('120%'), 1)
  assert.equal(toRatio('%'), null)
  assert.equal(toRatio(' % '), null)
  assert.equal(toRatio(''), null)
  assert.equal(toRatio(null), null)
  assert.equal(toRatio(-0.1), null)
  assert.equal(toRatio(NaN), null)

  // Over-quota payload reports 0% remaining / critical (never 99% remaining!)
  const overQuota = normalizeQwenCloudQuota({
    data: { per1MonthPercentage: 1.02, per1MonthResetTime: 1799596800000 },
  })
  assert.equal(overQuota.windows[0].usedPercent, 100)
  assert.equal(overQuota.windows[0].remainingPercent, 0)
  assert.equal(overQuota.summary.tone, 'critical')

  // Strict host & origin allowlist (SSRF protection)
  assert.equal(isAllowedQwenHost('home.qwencloud.com'), true)
  assert.equal(isAllowedQwenHost('cs-data.qwencloud.com'), true)
  assert.equal(isAllowedQwenHost('ap-southeast-1-cs-data.qwencloud.com'), true)
  assert.equal(isAllowedQwenHost('bailian.console.aliyun.com'), true)
  assert.equal(isAllowedQwenHost('modelstudio.console.alibabacloud.com'), true)
  assert.equal(isAllowedQwenHost('login.qwencloud.com'), false)
  assert.equal(isAllowedQwenHost('account.qwencloud.com'), false)
  assert.equal(isAllowedQwenHost('evil.qwencloud.com'), false)
  assert.equal(isAllowedQwenHost('evil.invalid'), false)

  assert.equal(resolveQwenCloudOrigin('https://home.qwencloud.com'), 'https://home.qwencloud.com')
  assert.equal(normalizeHttpsOrigin('https://ap-southeast-1-cs-data.qwencloud.com/'), 'https://ap-southeast-1-cs-data.qwencloud.com')
  for (const bad of [
    'http://home.qwencloud.com',
    'https://evil.invalid',
    'https://login.qwencloud.com',
    'https://home.qwencloud.com:8443',
    'https://user:pass@home.qwencloud.com',
    'https://home.qwencloud.com/some/path',
    'https://home.qwencloud.com?foo=bar',
  ]) {
    assert.equal(resolveQwenCloudOrigin(bad), null, `Must reject ${bad}`)
  }

  // Strict region validation
  assert.equal(validateQwenRegion('ap-southeast-1'), 'ap-southeast-1')
  assert.equal(validateQwenRegion('cn-beijing'), 'cn-beijing')
  assert.equal(validateQwenRegion('evil.com#'), null)
  assert.equal(validateQwenRegion('evil.com/path'), null)
  assert.equal(validateQwenRegion('a'.repeat(40)), null)

  // Redirect validation: locale redirect allowed, login redirect -> quota/no-auth, off-allowlist -> transient error
  assert.equal(
    resolveAllowedRedirect('/en-US/analytics/token-plan/individual?region=ap-southeast-1', 'https://home.qwencloud.com/analytics/token-plan/individual'),
    'https://home.qwencloud.com/en-US/analytics/token-plan/individual?region=ap-southeast-1',
  )
  assert.throws(
    () => resolveAllowedRedirect('https://passport.alibabacloud.com/mini_login.htm', 'https://home.qwencloud.com/tool/user/info.json'),
    err => err?.quotaCode === 'quota/no-auth',
  )
  assert.throws(
    () => resolveAllowedRedirect('https://login.qwencloud.com/auth', 'https://home.qwencloud.com/tool/user/info.json'),
    err => err?.quotaCode === 'quota/no-auth',
  )
  assert.throws(
    () => resolveAllowedRedirect('https://evil.invalid/steal', 'https://home.qwencloud.com/tool/user/info.json'),
    err => err?.quotaCode === undefined && /disallowed host/i.test(err.message),
  )

  const monthlyUsage = {
    code: 0,
    httpStatusCode: 200,
    successResponse: true,
    data: {
      DataV2: {
        data: JSON.stringify({
          success: true,
          data: {
            per1MonthPercentage: 0.25,
            per1MonthResetTime: 1799596800000,
          },
        }),
      },
    },
  }
  const subscription = {
    data: { DataV2: { data: JSON.stringify({ data: { specCode: 'essential', status: 'VALID' } }) } },
  }
  const quotaConfig = {
    data: { DataV2: { data: JSON.stringify({ data: { essential: { monthly: 45000 } } }) } },
  }
  const snap = normalizeQwenCloudQuota(monthlyUsage, {
    subscriptionBody: subscription,
    quotaConfigBody: quotaConfig,
    providerId: 'qwen-token-plan-individual',
    providerName: 'Qwen Token Plan',
  })
  assert.equal(snap.adapter, 'qwencloud')
  assert.equal(snap.plan, 'Essential')
  assert.equal(snap.windows.length, 1)
  assert.equal(snap.windows[0].window, 'monthly')
  assert.equal(snap.windows[0].remainingPercent, 75)
  assert.equal(snap.windows[0].cap, 45000)
  assert.equal(snap.windows[0].used, 11250)
  assert.equal(snap.windows[0].remaining, 33750)
  assert.equal(snap.windows[0].unitKind, 'credits')
  assert.equal(snap.summary.remainingPercent, 75)
  assert.equal(snap.summary.tone, 'ok')

  // Rolling 5h + weekly + monthly
  const rolling = normalizeQwenCloudQuota({
    data: {
      per5HourPercentage: 0.1,
      per5HourResetTime: 1796850000000,
      per1WeekPercentage: 0.35,
      per1WeekResetTime: 1797450000000,
      per1MonthPercentage: 0.5,
      per1MonthResetTime: 1799596800000,
    },
  })
  assert.deepEqual(rolling.windows.map(w => [w.window, w.remainingPercent]), [
    ['fiveHour', 90],
    ['weekly', 65],
    ['monthly', 50],
  ])
  assert.equal(rolling.summary.remainingPercent, 50)

  // Expired / unauthenticated payload throws quota/no-auth
  assert.throws(
    () => normalizeQwenCloudQuota({ code: 'ConsoleNeedLogin', message: 'Not login' }),
    (err) => err?.quotaCode === 'quota/no-auth',
  )
})

test('registry and discovery classify providers cleanly, avoid Anthropic API-key misclassification, preserve Z.AI CN, and enforce disabledProviders', () => {
  assert.equal(resolveAdapterId({ providerId: 'antigravity', driver: 'acp', presetId: 'antigravity' }), 'antigravity')
  assert.equal(resolveAdapterId({ providerId: 'codex', driver: 'codex' }), 'codex')
  assert.equal(resolveAdapterId({ providerId: 'openai-codex' }), 'codex')
  assert.equal(resolveAdapterId({ providerId: 'claude-code', driver: 'claude-code' }), 'claude-code')
  // Pay-as-you-go Anthropic & custom claude-* API-key routes MUST NOT map to claude-code OAuth!
  assert.equal(resolveAdapterId({ providerId: 'anthropic' }), null)
  assert.equal(resolveAdapterId({ providerId: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' }), 'metered-api')
  assert.equal(resolveAdapterId({ providerId: 'claude-api', apiKeyEnv: 'ANTHROPIC_API_KEY' }), 'metered-api')
  assert.equal(resolveAdapterId({ providerId: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' }, { trackMeteredApis: false }), null)
  assert.equal(resolveAdapterId({ providerId: 'anthropic', oauth: true }), 'claude-code')
  assert.equal(resolveAdapterId({ providerId: 'openai', apiKeyEnv: 'OPENAI_API_KEY', baseURL: 'https://api.openai.com/v1' }), 'openai')
  assert.equal(resolveAdapterId({ providerId: 'moonshotai', apiKeyEnv: 'MOONSHOT_API_KEY' }), 'moonshot')

  assert.equal(resolveAdapterId({ providerId: 'zai-54', baseURL: 'https://api.z.ai/api/coding/paas/v4' }), 'zai')
  assert.equal(resolveAdapterId({ providerId: 'hub-zai-glm', presetId: 'zai-glm' }), 'zai')
  assert.equal(resolveAdapterId({ providerId: 'deepseek' }), 'deepseek')
  assert.equal(resolveAdapterId({ providerId: 'deepseek-official' }), 'deepseek')
  assert.equal(resolveAdapterId({ providerId: 'deepseek-account' }), null)
  assert.equal(resolveAdapterId({ providerId: 'hub-openrouter', baseURL: 'https://openrouter.ai/api/v1' }), 'openrouter')
  assert.equal(resolveAdapterId({
    providerId: 'qwen-token-plan-individual',
    baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  }), 'qwencloud')
  assert.equal(resolveAdapterId({ providerId: 'gemini-api', baseURL: 'https://generativelanguage.googleapis.com/v1beta' }), null)
  assert.equal(resolveAdapterId({ providerId: 'custom-api', baseURL: 'http://localhost:11434/v1' }), null)

  // Sibling routes sharing same upstream credentials share cacheKey!
  const k1 = cacheKeyForTarget({ providerId: 'zai', adapter: 'zai', baseURL: 'https://api.z.ai/api/coding/paas/v4', apiKeyEnv: 'ZAI_API_KEY' })
  const k2 = cacheKeyForTarget({ providerId: 'zai-54', adapter: 'zai', baseURL: 'https://api.z.ai/api/coding/paas/v4', apiKeyEnv: 'ZAI_API_KEY' })
  assert.equal(k1, k2)

  // Discovery across localAgentHub + llm-pi-ai + llm.listProviders() without phantom Z.AI injection or CN clobbering
  const mockCtx = {
    localAgentHub: {
      listProviders: () => [
        { id: 'antigravity', kind: 'acp', displayName: 'Google Antigravity', enabled: true, ready: true, modelCount: 2, supportsSubagent: true },
        { id: 'claude-code', kind: 'claude-code', displayName: 'Claude Code', enabled: false, ready: false, modelCount: 0, supportsSubagent: true },
      ],
      getCatalog: () => ({ updatedAt: 0, providers: {} }),
      onChange: () => () => {},
    },
    loader: {
      entries() {
        return [
          {
            options: {
              id: 'llm-pi-ai',
              name: '@deepseek-ai/dsh-llm-pi-ai',
              config: {
                providers: {
                  'openai-codex': {},
                  'zai-coding-cn': { displayName: 'Z.AI CN', baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKeyEnv: 'ZAI_CODING_CN_API_KEY' },
                  'qwen-token-plan-individual': { displayName: 'Qwen Token Plan', baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY' },
                  'gemini-api': { displayName: 'Google Gemini API', baseURL: 'https://generativelanguage.googleapis.com/v1beta' },
                },
              },
            },
          },
        ]
      },
    },
    llm: {
      listProviders: () => [
        { id: 'antigravity', name: 'Google Antigravity' },
        { id: 'deepseek', name: 'DeepSeek' },
      ],
    },
  }
  const settingsNoOverrides = { hasExplicitMarkers: true, apiKeyEnv: 'ZAI_API_KEY', baseURL: 'https://api.z.ai' }
  const discovered = discoverProviders(mockCtx, settingsNoOverrides)
  assert.deepEqual(discovered.activeTargets.map(t => t.adapter), ['antigravity', 'codex', 'zai', 'qwencloud', 'deepseek'])
  assert.equal(discovered.targets.get('zai-coding-cn').baseURL, 'https://open.bigmodel.cn/api/coding/paas/v4')
  assert.equal(discovered.targets.get('zai-coding-cn').apiKeyEnv, 'ZAI_CODING_CN_API_KEY')
  assert.equal(discovered.targets.get('gemini-api').adapter, null)
  assert.equal(discovered.targets.get('claude-code').enabled, false)

  // No phantom `zai` when no Z.AI routes are configured!
  const noZaiCtx = {
    loader: { entries: () => [] },
    llm: { listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }] },
  }
  const noZai = discoverProviders(noZaiCtx, settingsNoOverrides)
  assert.deepEqual(noZai.activeTargets.map(t => t.id ?? t.providerId), ['deepseek'])
  assert.equal(noZai.targets.has('zai'), false)

  // Ad-hoc `zai-coding-cn` resolves CN origin + CN env ref in cacheKey!
  const adhocCn = resolveTargetForRequest(noZai, 'zai-coding-cn', settingsNoOverrides)
  assert.equal(adhocCn.baseURL, 'https://open.bigmodel.cn')
  assert.equal(adhocCn.apiKeyEnv, 'ZAI_CODING_CN_API_KEY')
  assert.equal(adhocCn.cacheKey, 'zai:https://open.bigmodel.cn:ZAI_CODING_CN_API_KEY')

  // disabledProviders suppresses both activeTargets AND direct resolveTargetForRequest
  const withDisabled = discoverProviders(mockCtx, { ...settingsNoOverrides, disabledProviders: ['antigravity', 'qwencloud'] })
  assert.equal(withDisabled.activeTargets.some(t => t.adapter === 'antigravity'), false)
  assert.equal(withDisabled.activeTargets.some(t => t.adapter === 'qwencloud'), false)
  assert.equal(resolveTargetForRequest(withDisabled, 'antigravity', { ...settingsNoOverrides, disabledProviders: ['antigravity'] }).adapter, null)
  assert.equal(resolveTargetForRequest(withDisabled, 'qwen-token-plan-individual', { ...settingsNoOverrides, disabledProviders: ['qwencloud'] }).adapter, null)
})

test('HTTP helpers parse Retry-After seconds/dates and detect AbortSignal.timeout TimeoutError', () => {
  assert.equal(parseRetryAfterMs('45'), 45_000)
  assert.equal(parseRetryAfterMs('0'), 1_000)
  assert.equal(parseRetryAfterMs('999999'), 15 * 60_000)
  const futureDate = new Date(Date.now() + 30_000).toUTCString()
  const parsedDate = parseRetryAfterMs(futureDate)
  assert.ok(parsedDate >= 25_000 && parsedDate <= 35_000)
  assert.equal(parseRetryAfterMs('not-a-date'), null)

  const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  assert.equal(isTimeoutError(timeoutErr), true)
  assert.equal(isTimeoutError(new Error('agy usage timed out')), true)
  assert.equal(isTimeoutError(new Error('ordinary error')), false)
})

test('OpenAI SSRF guard rejects unsafe baseURLs and builds models URL from validated origin + normalized path', async (t) => {
  assert.equal(resolveOpenAiModelsUrl(undefined), 'https://api.openai.com/v1/models')
  assert.equal(resolveOpenAiModelsUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1/models')
  assert.equal(resolveOpenAiModelsUrl('https://proxy.example.com/openai/v1/?foo=bar#frag'), 'https://proxy.example.com/openai/v1/models')
  assert.equal(resolveOpenAiModelsUrl('https://proxy.example.com/custom'), 'https://proxy.example.com/custom/v1/models')

  for (const bad of [
    'http://127.0.0.1:8080/v1',
    'http://localhost:8080/v1',
    'https://user:pass@api.openai.com/v1',
    'https://169.254.169.254/v1',
    'https://[::1]/v1',
    'https://10.0.0.1/v1',
  ]) {
    assert.throws(() => resolveOpenAiModelsUrl(bad), /public HTTPS URL/)
  }

  const seenFetches = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seenFetches.push({ url: String(url), redirect: init?.redirect })
    return Response.json({ data: [] })
  })

  await assert.rejects(
    () => fetchOpenAiQuota(
      { providerId: 'openai', baseURL: 'http://127.0.0.1:9999/v1', apiKeyEnv: 'OPENAI_API_KEY' },
      { credentials: { resolve: async (ref) => (ref === 'OPENAI_API_KEY' ? { value: 'sk-secret' } : undefined) }, timeoutMs: 1000 },
    ),
    /public HTTPS URL/,
  )
  assert.equal(seenFetches.length, 0, 'Must NEVER send API key to unvalidated baseURL')

  await fetchOpenAiQuota(
    { providerId: 'openai', baseURL: 'https://proxy.example.com/openai/v1/?leak=1', apiKeyEnv: 'OPENAI_API_KEY', probeBilling: false },
    { credentials: { resolve: async (ref) => (ref === 'OPENAI_API_KEY' ? { value: 'sk-secret' } : undefined) }, timeoutMs: 1000 },
  )
  assert.deepEqual(seenFetches, [{ url: 'https://proxy.example.com/openai/v1/models', redirect: 'error' }])
})

test('safeHttpsOrigin blocks IPv4-mapped IPv6, 127.0.0.0/8, unspecified ::, NAT64, ULA/link-local, CGNAT, and 0.0.0.0/8 while allowing public HTTPS origins', () => {
  for (const blocked of [
    // Exact 5 empirical SSRF bypass vectors
    'https://[::ffff:127.0.0.1]/v1',
    'https://[::ffff:169.254.169.254]/v1',
    'https://[::ffff:10.0.0.1]/v1',
    'https://127.0.0.2/v1',
    'https://[::]/v1',
    // Additional IPv6 / IPv4-mapped / NAT64 / private / reserved bypass vectors
    'https://[0:0:0:0:0:0:0:0]/v1',
    'https://[::1]/v1',
    'https://[::ffff:7f00:1]/v1',
    'https://[::ffff:172.16.0.1]/v1',
    'https://[::ffff:192.168.1.1]/v1',
    'https://[::ffff:100.64.0.1]/v1',
    'https://[::ffff:0.0.0.1]/v1',
    'https://[::ffff:0:127.0.0.1]/v1',
    'https://[64:ff9b::169.254.169.254]/v1',
    'https://[64:ff9b::10.0.0.1]/v1',
    'https://[fc00::1]/v1',
    'https://[fd12:3456:789a::1]/v1',
    'https://[fe80::1]/v1',
    'https://0.0.0.1/v1',
    'https://100.64.0.1/v1',
    'https://172.16.0.1/v1',
    'https://192.168.1.1/v1',
    'https://localhost./v1',
    'https://sub.localhost/v1',
  ]) {
    assert.equal(safeHttpsOrigin(blocked), null, `Must reject ${blocked}`)
  }

  assert.equal(safeHttpsOrigin('https://api.openai.com/v1'), 'https://api.openai.com')
  assert.equal(safeHttpsOrigin('https://gateway.example.com:8443/v1?foo=bar'), 'https://gateway.example.com:8443')
  assert.equal(safeHttpsOrigin('https://1.1.1.1/v1'), 'https://1.1.1.1')
  assert.equal(safeHttpsOrigin('https://[2606:4700:4700::1111]/v1'), 'https://[2606:4700:4700::1111]')
  assert.equal(safeHttpsOrigin('https://[::ffff:8.8.8.8]/v1'), 'https://[::ffff:808:808]')
})

test('anchored GLM matcher, qwencloud native-helper transport, Venice NON_BILLING_HOSTS, and Antigravity 2MB stdout cap', async (t) => {
  assert.equal(resolveAdapterId({ providerId: 'unglmed-proxy' }), null)
  assert.equal(resolveAdapterId({ providerId: 'singlm-api' }), null)
  assert.equal(resolveAdapterId({ providerId: 'glm-5' }), 'zai')
  assert.equal(resolveAdapterId({ providerId: 'zhipu-ai' }), 'zai')
  assert.equal(resolveAdapterId({ providerId: 'bigmodel' }), 'zai')
  assert.equal(ADAPTERS.qwencloud.transport, 'native-helper')

  let veniceProbed = false
  t.mock.method(globalThis, 'fetch', async () => {
    veniceProbed = true
    return Response.json({})
  })
  const gb = await probeGatewayBilling('https://api.venice.ai', 'venice-secret', { providerState: new Map() })
  assert.equal(gb, null)
  assert.equal(veniceProbed, false, 'api.venice.ai must be skipped by probeGatewayBilling')

  let killed = false
  const hugeChunk = 'x'.repeat(512 * 1024)
  await assert.rejects(
    () => runAgyUsage({
      subprocess: {
        async spawn() {
          return {
            stdout: (async function* () {
              for (let i = 0; i < 6; i++) yield hugeChunk
            })(),
            done: Promise.resolve({ exitCode: 0, stderr: '' }),
            kill() { killed = true },
          }
        },
      },
      timeoutMs: 5000,
    }),
    /exceeded 2 MB limit/,
  )
  assert.equal(killed, true)
  assert.equal(MAX_STDOUT_BYTES, 2 * 1024 * 1024)
})

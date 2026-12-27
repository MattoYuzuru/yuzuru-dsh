English | [Русский](README.ru.md)

# @local/dsh-model-quota — Universal Model & Subscription Quota

A provider-agnostic, event-driven DeepSeek Harness bundle (package version `0.5.3`, requires DSH `^0.3.0-rc.1`) that displays live subscription quotas, rate-limit windows, API balances, and tracked API budgets directly inside the **composer input toolbar** beside the model selector — while exposing an extensible `localModelQuota` Cordis service for sibling plugins such as `@local/dsh-agent-factory`.

## Architecture

1. **Agnostic Discovery Pipeline (`core/discovery.js`)**: Discovers configured routes across `ctx.llm.listConfigurableProviders()`, `ctx.llm.listProviders()`, non-secret credential topology (`ctx.credentials.listRecords()`), read-only `ctx.localAgentHub.listProviders()`, `@deepseek-ai/dsh-llm-pi-ai` (both dict and `@deepseek-ai/dsh-llm-pi-ai/provider` rows), `@deepseek-ai/dsh-llm-deepseek-api-key`, and external `registerDiscoverySource(fn)` callbacks.
2. **Self-Describing Dynamic Registry (`core/registry.js`, `core/providers/registry.js`)**: Every adapter encapsulates its own confidence-scored `match(descriptor)`, `cacheKey(target)`, `shortLabel`, credential invalidation hooks, and disk-cache projection serializer. Third-party plugins can register new adapters dynamically at runtime via `localModelQuota.registerAdapter(adapter)`.
3. **Event-Driven Updates & Callbacks (`core/stream-observer.js`, `index.js`)**:
   - **Upstream → Host**: Read-only `llm/stream` waterfall observer triggers debounced post-turn quota refreshes, tracks token/USD spend (including `reasoningTokens` via optional `ctx.modelPricing`) in `UsageLedger`, and surfaces `429 RATE_LIMIT` / `QUOTA_EXCEEDED` alerts immediately. Reset-boundary wakeups refresh windows right after `nextResetTime`.
   - **Host → Sibling Plugins**: `localModelQuota.subscribe(cb)`, `registerAdapter(adapter)`, `registerDiscoverySource(fn)`, `reportTelemetry(providerId, data)`, `setBudget(providerId, spec)`, and `listAdapters()`.
   - **Host → Browser**: Live DSH Remote stream (`localModelQuotaStream/follow`) with automatic reconnect and fallback polling only when the stream is disconnected.

## Supported Providers (Auto-Discovered)

| Provider | Routes / Presets | Data Source | Details Shown |
|---|---|---|---|
| **Google Antigravity** | `antigravity` (`agy`) | `agy usage --json` | Model-aware pool matching, worst-pool overview bottleneck, 5h & weekly remaining %, reset countdowns |
| **OpenAI Codex** | `codex`, `openai-codex` | ChatGPT `wham/usage` + `codex app-server` fallback | Plan tier (`Pro Lite`, `Plus`, `Pro`, `Team`), 5h / weekly windows, code review limits, reset credits |
| **OpenAI API** | `openai`, `OPENAI_API_KEY`, `OPENAI_ADMIN_KEY` | Official `/v1/organization/costs` (Admin key), `/v1/models` health + rate-limit headers, live `llm/stream` spend & optional prepaid/periodic USD budget (e.g. `$200`) | Spend breakdown, remaining credit bar & `%` when budget set, 429/exhausted alerts, gateway balance probe for proxies |
| **Claude Code / Anthropic OAuth** | `claude-code`, `anthropic` (OAuth grant) | Anthropic OAuth usage API | Plan tier, 5h session, 7-day overall + Opus/Sonnet buckets, extra usage |
| **Z.AI GLM Coding Plan** | `zai`, `zai-54`, `zai-coding-cn`, `hub-zai-glm` | Z.AI (`api.z.ai`) / BigModel (`open.bigmodel.cn`) | Plan tier, 5h & weekly windows, credit usage & reset countdowns |
| **Qwen Token Plan** | `qwen-token-plan-*`, `qwencloud` | Allowlisted `home.qwencloud.com` OneConsole gateway / macOS WebKit session | Plan tier, monthly / 5h / weekly credit usage & reset countdown |
| **DeepSeek API** | `deepseek`, `deepseek-official`, `hub-deepseek` | `api.deepseek.com/user/balance` | Available balance (`$...`), topped-up vs granted breakdown |
| **OpenRouter** | `openrouter`, `hub-openrouter` | `openrouter.ai/api/v1/key` & `/credits` | Key limit window, credits, or spend + optional local USD budget |
| **GitHub Copilot** | `github-copilot` | `api.github.com/copilot_internal/user` | Plan tier, premium interactions remaining %, monthly reset |
| **Kimi For Coding** | `kimi-coding`, `kimi` | `api.kimi.com/coding/v1/usages` | 5h & weekly remaining credits & reset countdowns |
| **Moonshot AI** | `moonshotai`, `moonshotai-cn` | `api.moonshot.{ai,cn}/v1/users/me/balance` | Available balance, topped-up vs voucher breakdown |
| **MiniMax Coding Plan** | `minimax`, `minimax-cn` | MiniMax coding plan remains API | 5h interval remaining quota & reset countdown |
| **Any Remote API-Key Provider** (`metered-api`) | Anthropic API, Gemini API, Groq, xAI, Mistral, custom HTTPS gateways | Live `llm/stream` spend/token ledger + optional USD budget + 1-time safe gateway balance probe + 429/exhausted alerts | Tracked spend, optional prepaid/periodic budget ring, rate-limit status (opt-out via `trackMeteredApis: false`) |

Local loopback servers (Ollama / LM Studio) and unconfigured routes stay cleanly hidden.

## Configuration (Harness Settings UI & `cordis.patch.yml`)

- `refreshMs` (default `180000`, `30000..2147483647`): Background polling interval.
- `timeoutMs` (default `10000`, `100..120000`): Per-provider HTTP / CLI request timeout.
- `minRefreshCooldownMs` (default `12000`, `0..300000`): Minimum cooldown between automatic popover/tab/post-turn refreshes.
- `startupDelayMs` (default `300`, `0..60000`): Deferred startup background refresh delay.
- `postTurnRefreshDelayMs` (default `2000`, `0..60000`): Debounce delay after an LLM turn finishes before refreshing its quota automatically.
- `trackMeteredApis` (default `true`): Automatically track connected remote API-key providers without a native balance API.
- `allowCodexRpc` (default `true`): Allow `codex app-server --stdio` fallback when cached OAuth tokens expire.
- `allowKeychain` (default `false`): Opt-in macOS Keychain lookup for Claude Code credentials.
- `diskCache` (default `true`): Persist sanitized non-secret snapshots and usage ledger to `~/.dsh/cache/model-quota/` (`0o600`).
- `disabledProviders` (default `[]`): Route IDs or adapter IDs to exclude from polling and UI.
- `providers`: Optional per-route overrides (`budgetUsd`, `budgetPeriod`, `adminKeyEnv`, `region`, `cookieEnv`, `quotaHost`, `command`, `enabled`, `adapter`, `rates`, etc.).
- `apiKeyEnv`, `baseURL`: Optional legacy Z.AI overrides.

## Testing & Benchmarks

```bash
npm run check
npm test
npm run test:e2e
npm run bench
```

The optional `E2E #4` contract test runs when the sibling `agent-factory` plugin is present in the same repository; it is skipped otherwise. `model-quota` has no runtime dependency on it.

### Qwen Cloud on Apple Silicon

In Model Quota, select Qwen Token Plan and choose **Sign in to Qwen Cloud**. Complete the sign-in in the separate WebKit window. The window closes after receiving a valid quota. Further checks use that dedicated website data store until sign-in expires. To build the local helper from source, run `npm run build:mac` before packing.

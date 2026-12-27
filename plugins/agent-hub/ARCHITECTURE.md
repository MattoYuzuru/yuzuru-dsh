# Agent Hub v0.3.1 for DeepSeek Harness `0.3.0-rc.1`

The adapter preserves normalized images. It reports the source byte count for both the hard limit (`maxImageBytes`) and preferred size (`imageTargetBytes`) as required by `ImageRequestTarget` in DSH 0.3. For DSH 0.2.2-rc.5, restore Agent Hub v0.3.0 together with the old host.

## Original v0.3.0 architecture on DSH 0.2.2-rc.5

This document maps the plugin architecture directly to the official DeepSeek Harness `0.2.2-rc.5` service contracts verified against the installed runtime (`@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-subagent`, `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-sandbox-policy`, `@deepseek-ai/dsh-user-approval`, `@deepseek-ai/dsh-subprocess-local`, `@deepseek-ai/dsh-credentials`, `@deepseek-ai/dsh-authorization`, `@deepseek-ai/dsh-config-editor`, `@deepseek-ai/dsh-client-ui-settings`).

## 1. High-Level Topology

```
DeepSeek Harness 0.2.2-rc.5 Host (Cordis 4.1.0)
├── @local/dsh-agent-hub (index.js)
│   ├── core/policy.js          — Cordis-safe getService, sandboxPolicy + approval resolution, cwd fallback, abort & diagnostic bounds
│   ├── core/catalog-cache.js   — Atomic persistent disk catalog cache (~/.dsh/cache/agent-hub/catalogs.json) with Map hydration
│   ├── core/stdio-transport.js — Shared bounded stdout/stderr drain, stdin close, and subprocess teardown helpers
│   ├── core/schema.js          — Validation, defaults, stable-first zero-exec CLI resolution, built-in presets
│   ├── core/catalog.js         — Live catalog builders (ACP/Codex/Claude/HTTP) & offline fallbacks
│   ├── core/protocol-acp.js    — Bounded JSON-RPC 2.0 stdio transport (JsonRpcClosedError, JsonRpcExitError, 16 MiB line cap)
│   ├── core/stream-blocks.js   — Chronological reasoning/text/parallel-tool-call block sequencer
│   ├── core/adapter.js         — Full LlmAdapter contract (incl. prepareCall) -> ctx.llm.registerAdapter
│   ├── core/subagent-bridge.js — Split SubagentProvider/Tool + SystemPrompt lifecycles (gating delegation on declared tools)
│   ├── core/prompt.js          — External route instructions & optional ctx.chatUi guidance binding
│   ├── core/auth.js            — ctx.credentials ref store, ANSI-safe CLI login runner (shared across hot-reloads), ctx.authorization flows
│   ├── Drivers:
│   │   ├── core/driver-acp.js           (Google Antigravity / Gemini 4, Gemini CLI, OpenCode, custom ACP)
│   │   ├── core/driver-claude-code.js   (Claude Code CLI stdin + --include-partial-messages + --mcp-config + LRU --resume)
│   │   ├── core/driver-codex.js         (Codex CLI app-server --stdio JSON-RPC 2.0 + turn lock + incremental delta streaming + rollout recovery + approval bridge + multimodal)
│   │   ├── core/driver-openai-compat.js (OpenAI-compat & Gemini HTTP/SSE: multimodal, x-goog-api-key, thinkingConfig, stateless subagent)
│   │   └── core/driver-cli-exec.js      (Agnostic generic CLI agent: stdin/arg, text/jsonl in both roles)
│   └── HTTP API & Services (/api/agent-hub cached snapshot, POST /api/agent-hub/refresh, read-only ctx.localAgentHub)
│
└── Web Client (client.js via window.__ModuleLoader__.load)
    ├── Slot `plugins.bundle.config` (key: '@local/dsh-agent-hub')     — Primary Models & Delegation form inside Plugins → Agent Hub
    ├── Slot `plugins.bundle.activation` (key: '@local/dsh-agent-hub') — First-enable onboarding dialog
    └── Slot `settings.models.footer` (id: 'agent-hub', order: 10)     — Native Subscriptions & CLI Agents section inside Settings → Models
```

## 2. Official DSH `0.2.2-rc.5` Contract Mapping

| Subsystem | Official DSH Seam | How `@local/dsh-agent-hub` integrates |
|---|---|---|
| Main Orchestrator / Model Picker | `ctx.llm.registerAdapter([routeId], adapter)` | `HubLlmAdapter` implements the complete `LlmAdapter` contract (`providerInfo`, `providerRetryPolicy`, `imageRequestPricing`, `imageRequestTarget`, `listModels`, `resolveModel`, **`prepareCall`**, `stream`). |
| Out-of-Process Subagents | `ctx.subagents.registerProvider(provider)` | Registers `agent-hub:<id>` with `NO_START_CAPABILITIES` and `inheritsParentContext: false`. Matches `@deepseek-ai/dsh-subagent/out-of-process`: upfront abort check, never-rejecting `result` settlement, 4096-byte UTF-8 diagnostic cap, and idempotent `dispose()`. Note: `openai-compat` subagents run stateless single-turn HTTP completions without local workspace/shell tools. |
| Model-Facing Delegation Tools | `ctx.tools.register(definition)` | Registers `subagent_<id>` matching `@deepseek-ai/dsh-tool-subagent` with normalized abort errors and `startActivation({ delivery: 'parent' })`. |
| Sandbox & Approval Policy | `ctx.sandboxPolicy` + `ctx.approval` | `core/policy.js` resolves `(sandboxMode, approvalPolicy)` fail-closed. In `permissions: 'auto'`, full bypass (`allow` / `danger-full-access` / `bypassPermissions`) activates ONLY when BOTH `sandboxMode === 'danger-full-access'` AND `approvalPolicy === 'never'`. Interactive `ask` requests bridge cleanly through `ctx.approval.request()`. |
| Hot-Reload Session Preservation | `ctx.subprocess` (`LocalSubprocessRuntime`) + `sharedStateByRoot` | Verified in `app.asar`: `LocalSubprocessRuntime.spawn()` owns child handles on its own service fiber (not caller fibers). On Cordis fiber reload, `detachOnFiberDispose()` parks live/active drivers and running CLI logins for a short grace window (`1500ms`), letting the replacement fiber seamlessly adopt unchanged drivers via `rebindContext()` and gracefully drain (`drainAndDispose()`) config-changed drivers instead of killing turns mid-stream. |
| Instant Boot & Caching | `~/.dsh/cache/agent-hub/catalogs.json` | `apply()` and `GET /api/agent-hub` perform zero eager CLI spawns, hydrate live catalogs synchronously from disk cache with reconstructed `byId` `Map`s, expose read-only `ctx.localAgentHub`, and refresh explicitly via `POST /api/agent-hub/refresh` or background sync. |
| Optional UI Guidance | `ctx.chatUi` (via `bindOptionalService`) | Binds optionally when `@local/dsh-chat-ui` is enabled; routes external UI instructions per `provider.intelligentUi !== false` with zero dependency on `ctx.loader`. |
| Config Persistence & Secrets | `ctx.configEditor.edit()` + `ctx.credentials` | Never writes `cordis.patch.yml` directly; strips all `undefined` values for strict YAML round-trip equality; stores API keys strictly via `ctx.credentials`. |

English | [Русский](README.ru.md)

# `@local/dsh-agent-hub` (`v0.3.7`)

An agnostic hub plugin for subscriptions, main orchestrators, and subagents for **DeepSeek Harness `0.3.0-rc.1`**.

It replaces the separate plugins (`@deepseek-ai/dsh-subagent-claude-code`, `@deepseek-ai/dsh-subagent-codex`, `@local/dsh-antigravity-acp`, `@local/dsh-llm-antigravity`) with a single extension that has a native configuration form right inside **Plugins → Agent Hub** (`plugins.bundle.config`) and a subscriptions section in **Settings → Models** (`settings.models.footer`).

## Features (`v0.3.7`)

- **Any subscription and any agent** through 5 universal drivers:
  - `acp` — Agent Client Protocol (stdio JSON-RPC 2.0): Google Antigravity (`agy acp --sandbox` → Gemini 4 Hydrogen/Neon/Carbon, Orchestrator, Claude 5.5), Gemini CLI (`gemini --experimental-acp`), OpenCode (`opencode acp`), or any custom ACP agent.
  - `claude-code` — Anthropic Claude Code CLI (`--include-partial-messages` live streaming without duplicate blocks, safe prompt and image delivery through `stdin`, `tool_use`/`tool_result` tracing, `--mcp-config` through a private temporary file, LRU `--resume` with automatic recovery).
  - `codex` — OpenAI Codex CLI (`codex app-server --stdio` JSON-RPC 2.0, per-session turn serialization, crash recovery without losing history, `localImage`/`image` attachments, interactive approvals through `ctx.approval.request()`, `commandExecution`/`fileChange` tracing, `cachedInputTokens`/`reasoningOutputTokens` accounting).
  - `openai-compat` — OpenAI-compatible and Google Gemini API subscriptions (Z.AI GLM Coding Plan, DeepSeek API, OpenRouter, OpenAI API, Gemini API, Ollama/vLLM): multimodal images (`image_url` / `inlineData`), `x-goog-api-key` header (no key in the URL), `generationConfig.thinkingConfig`, `max_completion_tokens`, preserving `reasoning_content` across interleaved tool calling, and parallel tool calls through `StreamBlockWriter`. **Note:** as a subagent, an HTTP API route performs a stateless single-turn request without local file/shell tools — pass the necessary context directly in the prompt.
  - `cli-exec` — arbitrary local CLI agent (`stdin` or argument, `text` or `jsonl` in both roles with draining the last line on EOF, and full `env`/timeout support in `probe`).
- **Keeping live sessions alive across hot reload**:
  - On any configuration change (`configEditor.edit` / `cordis.patch.yml`), active sessions, running turns, and unfinished OAuth logins are preserved seamlessly; when runtime parameters of a specific provider change, active turns drain gracefully (`drainAndDispose`) instead of being cut off with `exit code none, signal none`.
- **Strict sandbox policy (`ctx.sandboxPolicy` + `ctx.approval`)**:
  - Full sandbox/approval bypass is enabled in `auto` mode **only** when the session is in both `sandbox: danger-full-access` and `approval: never`; `read-only` and `workspace-write` modes are strictly enforced in all CLI drivers.
- **Instant startup without blocking the DSH window**:
  - `apply()` does not launch CLI processes at load (0 spawns at startup), hydrates the model catalog instantly from the disk cache (`~/.dsh/cache/agent-hub/catalogs.json`), refreshes stale catalogs lazily in the background, and prefers stable `codex` releases over alpha/prerelease builds without synchronous `execFileSync`.
- **Convenient UI and safe secrets**:
  - Per-provider independent button locking, a quote-aware argument parser, two-step delete confirmation, and extended fields (`permissions`, `subagentPermission`, `permissionMode`, `includeClaude`, `subagentMcpServers`, `apiStyle`, `env`, `mcpServers`).
  - API keys are stored exclusively through `ctx.credentials` (they never end up in `cordis.patch.yml`).

## Verification and tests

```bash
npm run check      # syntax check of all JS/MJS files
npm test           # unit and integration tests
npm run test:e2e   # real E2E tests with child processes and local HTTP/SSE servers
npm run bench      # benchmark for startup, binaries, and parallel checks
```

For architecture details and the image contract change in DeepSeek Harness `0.3.0-rc.1`, see [ARCHITECTURE.md](./ARCHITECTURE.md).

### Catalog sync

In Plugins → Agent Hub, enable automatic CLI selection or set the path manually.
At startup the plugin uses its cache. Every ten minutes it checks for updates.
“Refresh models” starts a check manually.

In the API catalogs section you can connect OpenAI, Qwen Token Plan, and Kimi for Coding.
The built-in pi-ai adapter serves the requests. Agent Hub fetches the list from the
provider and saves changes through ConfigEditor. OpenAI uses Responses.
The list keeps the latest model of each GPT-6 and newer family. Older
versions can be pinned through “Additional models”. Qwen and Kimi keep the configured
models and add discovered text models. For new models, check the limits and capabilities
in the settings, because the API may return only an identifier.
Pausing sync keeps the last list. For other compatible services, choose
Custom OpenAI-Compatible API and set the service URL and key.

### Chat planning

| Route | Native DSH review |
| --- | --- |
| Codex app-server 0.177.4 and later 0.177 patches | If DSH has opened a review, the structured response is passed to `exit_plan_mode` directly or through the declared `run_code` SDK. |
| OpenAI-compatible | The existing DSH tool loop. |
| ACP, Claude Code, CLI, and incompatible Codex configurations | Agent Hub reports the limitation before starting the model. Exit manually with `/plan off`. |

Codex plans in a thread with a `read-only` sandbox. After Approve, the agent sees the confirmation only after the plan-mode exit has been written in DSH. On Keep planning, it receives the feedback and can send a new plan. A closed, interrupted, or unverified review ends the step. The Codex sandbox applies to command execution and file operations. Local MCP connections have separate policies.

### Intelligent UI (since 0.3.4)

If the Intelligent UI plugin is installed, its instruction for charts, diagrams, and calculators is passed automatically to all external routes: ACP (Antigravity, Gemini CLI), Claude Code, Codex, and CLI agents, including routes added later. Nothing needs to be enabled. Only the plugin’s active named section is forwarded: if the plugin is disabled, forwarding stops everywhere. OpenAI-compatible routes receive the DSH system prompt directly.

To disable the guidance for one route, clear the “Intelligent UI: charts, diagrams and calculators in chat” checkbox in its settings (in configuration: `intelligentUi: false`). ACP and Claude Code receive the instruction once per agent session and again if it changes. Stateless CLI agents receive it on every turn. Codex, as in 0.3.3, receives it on every turn, but now without a separate checkbox. If the shared instruction was previously added with the “Add to Agent Hub” button, its official text is not duplicated.

For `run_code`, Agent Hub builds a fixed SDK call from validated arguments. In stateful PTC mode, automatic actions are available as long as only validated bridge calls have run since the session was activated. After another tool or arbitrary code, use a new session or Standard. The decision is verified against the nested call in the DSH log.

### Goals and settings

In the Agent Hub delegation section, you can enable “Enable `/go <objective>` as a shortcut for `/goal`” and save the settings. The `goalAlias` configuration flag is off by default. Use the standard `/goal pause`, `/goal resume`, `/goal edit`, and `/goal clear` controls. An empty `/go` is rejected. If the name matches an already registered command, that command keeps priority.

The Codex route uses DSH `get_goal` and `update_goal` through the current step’s tool registry. The current goal identifier, revision, and constraints are enforced. If an automatic round cannot safely call the tool, automatic continuation stops. Ordinary chat remains available.

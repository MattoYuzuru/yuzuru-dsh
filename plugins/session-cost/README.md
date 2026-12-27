# Session cost in DeepSeek Harness (`@yuzuru/dsh-session-cost` v1.2.3)

English | [Русский](README.ru.md)

A standalone extension `@yuzuru/dsh-session-cost` that does not modify application sources. It adds a compact **≈ $…** button under the composer next to the built-in statistics (`conversation.composer.dock`) and an adaptive popover in `shell.overlay` (it is not clipped on narrow screens or when the right panel is open). Clicking it provides:

- a cost breakdown for **this session** and **local subagents**;
- **cache hit rate (%)** and **estimated savings in USD** from prompt caching;
- input, output, and cached tokens **for each provider/model pair** with a tariff-source badge;
- exact diagnostics for incomplete data (interrupted turns, failed attempts, missing tariffs, external subagents) and a separate informational counter for network failures recovered after a retry.

## What is counted

- The source is persisted session events, not text length or an approximate tokenizer.
- All models used in the journal are accounted for; changing the selected model does not re-price past requests at its tariff.
- A stored intermediate attempt is replaced by its final usage without double counting; a repeated request after `llm/retry-started` is billed separately.
- A single network failure within a stream (`assistant/attempt` with `finish: error` and no usage) followed by `llm/retry-started` and a successful response is recorded separately in `issues.retriedErrorAttempts` and **does not poison** the final total with `incomplete: true`. If the retry did not recover or the turn was interrupted by the user (`interrupted: true`), the specific reason is shown.
- Reasoning tokens emitted separately from `outputTokens` (for example Gemini and Antigravity ACP `reasoningTokens`) are billed at the model's output rate so thinking-heavy turns are never silently under-counted.
- The long-context threshold is selected **for each request**, including cache reads and cache writes.
- Cache savings are calculated per tariff band: `cacheReadTokens × (inputRate − cacheReadRate) / 1e6`.
- Counters are independent of pagination, history folding, and compaction; state is restored from the journal after a restart.
- Editing flat tariffs (without changing long-context boundaries) applies immediately at the `wire.view()` stage **without resetting `stateVersion` and without a cold re-read of the projection cache**.
- Subagent links are traversed recursively and counted once per `id`; already loaded `summary.projectionValues` are used without extra RPCs; transient load errors are retried with exponential backoff (up to 4 attempts, without getting stuck on "Loading…").
- External subagents (`mode: 'external'`) are shown as a separate informational line ("+ N external subagent(s)") and do not spoil the exact total for the local session.

## Tariff snapshot and API equivalents

- The base catalog is a snapshot of `@earendil-works/pi-ai@1.3.0` bundled with DeepSeek Harness `0.2.2-rc.5` (1,486 exact routes, as of December 12, 2026).
- Newer models not yet present in the catalog snapshot are priced using official OpenAI standard rates (verified December 16, 2026): `openai/gpt-6.3-astra`, `openai/gpt-6.2-astra`, `openai/gpt-6.2-sol`, and `openai/gpt-6.1-terra` (including their counterparts in `openai-codex`), with a long-context tier above 272,000 input tokens.
- **Reference and subscription routes** are explicitly marked with a source badge (`API equivalent` / `Catalog reference`) and reference exact rates from the catalog:
  - `deepseek-official/*`, `deepseek-account/*` (including `deepseek-flash`, `deepseek-v4-pro`, `deepseek-chat`, `deepseek-reasoner`);
  - `zai-54/*` (including `glm-5.4` at the reference rate of `zai/glm-5.3`; user overrides always take precedence);
  - `codex/*` and `openai-codex/*` (`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-sol`, `gpt-6-astra`, etc. — API equivalent);
  - `google/*` (`gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`), `venice/*` (stripping `:param` model suffixes), `deepseek/deepseek-v4.1-flash`, and `qwen-token-plan-individual/auto`;
  - `antigravity/*` (`claude-opus-5-5`, `claude-sonnet-5-5`, `gemini-4-neon`, `gemini-pro-orchestrator-*` — API equivalent of Anthropic/Google base rates);
  - `qwen-token-plan-individual/*`, `qwen-token-plan/*`, `qwen-token-plan-cn/*` (`qwen4-max`, `qwen3.8-max`, `qwen3.8-flash`, `qwen3.7-plus`, etc. — API equivalent of Alibaba/Qwen, including `cacheWrite`);
  - `claude-code/*` (`opus`, `sonnet`, `haiku`, and exact `claude-*` models).
- Unknown custom providers (for example, `custom/*`) are never substituted with other providers' rates and never turn into `$0.00`.

## Installation and compatibility

- Compatibility: DeepSeek Harness `^0.3.0-rc.1`, Node.js `>=22.19.0`. Host packages (`zod`, `@deepseek-ai/schemastery`) are optional `peerDependencies`, so `npm run check` and `npm test` pass standalone with zero `npm install`.
- Exposes an optional read-only `ctx.modelPricing` Cordis service (`resolve`, `priceUsage`) so sibling plugins (`@local/dsh-model-quota`, `@local/dsh-agent-factory`) can share one pricing oracle and degrade cleanly when absent.
- Full backward compatibility of the `'yuzuruSessionCost'` projection contract with `@local/dsh-agent-factory` (`inheritedEventCount`, `own`, `knownUsd`, `totalUsd`, `perRoute`).
- The plugin makes no model requests, writes nothing to the conversation journal, reads no credentials, and sends no data externally.

## Custom tariffs

Plugin configuration supports `useCatalog` and `prices` (USD per 1 million tokens). An override replaces the tariff for the exact `(provider, model)` pair and has the highest priority (`pricingSource: 'override'`). `enabled: false` disables the exact-pair tariff without falling back to aliases. Additional auxiliary configuration fields are safely ignored.

## Checks

```sh
npm run check
npm test
npm run test:e2e
```

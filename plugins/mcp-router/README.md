English | [Русский](README.ru.md)

# `@local/dsh-mcp-router`

Universal Progressive Meta-MCP Gateway (`dsh-mcp-router`) + Companion Cordis Scope & Write-Approval Guard (`@local/dsh-mcp-scope` / `ctx.localMcpScope`) for DeepSeek Harness.

## Highlights

- **Zero external runtime dependencies** — pure Node 24+ ESM.
- **<900 static tokens** — replaces N eager MCP servers with **3 static meta-tools** (`catalog`, `search_tools`, `call`) + a concise static server directory (~350 tool tokens + ~250 directory tokens).
- **100% KV-cache prefix stability** — `header.tools` never mutates mid-session; schemas and server `instructions` load lazily in append-only tool results.
- **Lazy upstream pooling + 10m stdio idle reaper** — supports both `stdio` (process-group teardown & 16 MB frame cap) and `streamable-http` (JSON & SSE, `Mcp-Session-Id`, auto-reinit on HTTP 404/session-expired, safe `headersCommand` via async `execFile` with no shell).
- **Hybrid RU/EN BM25 search + local validation** — bilingual domain synonyms, user-configured server `tags` / `searchAliases`, fuzzy/prefix matching, JSON Schema compaction (`compact` / `full`), and 1-turn self-correcting argument validation.
- **Native multimodal passthrough** — returns upstream `CallToolResult` verbatim (`content`, images, `structuredContent`, `isError`) so `dsh-mcp-client` preserves real image attachments.
- **Per-agent capability scoping (`ctx.localMcpScope`) & live config reload** — enforces `allowServers`, `denyServers`, `read-only`, `ask-writes` (`ctx.approval`), `denyToolPatterns`, `runWithPolicy`, `evaluateToolExecution`, `listConfiguredServers`, CLI scope flags (`--allow-servers`, `--deny-servers`, `--mode`), read-only Plugin Settings diagnostics (`/api/mcp-router/status`), and Turn-1 `<1ms` fire-and-forget pre-warming without mutating tools or prompts.

## Quick Usage

```bash
# Preview migration from a DSH cordis.patch.yml (dry-run, writes nothing):
node scripts/migrate-from-cordis.mjs --cordis ~/.dsh/profiles/desktop/cordis.patch.yml --dry-run

# Generate ~/.dsh/mcp-router.json without touching cordis.patch.yml:
node scripts/migrate-from-cordis.mjs --cordis ~/.dsh/profiles/desktop/cordis.patch.yml

# Warm/refresh disk schema cache (~/.dsh/cache/mcp-router/schemas.json):
node bin/mcp-router.js --refresh-cache

# Run tests & syntax checks:
npm run check
npm test
```

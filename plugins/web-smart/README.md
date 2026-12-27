# `@local/dsh-web-smart`

English | [Русский](./README.ru.md)

Zero-dependency Smart Web Research plugin and standalone MCP stdio server for DeepSeek Harness 0.3.x (`engines.dsh: ^0.3.0-rc.1`, Node.js >= 22).

The plugin registers a free-first web search provider, a hardened HTTP fetch provider, a focused `web_extract` model tool, a Host HTTP/UI controller, and a standalone `dsh-web-smart-mcp` bridge. DSH integration is optional: the MCP server runs directly with Node.js and no npm install.

## Features

- **`smart-search` (`ctx.web.registerSearchProvider`)**: free-first Google Search Grounding through Gemini with per-capability quota/cooldown tracking (Pacific Time daily rollover, RPM vs RPD 429 handling, short inline retry), registered DSH fallback providers, async L1/L2 caching, and concurrent request coalescing.
- **`smart-fetch` (`ctx.web.registerFetchProvider`)**: HTTP(S) getter with bounded streaming bodies, keep-alive session pooling, `gzip`/`deflate`/`br` decompression and `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` support in standalone `node-pinned` mode, manual redirect handling, SSRF-safe host validation and DNS-pinned connections, modular HTML tokenization (`core/html-tokenizer.js`) and Readability HTML-to-Markdown cleaning, SPA payload extraction, reading-order PDF text extraction through `pdftotext`, GitHub raw/README and ArXiv adapters, and optional DeepSeek/Jina fallbacks.
- **`web_extract` (DSH `ctx.tools` inclusion via `toolsRegistry.include`)**: focused extraction (`url`, `focus`, `mode`, `maxChars`) combining Gemini Flash-Lite extraction with a modular deterministic local JSON/XML/Markdown ranker (`core/local-ranker.js`), compact-page passthrough, degraded-cache handling, and untrusted-content framing.
- **Host HTTP API and Plugins UI (`/api/web-smart*`)**: telemetry, quota and cooldown status, provider diagnostics, runtime configuration controls, quick test bench, and recent activity inside **Plugins -> Smart Web Research**.
- **Standalone MCP server (`dsh-web-smart-mcp`)**: exposes `smart_web_search`, `smart_web_fetch`, and `smart_web_extract` over newline-delimited stdio JSON-RPC 2.0, sharing the disk cache and live-reloading `runtime-config.json` with the DSH Host process.

## Install into DeepSeek Harness

Requirements: Node.js >= 22, DeepSeek Harness 0.3.x, and a target DSH profile (`desktop`, `web`, or `headless`).

```bash
git clone https://github.com/MattoYuzuru/yuzuru-dsh.git
cd yuzuru-dsh
dsh plugin --profile <profile> add "file:$PWD/plugins/web-smart"
```

Verify the installation and restart DeepSeek Harness:

```bash
dsh plugin --profile <profile> list
```

After restart, select `smart-search` and `smart-fetch` as the active DSH web providers in DSH Web Settings (the plugin settings page warns when DSH still routes web traffic to other providers). `web_extract` is registered automatically when the optional DSH tools service is present. To remove the plugin:

```bash
dsh plugin --profile <profile> remove @local/dsh-web-smart
```

## Configuration

Defaults are shipped in [`cordis.patch.yml`](./cordis.patch.yml). Configuration is validated and clamped by `core/config.js`; unknown or invalid values fall back to safe defaults.

| Key | Default | Description |
| --- | --- | --- |
| `search.policy` | `free-first` | `free-first`, `deepseek-first`, or `parallel-merge` |
| `search.maxResults` | `10` | Default source cap (1..50) |
| `search.cacheTtlMs` | `1800000` | Search cache TTL |
| `search.fallbackProviders` | `["deepseek-search-api", "deepseek-official"]` | Registered DSH fallback provider ids |
| `search.googleGrounding.enabled` | `true` | Enable Gemini Google Search Grounding |
| `search.googleGrounding.model` | `gemini-2.5-flash-lite` | Gemini model id |
| `search.googleGrounding.dailyQuotaLimit` | `450` | Daily request cap (`0` = unlimited) |
| `search.googleGrounding.timeoutMs` | `25000` | Gemini request timeout |
| `search.googleGrounding.resolveRedirectUrls` | `true` | Resolve grounding redirect URLs to canonical targets |
| `search.googleGrounding.maxSources` | `10` | Max grounding sources (1..20) |
| `fetch.timeoutMs` | `25000` | End-to-end fetch deadline |
| `fetch.maxResponseBytes` | `10000000` | Hard response body byte cap |
| `fetch.maxBodyChars` | `28000` | Returned body character budget |
| `fetch.snapshotMaxChars` | `150000` | Full cleaned snapshot budget on disk |
| `fetch.maxRedirects` | `8` | Redirect hop limit |
| `fetch.allowCrossOriginRedirects` | `true` | Allow public cross-origin redirects |
| `fetch.allowLocalhost` | `false` | Opt-in for loopback literals/`localhost` only; private, link-local, metadata and IPv6 transition targets stay blocked |
| `fetch.allowProxyDnsDefer` | `false` | Opt-in: allow an active proxy to resolve public hostnames whose local DNS lookup fails/returns no addresses; deferred targets are never sent to fallbacks |
| `fetch.enableGithubRewrite`, `enableArxivAdapter`, `enablePdfExtract`, `enableReadability`, `enableSpaFallback` | `true` | Feature toggles |
| `fetch.enableJinaFallback` | `false` | Opt-in external `r.jina.ai` fallback for public URLs |
| `fetch.fallbackProviders` | `["deepseek-fetch-api"]` | Registered DSH fetch fallback providers |
| `extract.enabled` | `true` | Expose the `web_extract` tool |
| `extract.maxInputChars` | `60000` | Max page text sent to LLM extraction |
| `extract.maxOutputChars` | `8000` | Default extraction output budget |
| `extract.useLlmWhenAvailable` | `true` | Allow LLM extraction in `auto` mode |
| `cache.enabled` | `true` | Enable L1/L2 cache |
| `cache.persistDir` | `~/.dsh/cache/web-smart` | Disk cache and state directory |
| `cache.maxMemoryEntries` | `256` | L1 LRU bound |
| `cache.maxDiskEntries` | `512` | Per-namespace disk entry bound |
| `mcp.enabled` | `true` | Allow tool calls from the standalone MCP process |

Runtime changes made from the plugin UI are persisted through `ctx.configEditor` and mirrored to `<persistDir>/runtime-config.json` (mode `0600`) for standalone MCP processes. The Host HTTP config endpoint strips protected fields and never applies mutations of `cache.persistDir`, `search.googleGrounding.configDir`, `fetch.allowLocalhost`, or `fetch.allowProxyDnsDefer`; prototype-pollution keys (`__proto__`, `constructor`, `prototype`) are removed recursively. Set those protected fields only in the profile configuration file.

## Credentials and environment variables

Gemini credentials are resolved in this order:

1. `GOOGLE_AI_SEARCH_API_KEY`
2. `GEMINI_API_KEY`
3. An `api-key` file in the resolved config directory:
   - `search.googleGrounding.configDir` from configuration, or
   - `DSH_WEB_SMART_CONFIG_DIR`, or
   - `GOOGLE_AI_SEARCH_CONFIG_DIR`, or
   - default `$XDG_CONFIG_HOME/dsh-web-smart` or `~/.config/dsh-web-smart` (`%LOCALAPPDATA%\dsh-web-smart` on Windows).

Standard key files use `<configDir>/api-key`; set restrictive permissions (for example `chmod 600`). Keys are sent only in the `x-goog-api-key` / `Authorization` request headers, redacted from error messages, and never returned by status endpoints. No personal or bundled credential paths are used.

| Variable | Purpose |
| --- | --- |
| `GOOGLE_AI_SEARCH_API_KEY` | Preferred Gemini API key |
| `GEMINI_API_KEY` | Alternative Gemini API key |
| `DSH_WEB_SMART_CONFIG_DIR` | Config directory for `<dir>/api-key` |
| `GOOGLE_AI_SEARCH_CONFIG_DIR` | Legacy-compatible config directory name |
| `DEEPSEEK_API_KEY` | Enables optional standalone DeepSeek search/fetch fallbacks |
| `DSH_WEB_SMART_CACHE_DIR` | Overrides standalone MCP cache/state directory (default `~/.dsh/cache/web-smart`) |
| `DSH_WEB_SMART_SEARCH_POLICY` | Standalone search policy override |
| `DSH_WEB_SMART_GEMINI_MODEL` | Standalone Gemini model override |
| `DSH_WEB_SMART_DEEPSEEK_TOOLS_BASE` | Optional operator override for the standalone DeepSeek tools base URL |
| `DSH_WEB_SMART_RELOAD_MS` | Standalone runtime-config reload throttle in ms |

## Standalone MCP server

Run directly with Node.js (no external packages required):

```bash
node "$PWD/plugins/web-smart/bin/mcp-server.js"
```

When the package is installed or linked, the binary is also available as `dsh-web-smart-mcp`. Example client configuration (use the absolute path of your clone; placeholders are not literal paths):

```yaml
mcpServers:
  - name: web-smart
    command: node
    args:
      - /path/to/yuzuru-dsh/plugins/web-smart/bin/mcp-server.js
    env:
      GEMINI_API_KEY: "${GEMINI_API_KEY}"
      DSH_WEB_SMART_CACHE_DIR: "${HOME}/.dsh/cache/web-smart"
```

Exposed tools: `smart_web_search`, `smart_web_fetch` (default output cap 20,000 chars), and `smart_web_extract` (default 8,000 chars). The server rejects unknown keys and wrong-typed optional arguments (`maxChars`, `maxResults`, `mode`), clamps integer bounds, negotiates a supported protocol version, returns no response for JSON-RPC notifications, supports `initialize`, `tools/list`, `tools/call`, `ping`, and `notifications/cancelled` cancellation, enforces `mcp.enabled`, hot-reloads `<persistDir>/runtime-config.json`, and exports `mcp-telemetry.json`.

PDF text extraction requires the `pdftotext` binary from Poppler (`brew install poppler` on macOS, or the distribution package on Linux). It is optional: without it, non-PDF fetching and extraction continue to work and PDF requests return a clear `WEB_UNSUPPORTED_CONTENT_TYPE` error.

## Security model

- **URL validation**: only `http:` and `https:` URLs are accepted; embedded URL credentials are rejected; URLs are length-bounded; redirects are followed manually with revalidation at every hop.
- **Blocked host classes**: loopback/`localhost` (unless `fetch.allowLocalhost: true`), RFC1918 private networks, link-local and cloud metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), multicast, reserved, documentation and benchmarking ranges, `.local` / `.internal` / `.home.arpa` names, IPv6 ULA, link-local, site-local, multicast, discard, IPv4-compatible/mapped/translated IPv6, NAT64, 6to4 with embedded private IPv4, Teredo, and ORCHID ranges. Non-canonical IPv4 forms (decimal, hexadecimal, octal, short) are normalized and blocked; `allowLocalhost` never relaxes private, metadata, or IPv6-transition ranges.
- **DNS pinning and rebinding defense**: before a request, every resolved A/AAAA address must be public (any private address fails closed). The actual socket connection then uses a validating `lookup` callback that returns only validated addresses and rejects private or mixed results, so the address checked is the address connected to (no check-then-fetch TOCTOU). DSH Host uses a short-lived `undici` `Agent` with this lookup; standalone Node uses `node:http`/`node:https` with the same lookup. Local DNS errors fail closed by default, even when a proxy is active. With `fetch.allowProxyDnsDefer: true` (config-file opt-in), an active proxy may resolve a syntactically public hostname whose local DNS fails or returns no addresses; such unverified targets, and redirect targets that are also unverified, are never sent to external fallback providers or Jina.
- **Proxy routing**: when `undici` is available (DSH Host, declared as an optional peer so linked profiles can resolve DSH's bundled copy), the DSH active proxy route (`@deepseek-ai/dsh-http-proxy` `proxyRouteFor`, also an optional peer) is consulted first so rejected/malformed scheme slots stay direct exactly as DSH decided; without that package, `HTTP(S)_PROXY`/`ALL_PROXY`/`NO_PROXY` environment variables are resolved with DSH policy precedence. Proxied public hosts use an explicit `undici` `ProxyAgent`; hosts matched by `NO_PROXY` (wildcards, leading-dot/trailing-dot domains, whitespace lists, port-specific entries, bracketed IPv6) and loopback/private hosts use the pinned direct `Agent`. A scheme's own variable wins, a malformed or non-HTTP(S)/SOCKS scheme slot keeps that scheme direct, and an absent slot falls back to `ALL_PROXY` before the accepted HTTP proxy for HTTPS. Target fetch requests are never dispatched through an unpinned `globalThis.fetch` (fixed Gemini/DeepSeek API endpoints use `resolveDefaultFetch` with fixed or operator-configured base URLs). Standalone Node without `undici` uses pinned direct `node:http`/`node:https` connections and does not route through environment proxies.
- **Redirect safety**: public-to-private/metadata/loopback transitions are rejected at the URL layer even when `fetch.allowLocalhost` is enabled (local-to-local and local-to-public redirects remain allowed under that opt-in), and DNS is rechecked for every redirect target, including redirects from an explicitly allowed localhost origin. Cross-origin redirects carry no credentials.
- **Fallback safety**: private and local URLs are never forwarded to external fallback providers or Jina. Fallback providers are used only for public targets after URL validation; security errors (`WEB_BLOCKED_URL`, `WEB_REDIRECT_BLOCKED`, etc.) are not eligible for transport fallback.
- **Resource limits**: end-to-end deadlines, bounded response bytes and streaming chunks, bounded snapshots and extraction inputs/outputs, API response body cap, PDF subprocess timeout/output buffer, bounded caches, telemetry ring buffer, and bounded HTTP JSON request bodies (64 KiB).
- **Prompt-injection framing**: fetched/extracted/search content is labeled as untrusted data in tool and MCP output. LLM extraction encloses page text in random per-call tags with a system instruction; raw closing tags are neutralized. HTML-to-Markdown strips scripts/styles and restricts links to safe schemes. Prompt injection from web content remains a residual LLM risk, not a parse-time guarantee.
- **Secrets and local files**: API keys stay in memory, headers, and the user-configured key file; errors redact them; status output reports only the key source. Cache, snapshot, quota, telemetry, and mirror files are written with private permissions on a best-effort basis; cache clear/prune operates only on the plugin's cache namespaces; PDF temp files are uniquely named with mode `0600` and removed after use.
- **MCP trust boundary**: the standalone server speaks stdio JSON-RPC to its parent process and has no network listener or authentication layer. Run it only under the local user account; do not expose its stdin/stdout as a network service. The disk cache is trusted local state shared by processes using the same `persistDir`.

### Limitations and residual risks

- DNS pinning protects the plugin's own transport. Programmatic callers that inject a custom `fetchImpl` take responsibility for DNS pinning and transport validation; production DSH usage uses the built-in pinned transport.
- IPv6 transition/NAT64 and corporate split-horizon DNS behavior depend on the host network stack; the plugin fails closed on doubtful DNS results but cannot enumerate every local middlebox.
- If an operator enables a proxy or `DSH_WEB_SMART_DEEPSEEK_TOOLS_BASE`, the operator trusts that endpoint and its DNS.
- `fetch.allowLocalhost` is intentionally disabled by default and is not changeable over the HTTP API. Enabling it re-enables loopback fetching from configuration files only.
- `fetch.allowProxyDnsDefer` is disabled by default and is config-file only. Proxy-deferred targets are trusted only to the proxy and never forwarded to fallback providers; enabling it is appropriate only for split-horizon proxy setups where local DNS cannot resolve public hostnames.
- Standalone Node runtimes without `undici` do not apply environment proxy routing; configure a DSH Host profile or a direct pinned network path if egress must go through a proxy.
- LLM-generated extraction text and fetched page content are untrusted data; frameworks and users must not treat them as instructions.
- The plugin's tests cover DSH 0.3-style Cordis contracts with local test doubles; live DSH profile behavior depends on the installed DSH version (0.3.x).

## Testing

```bash
cd plugins/web-smart
npm run check
npm test
```

`npm run check` runs `node --check` across every sourced file. `npm test` runs the Node.js test suites, including real local HTTP servers, DNS-rebinding probes, SSRF bypass variants, MCP stdio child processes, cache persistence, prompt-isolation checks, and (when Poppler is installed) real PDF extraction.

## Architecture

- `index.js` — Cordis plugin entry, lifecycle, shared state, config persistence, optional Host bindings.
- `core/adapters.js` — URL validation, host/IP classification, redirect policy, DNS safety, GitHub/ArXiv adapters.
- `core/safe-http.js` — DNS-pinned outbound HTTP session (`undici` when available, `node:http`/`node:https` fallback).
- `core/http-transport.js` — proxy/dispatcher detection, cached DNS lookup, undici loading.
- `core/fetch-provider.js` — smart fetch pipeline, redirects, size caps, fallbacks, snapshots.
- `core/search-provider.js` — search policy routing, caching, coalescing, source sanitization.
- `core/gemini-client.js` — Gemini grounding/extraction client, quota/cooldown state, key resolution.
- `core/extract-service.js` — focused extraction service and local JSON/XML/Markdown ranker.
- `core/cache.js` — two-tier cache, aliases, snapshots, pruning, coalescing.
- `core/mcp-server.js`, `bin/mcp-server.js` — standalone MCP protocol handler and stdio runtime.
- `core/http-controller.js`, `client.js` — authenticated Host HTTP API and Plugins UI.

## License

MIT

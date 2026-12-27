# dsh-dots-cloud

English | [Русский](README.ru.md)

A self-hosted, zero-dependency Node.js (24+) companion service for DeepSeek Harness (DSH) that runs proactive "Dots" around the clock: scheduled missions, memory and sync, approvals, a sealed secret vault, Telegram MCP alerts, and an optional reverse-RPC bridge to a Mac.

> **Not a DSH Cordis plugin.** This package has no `cordis.patch.yml` and is **not** installed with `dsh plugin --profile <name> add ...`. It is a standalone cloud/bridge daemon that integrates with DSH out-of-process over authenticated HTTP/WebSocket and a loopback control API. DSH 0.3.x can drive it with ordinary tools/agents or curl; no DSH runtime dependency is required by the daemon itself.

## Features

- **Cloud runner** — interval triggers, zero-token prospective matching, ATC initiative governor (quiet hours/dismiss backoff, hourly attention bucket, `/stopall` kill switch), and a nightly Dreamer that never promotes synthesized hypotheses directly into prompt memory.
- **Bi-temporal sync engine** — monotonic `server_seq` pull, idempotent `batchId`/idempotency keys, deterministic conflict handling, hybrid logical clocks (HLC), permanent forget tombstones, per-field LWW for daily tasks, and 3-way merge + conflict sidecars for `SOUL.md`.
- **Privacy compartments** — Mac-only/NDA/no-memory compartments are blocked on the Mac client and again on the cloud server; taint (`max`) never decreases across sync or Dreamer consolidation.
- **RAM-only sealed vault** — encrypted credentials loaded from systemd credentials, a file descriptor, or an encrypted/plaintext vault file; strict Tier C1/C2 allowlist and Tier C3 hard denial (keychains, private keys, bank card PANs, cookies, CLI subscription OAuth); redaction of registered secrets in logs, errors, and outbound LLM payloads.
- **Telegram Bot API** — [cloud setup in Russian](docs/telegram-remote.ru.md) for private owner-only chats while the laptop is off. Set an explicit model allowlist and numeric owner in `telegramRemote`, then import `telegram_bot_token` into the vault with `--include-telegram-bot`. Disabled by default. Enabling it replaces the built-in Telegram MCP client.
- **[Russian voice replies](docs/telegram-readback.ru.md)** — opt in with a separate Piper image and a pinned voice. Tap Listen or send `/listen` once within five minutes of a regular private reply. No new model call.
- **Telegram MCP client** — Streamable-HTTP MCP over JSON/SSE or Reverse-RPC through the Mac bridge; commands `/stopall`, `/resume`, `/approve`, `/reject`, `/snooze`, `/sync`, `/status`, `/dot`.
- **Optional Mac bridge** — outbound authenticated WebSocket (no inbound Mac port), transport failover (configured primary URL → SSH local forward), fencing epochs, idempotency ring, offline SQLite outbox, loopback-only control API, launchd plists generated at install time.
- **[Telegram /browse](docs/telegram-browser.ru.md)** opens a public JavaScript page in an isolated Steel context and returns a short DeepSeek summary with its source link. Opt in per bot with exact hostnames. The turn stays out of Dots history and transfers.
- **Optional Steel browser sidecar** — headless browser scrape with SSRF guard, redirect validation, session cap and auto-reap. Scraped web content is always tagged `T3_EXTERNAL_UNTRUSTED` and taint-propagated.

## Architecture

```text
                private/VPN or SSH tunnel               loopback / private network
  +----------------------+   HTTPS/WS (Bearer/HMAC/Ed25519)   +-------------------------------+
  |  Mac (optional)      | -----------------------------------> |  Cloud host (Linux)           |
  |  mac-bridge.js       |   /api/bridge/ws  reverse-RPC        |  dsh-dots-cloud (Node 24+)    |
  |  loopback control API| <----------------------------------- |  HTTP API :3840, SQLite WAL   |
  |  127.0.0.1:3849      |                                       |  VaultBroker (RAM only)       |
  +----------------------+                                       |  SyncEngine / CloudRunner     |
                                                                 +----+------------------+-------+
                                                                      |                  |
                                                          dots_internal network    browser_egress network
                                                           +------------------+   +----------------------+
                                                           | telegram-mcp     |   | steel-browser        |
                                                           | (optional)       |   | (optional, isolated) |
                                                           +------------------+   +----------------------+
```

Default host publishing is **loopback only** (`127.0.0.1`). Container-internal bindings use private Docker networks; the Steel sidecar is attached only to `browser_egress` and cannot resolve `telegram-mcp` or reach the brain's internal listening address. Remote host exposure is explicit opt-in (`.env`, CLI flag, or `docker-compose.override.yml`).

## Requirements

- Node.js **>= 24.0.0** (tested on Node 26.9; uses built-in `node:sqlite` and `node:test`, no npm dependencies).
- Linux host with Docker Engine + Compose v2, systemd, bash, rsync, ssh for the deployment helper.
- Optional host tools: `sqlite3`, `zstd` for backups, `systemd-creds` for sealed vault credentials, `age` for age-encrypted transport, `iptables`/`ss` for the firewall guard.
- Optional macOS host: launchd + `plutil` (plists are generated for the installing user; none are committed in this repository).

## Repository layout

| Path | Purpose |
| --- | --- |
| `src/index.js` | Daemon entrypoint (portable config loader, loopback-first bind guard, vault load, HTTP/WS server). |
| `src/server.js` | Authenticated HTTP API + WebSocket upgrade; auth rate limit; health check. |
| `src/cloud-runner.js`, `src/store.js`, `src/sync-engine.js` | Runner, SQLite store/audit chain, sync/HLC engine. |
| `src/vault.js`, `src/auth.js` | Secret policy/DLP/redaction and request authentication. |
| `src/steel-client.js`, `src/ssrf-guard.js`, `src/http-utils.js` | Browser sidecar client, SSRF/DNS/redirect guard, bounded HTTP readers. |
| `src/llm-client.js`, `src/telegram-mcp-client.js`, `src/bridge-hub.js`, `src/ws.js` | Outbound clients and reverse-RPC hub. |
| `bridge/mac-bridge.js` | Optional Mac daemon. |
| `scripts/install-mac-bridge.mjs` | Generates/installs launchd plists (no secrets) and uninstalls them. |
| `scripts/sync-vault-to-cloud.mjs` | Audit/export allowlisted secrets; generates local bridge auth; streams sealed vault over SSH. |
| `scripts/deploy-cloud.sh` | Idempotent Linux deployment helper (ssh/rsync/systemd/firewall/backup cron). |
| `deploy/` | Docker entrypoint, systemd unit, vault sealing helper, firewall guard, SQLite backup script. |
| `config/dots.yaml` | Non-secret runtime configuration template (defaults are safe/portable). |
| `config/cloud-secrets-policy.yaml` | Human-readable reference of the allowlist/DLP policy (code in `src/vault.js` is authoritative). |
| `Dockerfile`, `docker-compose.yml`, `.env.example`, `docker-compose.override.example.yml` | Container deployment templates. |
| `test/` | Unit, integration, E2E, portability and security regression tests. |

## Threat model and security notes

### Intentional invariants (do not "clean up")

- **`T3_EXTERNAL_UNTRUSTED`** is a trust-tier/taint marker for scraped external content, not a leftover secret or personal identifier. Scraped content is always recorded as `T3_EXTERNAL_UNTRUSTED`; taint propagates with `max(taint)` through Dreamer consolidation and sync, and prompt recall excludes `T2_PROPOSED`, `T3_EXTERNAL_UNTRUSTED`/taint-level-4, revoked and forgotten entities while preserving T3 records for audit. Trust-tier strings are normalized case-insensitively; unknown/case-variant values fail closed to `T3_EXTERNAL_UNTRUSTED` with taint 4. Trust tier and taint are monotonic on sync merge and direct store overwrite (no lowering of T3/T2_PROPOSED or taint floor; only the explicit `T2_PROPOSED -> T2_CONFIRMED` confirmation promotes). Removing or lowering this tier would be a security regression.
- **Tier C3 deny patterns** (keychain, SSH private keys, bank PAN/card data, browser cookies, CLI subscription OAuth such as Codex/Claude/Antigravity/ChatGPT, LMS/session cookies, `CONFIDENTIAL_NDA`, `SECRET_NO_MEMORY`, `mac_only`) are deliberate privacy boundaries. They reject keys/values before anything is stored in the cloud vault or synced.
- **Privacy compartments are canonicalized**: separator/case variants such as `CONFIDENTIAL-NDA`, `SECRET NO MEMORY`, `MAC-ONLY`, `mac.only`, `syncPolicy: "mac-only"` and truthy `ownerLocalOnly` strings are treated as the same denied compartments on both the Mac outbox and the cloud sync engine.
- **No-tampers assumptions are explicit**: the SQLite audit log is a SHA-256 hash chain (tamper-evident for accidental edits/partial writes, not a keyed MAC). Anyone who can rewrite the database file and recompute hashes is outside this threat model; protect `/var/lib/dsh-dots` with `0700`/`0600` permissions and host access control.

### Transport and authentication

- All `/api/*`, `/sync/*`, `/v1/browser/read` and `/api/bridge/ws` requests require one of:
  - `Authorization: Bearer <token>` (constant-time comparison, `dsh_dots_auth_token`);
  - HMAC-SHA256 headers `X-Dots-Timestamp` and `X-Dots-Signature: hmac-sha256=<hex>` (`dsh_dots_hmac_secret`);
  - Ed25519 headers `X-Dots-Timestamp` and `X-Dots-Signature: ed25519=<base64>` (`dsh_dots_bridge_pubkey`).
- Signed timestamps must be within ±300 s. There is **no persistent replay cache** beyond the timestamp window and request idempotency; a captured signed request (for example `/api/bridge/invoke` without an explicit `idempotencyKey`) can be replayed within that window and repeat side effects. Use TLS (`wss`/`https`) or a private tunnel, mandatory idempotency keys for mutating bridge calls, and rotate tokens if traffic could be captured.
- Authentication failures are rate-limited per source socket address (20 failures / 60 s by default) and share one failure budget across HTTP endpoints and the WebSocket upgrade path. `/healthz` is the only unauthenticated endpoint and returns minimal liveness JSON.
- The daemon does not terminate TLS. Expose it only on loopback, a private/VPN interface, or behind a TLS-terminating reverse proxy with its own network restrictions.
- WebSocket upgrade uses the same authenticator; browsers cannot attach ambient cookies to it and no token-in-query authentication is implemented.

### Secrets

- Secrets are never stored in `config/dots.yaml` or launchd plists. The cloud vault loads from (in order): an inherited file descriptor (`DSH_DOTS_VAULT_FD`), systemd `CREDENTIALS_DIRECTORY`, an explicit vault file (plain or AES-256-GCM envelope), inline test map, then optional allowlisted env fallback (`DSH_DOTS_ALLOW_ENV_FALLBACK=false` in the compose template).
- Bridge auth lives in `~/.dsh/dots-bridge-auth.json` (or `DSH_DOTS_AUTH_FILE`), written atomically with mode `0600`; loaders refuse group/world-readable auth files and report an error without echoing token values.
- Malformed vault/credentials JSON errors do not echo file fragments. Registered secrets—including nested OAuth grant tokens such as `payload.refresh_token`/`access_token`—and common token formats are redacted recursively from error messages, stored mission error text, and outbound LLM request messages. The redactor is best-effort pattern matching; never put unrelated secrets in memory/content you send to LLMs.
- Vault strings live in JavaScript memory and are cleared from maps on shutdown; JavaScript cannot guarantee physical zeroization of immutable strings.

### Delegated public browser reads

Enable Steel as described below. Keep its browser-level CDP WebSocket on the same host as `steel.baseUrl`, on the API port or 9223, using WSS for HTTPS. The built-in Docker endpoint `http://steel-browser:3000` may also return its own RFC 1918 IPv4 address. Dots verifies that address against the current DNS answers for `steel-browser` and rejects a mismatch. Public page access uses the same restrictions in either case. The server requires an enabled cloud bot with locality `CloudAutonomous` or `HybridPreferLocal`. Set `config.capabilities.browser` on that bot using the existing authenticated `POST /api/bots`. Preserve the rest of the bot when updating it. For a **new** bot the body can be as small as

```json
{"id":"bot_news","enabled":true,"config":{"capabilities":{"browser":{"mode":"cloud_browser","allowedDomains":["news.example"],"maxConcurrentTabs":1}}}}
```

Send `POST /v1/browser/read` with `Content-Type: application/json` and only `{"botId":"bot_news","url":"https://news.example/latest"}`. Use a real approved public hostname in both places. For HMAC, pass the exact serialized body, method and path to `signHmacRequest` in `src/auth.js`. Keep the credentials in the trusted client. The daemon credentials also authorize administrative routes. Never give them to page scripts or models.

- Mode must be `cloud_browser` or `hybrid`. Missing or empty domain lists deny access. The server rechecks the grant, private compartments and emergency stop before returning the page.
- Each read uses an ephemeral Steel context. Only exact-host public HTTPS on port 443 is eligible. Up to five same-origin HTTP redirects are checked before rendering. Chromium receives bounded responses from DNS-pinned GETs. No request headers from the caller or browser, cookies or site login state are forwarded. Cross-origin resources, subsequent navigations and writes are blocked. Sites requiring a CDN, authentication or long-running scripts may be incomplete.
- Public URLs are limited to 2048 characters, without userinfo or fragments. Use at most eight distinct query fields from `q, query, search, page, lang, limit, offset, sort, order, category, id, filter, view`, up to 180 characters each. Keep credentials and private data out of URLs. Automatic detection is best effort.
- A successful read returns `{ok:true, text, origin, trustTier:"T3_EXTERNAL_UNTRUSTED"}`, with `truncated:true` when text exceeds 16 KiB. Treat the text as untrusted data. A disabled Steel client returns HTTP 503. Unsupported CDP sessions fail closed with no fallback to unrestricted scraping. Run `node --test test/browser-read.test.mjs` to exercise the signed HTTP route and synthetic CDP sidecar on loopback.

### SSRF, browser sidecar and untrusted content

- `assertSafePublicUrl`/`resolveSafePublicUrl` only allow `http:`/`https:` without userinfo; block localhost, single-label hostnames (including Docker service names), `.local`, `.internal`, `.localhost`, `.home.arpa`, metadata hostnames and all private/reserved IPv4 and IPv6 ranges (loopback, RFC1918, CGNAT, link-local, documentation, benchmarking, multicast/reserved, IPv4-mapped/compatible, NAT64, 6to4, Teredo, ORCHID ranges, trailing-dot IP literals). DNS resolution fails closed on empty answers, lookup errors, or any private address in the answer set.
- `SteelBrowserClient.scrape` validates every redirect hop (max 5, loops rejected) and performs the probe with **DNS-pinned requests**: the probe's custom `lookup` can only return the already-validated public IPs, so the probe itself cannot be redirected by rebinding. DNS is re-resolved and validated again immediately before requesting the scrape; response sizes are bounded and `maxSessions <= 2` is enforced even under concurrent `createSession()` calls.
- **Residual risk and network-layer containment:** Chromium inside the Steel sidecar still performs its own navigation and DNS resolution; a dynamic response, meta-refresh or JS redirect can differ from the preflight GET. The compose template isolates `steel-browser` on `browser_egress` only (no route to `telegram-mcp`, and the brain listens only on its `dots_internal` address), while `deploy/firewall-guard.sh` adds IPv4 DOCKER-USER DROP rules for the browser subnet toward loopback, RFC1918, CGNAT, link-local metadata, documentation/benchmarking and reserved/multicast destinations (enabled by default via `DSH_DOTS_BROWSER_EGRESS_GUARD=true`), allows conntrack `ESTABLISHED,RELATED` replies for brain-initiated requests above those DROP rules, and adds a host `INPUT` DROP rule for the browser subnet so bridge gateway, host LAN/VPN and `0.0.0.0` host-local listeners are unreachable even on DNS rebinding. This blocks forwarded and host-local SSRF destinations even when Chromium's resolver rebinds. The bundled rules are IPv4-only; if you enable IPv6 for the browser network, add equivalent `ip6tables`/nftables rules. Verify the rules on your host and pin `DSH_DOTS_STEEL_IMAGE` to a reviewed digest; the default Steel image publishes only `latest`.
- Scraped content is prompt-injection territory: delimiters and URL attributes are escaped, content is truncated, recorded as `T3_EXTERNAL_UNTRUSTED`, and should never be treated as instructions by agents or automatic approval logic.

### Data store, filesystem and bridge

- SQLite uses WAL, parameterized queries, `busy_timeout`, and savepoint transactions for multi-statement operations (tombstone + FTS purge, life-entity + FTS mirror). A forget tombstone is scoped by entity ID across mutable stored tables and linked ownership: it clears life entities (content, abstract, metadata including conflict sidecars, source events, hashes), deletes exactly matching derived quarantined proposals (case-sensitive `startsWith`, no SQL wildcard matching), deletes matching SOUL documents (including conflict sidecars) and their `soul_proposal` approvals, daily tasks, bots and all bot-owned/linked triggers, prospective triggers, missions, runs, handoff envelopes, approvals and deliveries, life edges (by ID or endpoint) and forensic events for the forgotten/linked IDs; audit events referencing the entity have their payload scrubbed to `{"forgotten":true}` with the SHA-256 hash chain re-sealed so verification still passes. It rewrites historical `sync_log` payloads (including linked edge/mission/run/bot rows) to `{"forgotten":true}` and structurally removes cached `sync_batches` results referencing that entity (parsed as JSON; escaped IDs, `ackedKeys` and same-batch references are scrubbed; live sync responses still ack the current batch). Store write methods (including audit event IDs and computed edge IDs), sync-engine handling, HTTP APIs (410 `ENTITY_FORGOTTEN`) and the cloud runner/bridge hub block re-creation/updates after a tombstone for all entity types, including missions tombstoned mid-flight. Batch results never persist raw conflict `incomingContent` sidecars; the Mac bridge drops cached pulled/outbox rows referencing tombstoned entities (including edges whose payload references the entity) on remote tombstones and locally enqueued tombstones. Copies already stored on offline peers outside the cloud database cannot be erased remotely. Database directories are created `0700` and files `0600` on POSIX. FTS search terms are quoted so reserved syntax cannot crash the query.
- `local.fs` on the Mac bridge is disabled until `DSH_DOTS_FS_ROOTS` (or `--fs-roots`) is configured. Paths are resolved with `realpath` and must stay inside the configured roots, so symlinks cannot escape; reads are capped at 1 MiB and only files/directories inside roots are allowed. The default placeholder handlers for `local.siyuan`, `local.agent_chrome`, `local.cua`, `local.voice` and `local.cli_agents` are advertised `healthy: false` and throw "not implemented" rather than returning fake success; supply real custom handlers/capabilities to use them.
- The Mac control API listens on `127.0.0.1` only, validates `Host` as loopback, and rejects cross-origin `Origin` requests (guards against DNS rebinding/CSRF from browser pages). It has no separate auth token by design; any local process can call it.
- The reverse-RPC hub binds pending RPC results to the specific bridge connection that received the call, so another connection cannot spoof a result.
- Telegram commands are accepted only from the target chat. **Set `telegram.allowedSenderIds` (or `DSH_DOTS_TELEGRAM_ALLOWED_SENDERS`) whenever the target chat can contain other participants**; an empty allowlist preserves single-user/Saved-Messages convenience but lets any sender in a group chat issue `/stopall`, approvals and `/dot` prompts. The allowlist matches only immutable numeric sender IDs (`sender_id`/`senderId`, `from_id`/`fromId`, `from.id`, `sender.id`, `user_id`/`userId`) or explicit username fields (`username`, `sender_username`, `from.username`, `sender.username`); mutable display names (`sender`, `from.name`, `name`) are ignored. Prefer numeric IDs. `/approve` with no ID and no reply falls back to the newest pending approval for convenience; an explicit unknown ID is refused and never approves another approval. `/sync` asks online bridge nodes to sync and triggers a parked-mission flush. Snoozed approvals return to pending when `snoozeUntilMs` expires.
- Container hardening: non-root UID/GID `10001`, read-only rootfs, `cap_drop: ALL`, `no-new-privileges`, tmpfs `/tmp`, memory/CPU limits, systemd tmpfs-staged credential file (`0400`).
- Backups use `sqlite3 .backup` into a private `mktemp -d` directory, verify `PRAGMA integrity_check`, compress with `zstd`, write mode `0600`, and rotate with configurable retention.
- Deployment helpers require `BatchMode=yes` and strict host-key checking; SSH host values are validated and option-like values rejected; paths are normalized (duplicate/trailing slashes collapsed) and rsync protects `.env*`, keys, secrets, local DBs, tests, the configured Telegram build context (default `telegram-mcp`) and any custom config/data/Telegram-data directory inside `/srv/dsh-dots` from `--delete`, so redeploys do not delete them. Existing files in a custom config directory are preserved (missing defaults are seeded); custom `DSH_DOTS_VAULT_HOST_PATH` / `DSH_DOTS_TELEGRAM_ENV_FILE` must be distinct direct files under the `/run/dsh-dots-secrets/` tmpfs so systemd never writes plaintext credentials to disk; data/config paths may not equal the install directory itself.
- Scheduler triggers fire only on a real schedule: `spec.intervalMs` / bot `intervalMs` (interval) or `spec.oneShot:true` / `kind:"once"` (single run, then disabled). Cron-like triggers without an interval are ignored (no cron parser is shipped), preventing repeated every-tick mission storms.

### Known limitations

- The included tests cover loopback/mocked Telegram MCP, mocked Steel, real bridge WebSocket/HTTP and SQLite; they do not prove behavior of a particular third-party `telegram-mcp` or Steel image version in production. Verify those sidecars separately.
- A single cloud process is expected per SQLite database. Multiple replicas writing one database are not supported.
- No built-in TLS, no built-in OAUTH login flow, no secret recovery: if the vault credential/key is lost, re-run the sealed vault push.
- The Mac bridge is macOS-first (launchd installer); the daemon itself runs on any Node 24+ OS but has no systemd/Windows service installer.
- `local.fs` is read/list only; write actions are intentionally not implemented in the default handler.
- Residual trust assumptions: `local.fs` checks real paths and opens with `O_NOFOLLOW`/`fstat`/size cap, but a concurrent local writer able to swap parent directories or grow a file during the read remains out of scope; Telegram target-chat scoping relies on the configured Telegram MCP response (the server enforces the allowlist but does not independently verify the upstream chat ID); the SSH fallback trusts the process answering `/healthz` on the local fallback port before sending credentials, so do not expose that port to other local users you do not trust.
- The Mac bridge advertises placeholder capabilities (`local.siyuan`, `local.agent_chrome`, `local.cua`, `local.voice`, `local.cli_agents`) as unhealthy and their default handlers throw "not implemented"; supply your own custom handlers/capabilities. `screen_unlocked`, battery and AC values are reported by the client and are not monitored from macOS by the default CLI daemon, so do not rely on the locked-screen guard without your own monitoring.
- Cash LLM budget is tracked per UTC day and persisted in SQLite `kv_state`; completions are serialized per client to avoid concurrent check-then-spend overshoot, unknown route tiers and unpriced cash routes are excluded, invalid/non-finite budgets fail closed to zero, any ambiguous paid-route failure (HTTP error, timeout/abort, malformed body) stops all further cash candidates in that completion, and a metered response without valid token usage additionally marks the daily budget exhausted. A single completion can still exceed the remaining budget because cost is known only after the provider response; the route is blocked on the next selection.

## Configuration

### Runtime config: `config/dots.yaml`

Values are non-secret. Environment variables override the listed keys. A JSON config file is also accepted via `DSH_DOTS_CONFIG`.

| Key | Default | Environment override | Notes |
| --- | --- | --- | --- |
| `server.host` / `server.port` | `127.0.0.1` / `3840` | `DSH_DOTS_BIND=host:port` | Non-loopback binds require `DSH_DOTS_ALLOW_REMOTE_BIND=true`. |
| `server.nodeId` | `cloud` | `DSH_DOTS_NODE_ID` | Used in HLCs, audit actors, handoff envelopes. |
| `server.timezone` | `UTC` | `DSH_DOTS_TIMEZONE` | Informational/plist timezone; set process `TZ` too if desired. |
| `telegram.mode` | `mac_bridge` | `DSH_DOTS_TELEGRAM_MODE` | `cloud_mcp`, `mac_bridge`, or `auto`. |
| `telegram.mcpUrl` | empty (disabled) | `DSH_DOTS_TELEGRAM_MCP_URL` | Required for direct `cloud_mcp`; compose sets `http://telegram-mcp:8765/mcp`. |
| `telegram.targetChatId` | `me` | `DSH_DOTS_TELEGRAM_CHAT_ID` | Chat used for alerts/commands. |
| `telegram.pollIntervalMs` | `5000` | `DSH_DOTS_TELEGRAM_POLL_MS` | `0` disables polling. |
| `telegram.allowedSenderIds` | `[]` | `DSH_DOTS_TELEGRAM_ALLOWED_SENDERS` (comma-separated) | Strongly recommended for group chats. |
| `llm.routes[]` | example routes | — | Edit providers/models/`vaultKey`; keys stay in the vault. Every `tier: "cash"` route must define numeric `costPer1kIn` and `costPer1kOut` or it is excluded. |
| `llm.allowCashFallback` / `dailyCashBudgetUsd` | `false` / `1.5` | `DSH_DOTS_ALLOW_CASH_FALLBACK`, `DSH_DOTS_DAILY_CASH_BUDGET_USD` | Cash spending is enabled only by server/config (`allowCashFallback`); mission payloads cannot override it. Spend is persisted per UTC day in SQLite and resets on the next day. |
| `steel.enabled` / `baseUrl` | `false` / `http://127.0.0.1:3000` | `DSH_DOTS_STEEL_ENABLED`, `DSH_DOTS_STEEL_URL` | Compose sets the sidecar URL when the `browser` profile is enabled. |
| `steel.maxSessions` | `2` | `DSH_DOTS_STEEL_MAX_SESSIONS` | Clamped to 1–2. |
| `atc.*`, `dreamer.*` | conservative defaults | — | Tune attention budget and nightly consolidation. |

Other server environment variables: `DSH_DOTS_DATA_DIR` (default `./.data`), `DSH_DOTS_CONFIG` (default bundled `config/dots.yaml`; missing explicit file fails fast), `DSH_DOTS_VAULT_FILE`, `DSH_DOTS_VAULT_FD`, `DSH_DOTS_VAULT_KEY` / `DSH_DOTS_VAULT_KEY_FILE`, `DSH_DOTS_ALLOW_ENV_FALLBACK` (default true; compose sets false), `DSH_DOTS_ALLOW_REMOTE_BIND` (default false), `DSH_DOTS_SCHEDULER_MS` (default 10000), `DSH_DOTS_AUTH_TOKEN`, `DSH_DOTS_HMAC_SECRET`, `DSH_DOTS_BRIDGE_PUBKEY`, `TELEGRAM_MCP_AUTH_TOKEN`, and the allowlisted provider keys (`DEEPSEEK_API_KEY`, `QWEN_API_KEY`, `DASHSCOPE_API_KEY`, `ZAI_API_KEY`, `ZAI_CODING_CN_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GITHUB_READONLY_PAT`).

### Mac bridge environment (`bridge/mac-bridge.js`)

| Variable | Default | Meaning |
| --- | --- | --- |
| `DSH_DOTS_NODE_ID` | sanitized hostname | Bridge node identity. |
| `DSH_DOTS_CLOUD_URL` | `http://127.0.0.1:3840` | Primary cloud URL reachable from the Mac (private tunnel/VPN or SSH-forwarded loopback). |
| `DSH_DOTS_SSH_HOST` | unset | SSH alias used for fallback tunnel; option-like values rejected. When unset, fallback still probes an already-open local port. |
| `DSH_DOTS_SSH_LOCAL_PORT` / `DSH_DOTS_SSH_REMOTE_PORT` | `13840` / `3840` | Local/remote ports for `ssh -L`. Strict host-key checking is enabled; add the host to `known_hosts` first. |
| `DSH_DOTS_BRIDGE_HTTP_PORT` (alias `DSH_DOTS_BRIDGE_CONTROL_PORT`) | `3849` | Loopback control API port; `false`/`off` disables. |
| `DSH_DOTS_BRIDGE_DATA_DIR` | `~/.local/share/dsh-dots-bridge` | Offline outbox SQLite directory. |
| `DSH_DOTS_AUTH_FILE` | `~/.dsh/dots-bridge-auth.json` | Shared auth file (`0600` enforced). |
| `DSH_DOTS_FS_ROOTS` | empty (deny all) | `path.delimiter`-separated allowed roots for `local.fs`. |
| `DSH_DOTS_LOCAL_TELEGRAM_MCP_URL` | `http://127.0.0.1:8765/mcp` | Local Mode 2 telegram-mcp URL. |
| `DSH_DOTS_TELEGRAM_FORWARD` | `false` | Enable Mode 1 loopback TCP forwarder. |
| `DSH_DOTS_TELEGRAM_LOCAL_PORT` / `DSH_DOTS_TELEGRAM_REMOTE_PORT` / `DSH_DOTS_TELEGRAM_SSH_PORT` | `8765` / `8765` / `18765` | Forwarder ports. |
| `DSH_DOTS_TELEGRAM_REMOTE_HOST` | hostname of `DSH_DOTS_CLOUD_URL` | Upstream telegram-mcp host when direct transport is active. |

### Deployment variables (`.env.example`)

`DSH_DOTS_BIND_ADDR` (default `127.0.0.1`), `DSH_DOTS_HOST_PORT` (3840), `DSH_DOTS_PROTECTED_PORTS` (host port, 3841, 8765), `DSH_DOTS_TELEGRAM_BIND_ADDR` (127.0.0.1), `DSH_DOTS_TELEGRAM_HOST_PORT` (8765), `DSH_DOTS_DOCKER_SUBNET` (172.30.42.0/24), `DSH_DOTS_BROWSER_SUBNET` (172.30.43.0/24), `DSH_DOTS_BRAIN_IP` (172.30.42.10), `DSH_DOTS_PROTECTED_SUBNETS` (both subnets), `DSH_DOTS_BROWSER_EGRESS_GUARD` (true), data/config/vault paths, image variables, `TZ`, Telegram/Steel feature toggles and firewall variables. The deploy helper accepts these as environment variables (or `--bind-addr`) and writes them to `/etc/dsh-dots/compose.env` on the server; `.env` on the server is optional for Compose when using the helper. Keep `.env` out of version control. `.env.example` contains no secrets and is tracked in git.

## Manual setup

### 1. Cloud host (Docker Compose + systemd)

On the cloud Linux host, prerequisites: Docker Compose v2, Node 24+ (for the helpers on your workstation; the container carries Node), `ssh`, `rsync`, `sudo`, and optionally `age`/`sqlite3`/`zstd`. The target SSH host must already be in your `~/.ssh/known_hosts` and allow non-interactive key auth (`BatchMode=yes`).

From your workstation in this package directory:

```bash
npm run check
npm test
```

1. **Create server config.** Copy `config/dots.yaml` (already a portable default) and edit:
   - `server.nodeId`, `server.timezone`;
   - `telegram.mode` / `mcpUrl` / `targetChatId` / `allowedSenderIds`;
   - `llm.routes` (base URLs, models, vault key names);
   - `steel.enabled` only if you deploy the `browser` profile.
2. **Configure portable `.env` values.** Copy `.env.example` to `.env` in this package directory (git-ignored) or export the variables; keep default `DSH_DOTS_BIND_ADDR=127.0.0.1`. The deploy helper parses local `.env` without executing shell (only `DSH_DOTS_*` and `TZ` keys; exported env vars take precedence; inspect with `./scripts/deploy-cloud.sh --host <host> --print-config`) and forwards host paths (`DSH_DOTS_DATA_ROOT`, `DSH_DOTS_CONFIG_DIR`, `DSH_DOTS_TELEGRAM_DATA_DIR`, `DSH_DOTS_VAULT_HOST_PATH`, `DSH_DOTS_TELEGRAM_ENV_FILE`), subnets (`DSH_DOTS_DOCKER_SUBNET`, `DSH_DOTS_BROWSER_SUBNET`, `DSH_DOTS_BRAIN_IP`, `DSH_DOTS_PROTECTED_SUBNETS`), browser egress guard, firewall variables (`DSH_DOTS_PUBLIC_IF`, `DSH_DOTS_ALLOWED_BINDS`, `DSH_DOTS_NFT_*`), image pins, `TZ`, `DSH_DOTS_HOST_PORT`, `DSH_DOTS_PROTECTED_PORTS`, `DSH_DOTS_NODE_ID`, Telegram bind/port/chat/allowed-senders and `DSH_DOTS_BACKUP_RETENTION_DAYS` to `/etc/dsh-dots/compose.env` and uses them for build/firewall/audit/backup/systemd. `.env` is intentionally not uploaded by rsync; for manual Compose operation without the helper, place `.env` at `/srv/dsh-dots/.env` on the server. Default publishing is `127.0.0.1:3840`; leave it unless you deliberately configure a private interface or override file.
3. **Prepare secrets.** Create a credentials YAML (default `~/.dsh/.credentials.yaml`, or pass `--input`) containing only allowlisted Tier C1/C2 keys and generate the shared bridge auth:
   ```bash
   node scripts/sync-vault-to-cloud.mjs --dry-run --generate-auth --input ~/.dsh/.credentials.yaml
   ```
   `--dry-run` prints **key names/classification only** and creates/reuses `~/.dsh/dots-bridge-auth.json` (`0600`) without printing values. The deploy helper installs `/usr/local/sbin/dsh-dots-seal-vault` on the host; the sealed vault is pushed after the first helper run (step 5). If you prefer to push before the first deploy, first install the root sealing helper on the host (`sudo install -m 0700 /srv/dsh-dots/deploy/dsh-dots-seal-vault.sh /usr/local/sbin/dsh-dots-seal-vault` after syncing the files).
   - **Manual fallback for local testing:** place a JSON vault at the host path mounted as `/run/dsh-dots-secrets/dsh_dots_vault` (`0600`, owned by UID 10001 or readable by it). Never commit this file. For production, prefer systemd credentials.
4. **Deploy the host stack:**
   ```bash
   ./scripts/deploy-cloud.sh --host <your-ssh-host> [--with-browser] [--with-telegram] [--bind-addr 127.0.0.1] [--allow-remote-bind]
   ```
   The helper runs local checks/tests, validates all path/host/subnet/firewall/image arguments, provisions the configured data/config directories, rsyncs source/config (excluding secrets, tests, local DBs, and the user-provided `telegram-mcp` directory), writes `/etc/dsh-dots/compose.env`, installs the sealing helper/systemd unit/firewall guard/cron backup, builds the core image, and starts the service if `/etc/dsh-dots/vault.cred` already exists. It refuses non-loopback `--bind-addr` unless `--allow-remote-bind` is passed.
   - `--with-telegram` expects a Dockerfile at `DSH_DOTS_TELEGRAM_BUILD_CONTEXT/Dockerfile` (default `/srv/dsh-dots/telegram-mcp/Dockerfile`); supply your own `telegram-mcp` image/context. Stop any local telegram-mcp session before enabling the cloud profile.
   - `--with-browser` pulls `DSH_DOTS_STEEL_IMAGE` (pin a tag/digest), enables the Steel profile, and starts the sidecar on `browser_egress` only.
   - Optional private/VPN exposure: copy `docker-compose.override.example.yml` to `docker-compose.override.yml` on the server, set `DSH_DOTS_VPN_BIND_ADDR` (and optionally `DSH_DOTS_VPN_HOST_PORT` / `DSH_DOTS_TELEGRAM_VPN_BIND_ADDR`) to your private interface address(es), and set `DSH_DOTS_ALLOWED_BINDS` for the audit guard. The deploy helper accepts those variables from its environment or local `.env`, forwards them into `/etc/dsh-dots/compose.env`, and uses that file with `docker compose --env-file`; setting a VPN bind address is explicit opt-in for that private binding. Do not publish `0.0.0.0` on the public interface without an external firewall and TLS.
5. **Push sealed secrets and start the service** (skip the push if you already staged a vault):
   ```bash
   node scripts/sync-vault-to-cloud.mjs --host <your-ssh-host> --generate-auth --input ~/.dsh/.credentials.yaml
   # optional: --age-pubkey <age-public-key> (matching private key at /etc/dsh-dots/age.key)
   ssh <your-ssh-host> 'sudo systemctl enable --now dsh-dots-cloud.service'
   ```
   The push streams JSON over SSH stdin to `systemd-creds encrypt`; the resulting encrypted credential is `/etc/dsh-dots/vault.cred`, decrypted by systemd into a tmpfs-backed file readable only by the container UID. Re-running the deploy helper with the vault present also enables/restarts the service. Verify health and the listening-port audit:
   ```bash
   ssh <your-ssh-host> 'curl -fsS http://127.0.0.1:3840/healthz'
   ssh <your-ssh-host> 'sudo DSH_DOTS_ALLOWED_BINDS=127.0.0.1,::1 /srv/dsh-dots/deploy/firewall-guard.sh --audit-ports'
   ```
   **Optional credentials/transport helpers** (explicit, not auto-provisioned):
   - Age transport: generate the host key once with `sudo age-keygen -o /etc/dsh-dots/age.key` (`chmod 0400`), copy the printed public key, and pass `--age-pubkey <age1...>` to `sync-vault-to-cloud.mjs`. The remote seal helper decrypts with `/etc/dsh-dots/age.key` before `systemd-creds encrypt`.
   - Telegram MCP environment: the systemd unit decrypts `/etc/dsh-dots/telegram-mcp.cred` when present into the configured tmpfs env path (otherwise creates an empty file). Create it from stdin with `sudo systemd-creds encrypt --name=telegram_mcp_env - /etc/dsh-dots/telegram-mcp.cred` (pipe `KEY=VALUE` lines; e.g. your Telegram MCP API credentials), mode `0600`.
   - Envelope-key transport (`--envelope-key-env <ENV_VAR>` in `sync-vault-to-cloud.mjs`) encrypts the vault payload locally with AES-256-GCM using a passphrase from that environment variable. The server then needs `DSH_DOTS_VAULT_KEY` (or `DSH_DOTS_VAULT_KEY_FILE`) in its runtime environment to decrypt; the bundled compose/systemd templates do not forward it, so this mode is for advanced/manual deployments. Prefer systemd-creds (default) or age transport.
   A direct SSH port-forward is the safe default remote access method:
   ```bash
   ssh -N -L 127.0.0.1:13840:127.0.0.1:3840 <your-ssh-host>
   ```

Manual equivalent without the helper: copy `src/`, `config/`, `deploy/`, `package.json`, `Dockerfile`, `docker-compose.yml` to `/srv/dsh-dots`, install `.env`/environment values for custom paths/firewall, install the systemd unit and helper scripts as the helper does, create the configured data directory (default `/var/lib/dsh-dots`) owned by UID/GID 10001 (`0700`), mount your config at `/config/dots.yaml`, stage the vault secret, run `docker compose up -d --remove-orphans`, run `deploy/firewall-guard.sh`, and install `deploy/backup-sqlite.sh` in cron. Set `COMPOSE_PROFILES=browser` / `telegram` to enable profiles.

### 2. Mac bridge (optional)

On the Mac (Node 24+):

```bash
# Preview resolved paths and generated plists; writes nothing:
node scripts/install-mac-bridge.mjs --dry-run

# Install launchd agents for the current user (no secrets in plists):
node scripts/install-mac-bridge.mjs --install \
  --cloud-url http://127.0.0.1:13840 \
  --ssh-host <your-ssh-host> \
  --ssh-remote-port 3840 \
  --node-id <your-mac-node-id> \
  --fs-roots "$HOME/Projects" \
  [--telegram-forward]
```

- `--cloud-url` defaults to `http://127.0.0.1:3840`; point it at a private tunnel URL (for example the SSH `-L` forward above) or your private VPN address. `--ssh-host` is optional; when present, the bridge can establish a persistent `ssh -L` fallback tunnel (host key must already be in `known_hosts`).
- Auth tokens are read from `~/.dsh/dots-bridge-auth.json` (`0600`); generate it with `node scripts/sync-vault-to-cloud.mjs --dry-run --generate-auth` before starting the bridge. Plists contain paths/ports/env names only and are checked against secret patterns before writing.
- Default labels are neutral (`com.dshdots.bridge`, `com.dshdots.sync-midnight`); override the prefix with `--label-prefix`.
- Control API (loopback only): `GET /healthz` → `{ ok: true }`; `GET /status` → transport/cursor/outbox/capability snapshot; `POST /sync` → immediate delta sync; `POST /wake`; `POST /drain`.
- Uninstall: `node scripts/install-mac-bridge.mjs --uninstall` (boots out agents and removes generated plists; your outbox/auth/data remain until you delete them manually).

### 3. DSH integration

This service is a companion process, not a Cordis plugin:

- Do **not** run `dsh plugin --profile desktop add .../plugins/dots-cloud`; there is no plugin patch/manifest to load into DSH.
- Your DSH agents/tools interact with the cloud HTTP API (`/api/status`, `/api/missions`, `/api/approvals`, `/api/memory`, `/api/sync/*`, `/api/bridge/*`, `/api/telegram/*`) using the configured bearer/HMAC/Ed25519 credentials, or via the Mac bridge control API. Keep credentials out of agent prompts; prefer an injected HTTP wrapper/tool or local-only credential helper.
- Mode 2 (`telegram.mode: "mac_bridge"`) uses the Mac bridge's `local.telegram` capability to call a local `telegram-mcp` at `127.0.0.1:8765/mcp`; Mode 1 (`cloud_mcp`) calls a remote/cloud Telegram MCP URL directly. Mode `auto` prefers direct and falls back to the bridge.

## Ask your agent (setup prompt)

Copy this block, replace every `<...>` placeholder with your own values, and give it to a coding agent working in a clone of this repository. Never paste API keys into chat: place them in your credentials/vault file and tell the agent only which keys are present.

```text
Set up plugins/dots-cloud as a self-hosted DSH Dots companion service (NOT a dsh plugin install).
Values I supply:
- SSH host alias for my cloud Linux host: <ssh-host-alias> (already in known_hosts, key-only auth, sudo available)
- Data root (default /var/lib/dsh-dots), config dir (default /srv/dsh-dots/config), Telegram data dir and vault host path: <data-root>, <config-dir>, <telegram-data-dir>, <vault-host-path> (remote install dir is fixed at /srv/dsh-dots by the deploy helper)
- Cloud node id: <cloud-node-id>; timezone: <iana-timezone>
- Host publish address/port (default 127.0.0.1:3840): <bind-addr>, <host-port>
- Optional private/VPN bind address for the cloud API: <private-bind-addr-or-none>
- Telegram mode (cloud_mcp | mac_bridge | auto): <telegram-mode>
- Telegram MCP URL (if cloud_mcp/auto): <telegram-mcp-url-or-empty>
- Telegram target chat id: <chat-id>; allowed sender ids/usernames: <comma-separated-senders-or-empty>
- LLM routes I want (provider base URLs, models, vault key names): <routes-description>
- Vault/credentials file path on my workstation containing allowlisted keys: <path-to-credentials-file>
- Optional age public key for vault transport: <age-pubkey-or-none>
- Steel browser sidecar enabled? (yes/no); image tag/digest if yes: <steel-image>
- Telegram cloud sidecar enabled? (yes/no); path to my telegram-mcp Dockerfile/context: <telegram-context>
- Optional Mac bridge: yes/no; my Mac node id: <mac-node-id>; primary cloud URL reachable from Mac: <cloud-url>
- Optional Mac SSH fallback host/ports: <ssh-host-or-none>, <local-port>, <remote-port>
- Mac local.fs allowed roots (or empty to keep disabled): <paths>
- Backup retention days: <days>
- Firewall public interface (or empty to auto-detect): <iface-or-empty>
- Firewall allowed bind addresses / protected subnets / browser egress guard (defaults: 127.0.0.1,::1,localhost / both compose subnets / true): <allowed-binds>, <protected-subnets>, <browser-egress-guard>
Steps:
1. Read plugins/dots-cloud/README.md, config/dots.yaml, .env.example and deploy/ scripts. Do not edit files outside plugins/dots-cloud except user-local auth/config files and remote deployment performed by the helper; never edit the live DSH profile.
2. Run `npm run check` and `npm test` in plugins/dots-cloud; report exact exit codes/counts.
3. Ask me to put secrets in my credentials/vault file; never print secret values or commit them. Generate/verify ~/.dsh/dots-bridge-auth.json with `sync-vault-to-cloud.mjs --dry-run --generate-auth`.
4. Configure config/dots.yaml (non-secret) and .env/environment variables from .env.example for my values. Keep default loopback publishing unless I explicitly gave a private bind address.
5. Run deploy-cloud.sh with --host <ssh-host-alias> and only the profiles I enabled; it installs the sealing helper, systemd unit, firewall rules, and builds images (it warns if no vault exists yet).
6. Push the sealed vault with sync-vault-to-cloud.mjs --host <ssh-host-alias> --generate-auth (and --age-pubkey if I gave one), then start the service with `ssh <ssh-host-alias> 'sudo systemctl enable --now dsh-dots-cloud.service'`.
7. If installing the Mac bridge, generate/preview with --dry-run, then --install with my values; do not commit generated plists.
8. Verify health, run firewall-guard --audit-ports with my private bind addresses, test the backup script, and report any limitations or skipped platform checks honestly.
```

## Operations

### Backup and restore

- The deploy helper installs `/etc/cron.d/dsh-dots-backup` running `/srv/dsh-dots/deploy/backup-sqlite.sh` at 03:45 daily, wired via `/etc/dsh-dots/backup.env` (`0600`) to the configured `DSH_DOTS_DATA_ROOT`, backup dir and `DSH_DOTS_BACKUP_RETENTION_DAYS` (default 14). It creates a consistent SQLite snapshot via `.backup`, verifies `PRAGMA integrity_check`, compresses to `<backup-dir>/brain-YYYY-MM-DD.sqlite.zst` (`0600`), and prunes files older than the retention window.
- Custom paths: `DSH_DOTS_DATA_ROOT` (defaults for DB/backups derive from it) or explicit `DSH_DOTS_DB_PATH`, `DSH_DOTS_BACKUP_DIR`, `DSH_DOTS_BACKUP_RETENTION_DAYS`.
- Restore (maintenance window): `sudo systemctl stop dsh-dots-cloud.service`, decompress the chosen `.zst` to the database path (`/var/lib/dsh-dots/db/brain.sqlite`), `chown 10001:10001` the DB and directory, remove stale `-wal`/`-shm` sidecars for that snapshot, then start the service and check `/healthz` and `/api/audit/verify` with your credentials.

### Update

1. Pull/checkout the new version of this repository, run `npm run check && npm test`.
2. Re-run `./scripts/deploy-cloud.sh --host <host>` with the same profile flags (it re-syncs and rebuilds; user `telegram-mcp` build context and override files are preserved).
3. Re-push the sealed vault only if secrets changed (`sync-vault-to-cloud.mjs --host <host>`).

### Rotating bridge auth

Stop the Mac bridge, remove/rotate `~/.dsh/dots-bridge-auth.json` (or regenerate), push the new sealed vault to the cloud, restart the cloud service and bridge. All clients sharing the old token must be updated.

### Uninstall

- Cloud: `sudo systemctl disable --now dsh-dots-cloud.service`, `docker compose down` in `/srv/dsh-dots` (with `--profile browser --profile telegram` if used), remove `/etc/systemd/system/dsh-dots-cloud.service`, `/etc/dsh-dots`, `/etc/cron.d/dsh-dots-backup`, `/usr/local/sbin/dsh-dots-seal-vault`, and the `/srv/dsh-dots` tree after backing up your data root. Remove firewall rules added to `DOCKER-USER`, the host `INPUT` DROP rule for the browser subnet, and any optional forwarding rule manually if no longer wanted.
- Mac: `node scripts/install-mac-bridge.mjs --uninstall`; optionally delete `~/.local/share/dsh-dots-bridge` and `~/.dsh/dots-bridge-auth.json`.

## Verification

Run from this package directory:

```bash
npm run check                 # node --check for all JS/MJS + bash -n for shell scripts (bash skipped cleanly if absent)
npm test                      # node:test unit/integration/E2E/portability/security regression suite
node scripts/install-mac-bridge.mjs --dry-run --json   # dynamic plist rendering + plutil lint on macOS
node scripts/sync-vault-to-cloud.mjs --dry-run         # audit-only secret classification (prints key names only)
```

Platform notes: `plutil -lint` runs only on macOS and is reported as skipped on other platforms; bash syntax checks are skipped if bash is unavailable. The test suite uses loopback servers and mocks Telegram MCP, Steel and LLM HTTP; it does not require Docker, network access, real credentials, or macOS.

## License

[MIT](../../LICENSE)

# Dots — Proactive Agent Subsystem (`@local/dsh-proactive-bots`)

**English** | [Русский](./README.ru.md)

A portable DeepSeek Harness (DSH) plugin that adds a proactive companion **Dots** and a fleet of
specialist bots with long-term memory, initiative governance, budget-aware model routing,
sealed website login, and optional live voice calls. Everything that is specific to a person or
machine is configured by you — no VPN endpoints, local usernames, university portals, browser
binaries, model aliases, or timezones are baked into the source.

## Try Dots 0.4.1

| Goal | First step |
|---|---|
| Try a private follow-up | Start a new question with `Without memory.` to omit past conversation, personal recall and profile notes from this turn. Your current message still goes to the selected model. |
| Correct a saved fact | Try `Remember that my gym membership is Silver.` followed by `Correction: my gym membership is Gold.` [Local memory commands](docs/memory-saved-command.ru.md) handle these examples without calling a model. |
| Ask for a reminder | Send `When we discuss the trip, remind me to check my passport.` Ask `What are my active reminders?` to review topic reminders. See scheduled tasks separately. |
| Verify web results | Ask `Read https://www.iana.org/domains/reserved and cite the two RFCs in the first paragraph.` Open the source details under the reply. [Usage](docs/usage.ru.md) distinguishes measured tokens from uncertain costs. |
| Create a specialist | Pick one of [ten presets](docs/presets-and-progress.ru.md), choose the reply language and format, and try the editable example. |
| Choose with a click | Send `/poll Which format? \| Short \| Step by step` or `/seats`. [A2UI cards](docs/interactive-cards.md) include a review before submitting. The theater uses simulated inventory. |
| Find a setting | Search Dots settings for “quiet hours”, “microphone” or “budget”. [Search](docs/settings-search.ru.md) takes you to the matching control. |
| Follow up on a promise | Enable [drafts from commitments](docs/commitment-drafts.ru.md) in Assignments and learning. After “I promised to prepare the report by Friday” you can save a draft. Review and accept a plan separately to start it. |
| Set a goal for several days | Open **More → Assignments** and define [what counts as done](docs/assignments.ru.md). Check Today for deadline risk, progress and acceptance. |
| Find an earlier message | Start with “Search our chat history.” Open “What the bot saw” below the answer. Use “Don’t search our chat history” to opt out for a turn. Type `/excerpts` to [choose up to 20 of your saved messages](docs/memory-episodes.ru.md). See [recall results](docs/memory-chat-results.ru.md). |
| Teach by showing | Open **Settings → DeepDive** on macOS and try the example before sharing a window. Review a proposed skill, then type `/practice` or [walk through it by voice](docs/deepdive-practice.ru.md). |
| Call a bot | Preview and pin a voice, interrupt it or ask it to save a note. Review [voice measurements](docs/voice-comparison.ru.md) and [Silero setup](docs/silero-setup.md). |
| Grant access | Review [Mac and MCP](docs/access.ru.md), [a separate browser](docs/browser-access.md) and [API credentials](docs/api-vault.ru.md). Enter secrets only through the dedicated controls. |
| Continue on your phone | Set up a private [Telegram bot](docs/telegram-remote.ru.md) and [send selected messages](docs/telegram-transfer.md). The optional Dots Cloud service can run while the Mac is asleep. |
| Review changes over time | Enable [Dreams](docs/dreams.ru.md) for a bot to see evidence, review outcomes and undo an adjustment. |

See the [research notes](docs/research.ru.md) for the reasoning behind these choices and [context budgeting](docs/context-budget.ru.md) for a breakdown of space reserved before each model call. Several detailed guides are in Russian.

## Everyday use

- Pick English or Russian in Settings. Each bot has a silhouette, palette, tone and reply length. Help text and instruction previews support Markdown.
- Paste a photo or drop up to four images into chat. Choose a vision-capable model for analysis.
- A new preset bot cannot read personal notes by default. Saving or pinning a note keeps that setting. Open **Profile → Memory → Review access** to allow relevant notes you added to this profile in direct chat, including earlier ones. **Ask about messages** sends only the question and checked excerpts. A cloud model may receive this data. **Revoke access** in the same profile stops future reads without deleting notes or recalling data already sent. The shared graph, other bots, tools and background jobs gain no access.
- Ask “When we discuss Japan, remind me to check my passport.” Cancel it under Memory → Topic reminders. [Memory design and deletion limits (Russian)](./docs/memory.ru.md).
- During a call, try “Save your last answer to chat” or “Hang up.” Losing an explicitly selected microphone pauses capture until reconnection or a new selection.
- On macOS, open a separate Chrome instance from site access settings. Bind a login to one bot and an exact site. [Sign in, use the vault and revoke access](./docs/browser-access.md).
- Check median and p95 latency in model settings. Local targets are 1.5 s for the first status or answer, 4 s for a direct answer and 45 s for a worker. Dots keeps the most recent 128 samples in memory. Provider timing varies.

## What you get

- **Chief Meta-Bot "Prime" & specialist bots** — create, clone, schedule, and govern bots from
  the Dots UI or with agent tools (`bot_create`, `bot_update`, `bot_grant_scope`, …).
- **DendrEM memory** — layered bot memory + SQLite Life Graph with trust tiers
  (`T0_USER_EXPLICIT`, `T1_VERIFIED_LOCAL`, `T2_PROPOSED`, `T2_CONFIRMED`,
  `T3_EXTERNAL_UNTRUSTED`) and confidentiality compartments (`PUBLIC` … `SECRET_NO_MEMORY`).
- **Initiative Governor** — quiet hours, anti-spam attention budgets, deduplication, engagement
  feedback, and a global/per-bot kill switch.
- **Budget-aware routing (CashGuard)** — subscription-first model selection, optional custom
  model catalog, daily/monthly caps, and a hard gate on the OpenAI 272k-token price cliff.
- **Secret Vault** — AES-256-GCM website credentials in the host data directory
  (`0600`), secret handle bindings for bots, redaction of prompts/logs/events, and HITL browser
  login without exposing passwords to the model.
- **Optional integrations** — local/remote browser automation over CDP (opt-in; disabled by default),
  an LMS/portal helper CLI, a local bridge/cloud endpoint, MCP server/scope integration, local
  Ollama, and an optional sessions CLI.
- **Voice Call overlay** — locks the voice after audio starts. Engine fallback is limited to
  the first audio startup. Calls support microphone selection and barge-in.
- **Multi-lane research & swarms**, curated bot templates, bilingual English/Russian UI.

## Requirements

- DeepSeek Harness `^0.3.0-rc.1 || ^0.4.0-rc.1` and Node.js `>=24`. Tested on `0.3.0-rc.4` and `0.4.0-rc.1`. Dots has its own version range. Optional plugins may need their own updates.
- Optional companion plugins, auto-detected when present:
  - `@local/dsh-mcp-router` exposes the `localMcpScope` Cordis service used by workers for MCP
    call policy. The plugin fails closed when a run requires MCP policy enforcement and no scope
    service is available. The service name can be changed in settings.
  - `@local/dsh-voice-whisper` supplies local recognition. When absent, Dots can use an existing [verified GigaAM-v4 installation](core/voice-call/stt/README.ru.md) on Apple Silicon. It starts on demand. No model downloads occur. The chat composer also supports the selected DSH speech provider, with a choice before recording.
  - A model-quota plugin exposing `localModelQuota` for quota-aware routing (optional).
- No sibling plugin is required for the core UI, memory, scheduling, vault, or security plane.

## Permissions

- **DSH host services:** owner-only HTTP routes via `connection.fetch`, optional stream
  `localProactiveBots/follow`, `llm` (model calls + live catalog discovery), `subagents`
  (worker activations), `tools` (Prime host tools), optional `localVoice`/`speechToText`,
  optional `localMcpScope`, optional `storageDomain` (DSH domain storage).
- **Filesystem:** the plugin writes its SQLite memory store, encrypted vault, attachments and
  optional storage-state under `dataDir` (`~/.dsh/proactive-bots` or `DSH_DOTS_DATA_DIR` /
  host config, `0600` vault files). Worker file access is gated by each bot manifest's
  `filesystem.mode`/`allowedRoots`/`deniedPaths`; empty roots confine a bot to the session
  workspace/plugin root, not the whole host.
- **Shell:** the host never interpolates commands into a shell; LMS helper, optional browser CLI,
  sessions CLI and local TTS run via `execFile`/`spawn` with argv and `shell:false`. Bot shell
  tools run only when the manifest enables shell with an allowlist/workflow, and metacharacters
  are rejected for allowlisted commands in every mode.
- **Browser / Computer Use:** optional CDP browser (explicitly configured CDP URL and browser CLI path/name; disabled by default) and CUA
  operate through DSH/host tools. OS Accessibility/Screen Recording permissions for the helper
  app are granted by you; manifest allowed bundle IDs are enforced, and raw code CUA tools
  (`cua_run_code`/`cua`) are denied by the deterministic guard.
- **Credentials & network:** site passwords are encrypted locally (AES-256-GCM key `0600`);
  optional network contacts are limited to endpoints you configure (cloud bridge, LMS helper,
  TTS providers, model routes via DSH). No maintainer endpoints or credentials are embedded.
- **Approvals:** L3/L4 actions require explicit user approval; L4 additionally requires a
  server-issued single-use step-up token bound to the pending operation.

## Installation

From a clone of the repository:

```bash
dsh plugin --profile <profile> add "file:/absolute/path/to/plugins/proactive-bots"
dsh plugin --profile <profile> list
```

Restart DeepSeek Harness to load the bundle. `<profile>` is your profile name (`desktop`, `web`,
`headless`, …). Do not edit the profile's `node_modules` or `dsh.profile.bundles` by hand.

## Agent-assisted setup (copy-paste block for your installation agent)

You only need to send your own details; the agent can install the plugin, fill the settings
below through the Dots Settings UI/config/env, validate them, and verify the result. Never paste
passwords or API tokens here — put secrets in DSH credentials/Secret Vault, not in config.

```text
Install the proactive-bots plugin from this repository:
  dsh plugin --profile <profile> add "file:<absolute-path>/plugins/proactive-bots"
Then configure it for me (do not edit plugin source code):

- Timezone (IANA): <e.g. Europe/Berlin>            (DSH_DOTS_TIMEZONE or Settings -> defaultTimezone)
- Instance name: <optional display name>
- Node ID: <optional id; defaults to system hostname>
- Cloud bridge URL: <optional, e.g. http://127.0.0.1:3849>   (leave empty to disable)
- Public cloud endpoint: <optional display URL>
- Browser automation CDP URL: <optional CDP endpoint; leave empty to disable>
- Browser CLI binary: <explicit command/path if you use HITL browser login; empty disables it>
- LMS/portal helper: enabled=<yes/no>, domain=<host>, login URL=<https URL>, label=<name>,
  script path=<path to helper CLI>, python binary=<python3 or venv path>,
  storage-state path=<optional path>, CDP URL override=<optional>, SSO hosts=<comma-separated>
- MCP: scope service name=<default localMcpScope>, router config path=<optional path>,
  default servers for new bots=<comma-separated>, excluded servers=<comma-separated>
- Workspace roots for new Prime/bots: <comma-separated absolute paths>
- Default shell allowlist: <comma-separated commands, e.g. git, ls, node, npm>
- Models: fast/deep voice brains=<provider/model or empty for auto>,
  default TTS engine=<engine id; default browser-webspeech>
  Optional custom model catalog: <list of provider/id/billingTier/contextWindow> if my providers are not in the built-in catalog.
- Local runtime: Ollama URL=<default http://127.0.0.1:11434>
- Sessions CLI path: <optional path or command; leave empty to disable>
- Apply values via Dots Settings -> Integrations & Instance (preferred) or cordis config `integrations`,
  or DSH_DOTS_* environment variables. Validate with `npm run check` and `npm test`, then tell me to restart DSH.
Never write secrets/passwords/tokens into config; use the Secret Vault/credentials UI.
```

## Manual settings walkthrough

Open **Plugins → Dots** or **Settings → Dots** (also `Cmd/Ctrl+Shift+P` opens the Dots studio).

1. **Appearance & Behavior** — show/hide Dots, chat text size, response brevity, marine theme.
2. **Models** — chat model pin (Auto or any route reported by the host catalog), billing policy,
   optional fast/deep voice brain overrides (empty = router decides), and a hint listing routes.
3. **Voice (TTS)** — choose an engine from the host `/call/engines` list; browser speech is the
   neutral default. Auto-deep toggles voice tool escalation.
4. **Quiet Hours & CashGuard** — quiet-hours window, timezone (IANA, validated; “Use system
   timezone” helper), daily soft/hard caps, monthly cap, per-turn confirmation, urgent I4
   breakthrough toggle.
5. **Integrations & Instance** — collapsible cards:
   - *Instance, Bridge & Workspace*: instance name, node ID, cloud bridge URL, display endpoint,
     workspace roots, default shell allowlist.
   - *Browser Automation*: CDP URL and optional browser CLI binary (both disabled when empty).
   - *LMS / Portal Helper*: enable switch, domain, label, login URL, helper script path, Python
     binary, storage-state path, CDP override, allowed SSO hosts.
   - *MCP Scope & Server Allowlists*: Cordis scope service name, router config path, default and
     excluded MCP servers for new bots.
   - *Models, Local Runtime & Sessions*: Ollama URL, optional sessions CLI path.
6. **Reset & Onboarding** — reset Dots data/chats (vault wipe optional).
7. **Approvals** — L3/L4 requests. L4 approvals require ticking the confirmation and receiving a
   short-lived, single-use server step-up token for that exact operation.
8. **Secret Vault** — add site credentials (encrypted locally) or use HITL browser login. The
   password is never shown to the AI or returned by public list APIs.
9. **Cloud Bridge** — shows configured/connected status, transport, endpoint, queue, and sync
   button (disabled when no bridge URL is configured).

## Configuration reference

Precedence (highest wins): **environment (`DSH_DOTS_*`) > host/plugin config
(`config.integrations` in `cordis.patch.yml`) > saved Dots settings > built-in defaults**.
This includes `DSH_DOTS_TIMEZONE` and `DSH_DOTS_DATA_DIR`, which always win over host config and
saved settings. The settings UI shows effective values, but saving unrelated settings only
persists fields that differ from the inherited env/host/default baseline. Invalid values fail
with a `ValidationError` naming the field.

| Setting (`integrations.*`) | Default | Env variable | Notes |
|---|---|---|---|
| `defaultTimezone` (top-level setting) | `UTC` | `DSH_DOTS_TIMEZONE` | IANA name for cron/quiet hours. Env/host config override stored settings; omit it from host config to let the UI edit it. Inherited values are never persisted by UI saves. |
| `identity.instanceName` | `""` | `DSH_DOTS_INSTANCE_NAME` | Display label |
| `identity.nodeId` | `""` | `DSH_DOTS_NODE_ID` | Defaults to host hostname where reported |
| `identity.cloudBridgeUrl` | `""` (disabled) | `DSH_DOTS_CLOUD_BRIDGE_URL` | Absolute http(s) URL; no embedded credentials |
| `identity.cloudEndpoint` | `""` | `DSH_DOTS_CLOUD_ENDPOINT` | Display-only endpoint |
| `identity.workspaceRoots` | `[]` | `DSH_DOTS_WORKSPACE_ROOTS` | Comma list; allowed roots for new bots |
| `identity.shellAllowlist` | `[]` | `DSH_DOTS_SHELL_ALLOWLIST` | Comma list; default command allowlist |
| `browser.cdpUrl` | `""` (disabled) | `DSH_DOTS_CDP_URL` | Opt-in origin URL only (no path); nothing is contacted until set |
| `browser.agentChromeBin` | `""` (disabled) | `DSH_DOTS_AGENT_CHROME_BIN` | Explicit binary name/path; empty disables HITL browser launch (no implicit execution) |
| `lms.enabled` | `false` | `DSH_DOTS_LMS_ENABLED` | Boolean |
| `lms.domain` | `""` | `DSH_DOTS_LMS_DOMAIN` | Bare hostname |
| `lms.label` | `""` | `DSH_DOTS_LMS_LABEL` | Display label |
| `lms.loginUrl` | `""` | `DSH_DOTS_LMS_LOGIN_URL` | HTTPS (http only loopback); host must match domain |
| `lms.scriptPath` | `""` | `DSH_DOTS_LMS_SCRIPT` | Helper CLI script; empty = unconfigured |
| `lms.pythonBin` | `python3` | `DSH_DOTS_LMS_PYTHON` | Executable command/path |
| `lms.storageStatePath` | `""` | `DSH_DOTS_LMS_STORAGE_STATE` | Optional browser storage-state file |
| `lms.cdpUrl` | `""` | `DSH_DOTS_LMS_CDP_URL` | Empty inherits `browser.cdpUrl` |
| `lms.ssoAllowedHosts` | `[]` | `DSH_DOTS_LMS_SSO_HOSTS` | Comma list of allowed SSO hostnames |
| `mcp.scopeServiceName` | `localMcpScope` | `DSH_DOTS_MCP_SCOPE_SERVICE` | Cordis service identifier |
| `mcp.routerConfigPath` | `""` | `DSH_DOTS_MCP_ROUTER_CONFIG` | Optional MCP router JSON config file |
| `mcp.defaultServers` | `[]` | `DSH_DOTS_MCP_DEFAULT_SERVERS` | Default MCP allowlist for new bots |
| `mcp.excludedServers` | `[]` | `DSH_DOTS_MCP_EXCLUDED_SERVERS` | Always excluded/denied |
| `models.ollamaBaseUrl` | `http://127.0.0.1:11434` | `DSH_DOTS_OLLAMA_URL` | Loopback default |
| `models.catalog` | `[]` (host catalog/reference) | — (host config; also editable as JSON in Settings → Integrations → Models, Local Runtime & Sessions) | Custom route list; each entry `{provider, id, billingTier?, capabilityTiers?, contextWindow?, maxTokens?, efforts?, benchmarks?}`. Non-empty replaces the reference/host catalog; `billingTier` is honored by both ModelRouter and CashGuard. |
| `tts.pythonPath` | `""` (auto) | `DSH_DOTS_TTS_PYTHON` (`DSH_TTS_PYTHON` legacy) | Optional Python executable for local MLX/Silero TTS sidecar |
| `sessions.cliPath` | `""` | `DSH_DOTS_AGENT_SESSIONS_CLI` | Optional sessions CLI |
| `dataDir` (top-level config) | `~/.dsh/proactive-bots` | `DSH_DOTS_DATA_DIR` | SQLite, vault, attachments. Host/env-only setting (not editable in UI); restart required. |
| Top-level model defaults | fast/deep `""` (auto), TTS `browser-webspeech` | — | Edited in Models/Voice settings |

`cordis.patch.yml` example (all optional):

```yaml
- id: proactive-bots
  name: '@local/dsh-proactive-bots'
  config:
    defaultTimezone: UTC
    integrations:
      identity:
        instanceName: My Dots
        cloudBridgeUrl: ''          # e.g. http://127.0.0.1:3849 over a private tunnel
        cloudEndpoint: ''
        workspaceRoots: ['/home/me/work']
        shellAllowlist: ['git', 'ls', 'node', 'npm']
      browser:
        cdpUrl: ''                  # opt-in CDP endpoint URL; empty = disabled
        agentChromeBin: ''          # explicit browser CLI binary/command; empty = disabled
      lms:
        enabled: false
        domain: ''
        loginUrl: ''
        scriptPath: ''
        pythonBin: python3
      mcp:
        scopeServiceName: localMcpScope
        defaultServers: []
      models:
        ollamaBaseUrl: 'http://127.0.0.1:11434'
        catalog: []
```

Model defaults: leave fast/deep brains empty for automatic selection, or enter any
`provider/model` suggested by the host catalog (external CLI providers can be used for chat/voice
deep work; fast voice prefers direct HTTP/local routes). The built-in model catalog and tariff
table cover common public provider IDs; for other providers, supply `models.catalog` entries
(optionally with `billingTier: flat_subscription | free_local | cash_api`) so CashGuard can
classify them correctly.

`identity.workspaceRoots`, `identity.shellAllowlist`, and `mcp.defaultServers` are applied to
new bots created via `bot_create`/onboarding and reconciled against existing chief/Prime bots
when settings are saved: narrowing is applied immediately, while broadening queues an L3
approval request (which can be approved in the Approvals view). `integrations.models.catalog`
is also editable as a JSON array in the settings UI; invalid JSON or unknown fields fail with a
clear validation error.

## Security model (summary)

- **Owner-only transport.** HTTP routes under `/api/proactive-bots/*` and the follow stream rely
  on DSH's `connection.fetch` owner authorization/origin fence; no public listener is opened.
  Request bodies are size-capped (JSON 24 MB, voice calls 8 MB).
- **Risk tiers L0–L4 & approvals.** L4 can never be set to `autonomous`; approvals expire
  fail-closed; L4/step-up approvals require a server-issued, payload-bound, single-use token
  with a short TTL (a client boolean is not accepted). Slash-command approval cannot bypass
  step-up.
- **Privilege non-escalation.** Elevated scope creation/update requires approval; elevated
  drafts are stripped of all elevated capabilities/governance until approval; clones start from
  least privilege (filesystem disabled, shell disabled, no browser/MCP/secrets/grants inherited);
  non-active bots cannot be triggered via HTTP, `/dot`, or `executeTick`;
  budget increases, autonomy increases, capability broadening, memory-scope changes, and
  routing/billing loosening require approval.
- **Bound control-plane tools.** Mutating fleet/control tools require a caller bot bound through
  the spawned agent/session registry; fleet administration is restricted to the chief meta-bot,
  and unbound agent-tool calls are rejected. Filesystem modes with no explicit roots are confined
  to the session workspace; symlink escapes and denied/forbidden roots are rejected via real-path
  checks.
- **Deterministic capability guard.** Worker tool calls are checked in host code against the
  bot manifest for real DSH tool names (`read`, `read_image`, `write`, `edit`, `apply_patch`,
  `glob`, `grep`, `bash`, `web_*`, MCP proxy) and common aliases: filesystem modes/roots/denied
  paths with real-path symlink containment, shell enable/allowlist/metacharacters, browser/web
  domain allowlists, computer-use allowed bundle lists (raw code CUA denied), and MCP server
  allowlists (MCP scope enforcement fails closed if required and `localMcpScope` is absent).
  Prompt text cannot bypass these checks.
- **Untrusted input & taint.** Recalled memory, conversation history and voice call summaries
  are delivered as untrusted reference-data blocks in the user message (not the system
  envelope) and taint the run on both worker and fast-beat paths; taint escalation cannot be
  disabled. After an untrusted external tool read (MCP proxy/web/browser/CUA/LMS/sessions),
  later mutating tool calls (including MCP proxy mutations and CUA) are denied for approval.
  Voice transcripts are stored as tainted T3 and never auto-promote to T0 facts; the voice
  prewarmer filters restricted compartments/taint.
- **Secret handling.** Site credentials are AES-256-GCM encrypted with a `0600` key, atomic
  writes, corrupt-vault fail-closed behavior, and never returned in plaintext by public APIs.
  Secrets are scrubbed from prompts/responses/events/voice TTS and the logs. Do not put secrets
  in `cordis.patch.yml`; use DSH credentials or the Secret Vault.
- **Browser login safety.** HTTPS pinned origins, optional SSO host allowlist, CAPTCHA stop,
  host-side CDP frame-origin verification before filling credentials, isolated-world form fill,
  and CDP WebSocket origin validation. Credentials are injected only after verification.
- **Paths & SSRF.** Attachment uploads/downloads enforce `att_*` IDs, per-bot ownership,
  symlink rejection, real-path containment, magic-byte sniffing, and safe download headers.
  Cloud browser URLs block loopback/metadata/private ranges (including trailing-dot forms);
  vault HTTP injection pins hosts and refuses cross-host redirects.

## Verification

```bash
npm run build:client   # rebuilds client.js from client/src + locale (source of truth)
npm run check          # syntax check
npm test               # unit/integration/security tests
```

The live CDP story test skips automatically when no browser automation endpoint is reachable
(set `DSH_DOTS_CDP_URL` to run it). Tests do not require any personal endpoint, portal, or local
browser CLI installation.

## Limitations

- Configuration is trusted admin data: a helper script path, optional browser CLI binary, or custom
  CDP/bridge URL you provide is intentionally executed/contacted. Only point them at software you
  trust, and validate remote endpoints use HTTPS/tunnels.
- Step-up tokens are issued by the same owner-authorized session; they harden against replay and
  operation-swapping but are not a substitute for OS-level re-authentication.
- Voice transcripts come from microphone STT without speaker verification, so voice memory stays
  untrusted/proposed until confirmed.
- The built-in model benchmark catalog/tariff table is curated for common providers; unknown
  provider IDs default to `cash_api` unless you supply `models.catalog` with a `billingTier`.
- Cloud reads of public pages require a separately configured Dots Cloud service and an isolated Steel browser. Login sessions stay local. Treat third-party web and MCP content as untrusted.
- `localMcpScope` enforcement comes from `@local/dsh-mcp-router`; without it, workers fail closed
  when MCP/read-only policy enforcement is required.
- Live microphone calls require a local recognizer. Browser speech is a separate output choice. Selecting a voice and engine keeps the output pinned across the call. If the chosen engine becomes unavailable, inspect the voice controls.

<p align="center">
  <a href="README.md">English</a> · <a href="README.ru.md">Русский</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="YUZURU — DeepSeek Harness plugins" src="./assets/banner-light.svg" width="100%">
</picture>

<p align="center">
  <strong>Independent plugins for DeepSeek Harness.</strong><br>
  Pick only what you need. Every plugin is standalone, documented in English and Russian, and installed from this repository.
</p>

<p align="center">
  <sub>Community project. Not affiliated with or endorsed by DeepSeek.</sub>
</p>

<p align="center">
  <img alt="Plugins" src="https://img.shields.io/badge/plugins-19-4D6BFE?style=flat-square&labelColor=0b1220">
  <img alt="DeepSeek Harness" src="https://img.shields.io/badge/DSH-0.3.x%20%2F%200.4.x-7C96FF?style=flat-square&labelColor=0b1220">
  <img alt="Node" src="https://img.shields.io/badge/Node-22%2B%20%2F%2024%2B-CBD5E1?style=flat-square&labelColor=0b1220">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square&labelColor=0b1220">
</p>

<p align="center">
  <img alt="Plugin layers" src="./assets/architecture.svg" width="100%">
</p>

## Plugins

Check each package’s `engines.dsh` before installing. Each plugin includes English and Russian documentation.

### Visual UI and daily flow

| Plugin | DSH | What it does |
| --- | --- | --- |
| <img src="plugins/chat-ui/icon.svg" width="22" alt=""> [Intelligent UI](plugins/chat-ui) `0.3.3` | `0.3.x` | Rich blocks inside chat: editorial notes, sandboxed Mermaid, charts, interactive calculators, and A2UI forms. |
| <img src="plugins/daily-tasks/icon.svg" width="22" alt=""> [Daily Plan](plugins/daily-tasks) `0.3.0` | `0.3.x` | Persistent daily checklist and planner with monthly history, Obsidian export, and `.ics` / Google / Outlook calendar links. |
| <img src="plugins/session-notify/icon.svg" width="22" alt=""> [Chat Notifications](plugins/session-notify) `0.4.1` | `0.3.x` | Completion and attention alerts with click-to-open navigation and bundled sounds (macOS helpers plus HTTP `<audio>` fallback for remote Web and other OSes). |
| [Accent Completion Dot](plugins/accent-theme) `0.1.0` | `0.3.x` | Minimal web tweak that recolors sidebar session completion dots to the accent blue. |

### Cost and quotas

| Plugin | DSH | What it does |
| --- | --- | --- |
| <img src="plugins/session-cost/icon.svg" width="22" alt=""> [Session Cost](plugins/session-cost) `1.2.3` | `0.3.x` | Tracks token usage, prompt-cache savings, and estimated USD cost across a session and its subagent tree. |
| <img src="plugins/model-quota/icon.svg" width="22" alt=""> [Model Quota](plugins/model-quota) `0.5.3` | `0.3.x` | Live rate-limit windows, balances, and a budget indicator in the composer bar. Optional macOS helper source is included. |

### Agents and workflows

| Plugin | DSH | What it does |
| --- | --- | --- |
| <img src="plugins/agent-hub/icon.svg" width="22" alt=""> [Agent Hub](plugins/agent-hub) `0.3.7` | `0.3.x` | Connects ACP agents (Antigravity, Gemini CLI, OpenCode), Claude Code, Codex, OpenAI-compatible APIs, and CLI tools as orchestrators or subagents. |
| <img src="plugins/agent-factory/icon.svg" width="22" alt=""> [Agent Factory](plugins/agent-factory) `0.8.0` | `0.3.x` | Multi-agent workflow graphs with Ralph Loop v2, blind critics, deterministic checks, isolated Git worktrees, live Studio UI, and an explicit MCP server allowlist. |
| <img src="plugins/mode-subagents/icon.svg" width="22" alt=""> [Subagents](plugins/mode-subagents) `0.1.0` | `0.3.x / 0.4.x` | Delegate tasks to agents with separate contexts and optional Git worktrees. |
| <img src="plugins/boost/icon.svg" width="22" alt=""> [Boost](plugins/boost) `0.1.0` | `0.3.x / 0.4.x` | Run a task with a worker, a critic and an independent final review. |
| <img src="plugins/dynamic-workflows/icon.svg" width="22" alt=""> [Dynamic Workflows](plugins/dynamic-workflows) `0.1.0` | `0.3.x / 0.4.x` | Coordinate parallel and sequential agent tasks with approved Python scripts. |
| <img src="plugins/swarm/icon.svg" width="22" alt=""> [Swarm](plugins/swarm) `0.4.0` | `0.3.x / 0.4.x` | Coordinate agents through shared channels and direct mentions. |
| <img src="plugins/teamwork/icon.svg" width="22" alt=""> [Teamwork](plugins/teamwork) `0.4.0` | `0.3.x / 0.4.x` | Plan milestones, hand off work between agents and review each stage. |
| <img src="plugins/verified-ralph/icon.svg" width="22" alt=""> [Verified Ralph](plugins/verified-ralph) `0.5.2` | `0.3.x` | Runs fresh implementer and read-only reviewer rounds in a Git worktree, gated by acceptance checks. |

### Research and proactive automation

| Plugin | DSH | What it does |
| --- | --- | --- |
| <img src="plugins/web-smart/icon.svg" width="22" alt=""> [Smart Web Research](plugins/web-smart) `0.3.2` | `0.3.x` | Hardened web search, fetch, and focused extraction with DNS-pinned SSRF protection, caching, document adapters, and a standalone MCP bridge. |
| <img src="plugins/mcp-router/icon.svg" width="22" alt=""> [MCP Router](plugins/mcp-router) `0.1.0` | `0.3.x` | Progressive meta-MCP gateway that collapses large tool schemas into three static tools with lazy pooling and scope guards. |
| <img src="plugins/proactive-bots/icon.svg" width="22" alt=""> [Dots](plugins/proactive-bots) `0.4.1` | `0.3.x`, `0.4.x` | Dots combines voice, DeepDive, interactive forms, long-running assignments and memory controls. Its optional cloud companion works with Telegram. |
| <img src="plugins/deep-dive/icon.svg" width="22" alt=""> [DeepDive](plugins/deep-dive) `0.1.0` | `0.3.x`, `0.4.x` | Real-time full-screen AI desktop assistant (Skydive / OpenSky class) with click-through drawing overlay, draggable command capsule, voice duplex, full input actuation, and optional DendrEM memory bridge. |

### Cloud and audio

| Plugin | DSH | What it does |
| --- | --- | --- |
| [`dots-cloud`](plugins/dots-cloud) `1.0.0` | `service` | Self-hosted Node.js 24+ companion daemon for 24/7 Dots: cloud runner, bi-temporal sync, sealed vault, Telegram MCP, and optional Mac reverse-RPC bridge. Not a DSH Cordis bundle. |
| <img src="plugins/voice-whisper/icon.svg" width="22" alt=""> [Local Voice Dictation](plugins/voice-whisper) `0.7.1` | `0.3.x` | Local speech-to-text dictation with a self-learning dictionary and optional LLM cleanup. |

## Install

Clone once, then add only the DSH plugins you want to the chosen profile:

```bash
git clone https://github.com/MattoYuzuru/yuzuru-dsh.git
cd yuzuru-dsh

dsh plugin --profile desktop add "file:$PWD/plugins/agent-hub"
dsh plugin --profile desktop add "file:$PWD/plugins/proactive-bots"
```

Replace `desktop` with your profile name (`web`, `headless`, or a custom one), then restart DeepSeek Harness. `dots-cloud` is a self-hosted service, not a DSH bundle — follow [its README](plugins/dots-cloud/README.md) instead of `dsh plugin add`.

Check a plugin before installing:

```bash
cd plugins/agent-factory
npm run check && npm test
```

Install test dependencies with `npm ci --prefix plugins/chat-ui`. Run `node tools/verify-all.mjs --target 0.3.0-rc.5` for the shared DSH baseline. Use `python3 tools/check-presentation.py` to check translations, resource exports and SVG artwork separately.

## Install and configure with an agent

Point any coding agent at [`AGENTS.md`](AGENTS.md) and ask in plain language:

> Clone `MattoYuzuru/yuzuru-dsh`, check it against my DeepSeek Harness version and profile, then verify and install `agent-hub` and `proactive-bots`. For `proactive-bots`, read its setup block, ask me for my own values, configure them, and verify the result.

User-specific values — cloud endpoints, VPN addresses, browser binaries, LMS helpers, MCP scopes, instance names, timezones — are never baked into the source. Supply them via the plugin settings UI, config, or environment as described in each README. Never put passwords or API tokens in plain config; use DSH credentials or the plugin's Secret Vault.

## Migrating from older releases

- **Antigravity plugins retired.** `antigravity-acp` and `llm-antigravity` targeted DSH 0.2.2 and are removed. [`agent-hub`](plugins/agent-hub/README.md) replaces both: Google Antigravity over ACP works as an orchestrator/model route and as `subagent_antigravity`. If an old bundle is still installed, remove it with `dsh plugin --profile <profile> remove <package-name>`.
- **`schedule-models` retired.** It patched internal DSH 0.3.0-rc.1 modules by exact hash and is not published here. Do not install it; remove it if present in an old profile.

## Security and quality baseline

- No credentials, tokens, personal endpoints, or owner-specific absolute paths are committed.
- Every plugin installs standalone; optional sibling integrations degrade cleanly when absent.
- Releases are gated by syntax checks, automated tests, secret/portability scans, and independent clean-context review for newly promoted plugins.
- `dots-cloud` is a self-hosted daemon: read its deployment and security notes before exposing any network interface.

## Documentation and brand

Every plugin ships bilingual documentation: `README.md` in English and `README.ru.md` in Russian.

The DeepSeek whale silhouette and wordmark are trademarks of their respective owner and are used for descriptive compatibility only. This repository is independent and not affiliated with or endorsed by DeepSeek. See [`assets/BRAND.md`](assets/BRAND.md) for attribution and trademark notes.

## Related

- [yuzuru-skills](https://github.com/MattoYuzuru/yuzuru-skills) — portable Agent Skills and compact hook plugins for Codex, Claude Code, DeepSeek Harness, and Antigravity.

## License

[MIT](LICENSE) for the repository's original code and artwork; brand marks are excluded.

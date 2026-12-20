<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="DeepSeek Harness x YUZURU" src="./assets/banner-light.svg" width="100%">
</picture>

<p align="center">
  <strong>Independent plugins for DeepSeek Harness.</strong><br>
  Pick the ones you want. Every plugin works standalone with zero cross-plugin lock-in.
</p>

<p align="center">
  <img alt="Plugins" src="https://img.shields.io/badge/plugins-12-38bdf8?style=flat-square&labelColor=0f172a">
  <img alt="DeepSeek Harness" src="https://img.shields.io/badge/DSH-0.3.x-818cf8?style=flat-square&labelColor=0f172a">
  <img alt="Node" src="https://img.shields.io/badge/Node-22%2B%20%2F%2024%2B-2dd4bf?style=flat-square&labelColor=0f172a">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square&labelColor=0f172a">
</p>

<p align="center">
  <img alt="Plugin layers" src="./assets/architecture.svg" width="100%">
</p>

## Plugins

### UI and daily flow

| Plugin | Version | DSH | What it does |
| --- | --- | --- | --- |
| [`chat-ui`](plugins/chat-ui) | `0.3.2` | `^0.3.0-rc.1` | Visual blocks inside chat: editorial notes (`dsh-visual`), sandboxed Mermaid, ECharts charts, interactive calculators, and A2UI forms. |
| [`daily-tasks`](plugins/daily-tasks) | `0.3.0` | `^0.3.0-rc.1` | Persistent daily checklist and planner with monthly history, Obsidian export, and `.ics` / Google / Outlook calendar sync. |
| [`session-notify`](plugins/session-notify) | `0.4.1` | `^0.3.0-rc.1` | Completion and attention alerts with click-to-open navigation and bundled bell sounds (playback and focus are macOS-first). |
| [`accent-theme`](plugins/accent-theme) | `0.1.0` | `^0.3.0-rc.1` | Minimal web tweak that recolors sidebar session completion dots to accent blue. |

### Cost and quotas

| Plugin | Version | DSH | What it does |
| --- | --- | --- | --- |
| [`session-cost`](plugins/session-cost) | `1.2.3` | `^0.3.0-rc.1` | Tracks token usage, prompt-cache savings, and estimated USD cost across a session and its subagent tree. |
| [`model-quota`](plugins/model-quota) | `0.5.3` | `^0.3.0-rc.1` | Live rate-limit windows, balances, and budget indicator in the composer bar. Optional macOS helper source included. |

### Agents and workflows

| Plugin | Version | DSH | What it does |
| --- | --- | --- | --- |
| [`agent-hub`](plugins/agent-hub) | `0.3.7` | `^0.3.0-rc.1` | Connect ACP agents (Antigravity, Gemini CLI, OpenCode), Claude Code, Codex, OpenAI-compatible APIs, and CLI tools as orchestrators or subagents. |
| [`verified-ralph`](plugins/verified-ralph) | `0.5.2` | `^0.3.0-rc.1` | Runs fresh implementer and read-only reviewer rounds in a Git worktree gated by acceptance checks. |
| [`llm-antigravity`](plugins/llm-antigravity) | `0.1.0` | `>=0.2.2-rc.5 <0.3.0` | Exposes Google Antigravity agents as a DSH model route over stdio ACP (`agy acp --sandbox`). |
| [`antigravity-acp`](plugins/antigravity-acp) | `0.1.0` | `0.2.2-rc.5` | Minimal YAML bundle that registers `subagent_antigravity` via `agy acp --sandbox`. |

### Tools and audio

| Plugin | Version | DSH | What it does |
| --- | --- | --- | --- |
| [`mcp-router`](plugins/mcp-router) | `0.1.0` | `^0.3.0-rc.1` | Progressive meta-MCP gateway that collapses large tool schemas into three static tools (`catalog`, `search_tools`, `call`) with lazy pooling and scope guards. |
| [`voice-whisper`](plugins/voice-whisper) | `0.7.1` | `^0.3.0-rc.1` | Local speech-to-text dictation (Whisper, Parakeet MLX, GigaAM) with self-learning dictionary and optional local LLM cleanup. |

## Install

Clone once, then add only the plugins you want to your DeepSeek Harness profile:

```bash
git clone https://github.com/MattoYuzuru/yuzuru-dsh.git
cd yuzuru-dsh

dsh plugin --profile desktop add "file:$PWD/plugins/session-cost"
dsh plugin --profile desktop add "file:$PWD/plugins/chat-ui"
```

Replace `desktop` with your profile name (for example `web` or `headless`), then restart DeepSeek Harness.

Check a plugin before installing:

```bash
cd plugins/session-cost
npm run check && npm test
```

If a plugin has a `dsh` range that does not match your app version (for example `llm-antigravity` and `antigravity-acp` target `0.2.2-rc.5`), check its `package.json` `engines.dsh` first.

## Install with an agent

Point any coding agent at [`AGENTS.md`](AGENTS.md) and ask in plain language:

> Clone `MattoYuzuru/yuzuru-dsh`, check compatibility with my DeepSeek Harness version, and install `session-cost`, `model-quota`, and `agent-hub` into my `desktop` profile.

## Security baseline

Every plugin in this release was audited before publishing for secrets, hardcoded user paths, cross-plugin hard coupling, and high-impact vulnerabilities. No credentials, tokens, or personal runtime configs are committed. Plugins that still need security hardening or decoupling are intentionally held out until clean.

## Related

- [yuzuru-skills](https://github.com/MattoYuzuru/yuzuru-skills) — portable Agent Skills and compact hook plugins for Codex, Claude Code, DeepSeek Harness, and Antigravity.

## License

[MIT](LICENSE)

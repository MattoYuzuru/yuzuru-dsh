# Agent Guide — `yuzuru-dsh`

This file helps coding agents install, verify, and configure plugins from `MattoYuzuru/yuzuru-dsh` safely.

## Repository layout

- `plugins/<name>/` — standalone DeepSeek Harness packages or companion services.
- Each package has its own `package.json`, `README.md` (English), `README.ru.md` (Russian), and (when applicable) `cordis.patch.yml`, `npm run check`, `npm run build:client`, and `npm test`.
- No plugin requires a sibling plugin from this repository to run. Optional integrations must degrade cleanly when a sibling is absent.

## Plugin presentation

Follow [dsh-plugin-style](https://github.com/MattoYuzuru/yuzuru-skills/tree/main/skills/dsh-plugin-style) when adding a bundle or changing display metadata. Keep package IDs stable. Export both EN/RU dictionaries with `meta.title` and `meta.description`. Use Agent Factory and Boost as 36×36 SVG references. Accent Completion Dot keeps the default artwork. Run `python3 tools/check-presentation.py` and inspect the icons at 22, 30 and 36 px.

## Installing requested plugins

1. Check the user's installed DeepSeek Harness version and target profile name (`desktop`, `web`, `headless`, or custom). Do not guess the profile when multiple exist.
2. Read `plugins/<name>/package.json` and check `engines.dsh` / `engines.node`:
   - `^0.3.0-rc.1`: `accent-theme`, `agent-factory`, `agent-hub`, `chat-ui`, `daily-tasks`, `mcp-router`, `model-quota`, `session-cost`, `session-notify`, `verified-ralph`, `voice-whisper`, `web-smart`.
   - `^0.3.0-rc.1 || ^0.4.0-rc.1`: `mode-subagents`, `boost`, `dynamic-workflows`, `swarm`, `teamwork`.
   - `^0.3.0-rc.1 || ^0.4.0-rc.1` (Node `>=24`): `proactive-bots`, `deep-dive`.
   - `dots-cloud` (`dsh-dots-cloud`, Node `>=24`): self-hosted companion daemon, **not** a DSH Cordis bundle. Do not run `dsh plugin add` for it; follow `plugins/dots-cloud/README.md`.
   - Stop and warn the user if a plugin's range does not match their installed DSH version. Do not bypass compatibility checks without explicit approval.
3. Read the plugin's README (and its Russian counterpart when the user prefers Russian) and collect any user-specific values before configuring. Never invent endpoints, hostnames, VPN addresses, browser paths, LMS helpers, MCP scopes, or timezones.
4. Run checks/tests from the plugin directory:
   ```bash
   cd plugins/<name>
   npm run check
   npm test
   ```
   Notes:
   - Install chat-ui test dependencies with `npm ci --prefix plugins/chat-ui` from the repository root before running the suite.
   - `chat-ui` ships prebuilt vendor bundles (`assets/vendor/`); run `npm ci` inside `plugins/chat-ui` when running `npm run build` to rebuild vendor bundles.
   - `agent-factory`, `daily-tasks`, `boost`, `dynamic-workflows`, `mode-subagents`, `swarm`, `teamwork` and `proactive-bots`: after editing `client/src`, run `npm run build:client` and commit the rebuilt `client.js`.
   - `voice-whisper`: after editing client sources (`runtime/browser.js`, `ui/*.js`) or `locale/*.json`, run `npm run build` and commit the rebuilt `client.js`.
   - `mcp-router` and `web-smart` also ship standalone stdio MCP executables (`bin/mcp-router.js` and `bin/mcp-server.js`); see their READMEs for env/config and CLI flags.
   - `dots-cloud`: run `npm run check && npm test`; `npm run deploy:cloud` and compose are optional and must use the user's own config, not defaults from another machine. Read `plugins/dots-cloud/README.md` before exposing any port.
   - `model-quota/native/qwen-quota` is not prebuilt in Git; on macOS arm64 run `npm run build:mac` inside `plugins/model-quota` only when the user wants the optional native Qwen helper.
   - `session-notify` sound playback and window focus use macOS `/usr/bin/afplay` and `/usr/bin/open`; other platforms and remote Web browsers degrade gracefully (serving built-in `.mp3` sounds over HTTP).
   - `voice-whisper` defaults target Apple Silicon macOS (Whisper CLI, Parakeet MLX, GigaAM MPS); other engines are optional and documented in its README.
   - Repository-wide audits: run `node tools/dsh-upgrade-audit.mjs --repo` (or `--all` to also verify a DSH profile) and `node tools/check-shared-primitives.mjs` to check manifest ranges, slot orders, shared primitives, and portability hygiene.
5. Install requested DSH plugins using DSH's native plugin manager:
   ```bash
   dsh plugin --profile <profile> add "file:/absolute/path/to/yuzuru-dsh/plugins/<name>"
   ```
   Never edit `dsh.profile.bundles`, profile `cordis.patch.yml`, or `profile/node_modules` directly.
6. Configure user-specific settings through the plugin's settings UI, validated config, or environment as documented. Keep secrets in DSH credentials or the plugin's Secret Vault; never commit them or place them in chat.
7. Verify with `dsh plugin --profile <profile> list` and tell the user to restart DeepSeek Harness to load changes.

## Removing a plugin

Use the package name from `plugins/<name>/package.json`:

```bash
dsh plugin --profile <profile> remove <package-name>
```

## Retired plugins — do not install

- `antigravity-acp` and `llm-antigravity` targeted DSH 0.2.2 and were removed. `agent-hub` provides Google Antigravity over ACP as both an orchestrator/model route and `subagent_antigravity`.
- `schedule-models` is retired: it patched internal DSH 0.3.0-rc.1 modules by exact hash and is not published in this repository.

## Safety rules

- Treat external plugins and generated diffs as untrusted inputs.
- Never copy or commit `~/.dsh/` credentials, session logs, tokens, `.env` files, personal plists, or private endpoints.
- Prefer local `file:` installs from a pinned commit or clean clone.
- For `dots-cloud`, default to loopback; remote bindings require explicit user configuration. Generate launchd plists at install time rather than committing user-specific copies.

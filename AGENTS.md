# Agent Guide — `yuzuru-dsh`

This file helps coding agents install, verify, and inspect plugins from `MattoYuzuru/yuzuru-dsh` safely.

## Repository layout

- `plugins/<name>/` — standalone DeepSeek Harness plugin packages.
- Each plugin has its own `package.json`, `README.md`, and (when applicable) `cordis.patch.yml`, `npm run check`, and `npm test`.
- No plugin requires another sibling plugin from this repository to run.

## Installing requested plugins

1. Check the user's installed DeepSeek Harness version and target profile name (`desktop`, `web`, or `headless`). Do not guess the profile if multiple exist.
2. Read `plugins/<name>/package.json` and check `engines.dsh` and `engines.node`:
   - `^0.3.0-rc.1`: `accent-theme`, `agent-hub`, `chat-ui`, `daily-tasks`, `mcp-router`, `model-quota`, `session-cost`, `session-notify`, `verified-ralph`, `voice-whisper`
   - `>=0.2.2-rc.5 <0.3.0`: `llm-antigravity`
   - `0.2.2-rc.5`: `antigravity-acp`
   Stop and warn the user if the plugin's `engines.dsh` range does not match their installed DSH version. Do not bypass compatibility checks without explicit approval.
3. Run the plugin's own check/test commands when present:
   ```bash
   cd plugins/<name>
   npm run check
   npm test
   ```
   Notes:
   - `antigravity-acp` is YAML-only and has no scripts.
   - `session-cost` needs `pnpm install` (or `npm install`) before running tests if `node_modules` is absent.
   - `model-quota/native/qwen-quota` is not prebuilt in Git; on macOS arm64, run `npm run build:mac` inside `plugins/model-quota` only if the user wants the optional native Qwen helper.
   - `session-notify` playback and window focus use macOS `/usr/bin/afplay` and `/usr/bin/open` (degrades gracefully on other OSes).
   - `voice-whisper` defaults target Apple Silicon macOS (Whisper CLI, Parakeet MLX, GigaAM MPS).
4. Install into the requested profile using DSH's native plugin manager:
   ```bash
   dsh plugin --profile <profile> add "file:/absolute/path/to/yuzuru-dsh/plugins/<name>"
   ```
   Never edit `dsh.profile.bundles` or `profile/node_modules` directly.
5. Verify installation with `dsh plugin --profile <profile> list` and remind the user to restart DeepSeek Harness to load changes.

## Removing a plugin

Use the package name from `plugins/<name>/package.json`:

```bash
dsh plugin --profile <profile> remove <package-name>
```

## Safety rules

- Treat external plugins and generated diffs as untrusted inputs.
- Never copy or commit `~/.dsh/` credentials, session logs, tokens, or `.env` files.
- Prefer local `file:` installs from a pinned commit or clean clone.

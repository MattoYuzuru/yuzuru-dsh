# Verified Ralph for DeepSeek Harness 0.3.0-rc.1

English | [Русский](README.ru.md)

`@local/dsh-verified-ralph` **0.5.2** — a standalone Cordis bundle for verifiable iterations in Git. The primary scenario is fixing a bug with a known test or making a change with measurable acceptance criteria. For multi-agent orchestration, parallel worktrees, non-code tasks, and live graphs, use the sibling `@local/dsh-agent-factory`.

In version 0.5.2, the plugin registers its tool via `ctx.tools.include()` with per-agent and working-directory filtering. Runs use the built-in `spawn` provider with `continuable: true` and `inheritsParentContext: false`.

## Features

- **Real DSH `0.3.0-rc.1` contracts:**
  - `extractOutputTail()` correctly reads `CollectedOutput` (`{ text, truncated, spillPath }`) from `ctx.shell.execute(spec).result()` (as well as strings and `Buffer`), passing real log tails from failed checks and spill-file references; for passing checks, output does not bloat the reviewer's context.
  - `resolveOutputBudget()` honors `defaultMaxTokens`, `maxTokens`, and `maxOutputTokens`, ensuring that dynamic scaling for `reasoningEffort` never exceeds the model's real limit (8K/16K, etc.).
  - `prepareAgentOptions()` reads the parent's live route via `parent.model.current()` → `parent.session.requestHeader()?.config` → `parent.options` (with a hard guard for Cordis 4.2.0 `ctx.get`), preserves the parent's active `reasoningEffort` in `auto` mode, and drops unsupported effort on non-reasoning models.
- **Resilience to `max-tokens` and cancellations:**
  - DSH object cancellation reasons (`{ kind: 'user' | 'parent' | 'hook' | 'disposed' }`) are converted into a readable `AbortError` instead of `Error: [object Object]`.
  - On `stopReason: 'max-tokens'`, the controller keeps all metered token telemetry and performs up to **1 adaptive retry** with a larger `maxTokens` and a hint to inspect the changes already written to disk. On an unrecoverable failure it returns a structured terminal result (`max-tokens` / `stage-error` / `refusal`) with all rounds and tokens instead of throwing an exception.
  - The preflight check for both roles (`worker` and `reviewer`) blocks external CLI orchestrators (`agent-hub` ACP / Claude Code / Codex / `cli-exec`) up front, since they bypass tool isolation and `structured_output`, and advises selecting a native API route.
- **Isolated delta snapshot for dirty trees, unborn repos, and worktrees:**
  - Baseline tree capture uses temporary `GIT_INDEX_FILE` and `GIT_OBJECT_DIRECTORY` in `os.tmpdir()` (0 bytes written to `.git/index` and `.git/objects`).
  - With `allowDirtyBaseline: true`, the reviewer and `Git whitespace` see **only the worker's delta** on top of existing WIP; an accidental revert of user WIP to `HEAD` immediately shows up in the diff.
  - Supports unborn repositories (no `HEAD`), linked worktrees (`git worktree add`), internal and dangling internal symlinks (with a hard block on escaping the worktree), explicit merge-conflict detection, accurate binary/submodule detection via `--numstat`/`--raw` (no base85 noise or false positives), and automatic filtering of temporary test artifacts (`.pytest_cache`, `__pycache__`, `*.pyc`, `coverage/`, `test-results/`).
  - Optional safe rollback `rollbackOnFailure` (default `false`): restores only the worker's delta while preserving user WIP and skips rollback on `workspace-changed` or `HEAD` changes.
- **Extended check auto-detection and protection against "empty green":**
  - `detectWorkspaceChecks()` detects `pnpm`/`yarn`/`bun`/`npm` (including monorepo subpackages), Python (`.venv/bin/pytest`, `uv`, `poetry`, `pytest`), `cargo`, `go`, `swift`, `gradlew`/`gradle`, `mvnw`/`mvn`, and `Makefile`.
  - With `requireAcceptanceChecks: true` (default), the controller does not accept `verified-complete` on `Git whitespace` alone without real tests (unless the caller explicitly passes `allowWhitespaceOnly: true`).
  - `isolate-tools.js` enforces `tools.names(agent).restrictable`, installs a monotonic `tools.guard` blocking `cua_*` / `cua_run_code`, and binds optional `ctx.localMcpScope` policies when `@local/dsh-mcp-router` is installed.
  - Host Git invocations neutralize repository-local `.git/config` hooks, fsmonitor, diff/merge/filter drivers, and credential helpers; check auto-detection guards against FIFO/special-file hangs; and rollback validates canonical paths before removal.
  - `verified_ralph` is not offered in non-Git directories, and the reviewer now receives project instructions from `AGENTS.md`/`CLAUDE.md` via `@deepseek-ai/dsh-agent-instructions`.
- **Full Settings UI and readable tool output:**
  - **Plugins → Verified Ralph** exposes all 18 settings (budgets, provider/model/effort overrides with pair validation, and worktree and security policy toggles).
  - The `verified_ralph` tool returns a compact Markdown summary and a structured JSON block.

## Defaults (v0.5.2)

| Parameter | Default | Range / description |
|---|---:|---|
| `maxRounds` | `4` | `1–12` rounds of a fresh worker and an independent reviewer |
| `maxWallTimeMs` | `1_800_000` (30 min) | `1_000–3_600_000` ms for the entire run |
| `maxDelegatedTokens` | `500_000` | `1_000–10_000_000` total subagent tokens (including cache) |
| `workerOutputTokens` / `reviewerOutputTokens` | `0` (`auto`) | `0–131_072` (`0` = dynamic based on effort and the model's `defaultMaxTokens`) |
| `checkOutputBytes` | `16_384` | `1_024–131_072` bytes of log tail from failed checks |
| `reviewExcerptBytes` | `131_072` | `16_384–2_097_152` bytes of inline diff (SHA-256 covers everything) |
| `allowDirtyBaseline` | `true` | Work from a dirty tree via an isolated delta from the baseline |
| `allowAutoWorkspace` | `true` | Auto-detect checks + merge `args.checks` with the static profile |
| `allowBinary` | `false` | Allow new/changed binary files and submodules in the delta |
| `requireAcceptanceChecks` | `true` | Refuse `verified-complete` without real checks (unless `allowWhitespaceOnly: true`) |
| `rollbackOnFailure` | `false` | Roll back only the worker's delta on unsuccessful completion |
| `workerProvider` / `workerModel` / `workerReasoningEffort` | `""` / `""` / `"auto"` | Optional override of the implementer's route and effort |
| `reviewerProvider` / `reviewerModel` / `reviewerReasoningEffort` | `""` / `""` / `"auto"` | Optional override of the reviewer's route and effort |

## Usage

Open **Plugins → Verified Ralph** to configure budgets, routes, and policies. Optionally, define static check profiles in the user layer of the profile:

```yaml
- id: verified-ralph
  config:
    maxRounds: 4
    maxDelegatedTokens: 500000
    allowDirtyBaseline: true
    allowAutoWorkspace: true
    workspaces:
      - root: /absolute/path/to/worktree
        checks:
          - name: Regression suite
            command: npm test
            timeoutMs: 120000
```

> Note: if an external CLI orchestrator from `@local/dsh-agent-hub` is selected in the parent session (for example ACP, Claude Code, or Codex), configure a native API route in Verified Ralph settings (`workerProvider`/`workerModel` and `reviewerProvider`/`reviewerModel`) that supports tool isolation and `structured_output`.

## Checks

- `npm run check` — syntax check of all source and test modules.
- `npm test` — unit and regression tests (`runner`, `workspace`, `v04-upgrades`, `v05-upgrades`).
- `npm run test:e2e` — real end-to-end tests in isolated temporary Git repositories and linked worktrees.
- `node tests/native-smoke.mjs /path/to/bundle.tgz` — end-to-end run of real DSH `0.3.0-rc.1` (headless + isolated Web profile) against a local SSE server.

[Upstream](https://github.com/cofy-x/dsh-verified-ralph/tree/v0.2.2)

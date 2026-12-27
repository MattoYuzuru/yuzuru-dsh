# `@local/dsh-agent-factory` 0.8.0

[English](./README.md) | [Русский](./README.ru.md)

**Agentic Process Factory** for DeepSeek Harness — a domain-agnostic multi-agent workflow engine and live visual studio. It synthesizes typed workflow graphs, runs fresh-context workers through Ralph Loop v2 with deterministic checks and an independent blind critic, isolates parallel Git builders in worktrees with a dedicated integrator, and persists blueprints, runs, and settings locally.

- **DSH compatibility:** `engines.dsh: ^0.3.0-rc.1` (verified in this checkout against DSH `0.3.0-rc.4` using the optional native smoke test)
- **Node compatibility:** `engines.node: >=24`
- **Package:** `@local/dsh-agent-factory` (repository plugin, not published to npm; `private: true`)

## Installation

Add the plugin from a local checkout with DSH's plugin manager. Do not edit profile files manually.

```bash
dsh plugin --profile <profile> add "file:/absolute/path/to/yuzuru-dsh/plugins/agent-factory"
dsh plugin --profile <profile> list
```

Restart DeepSeek Harness after installation or removal. Use the actual profile name (`desktop`, `web`, or `headless`); never guess when multiple profiles exist. To remove:

```bash
dsh plugin --profile <profile> remove @local/dsh-agent-factory
```

The plugin is standalone. It requires only standard DSH Host services (`jobs`, `storageDomain`, `tools`, `subagents`, `agentPresets`, `workingDirectory`, `shell`, `sandboxPolicy`, `sessionQuery`, `llm`) and the packages declared in `peerDependencies`. It does not import or require Agent Hub or any sibling plugin.

## What it does

- **Dynamic graph synthesis and blueprints.** The Meta-Orchestrator synthesizes a validated `FactoryGraph` (max 64 nodes) from the task objective, or instantiates one of eight built-in templates (AI skill engineering, full-stack service, deep research, document/data audit, security refactor, frontend design system, incident postmortem, technical RFC/prototype) or a user-saved blueprint.
- **Review gate by default.** `defaultApprovalMode: "review"` pauses after planning so you can edit any node's route, model, effort, checks, isolation, or objective before launch. `"auto"` skips that gate only when you explicitly select it.
- **Ralph Loop v2.** Workers run in fresh contexts, snapshots are SHA-256 digests over Git diffs or artifact trees, deterministic checks gate progress, and a read-only blind critic returns a verdict tied to the snapshot digest. Rejections feed back into the next fresh round; deadlocks escalate to the Orchestrator for `kill_and_respawn`, `split_node`, `insert_scout`, `reassign_route`, `retry_critic_only`, `ask_user`, or `graceful_stop`.
- **Mixed provider/model/effort routing.** Discovers live models from `ctx.llm` (and optional Agent Hub metadata when present), scores routes per role and task domain, supports per-role/session overrides, and maintains per-node cost/token telemetry.
- **Isolated Git worktrees.** Parallel builders use `.dsh-factory/worktrees/<runId>/<nodeId>` on ephemeral `dsh-factory/<runId>/...` branches. A permanent integrator merges branches, receives structured conflict excerpts, runs checks and a blind integration judge, and delivers verified changes as uncommitted working-tree edits (default) or a local `factory/<slug>` branch. It never pushes or commits to your main branch automatically.
- **Artifact workspaces.** Non-code runs write to `.dsh-factory/runs/<runId>/artifacts` under the workspace root, or to `<tmpdir>/dsh-factory/runs/<runId>` when no workspace root exists. Deterministic validators include `required-files`, `json-schema`, `regex-match`, and `citation-check`.
- **Native UI.** Right sidebar Studio tab, full-screen workspace, live SVG graph, time-travel attempt/edge inspector, cost and bottleneck dashboard, run history, blueprints library, composer Factory toggle/popover, and plugin settings page. Localization: English and Russian.

## Usage

- **Agent tools (root chat session only):** `factory_orchestrate`, `factory_inspect`, and `factory_control`. `factory_inspect` and `factory_control` only access runs owned by the calling session.
- **Slash command:** `/factory` toggles Factory mode for the current chat; `/factory off`, `/factory on [fast|balanced|max] [review|auto]`, `/factory ambition <auto|standard|masterpiece>`, `/factory blueprint <id|name|none>`, `/factory models`, `/factory status`, `/factory approve|pause|resume|stop|restart`, and `/factory <task description>`.
- **Skills:** the bundled `agent-factory` skill is registered when `ctx.skills` is available.
- **Workflow planner:** when `ctx.on('workflow/resolve-planner')` is used, the plugin can publish a planner descriptor that starts runs in `review` mode.

## Configuration

Settings are persisted through `ctx.storageDomain` in the `local_agent_factory` preferences record and edited on the plugin Settings page. A plugin config object passed to `apply()` supplies initial defaults; fields normalize to safe ranges and unknown fields are ignored. Partial updates preserve existing values.

| Setting | Default | Meaning |
| --- | --- | --- |
| `researchMcpServers` | `[]` | **Explicit allowlist** of MCP server names (for example `["telegram-mcp", "github"]`) exposed to `factory-research` workers. Empty means no MCP tools. Access is never inferred from prompts, objectives, handoffs, or workspace content. Names are lowercased, deduplicated, validated against `[a-z0-9][a-z0-9._-]{0,63}`, and capped at 32 entries. |
| `defaultQualityPreset` | `"balanced"` | `fast`, `balanced`, or `max` (`max` increases rounds/effort/parallelism). |
| `defaultApprovalMode` | `"review"` | `review` pauses for plan approval; `auto` launches immediately. |
| `defaultLimitMode` | `"none"` | `none`, `quota`, or `api-usd`; controls how run limits are enforced. |
| `defaultAmbitionMode` | `"auto"` | `auto`, `standard`, or `masterpiece` topology scale. |
| `defaultBudgetUsd` | `25` | API-equivalent USD ceiling when `api-usd` mode is active (0 allowed). |
| `defaultMaxTokens` | `0` | Total token ceiling; 0 = unlimited. |
| `defaultMaxRounds` | `6` | Ralph rounds per node (1–20). |
| `defaultNodeTimeoutMs` | `1800000` | Per-node timeout in ms. |
| `defaultRunTimeoutMs` | `172800000` | Active execution deadline in ms; `0` = unlimited. Pauses while waiting for approval or HITL. |
| `defaultPlannerTimeoutMs` | `900000` | Planning timeout in ms. |
| `maxParallelNodes` | `6` | Concurrent scheduler slots (1–16). |
| `checkOutputBytes` | `32768` | Tail budget for check output stored in attempts/prompts. |
| `reviewExcerptBytes` | `262144` | Snapshot review excerpt budget. |
| `useWorktreesForParallelCode` | `true` | Default Git worktree isolation for parallel builders. |
| `worktreeDeliveryMode` | `"working-tree"` | `working-tree` (uncommitted diff) or `branch` (local `factory/<slug>` branch). |
| `cleanupWorktreesOnFinish` | `true` | Remove temporary worktrees/branches after verified completion. |
| `autoOpenRightbar` | `true` | Open the Factory panel when planning starts. |
| `quotaAwareAutoRouting` | `true` | Prefer quota-healthy routes when model quota data is available. |
| `quotaGuardPercent` | `15` | Minimum remaining quota percentage for healthy routing. |
| `providerQuotaLimits` | `{}` | Per-provider `{ maxDeltaPercent, window, minRemainingPercent }` rules. |
| `benchmarkOverrides` | `{}` | Per-model routing score overrides. |
| `roleRoutes` | `{}` | Default per-role `{ provider, model, reasoningEffort, maxTokens, transport }` routes. |
| `enableNarrator` | `true` | Direct-LLM stage summaries, digest, and `MEMORY.md` (no child sessions). |
| `narratorRoute` | `null` | Optional explicit route for narrator/observer calls. |
| `enableFlowObserver` | `true` | Layer checkpoint checks, guidance injection, and missing-stage splicing. |
| `enableAutoSessionRename` | `true` | Best-effort sidebar session renaming for runs and child stages. |
| `enableHotFailover` | `true` | Mid-run peer failover for eligible provider/quota/rate-limit failures. |
| `autoFailoverPolicy` | `"equivalent-only"` | `equivalent-only`, `allow-downgrade`, or `off`. |

### Explicit research MCP access

Research-stage workers (`toolProfile: "research"`, preset `factory-research`) get their base file/shell tools and web tools, plus **only** the MCP tools belonging to server names listed in `researchMcpServers`. Prompt text and upstream agent handoffs are untrusted and never grant tools. Configure the allowlist on the plugin Settings page or through the settings API; keep it empty unless a task genuinely needs a specific connector. Pre-flight intake may still *mention* a connector that seems relevant to warn that it is not active; that hint never grants access.

## Optional integrations

All integrations below are detected at runtime and degrade gracefully when absent:

- **Agent Hub (`@local/dsh-agent-hub`)** — optional. When `ctx.localAgentHub` is present, external CLI/ACP providers (Codex, Claude Code, ACP, cli-exec, OpenAI-compatible) are added to the catalog without snooping private loader state; without it, only `ctx.llm`, `ctx.subagents`, and DSH-native providers are used.
- **MCP Router (`@local/dsh-mcp-router`)** — optional. When `ctx.localMcpScope` is available, `factory-research` workers bind explicit per-agent MCP policies (`setAgentPolicy` / `runWithPolicy` / `evaluateToolExecution`) and discover upstream servers cleanly.
- **Session Cost (`@yuzuru/dsh-session-cost`)** — optional. If `ctx.modelPricing` or the native session projection `yuzuruSessionCost` is present, its USD figures and rates are used; otherwise native `tokenUsage` works and USD cost is marked incomplete/null.
- **Model Quota (`@local/dsh-model-quota`)** — optional. If `ctx.localModelQuota` is available, quota snapshots and refresh participate in routing and dashboards; otherwise routing stays benchmark-based.
- **Workflow resolvers** — optional `skills`, `connection`, `systemPrompt`, `commands`, `sessionController`, `agents`, `sessions`, `sessionTitle`, `workingDirectory`, `localModelQuota` services are bound only when present.
- **No direct outbound network code** — plugin code itself performs no HTTP requests; model calls go through `ctx.llm`, and quota refresh only calls the optional host service.

## Security model

- **No implicit MCP escalation.** In v0.8.0, automatic keyword-based MCP grants from prompts/handoffs were removed. `inferRelevantMcpServers` is retained only as a pre-flight hint helper and is not used for permission decisions.
- **Deterministic tool masks.** Every spawned fresh worker uses one of the bundled presets in `cordis.patch.yml`:
  - `factory-readonly`: `read`, `glob`, `grep` only; file writes/edits/patches disabled; no shell, no web, no MCP.
  - `factory-builder` / `factory-integrator`: `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `bash`; CUA blocked; background bash promotion disabled.
  - `factory-research`: `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `bash`, web tools, and granted MCP tools only; recursion/factory tools denied; CUA blocked.
  - `factory-external`: empty native tool allowlist for external CLI/ACP passthrough sessions; CUA blocked.
  - `isolate-tools` applies the mask to the live agent and installs a monotonic guard blocking `cua_*` / `cua_run_code`.
- **Root-only, session-scoped control.** `factory_orchestrate`, `factory_inspect`, and `factory_control` are visible only to root sessions; `factory_inspect`/`factory_control` verify `run.sessionId === agent.id`. HTTP Fetch routes under `/api/agent-factory/*` are registered on DSH's owner-only Connection Fetch registry (`state`, `session-mode`, `runs`, `intake`, `artifacts`, `artifact-content`, `blueprints`, `settings`), and the Remote follow stream requires an owner principal.
- **Sandboxed shell checks, fail-closed.** Shell checks resolved from planner/blueprint specs execute through `ctx.shell` with `ctx.sandboxPolicy.resolve({ session })`. Before spawning anything the executor must advertise a valid `sandboxMode`, and the result must also report valid sandbox enforcement metadata (`sandbox.mode` in `read-only`/`workspace-write`/`danger-full-access`); an executor that omits/invalidates either (for example a local executor that ignores sandbox policy) is refused before command execution with `denied: true`. If the shell service, sandbox policy, or parent session is unavailable, the check fails with `denied: true` and is **not** executed locally. The legacy unsandboxed `sh -c` path exists only behind an explicit test-only `allowUnsandboxedShell` option passed by unit tests, never by production settings. Worker `bash` tools inherit the DSH sandbox policy configured for their parent session; Agent Factory does not provide an additional OS-level sandbox.
- **Filesystem containment.**
  - Run artifact listing/preview resolves the canonical run root, rejects traversal and URI/drive prefixes, rejects symlinks escaping the root, opens with `O_NOFOLLOW`, enforces entry/depth/size limits, and detects binary content.
  - Snapshots reject paths escaping the root or traversing symlinks; untracked symlinks are recorded without following them.
  - JS validators (`required-files`, `json-schema`, `regex-match`, `citation-check`) resolve canonical paths under the run root/source root, reject symlink escapes, cap file sizes and cited-file counts, and run regex evaluation in a fresh V8 context with a 1.5 s timeout to prevent catastrophic backtracking.
  - Worktree conflict excerpts reject traversal, absolute paths, symlinks, and non-regular files; worktree cleanup/rehydration only removes paths inside the run's worktree base and validates internal branch names.
  - Git invocations use argv arrays with a sanitized environment (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_SYSTEM=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`). Host Git disables repository hooks (`core.hooksPath=/dev/null`), fsmonitor, pager/editor/credential/SSH helpers, GPG signing, auto-gc/maintenance, submodule recursion, and ext/file protocols; effective `filter.*`, `merge.*` and `diff.*` drivers from local and `extensions.worktreeConfig` worktree config are enumerated with Git's own parser (`git config --list --includes` with system/global config disabled, covering quoted/comment/dotted section headers and include files) and overridden to safe built-ins or rejected fail-closed when names are unsupported, and every diff uses `--no-ext-diff --no-textconv`. Malformed config also fails closed, and a local/worktree `core.worktree` redirection is rejected outright rather than followed. `--` separators are used where applicable.
  - Path chains under `.dsh-factory`/`dsh-factory` (`runs`, `worktrees`, run-id/node subdirectories, checkpoint directories) are validated component-by-component and reject symlinked ancestors, including in snapshots and pruning/cleanup; run roots replaced by symlinks are rejected. Host metadata writes (`LEARNINGS.md`, `MEMORY.md`, checkpoints, patch staging files) use unique `wx` temporary files renamed into validated directories rather than following pre-existing symlinks. Orphan pruning preserves worktrees/branches of persisted non-terminal runs (blocked/failed/partial/paused) across host reloads.
  - Regular-file checks use `O_NOFOLLOW | O_NONBLOCK` plus `fstat()` verification before reading, so FIFO/special files cannot hang `required-files`/`json-schema`/`regex-match`/`citation-check` validators, artifact previews, or repository-check auto-detection (`package.json` is read via bounded regular-file open). The `required-files` non-empty scan is capped at 4 MiB, targeted reads are size-capped, JSON-schema enum/tail errors never echo raw artifact values and all check tails are redacted, and conflict bundles are capped (40 files / 128 KiB of UTF-8 bytes per bundle) with truncation metadata.
- **Secrets and logs.** Common credential patterns (Authorization Basic/Bearer, `Bearer` tokens, `sk-*`, `AIza*`, `ghp_*`/`gho_*`/`ghs_*`, `github_pat_*`, `xox*`, `AKIA*`, credentials in URLs such as `postgres://user:pass@host`, private keys, JSON/quoted keys, and generic `*token*`/`*secret*`/`*key*`/`*password*`/credential/cookie assignments such as `GITHUB_TOKEN=…` or `AWS_SECRET_ACCESS_KEY=…`) and `resetIn` values are redacted from check output tails, worker turn diagnostics, quota/rate-limit banner snippets, persisted error messages, rolling memory digests (`MEMORY.md`/prompt memory), worker/critic raw-text escalations and persisted incidents, continuation briefs, captured partial output, and on-disk failover checkpoints. No tokens are printed by the plugin or committed in the repository.
- **Approval gates fail closed.** Invalid `approvalMode` values normalize to `review` at run creation and in `GraphRunController`. `restart_run` on an unapproved `review` run preserves `status: "awaiting-approval"` and `approvedAt: null`; it no longer marks the plan approved implicitly. Only an explicit `approvalMode: "auto"` can bypass the gate.
- **Intake permission boundaries.** The intake toggles are enforced deterministically on both Ralph and non-Ralph workers and critics where tool-level enforcement exists: `allowRunServers=false` removes shell tools (`bash`/`shell`/`exec`/`run_command`/`terminal`) from all factory presets and skips shell checks (`skipped: true`); `draftsOnly=true` strips MCP tools, blocks `mcp__*` via a monotonic guard, and refuses external CLI/ACP/subagent transports; `allowLocalInstall=false` is written into worker/critic instructions and registers a shell-command guard that rejects obvious package-install invocations (`npm/pnpm/yarn/bun install/add/ci/dlx`, `pip install`, `uv pip install`, `apt/brew install`, `cargo/go/gem install`, `npx`, `curl|sh`, etc.). The local-install guard is defense in depth, not an OS sandbox or a full shell parser; use DSH sandbox/permissions for hard host limits.
- **Prompt-injection posture.** Worker/critic prompts explicitly label upstream handoffs, learnings, workspace files, check output, and quoted snippets as untrusted data. This is defense in depth, not a complete prompt-injection boundary: an LLM running with a tool profile (especially `bash`/write) can still be influenced by content it reads within the permissions and DSH sandbox granted to that session.
- **Approval and side effects.** Plan approval defaults to review. Runs never push to remotes. Saving a blueprint or changing settings only writes local plugin storage. HITL questions and orchestrator interventions are bounded and validated; `restart_run` cannot silently approve an awaiting-approval plan. Batch route swap accepts both `updates` (canonical) and `swaps` (legacy client alias).
- **Input bounds.** HTTP request bodies are capped at 1 MiB; task objectives at 32,000 characters; replan/restart/node hints at 2,000 characters; node/check/route fields are normalized and clamped; history, learnings, hints, check output tails, snapshot excerpts, conflict bundles, and failover partial output/checkpoints are bounded. The pre-flight MCP hint compares mentioned connectors against both active tools and the explicit `researchMcpServers` allowlist, so it never claims an ungranted connector is available.

### Known limitations and residual risks

- **Prompt injection remains possible within granted tools.** Use `review` approval, keep DSH permissions/sandbox settings conservative, inspect workspace content before auto-approving, and do not enable powerful MCP servers unless needed.
- **Flow Observer can splice stages after plan approval.** At layer checkpoints it may insert an implementation builder or benchmark stage (deterministically, or from its own LLM checkpoint) without a second approval dialog. Inserted stages inherit the run's tool profile and intake permission guards, and the run can still be paused/stopped; review layer progress if you need strict topology control.
- **Shell and install guards are not an OS sandbox.** Agent Factory runs host Git with hardened configuration and removes tool surfaces per intake policy, but a shell tool that remains enabled can still invoke arbitrary programs or network clients. `allowLocalInstall=false` blocks common direct install commands, not arbitrary scripts/child processes. Planner/blueprint shell checks and worker `bash` both rely on the DSH sandbox/network policy.
- **External MCP tools and web tools are third-party capabilities.** Once explicitly granted, their own access and data handling apply. Agent Factory only gates which tool names reach a research worker.
- **Model catalog and cost accuracy depend on host metadata.** Models/prices vary by provider; without optional Session Cost data, USD totals are incomplete.
- **Platform assumptions.** Git worktree isolation requires a Git repository with at least one commit (or `initGitTarget`); shell checks rely on the host DSH sandbox/shell implementation (POSIX-oriented). Windows was not verified.
- **Native smoke requires a DSH CLI and a reachable OpenAI-compatible test fixture.** It uses a temporary `DSH_HOME` and never touches your real profile.
- **Host-reload and paused states** are covered by unit/integration tests; manual multi-hour runs and arbitrary third-party providers are not exhaustively verified.

## Verification

Run from `plugins/agent-factory`:

```bash
npm run check
npm test
```

Expected on a clean checkout: both commands exit `0`; the test suite is pure Node (temporary directories only, no network or live profile access). The packed npm tarball includes runtime files and documentation (`index.js`, `client.js`, `isolate-tools.js`, `core/`, `cordis.patch.yml`, `locale/`, `icon.svg`, `README*`), while `client/src/*`, `scripts/`, and `test/` live in the git checkout. To verify the browser bundle is in sync after changing `client/src/*` or `locale/*.json`:

```bash
npm run build:client
git diff --exit-code client.js   # or review the diff before committing
```

Optional end-to-end native smoke (requires a compatible DSH CLI; set `FACTORY_DSH_CLI` if `dsh` is not on `PATH`):

```bash
tmp="$(mktemp -d)"
npm pack --pack-destination "$tmp"
FACTORY_DSH_CLI="/path/to/dsh" node test/native-smoke.mjs "$tmp/local-dsh-agent-factory-0.8.0.tgz"
```

The smoke test launches an isolated temporary `DSH_HOME` with a local mock OpenAI-compatible server, exercises headless `factory_orchestrate`, worktrees, blind review, integrator delivery, and web bundle boot.

## Files and storage layout

- Runtime: `index.js`, `core/`, `isolate-tools.js`, `client.js`, `locale/*.json`, `cordis.patch.yml`, `icon.svg`.
- Client sources: `client/src/*.js` (edit these and rebuild `client.js`).
- Storage tables: `runs`, `blueprints`, `preferences` in `local_agent_factory` (per-record, atomic writes).
- Workspace artifacts: `.dsh-factory/runs/<runId>/` (`artifacts/`, `LEARNINGS.md`, `MEMORY.md`, `checkpoints/`); worktrees: `.dsh-factory/worktrees/<runId>/`.

## License

MIT (repository root license).

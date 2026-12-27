# `@local/dsh-teamwork` — Teamwork Mode for DeepSeek Harness

Teamwork (`Mode 5`) is a 2-phase multi-milestone orchestration plugin for long-horizon projects (hours to days) with explicit scoping, dedicated project directories, fresh-context milestone handoffs, disjoint file ownership, and 4 independent adversarial verification gates.

## Architecture

### Phase 1 — Scoping Interview ("Specify what, not how")
- Structured interview via `ctx.userQuestions` (`ask_user_question` or structured non-interactive fallback) locking down:
  1. Scope & purpose
  2. Requirements
  3. Objective verification per requirement
  4. Acceptance criteria
  5. **Integrity Mode**: `development` (default — strict, rejects skipped tests & mocked pass assertions), `demo`, or `benchmark`
  6. **Execution Path**: `general` | `iterative` | `document-review` | `math-proof` | `math-proof-large`
  7. **Dedicated Project Directory**: `~/teamwork_projects/<project_name>` (via `os.homedir()`) or user-chosen path
- Writes reviewable `ORIGINAL_REQUEST.md`, `SPEC.md`, `PROJECT_PLAN.md`, and `STATE.json` into `<projectDir>/.teamwork/` and requires explicit approval before Phase 2 starts.

### Phase 2 — Autonomous Milestone Orchestration & 4 Adversarial Gates
- **Sentinel**: records original request, publishes live updates, and spawns **Success Auditor** at completion.
- **Project Orchestrator**: decomposes milestones with disjoint `ownedPaths` and per-agent scratch directories, and hands off via disk (`HANDOFF_M<n>.md`) to a **fresh clean-context successor** between milestones so context never rots.
- **Explorers** (read-only) & **Workers** (disjoint `ownedPaths` + `tools.restrict()` + `tools.guard()` + optional git worktree isolation).
- **4 Independent Verification Gates** (fresh clean-context sessions without worker implementation transcripts; cross-model routing via `core/shared/model-router.js`):
  1. **Critic** — correctness, robustness, interface conformance, style
  2. **Challenger** — adversarial edge cases, worst-case inputs, stress probes
  3. **Auditor** — enforces selected Integrity Mode (`development`/`demo`/`benchmark`) and real command outputs
  4. **Success Auditor** — end-to-end validation before `FINAL_REPORT.md` delivery

## Installation & Verification

```bash
cd plugins/teamwork
npm run build:client
npm run check
npm test
```

Install into a DSH profile:
```bash
dsh plugin --profile desktop add "file:/path/to/yuzuru-dsh/plugins/teamwork"
```

## Slash Commands & Tool
- `/teamwork <goal>` — run Phase 1 scoping interview
- `/teamwork status [id]` — inspect projects and gate verdicts
- `/teamwork approve [id]` — approve Phase 1 spec and launch Phase 2
- `/teamwork resume [id]` — resume paused/interrupted execution
- `/teamwork stop [id]` — stop execution and clean up child handles/worktrees
- Tool: `teamwork` (`interview` | `launch` | `approve` | `status` | `control`)
- Cordis service: `dshTeamwork` (`startTeamwork`, `getProject`, `listProjects`, `approveProject`, `controlProject`)

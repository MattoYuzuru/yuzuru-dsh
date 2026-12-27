# `@local/dsh-workflows` — Dynamic Workflows (Mode 3)

Repeatable Python 3 orchestration scripts for DeepSeek Harness (`^0.3.0-rc.1 || ^0.4.0-rc.1`) that drive structured JSON subagents, parallel/pipelined flows, token/agent/time budgets, pre-step trajectory inspection, and guarded tool calls over a per-run authenticated loopback IPC bridge.

## Features

- **`run_workflow` tool** (root sessions only, hidden from `chat`/`minimal` presets and child workers, compatible with both native and PTC `run_code` presets, no `timeoutMs` cap).
- **Top-level `await` Python 3 DSL (`python3 >= 3.8`)**:
  - `phase(name)`, `log(*values)`
  - `agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None)` — single-shot (`await agent(...)`) and multi-turn (`a = agent(...); await a(...)`, `a.conversation_id`, `del a`) with JSON Schema validation across all native DSH providers and `agent-hub` routes.
  - `parallel(items, fn)` (cancels remaining siblings and child DSH sessions on failure) and `pipeline(items, fn)`.
  - `tokens_used(agent_or_scope=None)`, `with_budget(awaitable_or_fn, max_tokens=None, max_agents=None, max_seconds=None, *, timeout=None)`, and `BudgetExceeded`.
  - `trajectory(last=None, types=None, tools=None, min_index=None, max_index=None)` reading pre-workflow session events.
  - `call_tool(name, **args)` and `ToolError` enforcing DSH `tools.guard` and permission presets.
  - Globals: `args`, `CONVERSATION_ID`, `STEP_INDEX`, `WORKSPACES`.
  - Exact source line numbers preserved in tracebacks via AST offset compensation.
- **Approval Gate**:
  - Saved scripts in `.agents/workflows/` and `~/.dsh/workflows/` (with optional `workflow.json` args schema) run directly.
  - Inline/unsaved scripts require interactive approval via `ctx.userQuestions` unless running under `danger-full-access`, pre-approved SHA-256 hash in `.dsh/workflows/approved.json`, session allow, or host-only `programmaticApproved: true`.
  - Headless (`NO_PROVIDER`) fails closed for unapproved inline scripts.
- **Slash Commands**: `/run-workflow list`, `/run-workflow status`, `/run-workflow stop`, `/run-workflow <path/to/script.py>`, `/run-workflow <task>`.
- **Cordis Service**: `provide = ['dshWorkflows']` (`runWorkflow(opts, signal)`).
- **Live UI**: Right-sidebar tab, full-page view (`Workflows`, order `16`), header popover (`57`), toast (`97`), Settings section (`48`), and `localDshWorkflows/follow` Typert stream backed by `local_workflows` storage.

## Installation & Checks

```bash
cd plugins/dynamic-workflows
npm run check
npm run build:client
npm test
```

Install into a DSH profile:

```bash
dsh plugin --profile desktop add "file:/path/to/yuzuru-dsh/plugins/dynamic-workflows"
```

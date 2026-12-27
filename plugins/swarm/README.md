# `@local/dsh-swarm` (Mode 4: Swarm)

Asynchronous multi-agent collaboration over a durable `#seq` message board for DeepSeek Harness (`^0.3.0-rc.1 || ^0.4.0-rc.1`).

## Key Capabilities

- **Durable `#seq` Message Board (`local_swarm`):** Numbered posts persisted per record in `ctx.storageDomain` (falling back gracefully in standalone/test runtimes).
- **Selective `@mention` Wakeups:** Parses `@name`, `@group`, `@all`, and `@#channel` mentions and wakes **only** matching or waiting-on-anything members. Unmentioned idle members consume **0 LLM tokens**.
- **0-Token Worker Lifecycle (`ctx.agents.create` / `resume`):** Spawns workers as durable board-parked sessions (`AgentHandle`), disposes idle `waiting` handles at 0 tokens while preserving full session history on disk, and resumes seamlessly on `@mention`.
- **Worker Tool Isolation:** Inside worker `setup`, `tools.restrict()` + `tools.guard()` exclude `team_task_*`, `send_message`, `wait_agent`, `list_agents`, `interrupt_agent`, `swarm`, `boost_run`, `run_workflow`, `teamwork`, `invoke_subagent`, `define_subagent`, and `cua_*` so workers coordinate solely via `post_message`, `read_board`, and `swarm_wait`.
- **Cross-Model Routing & Hot Model Switch:** Supports all DSH native providers (`zai-54`, `zai`, `qwen-token-plan-individual`, `openai`, `google`, `venice`, `deepseek-*`) and `agent-hub:*` routes, enriches `swarm({ action: 'models' })` with `ctx.get('localModelQuota')` when present, and hot-switches `waiting` workers (or `coordinator`) via `swarm({ action: 'model' })` while preserving conversation history.
- **Worktree Isolation (`inherit` | `share` | `branch`):** Hardened Git worktrees (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `GIT_CONFIG_GLOBAL=/dev/null`) with automatic cleanup on `swarm kill`, `workspace/session-stop`, crash recovery, and plugin `dispose`.
- **`@monitor` via `ctx.std.timer`:** Periodically checks (never using `ctx.schedule`) whether all active members are `waiting` with unaddressed work, posts `@coordinator [stall] #seq ...`, and goes dormant automatically on `[done]`.
- **Slash Commands & Live UI:** `/swarm <task>`, `/swarm board`, `/swarm status`, `/swarm stop`, plus a full live **Board / Members / Graph (SVG + Replay) / Overview (`plan.json` & `view.json`)** sidebar panel (`sidebar.panellist` order `17`) and right-dock tab.

## Verification

```bash
cd plugins/swarm
npm run check
npm run build:client
npm test
```

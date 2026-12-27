# `@local/dsh-mode-subagents` — Mode 1: Subagents

Clean-context subagent orchestration for DeepSeek Harness `^0.3.0-rc.1 || ^0.4.0-rc.1`.

## Features

- **`invoke_subagent({ Prompt, Role?, TypeName?, Model?, Workspace? })`**
  - Built-in `TypeName`: `self` (inherit parent tools), `research` (read-only codebase/web), `browser` (CUA/web read-only).
  - Discovers custom Markdown agents from `.agents/agents/<name>.md`, `.agents/agents/<name>/agent.md`, and `~/.dsh/agents/<name>.md`.
  - Supports `Workspace`: `inherit` (default), `branch` (isolated Git branch worktree), `share` (shared-object detached worktree) with automatic diff summary & cleanup.
  - Supports `Model`: `inherit`, `flash_lite`, `flash`, `pro`, `<provider>/<model>`, or `agent-hub:<id>` across all DSH providers.
- **`define_subagent({ Name, Description, SystemPrompt, Tools?, Model?, Workspace? })`**
  - Registers session-scoped custom subagent types on the fly.
- **`/agents`** slash command (zero LLM tokens): lists active/recent subagents and discovered custom agent definitions.
- **0.4.0-rc.1 Compliant**: Strict `output.schema`, no `timeoutMs`, root-session & non-restricted preset scoping (hidden from `chat`/`minimal`/child workers), PTC + native `systemPrompt.section` admission (`order: 2580`), and headless-safe isolation (`tools.restrict()` + `tools.guard()`).

## Verification

```bash
cd plugins/mode-subagents
npm run check
npm test
```

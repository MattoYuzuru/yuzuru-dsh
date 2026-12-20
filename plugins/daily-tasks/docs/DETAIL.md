# Daily Plan

A persistent personal checklist and daily planner built natively into DeepSeek Harness:

- **Three native surfaces**: compact right dock panel tab beside your chat (with split, float, fullscreen, and hover-overlay actions), a global **Daily Plan** page in the left sidebar (with O(1)-indexed monthly history calendar and cross-month search), and a quick `✓ done/total` trigger + popover in the session header (`Cmd/Ctrl+Shift+D`).
- **Token-efficient live agent collaboration**: exposes 3 consolidated model-agnostic tools (`daily_tasks_list`, `daily_tasks_update`, `daily_tasks_export`), a `toolStep.declarations`-gated static prompt section (0 tokens for unrelated subagents), and zero-token `/today` (`/todo`) slash commands synced live via DSH Remote.
- **Smart multi-day rollover & clipboard copy**: carries unfinished tasks cleanly across past days (with dismissal and ghost-duplicate suppression), and copies lists with UTF-8 **Rich** HTML `<s>` + Markdown `~~`, grapheme-safe **Unicode (`TG / Time`)**, or **Markdown**.
- **Safe Obsidian & Timezone-aware Calendars**: appends/updates fenced `.md` sections safely inside your Obsidian vault by default and generates RFC 5545 `.ics` (`VTIMEZONE`/`TZID` + 24:00 auto-schedule clamping) and Google (`ctz`) / Outlook links.

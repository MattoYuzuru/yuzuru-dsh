English | [Русский](README.ru.md)

# Daily Plan (`@local/dsh-daily-tasks` v0.3.0)

A personal daily checklist and task planner for **DeepSeek Harness `0.3.0-rc.1`** with instant (O(1) indexed) long-term history by date, real-time synchronization with agents (DSH Remote), native `--dsw-*` theming, UTF-8 strikethrough copying (Telegram, Time, Notes, Notion, Docs), safe **Obsidian (`.md`)** export, and timezone-aware calendars (**Yandex Calendar, Google Calendar, Outlook**).

Events arrive over `localDailyTasks/follow` through the shared DSH channel. The API Gateway manages subscription and reconnection. On every new connection, the client checks the date with the host and loads today and the selected day. History is requested only while the panel is open. Six short HTTP routes are available only to the owner through `connection.fetch`. After requests finish, the panel does not interfere with normal DSH updates.


## Where it integrates into DeepSeek Harness (hybrid scheme A)

1. **Right dock panel tab** (`ctx.sidebarRightTabs` + `sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`) + a card on the Guide screen: compact mode beside chat (native resize, split-pane, fullscreen, `float`, hover actions, delegation, and notes).
2. **Global page in the left menu** (`sidebar.panellist` + `main`): full-size daily plan, **interactive monthly calendar** with activity indicators, **search across all history** (with `AbortController`), and moving old tasks to today.
3. **Quick `✓ done/total` trigger in the chat header + popover** (`conversation.session.header.utilities` + `shell.overlay`): 2-second adding, quick check-offs, and copying to the clipboard without shifting the chat layout.
4. **Plugin settings** (`plugins.bundle.config` → *Plugins → Daily Plan*) and a **global hotkey** (`ctx.shortcuts`, defaults to `Cmd/Ctrl+Shift+D` in the desktop app and `Cmd/Ctrl+Alt+D` on the web, configurable in *Settings → Shortcuts*).

## Key features (`v0.3.0`)

- **Localized delegation to an agent (`Delegate` / `Делегировать`)**: a button on each open task opens a new chat via `ctx.uiWorkspace.startSession` in a suitable workspace and inserts a ready pre-prompt in the interface language (EN or RU) with task coordinates (`date`, `#index`, `id`) for automatic marking through `daily_tasks_update`.
- **Multi-year persistence and O(1) index**: `@deepseek-ai/dsh-storage-domain` (`local_daily_tasks`, `layout: 'per-record'`) + a lazy incremental `HistoryIndex` (instant `/days` and `listTags()` without re-reading every day, automatic removal of empty tombstones via `deleteDay`).
- **Reliable multi-day rollover**: collects all unfinished tasks from the last 30 days while suppressing already closed duplicates, moves by default (`move`, with crash-safe writing of the destination BEFORE the source and 1 `revision` increment), supports `copy` mode marking `carriedToDate`, and banner dismissal (`dismiss`).
- **3 compact agent tools (`ctx.tools`) + `toolStep.declarations` prompt gating**:
  - `daily_tasks_list` — a day, a date range, monthly summaries (`daysSummaryOnly` / `month`), search across all history (`query`).
  - `daily_tasks_update` — a single mutation tool: `add`, `done`, `open`, `edit`, `move`/`copy` (require an explicit `targetDate`), `reorder`, `delete`, `rollover`.
  - `daily_tasks_export` — formatting lists, copying to the clipboard, saving to Obsidian (safe `append` by default), `.ics`, and Google/Outlook links.
  - The short static section `ctx.systemPrompt.section` (`interpolate: false`) provides **0 tokens** to subagents without access to `daily_tasks_*`, and `output.render` returns compact text instead of raw JSON.
- **Token-free slash commands**: `/today` and `/todo` (`+ task`, `done 1 2`, `open 1`, `copy numbered unicode`, `rollover [copy|move] [date]`, `search text`, `2026-11-15`).
- **Clipboard copying with real strikethrough**:
  - **Rich (HTML + Markdown)**: UTF-8 `<meta charset="utf-8">` in `public.html` (no Cyrillic mojibake on macOS) + `public.utf8-plain-text` via JXA `NSPasteboard` without overwriting the browser API and without clearing the clipboard on an empty filter.
  - **Unicode (`TG / Time`)**: grapheme-safe combining strikethrough `U+0336` (`Intl.Segmenter`) that does not break emoji, ZWJ sequences, or spaces.
  - **Markdown (`~~`)**: plain Markdown.
- **Safe Obsidian (`.md`)**: `append` mode by default (updates the fenced section while preserving your notes; `append`/`overwrite` choice in the UI), protection against `$&` injection, symlinked files, and selection of the filesystem root/`~`/system folders.
- **Timezone-aware calendars (Yandex, Google, Outlook)**:
  - Universal RFC 5545 `.ics` with `X-WR-TIMEZONE`, `VTIMEZONE`, `TZID` labels, and auto-slot clamping to `24:00` (overflow is turned into all-day events on the current day).
  - `+ Google` links with a `ctz=<IANA timezone>` parameter and `+ Outlook`.

## Architecture

```text
daily-tasks/
├── index.js                         # Host entry (Cordis 4.2 lifecycle, sync-first dispose)
├── client/src/                      # Modular browser UI sources (edit here, run `npm run build:client`)
├── client.js                        # Built browser UI bundle (5 surfaces + DailyTasksStore + DSH Remote)
├── scripts/build-client.mjs         # Deterministic client bundle builder + EN/RU locale parity check
├── cordis.patch.yml                 # Bundle wiring and default configuration
├── package.json                     # DSH manifest v1
├── icon.svg
├── locale/{en,ru}.json
├── docs/{DETAIL.md,DETAIL.ru.md}
├── core/
│   ├── shared/                      # Cordis 4.2 safe optional-service helpers
│   ├── domain/                      # TaskItem, ChecklistDay, date-key, errors
│   ├── storage/                     # ChecklistRepository, DomainChecklistRepository, HistoryIndex
│   ├── service/                     # ChecklistService (CRUD, history, search, rollover, prune) + EventBus
│   ├── export/                      # ExportRegistry, ClipboardFormatter, ObsidianMarkdownExporter, IcsCalendarExporter, CalendarLinkBuilder, HostClipboardBridge
│   ├── agent/                       # 3 ctx.tools tools, /today & /todo slash commands, toolStep.declarations-gated prompt section
│   └── transport/                   # DailyTasksHttpController (REST /api/daily-tasks*)
└── test/                            # Unit, integration, client, E2E tests and benchmarks (node --test)
```

## Verification and tests

```bash
npm run check
npm test
```

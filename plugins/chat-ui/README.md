English | [Русский](README.ru.md)

# Intelligent UI for DeepSeek Harness

Version 0.3.2 for DSH 0.3.x (`engines.dsh: ^0.3.0-rc.1`). Russian-language interface. The plugin adds editorial visual notes, diagrams, numeric charts, interactive calculators, and forms to chat. The renderers are bundled in the package. Saving and test orders use your profile’s Host. No CDN and no separate model for format selection are needed.

## Getting started

1. In the Harness plugin manager, install the local package `local-dsh-chat-ui-0.3.2.tgz` and enable Intelligent UI. Alternatively, use the CLI from the directory containing the archive:

   ```sh
   dsh plugin --profile desktop add --offline "$PWD/local-dsh-chat-ui-0.3.2.tgz"
   ```

2. Open a new session. The Host passes the instruction to built-in providers automatically. Agent Hub 0.3.4 and newer forwards it to all external routes itself (Antigravity, Claude Code, Codex, Gemini CLI, CLI agents), including routes added later; it can be disabled with a checkbox in the settings of a specific route. The “Add to Agent Hub” button in Intelligent UI settings is only needed for old Agent Hub 0.3.2: it appends the shared delegation instruction for new external-agent sessions. If you added it, Agent Hub 0.3.4 does not duplicate the official text, but you can remove it in the same place.
3. Try “Show the café architecture as a diagram from order to pickup”, “Compare 14, 21, and 17 requests across three months with columns”, or “Make a mortgage calculator for an apartment costing 8 million ₽, 2 million down, 12% for 20 years”. The model decides by itself how to present the answer. For an exact choice, you can specify the block language.
4. To disable, first click “Remove from Agent Hub” if you connected it. Then disable the plugin. The Markdown text remains in history. Open external-agent sessions may remember the old instruction until the session changes.

## Formats

| Markdown block language | Content |
|---|---|
| dsh-visual | Visual note: headings, cards, grids, processes, metrics, bars, segments, tables, quotes, checklists, voting, and compact SVG illustrations. Local interactions are saved on the device. |
| mermaid | Flowcharts, sequences, states, classes, ER, Gantt, pie, mindmap, timeline |
| dsh-chart | JSON with type, title, labels, and series. Supports line, area, bar, pie, scatter, heatmap. Optional unit, source, as well as stacked (bar/area), horizontal (bar), and smooth (line/area). Gaps are specified as null. Up to 240 labels, 12 series, and 2400 cells. Instead of series, you can use the registered demo dataset `{"dataset":"demo-monthly"}` |
| dsh-ui | Version v=1. Templates: mortgage, seats, calculator, compare, and cinema. Calculations run locally. Expressions support limited arithmetic operations without eval. |
| a2ui | An object or an ordered array of version 1.0 messages. createSurface, updateComponents, updateDataModel, and deleteSurface are processed within a single block |

All examples and their sources can be viewed in the standalone gallery. Select an example, open **Source** («Исходник»), change the values, and click **Apply** («Применить»). The **Copy block** («Копировать блок») button copies the Markdown with fences. In chat, the rendered block is displayed after generation ends. Invalid content remains available in the source view.

### Diagrams in chat

A Mermaid diagram takes exactly the height it needs, never overflows the message width, and scrolls with the chat. For overly long horizontal flowcharts, the plugin tries a vertical layout and uses it only if it is noticeably narrower. Click the diagram or “Expand” («Развернуть») to see the original layout in full. In that window you can zoom, switch to 1:1, and scroll the enlarged image. “Fit” («Вписать») returns to the overview. Close the window with the button or the Esc key.

If Mermaid fails to parse a dotted `-.x.-` link between identifiers, the plugin tries `-.-x`. In a `dsh-visual` block with a single table, it recognizes a malformed `rows` entry of the form `["A|B"].map ? [] : [["A","B"]]` only if both row copies match. No code is executed. A caption under the block reports the recovery. History, the source view, and copied text keep the original.

### `dsh-visual` responses

The format is inspired by how ChatGPT Intelligent UI builds an answer from headings, cards, grids, and small illustrations. Instead of a stream of raw HTML or a heavy form, the model writes compact JSON from a limited set of blocks: `heading`, `text`, `note`, `card`, `callout`, `grid`, `metrics`, `process`, `bars`, `segments`, `table`, `quote`, `checklist`, `vote`, `svg`, `divider`. Six soft tones and 12 icons are available. A visual response is not wrapped in a generic frame: cards, typography, and whitespace do the main work, as in the worked Agile Week 14 example.

Fields and limits are validated locally. Text is rendered only through text nodes; `**bold**` and `` `code` `` are parsed without HTML. SVG allows only a fixed list of geometric elements and attributes, forbids scripts, event handlers, external links, and `foreignObject`, and is then displayed as an image. Voting and checklists change only the block’s local state; the “Reset” («Сбросить») button restores the values from the source.

### A2UI profile

A subset of [A2UI 1.0](https://a2ui.org/concepts/messages/) and [Basic Catalog](https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json) is implemented. Components: Column, Row, Card, Text, TextField, CheckBox, Slider, Divider, Button, List, Tabs, and ChoicePicker. Each surface has a root. Only known components and properties are allowed in the DOM. A `{"@path":"/city"}` binding updates local data. The spelling Checkbox is accepted as CheckBox. Limits: 64 messages, 8 simultaneous surfaces, and 128 definitions per surface. JSON must not be longer than 65,536 characters. A local action profile is supported.

- `save` saves changes after clicking a button with the fixed label “Save fields” («Сохранить поля»).
- `reply` shows a preview of the text. After confirmation, the plugin inserts it into the draft. Sending remains up to the person.
- Other event names display an unsupported-action message. There is no external function-call bus, network catalog loading, or cross-message streaming.

Messages are validated locally against the A2UI 1.0 schemas from `vendor/a2ui` and the plugin’s restrictions. The `local.dsh:chat-ui/v1` catalog adds Chart, DataTable, Mortgage, and SeatMap. An example with a chart and a table is in the “Sales and table” («Продажи и таблица») section. A single block may contain up to 16 such components, including at most 8 charts. Text and item-count limits apply after references are resolved. Saving a form is scoped to the current surface. Saving nested chart settings does not persist unsaved form input.

### Cinema and calculations

`seats` shows a mock auditorium based on model data. In `cinema`, the schedule, prices, and availability are determined by a test seller. Put a dsh-ui block containing `{"v":1,"template":"cinema"}` in the response. No card details are entered; there are no charges and no real tickets. Showtimes are in Moscow time. The stated price is increased by a 40 ₽ per-seat fee.

- 19:30 — seat 1/1 becomes occupied when availability is checked. Seats 1/3 and 1/4 will work for a successful order. Confirm the booking, go to test payment, confirm it, and check the two TEST numbers.
- 21:45 — simulated bank decline.
- 22:15 — the price of seat 2/1 changes when availability is checked. After the simulated lost response, check the booking status. There is no need to repeat the payment.

A booking on the test stand is held for up to 90 seconds. State is isolated per block. In the standalone gallery it survives until reload. The mortgage is calculated with the annuity formula, with monthly interest rounded to kopecks. Fees and insurance are not included.

### Storage and privacy

- In chat, manually saved scenarios and forms live in the Host domain `local_intelligent_ui`, separate from model history. Retention is 30 days from the write. Cleanup runs every hour while the plugin is running; for deleted sessions, available Harness persistent storage is required. In the archive, the session is preserved. The “Reset” («Сбросить») button clears the saved scenario.
- The key accounts for the profile, session, its creation date, message number, block number, format, and the SHA-256 of the source. The Host checks the reply event and the revision. On a conflict, refresh the page before choosing again. In the inherited part of a fork, test operations are disabled. Ambiguous blocks, for example inside quotes, may render without saving.
- Regular chart settings and standalone gallery scenarios are stored in localStorage. They are not synchronized, are not migrated from version 0.1 to the Host, and may be cleared after 30 days. Intermediate input is lost on unmount. Do not enter secrets.
- “Discuss in chat” («Обсудить в чате») opens a preview. Moving the draft into the chat input does not send the message. Only the standard send action in Harness transmits the data to the model.
- Mermaid runs in a sandboxed iframe with access to the page and network denied. An image is inserted into the chat. There is a complexity limit and a 12-second timer. Synchronous rendering code in the iframe can delay the timer itself. There is no guaranteed interruption of such code.

## Building and checking from source

Node 24. Commands are run from chat-ui. The finished archive does not need npm.

```sh
npm ci
npm run release
node scripts/gallery-server.mjs 47851
```

The standalone file is `../artifacts/intelligent-ui/index.html`. The server is optional. It listens only on 127.0.0.1 and serves a single page. To test on this Mac, run `node scripts/harness/launch.mjs ../artifacts/intelligent-ui/local-dsh-chat-ui-0.3.2.tgz` in a separate terminal. The launcher defaults to the standard macOS DeepSeek Harness CLI path; if your `dsh` executable is elsewhere, pass its path as the second argument. The one-time sign-in is valid for five minutes. It uses a temporary DSH Web profile, a local stub model, and a separate workspace. The `mixed` request returns mixed blocks, `fallback` checks errors, `json-fallback` checks recovery of `dsh-visual`/`dsh-chart` from ```` ```json ```` blocks, and other requests return fixtures, including `dsh-visual`. To restart the Host, type `restart` in the test-stand terminal. Ctrl+C stops the stand.

`npm test` runs renderer, Host, integration, and prompt-contract tests. The `test/fixtures` directory contains anonymized blocks from earlier generation runs, reused without calling models.

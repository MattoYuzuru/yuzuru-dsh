English | [Русский](README.ru.md)

# Intelligent UI for DeepSeek Harness

Version 0.3.3 for DSH 0.3.x (`engines.dsh: ^0.3.0-rc.1`). Russian-language UI. The plugin adds editorial visual notes, diagrams, numeric charts, interactive calculators, and forms to chat with self-healing rendering (Heal Pipe v0.3.3). Mermaid and ECharts vendor assets are prebuilt under `assets/vendor/` and lazy-loaded via cached Host endpoints (`/api/chat-ui/vendor/*`). Saving uses your profile's Host. No external CDN is needed.

## Getting started

1. Install and enable `@local/dsh-chat-ui` in the Harness plugin manager.
2. Open a new session. Host automatically receives `intelligent-ui:format` on user-facing chat sessions (never background subagents). External orchestrators in `agent-hub` consume the optional `ctx.chatUi` Cordis service cleanly according to their `intelligentUi` route setting.
3. Try “Show the café architecture as a diagram from order to pickup”, “Compare 14, 21, and 17 requests across three months with columns”, or “Make a mortgage calculator for an apartment costing 8 million ₽, 2 million down, 12% for 20 years”. The model chooses how to structure the answer.

## Formats

| Markdown block language | Content |
|---|---|
| `dsh-visual` | Visual note: headings, cards, grids, processes, metrics, bars, segments, tables, quotes, checklists, voting, and compact SVG illustrations. Local interactions are saved on the device. |
| `mermaid` | Flowcharts, sequences, states, classes, ER, Gantt, pie, mindmap, timeline |
| `dsh-chart` | JSON with `type`, `title`, `labels`, and `series`. Supports `line`, `area`, `bar`, `pie`, `scatter`, `heatmap`. Optional `unit`, `source`, `stacked`, `horizontal`, and `smooth`. Gaps are specified as `null`. Up to 240 labels, 12 series, and 2,400 cells. |
| `dsh-ui` | Version `v: 1`. Templates: `mortgage`, `seats`, `calculator`, `compare`. Calculations run locally with bounded arithmetic without `eval`. |
| `a2ui` | An object or an ordered array of version `1.0` messages (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`) within a single block. |

## Self-Healing Render (Heal Pipe v0.3.3)

Malformations in model outputs (missing braces, premature root closes, trailing prose, single quotes, unquoted keys, oversized lists, enum typos, or partial JSON/A2UI/Mermaid syntax issues) are repaired deterministically on the client without mutating chat history or invoking any LLM. Blocks remain safely viewable as cards with collapsed raw source rather than breaking into raw JSON monoliths. Anonymous local heal telemetry is stored under `localStorage['dsh.intelligent-ui.heal.v1']`.

## Verification

```sh
npm run build   # build client.js (<250 KB) + prebuilt assets/vendor/{mermaid,echarts}.js
npm run check   # syntax check across plugin and test sources
npm test        # unit, heal, fuzz, host, prompt-contract, and integration tests
```

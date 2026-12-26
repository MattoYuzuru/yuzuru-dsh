# Interactive replies in Dots

[Как пользоваться карточками](interactive-cards.ru.md)

Type `/` in an empty, idle Dots chat to insert an editable example. Send `/poll Day? | Friday | Saturday` for a single choice or `/seats` for a fictional cinema. Review lets you go back and change the answer. Only **Send to chat** submits the selection. This never buys a ticket or grants permission. The reply may go to the configured model provider. Use the dedicated access settings for credentials.

## Interoperability

Dots runs inside its own React chat, with a different message repository from DSH's general conversation UI. It shares a subset of the wire format with [DSH Chat UI](../../chat-ui/src/a2ui.js) and needs no additional renderer plugin. The [community DSH renderer](https://github.com/deepseek-ai/deepseek-harness/discussions/4402) is another integration for the main chat.

Dots accepts one finished assistant turn with one `a2ui` fence. A JSON object, an array of messages or JSON Lines can describe a single surface. The sequence starts with `createSurface` and may include `updateComponents` and `updateDataModel`. Updates apply in order to a private model. Only the completed, reachable tree renders. A later turn cannot mutate the card. Invalid or incomplete instructions fall back to prose or a plain prompt to reply in chat.

The [A2UI 1.0 specification](https://a2ui.org/specification/v1.0-a2ui/) uses `"version":"1.0"`, references such as `{"@path":"/day"}` and permits inline initialization of components and data. For [0.9.1](https://a2ui.org/specification/v0.9.1-a2ui/) and the older `v0.9` wire profile, use a matching Basic catalog ID, `"version":"v0.9.1"` or `"version":"v0.9"`, a separate component update and `{"path":"/day"}`. The renderer supports a restricted subset of each version.

```a2ui
{
  "version": "1.0",
  "createSurface": {
    "surfaceId": "survey",
    "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    "components": [
      {"id":"root","component":"Column","children":["day","send"]},
      {"id":"day","component":"ChoicePicker","label":"Day?","value":{"@path":"/day"},"variant":"mutuallyExclusive","options":[{"label":"Friday","value":"fri"},{"label":"Saturday","value":"sat"}]},
      {"id":"send","component":"Button","child":"caption","action":{"event":{"name":"reply","context":{"selected":{"@path":"/day"}}}}},
      {"id":"caption","component":"Text","text":"Reply"}
    ],
    "dataModel":{"day":[]}
  }
}
```

- Allowed components include Card, Column, Row, Text, horizontal Divider, ChoicePicker, TextField and one Button. Layout containers become a vertical reading order. Bindings use single safe JSON Pointer segments. Choice values are arrays, including a single selection. Free text is limited to 280 characters. Up to six inputs, 24 options per input, eight selected options, 48 components, 24 messages and 32,768 UTF-16 code units per fenced body are accepted.
- The [event model](https://a2ui.org/concepts/actions-and-functions/) is restricted to `reply`, `submit`, `submitForm` or `submitAnswer`. Context bindings may only rename visible answer fields. Dots owns the visible review and send labels. When the form omits a Button, Dots supplies an explicit reply event. No renderer functions, hidden arguments, full model transfer, custom scripts, external catalog fetches or arbitrary actions are accepted.
- The [catalog mechanism](https://a2ui.org/concepts/catalogs/) allows extensions. `SeatMap` is a Dots extension under `local.dsh:dots/v1`. Dots also supports bounded DSH `local.dsh:chat-ui/v1` SeatMap payloads with `title`, `session`, `priceRub`, `limit`, rectangular `rows` and optional plain `source`, with a center aisle. SeatMap is outside the Basic catalog.

## Short form and seating layout

A fast model may emit a `dots-form` fence. Dots compiles the shorthand to the same validated message profile. A field without `options` is short text. For multiple questions, wrap fields in `{"fields":[...]}`. Set `multiple:true` for multi-select.

```dots-form
{"fields":[{"label":"Format","options":["Brief","Detailed"]},{"label":"Topic"}]}
```

```dots-form
{"label":"Demo · 19:30","max":2,"screen":"left","price":500,"currency":"RUB","rows":[".x._...",{"label":"B","layout":"..._.x.","price":750,"types":["accessible","comfort","comfort","comfort","vip","vip"]}]}
```

`screen` is top, bottom, left or right. Use `.` for available, `x` for taken and `_` for an aisle. Aisles consume no seat number. A row can specify `start`, `label`, `type` or `types` in physical seat order. Types are standard, comfort, vip and accessible. Seat IDs encode the one-based row position and displayed seat number, e.g. `r2s3`. Up to 16 rows, 24 positions per row and 180 seats are supported. Select up to eight seats. Use whole currency units in RUB, USD, EUR or GBP. Omit both price and currency when the price is unknown. A rendered map is a snapshot. The application cannot guarantee live availability.

## Submission and context

The owner-only `POST /api/proactive-bots/surfaces` accepts `action`, `botId`, `messageId`, `surfaceId` and `answers`. For the survey above, `action` is `submit` and `answers` can be `{"day":["sat"]}`. The server reopens the original assistant row in the same bot’s recent history, validates every value and builds a compact A2UI action envelope with a server timestamp. The envelope comes back to the owner. The chat runner receives the visible text `Day? — Saturday` and a reference to the original message. This turn is untrusted, read-only and tool-free. The durable user reply is also its receipt. A retry of the same selection reuses the saved reply, even after an interrupted model call. A different answer to an already answered card conflicts. Once the source leaves the latest 400 rows, the form expires.

The normalized tree stays in chat metadata. The assistant text keeps the surrounding prose or a short label summary. In the Russian `/места` fixture a 607-byte UTF-8 fence becomes a 60-byte label. For `/опрос Как ответить? | Кратко | По шагам` the corresponding sizes are 382 and 24 bytes. Those are storage measurements. Provider tokenization and cache reuse depend on the complete request and provider.

## Reproducible checks

Run from the plugin directory. The optional DOM check needs a disposable dependency directory containing `esbuild`, `react`, `react-dom` and `jsdom` in `node_modules`. Set `qa` to that directory. It uses real React, plugin HTTP handlers, follow events, a disposable database and a simulated provider.

```sh
npm run build:client
node --test test/surfaces-protocol.test.mjs test/surface-card.test.mjs test/local-surface-commands.test.mjs
node scripts/qa-preview/smoke.mjs "$qa" --all-tracks --commands
node scripts/qa-preview/server.mjs "$qa" --gallery
```

For the optional loopback gallery use `?view=today`, `?view=presets`, `?section=surfaces` or `?lang=en&compact&dark`. Use `?compact=320&measure` to measure the main panels for horizontal overflow in a browser. The DOM check only simulates the pane resize signal. For multiple questions add `--questions`. Add `--english` to use English test content. Stop the preview with Ctrl+C. The loopback gallery deliberately restricts POST operations and hardware access.

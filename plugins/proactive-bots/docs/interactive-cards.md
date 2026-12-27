# Interactive replies in Dots

[Как пользоваться карточками](interactive-cards.ru.md)

Type `/` in an empty, idle Dots chat to insert an editable example. Send `/poll Day? | Friday | Saturday` for a single choice or `/seats` for a fictional cinema. Review lets you go back and change the answer. Only **Send to chat** submits the selection. This never buys a ticket or grants permission. The reply may go to the configured model provider. Use the dedicated access settings for credentials.

**Two together** shows the row, seat numbers and total when prices are available. Choose it to select the suggested pair locally. If you have picked one seat, **Add adjacent seat** keeps your choice and offers a neighbor when possible. The suggestion favors the lowest total price, then proximity to the center. Only adjacent standard or comfort seats of the same type qualify. Aisles and unavailable seats break up a row. Accessible and VIP seats remain available for manual selection.

Scroll inside a large map or use the arrow keys to move between available seats. Space toggles a seat. Home and End go to the first and last available seats in a row. Switching between chat and Today keeps the draft in this tab for up to 20 minutes after the last edit. Reloading the tab clears it.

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

## Calendar and comparison cards

Use `/dates` to choose an inclusive range and a preferred local time. Pick the first day before the last. Changing the first day rechecks the end day without silently changing your answer. A single day is allowed. Calendar replies never create events. Arrow keys move between choice buttons and Space toggles a choice. On a comparison card, arrows select the next offer.

```text
/compare Plans
Starter | 10 USD | 5 GB | https://example.com/starter
Plus | 15.50 USD | 20 GB
```

These example prices are fictional. Enter 2–8 different names with prices in a single currency (USD, EUR, GBP or RUB). Each price is between 0 and 10,000,000 with up to two decimal places. Add terms and an optional public HTTPS address in the last two columns. Leave the terms column empty with `| |` when adding only a link. The card shows the difference from the cheapest offer. Select a row to inspect your source domain. Use **Clear choice** to start over.

Only a local owner command can supply a link. The UI matches the original rows, bot and turn and checks the address again when selected. Short ASCII catalog paths are supported. Login details, query parameters, fragments, explicit ports, encoded paths, local address forms and recognizable token patterns are rejected. Keep private links out of chat. The parser cannot verify DNS, subsequent redirects or what a site will serve. Dots makes no request to a source. Opening it explicitly takes you to the site. Prices are supplied by the author and can go stale.

The [Basic catalog](https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json) defines `DateTimeInput`. This v1.0 subset supports civil dates (`YYYY-MM-DD`), minutes (`HH:mm`) and their local combination (`YYYY-MM-DDTHH:mm`). An empty value starts unanswered. In the shorthand, `min`, `max` and `initial` use that same format. `minFrom` and `maxFrom` reference a preceding field of the same type by its one-based position. Dots translates these references into `@path` bindings. Literal wire bounds are limited to dates. For local times, the compiler binds bounds via the data model so the value needs no guessed UTC offset.

```dots-form
{"fields":[{"type":"date","label":"From"},{"type":"date","label":"Through","minFrom":1},{"type":"time","label":"Time","min":"09:00","max":"17:00"}]}
```

`OfferPicker` is a Dots extension under `local.dsh:dots/v1`. Its single selection has no default. A model can describe supplied options in a form, including terms, but cannot provide active links or destinations. Dots keeps the original addresses in the owner's local chat message. The wire uses only row numbers. When preparing model history Dots shortens local poll and comparison commands to their names. The answer includes the selected name, price and terms.

```dots-form
{"label":"Plan","currency":"USD","offers":[{"label":"Starter","price":10,"description":"5 GB"},{"label":"Plus","price":15.5,"description":"20 GB"}]}
```

## Submission and context

The owner-only `POST /api/proactive-bots/surfaces` accepts `action`, `botId`, `messageId`, `surfaceId` and `answers`. For the survey above, `action` is `submit` and `answers` can be `{"day":["sat"]}`. The server reopens the original assistant row in the same bot’s recent history, validates every value and builds a compact A2UI action envelope with a server timestamp. The envelope comes back to the owner. The chat runner receives the visible text `Day? — Saturday` and a reference to the original message. This turn is untrusted, read-only and tool-free. The durable user reply is also its receipt. A retry of the same selection reuses the saved reply, even after an interrupted model call. A different answer to an already answered card conflicts. Once the source leaves the latest 400 rows, the form expires.

The normalized tree stays in chat metadata. The assistant text keeps the surrounding prose or a short label summary. In the Russian `/места` fixture a 607-byte UTF-8 fence becomes a 60-byte label. For `/опрос Как ответить? | Кратко | По шагам` the corresponding sizes are 382 and 24 bytes. Those are storage measurements. Provider tokenization and cache reuse depend on the complete request and provider.

## Reproducible checks

Run from the plugin directory. The optional DOM check needs a disposable dependency directory containing `esbuild`, `react`, `react-dom` and `jsdom` in `node_modules`. Set `qa` to that directory. It uses real React, plugin HTTP handlers, follow events, a disposable database and a simulated provider.

```sh
npm run build:client
node --test test/*surface*.mjs
node scripts/qa-preview/smoke.mjs "$qa" --all-tracks --commands
node scripts/qa-preview/server.mjs "$qa" --gallery
```

For an offline JSON Schema check, put [agent_to_renderer.json](https://a2ui.org/specification/v1_0/agent_to_renderer.json), [renderer_to_agent.json](https://a2ui.org/specification/v1_0/renderer_to_agent.json), [common_types.json](https://a2ui.org/specification/v1_0/common_types.json) and [catalog.json](https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json) in an isolated directory with `ajv@8` and `ajv-formats@3` in its `node_modules`. Pass the directory to `node scripts/qa-preview/schemas.mjs "$schemaDirectory"`. The check validates five v1.0 frames, ten Basic components and two reply events. The local extensions are covered separately by the plugin tests.

For the optional loopback gallery use `?view=today`, `?view=presets`, `?section=surfaces` or `?lang=en&compact&dark`. Use `?compact=320&measure` to measure the main panels for horizontal overflow in a browser. The DOM check only simulates the pane resize signal. For multiple questions add `--questions`. Add `--english` to use English test content. Stop the preview with Ctrl+C. The loopback gallery deliberately restricts POST operations and hardware access.

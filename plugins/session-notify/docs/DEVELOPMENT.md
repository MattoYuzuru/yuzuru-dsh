# Architecture

- `index.js` (Host) turns durable `session/event` `turn/end` records into completion events, exposes them over the authenticated Gateway Remote stream `localSessionNotify/follow`, serves the built-in sound catalog, and plays only bundled sound files through serialized `afplay`.
- `core/turn-tracker.js` is a pure per-session fold over `turn/start`, steps, `assistant/message`, and `turn/end`. Completion reason comes from `turn/end.data.reason`, never from the coarse `agent/status` signal.
- `client.js` owns browser notifications, sounds, click-to-open navigation, attention prompts, and both UI surfaces. Both use DSH UI primitives (`Button`, `Switch`, `Menu`) and the shared `configForms` controller:
  - `settings.general.group.notifications.item` — common rows in Settings → General → Notifications.
  - `plugins.bundle.config` — advanced rows on the bundle page.
- `core/event-hub.js` sequences events, retains a bounded buffer for `localSessionNotify/follow` baseline replay, and detects cursor gaps or epoch mismatches (`reset`) to avoid stale notifications.
- `assets/sounds/` contains original synthesized MP3 clips; `scripts/generate-*.py` are the reproducible generators.

# Verification

```sh
npm run check
npm test
```

Client tests run in a VM with fake React/primitives, mocked `remote` (`localSessionNotify/follow`) stream consumption, and a localhost-like fetch; they assert notification lifecycle (including close-before-click), config writes through `configForms`, and stream baseline/update handling. Live UI checks belong in the running Desktop app.

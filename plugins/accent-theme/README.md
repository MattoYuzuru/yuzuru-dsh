English | [Русский](README.ru.md)

# Accent completion dot

A tiny profile-level web style override for DeepSeek Harness: sidebar session rows show their completed-turn dot in accent blue instead of green.

## What it does

- Styles only the completed-turn indicator (`span[data-state="done"]`) inside sidebar session rows (`[data-row-key^="session:"]`).
- Uses the theme's accent token (`--dsw-alias-state-business-primary`), so the dot follows both light and dark themes.
- Does not override the shared `success` token, so diffs and success badges stay green.
- Is deliberately separate from the chat notifications plugin and requires no other plugin. It has no settings of its own.

## Installation

Requires DeepSeek Harness `0.3.x` (`^0.3.0-rc.1`). Install the package into your profile and restart DeepSeek Harness:

```bash
dsh plugin --profile desktop add "file:/absolute/path/to/yuzuru-dsh/plugins/accent-theme"
```

Replace `desktop` with your profile name. The stylesheet is injected when the web client loads the plugin and is removed automatically when the plugin is disposed.

## Verification

```bash
npm run check
npm test
```

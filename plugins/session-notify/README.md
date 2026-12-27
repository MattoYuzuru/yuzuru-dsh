English | [Русский](README.ru.md)

# Chat notifications

Shows a notification when a background turn finishes, fails, or waits for your answer or approval. Clicking a notification opens that chat and focuses DeepSeek Harness; native window focus and local sound playback use macOS helpers (`open` and `afplay`), while remote Web browsers and non-macOS platforms fall back cleanly to browser `<audio>` served via `/api/session-notify/sounds/:id`. Notifications stay active even if the sound catalog fails to load (with bounded exponential retry backoff), and `npm run check && npm test` pass standalone without Host packages.

## Where to configure

- **Common controls:** Settings → General → Notifications — enable notifications, test, pick the sound, stay quiet in the active chat, announce questions/approvals, show a reply preview.
- **Advanced controls:** Plugins → Chat notifications — sounds for attention and errors, volume, project name, duration and steps.

## Sounds

The bundled clips are original synthesized sounds. **Neon Bell** is the short default; longer cowbell and lo-fi cues remain selectable. There are no third-party samples.

# DeepDive (`@local/dsh-deep-dive`)

Real-time full-screen AI desktop assistant (Skydive / OpenSky class) for DeepSeek Harness.

## Features (macOS MVP)
- **Full-Display Live Capture (`ScreenCaptureKit` `SCStream`):** observes your entire display (or external monitors) while automatically excluding its own overlay/capsule and password managers (`1Password`, `Bitwarden`, `KeePassXC`, `Apple Passwords`, `Keychain Access`).
- **Full-Screen Click-Through Native Overlay (`DesktopOverlay.swift`):** draws circles, arrows, bounding boxes, spotlights, callouts with collision avoidance, Set-of-Mark numbered badges (`[1]..[N]`), virtual AI cursor, and freehand strokes directly on top of all macOS windows across all Spaces.
- **Draggable Floating Command Capsule (`FloatingCapsule.swift`):** adaptive `normal` and `compact` modes, global hotkey (`Control+Space`), inline text input, voice toggle, mode switcher (`Guide` / `Co-Pilot` / `Autonomous Drive`), draw/color/click-through controls, and inline `Approve / Reject` confirmation gates.
- **Full Mouse & Keyboard Actuation (`InputEngine.swift`) + Instant Takeover:** `click`, `double_click`, `right_click`, `press_and_hold`, `drag`, `scroll`, `hotkey`, `type`, `AXUIElement` direct press across browsers and desktop apps — with `< 15 ms` physical mouse takeover (`CGEventSourceUserData` tagging) and `Esc × 2` emergency stop.
- **Multi-Model Closed-Loop Brain + `DendrEM` Memory:** works with any vision model configured in DSH (`GPT-6.x`, `Gemini 4`, `GLM-5.4`, `Qwen`, `DeepSeek`, `Claude`) and connects optionally to Dots' `dotsMemory` Cordis service to recall facts/skills and store episodes, procedural skills, and Reflexion notes.

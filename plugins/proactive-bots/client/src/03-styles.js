    // -------------------------------------------------------------------------
    // Native Theme-Bound Stylesheet (100% DSH `--dsw-*` tokens, zero raw hexes)
    // -------------------------------------------------------------------------

    const CSS = `
.dots-root, .dots-overlay, .dots-settings, .dots-modal {
  --dots-font-size: var(--dots-custom-font-size, var(--dsh-content-font-size, 15px));
  --dots-code-font-size: var(--dsh-code-font-size, 12.5px);
  --dots-code-font: var(--ds-font-family-code, var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace));
  --dots-accent: var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill, rgb(37, 99, 235)));
  --dots-accent-text: color-mix(in srgb, var(--dots-accent) 68%, var(--dsw-alias-label-primary));
  --dots-surface: var(--dsw-alias-bg-base);
  --dots-surface-layer: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base));
  --dots-bubble-bot: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base));
  --dots-bubble-user: color-mix(in srgb, var(--dots-accent) 13%, var(--dots-surface-layer));
  --dots-bubble-user-border: color-mix(in srgb, var(--dots-accent) 28%, var(--dsw-alias-border-l1));
  color: var(--dsw-alias-label-primary, currentColor);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13.5px;
  line-height: 1.5;
  box-sizing: border-box;
  min-width: 0;
  color-scheme: inherit;
}

/* 5 Ambient Marine UI Themes (pure rgb + color-mix, light & dark adaptive!) */
[data-dots-theme='abyssal_whale'] {
  --dots-accent: rgb(56, 132, 255);
  --dots-surface: color-mix(in srgb, rgb(30, 64, 175) 2.4%, var(--dsw-alias-bg-base));
  --dots-surface-layer: color-mix(in srgb, rgb(37, 99, 235) 9%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)));
  --dots-bubble-bot: color-mix(in srgb, rgb(30, 58, 138) 8%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)));
  --dots-bubble-user: color-mix(in srgb, rgb(56, 132, 255) 16%, var(--dsw-alias-bg-base));
  --dots-bubble-user-border: color-mix(in srgb, rgb(56, 132, 255) 36%, var(--dsw-alias-border-l1));
}
[data-dots-theme='biolum_reef'] {
  --dots-accent: rgb(6, 182, 212);
  --dots-surface: color-mix(in srgb, rgb(8, 145, 178) 3%, var(--dsw-alias-bg-base));
  --dots-surface-layer: color-mix(in srgb, rgb(6, 182, 212) 9%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)));
  --dots-bubble-bot: color-mix(in srgb, rgb(14, 116, 144) 8%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)));
  --dots-bubble-user: color-mix(in srgb, rgb(6, 182, 212) 15%, var(--dsw-alias-bg-base));
  --dots-bubble-user-border: color-mix(in srgb, rgb(6, 182, 212) 38%, var(--dsw-alias-border-l1));
}
[data-dots-theme='nordic_kelp'] {
  --dots-accent: rgb(16, 185, 129);
  --dots-surface: color-mix(in srgb, rgb(5, 150, 105) 3%, var(--dsw-alias-bg-base));
  --dots-surface-layer: color-mix(in srgb, rgb(16, 185, 129) 8.5%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)));
  --dots-bubble-bot: color-mix(in srgb, rgb(6, 95, 70) 7.5%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)));
  --dots-bubble-user: color-mix(in srgb, rgb(16, 185, 129) 14%, var(--dsw-alias-bg-base));
  --dots-bubble-user-border: color-mix(in srgb, rgb(16, 185, 129) 34%, var(--dsw-alias-border-l1));
}
[data-dots-theme='pearl_sand'] {
  --dots-accent: rgb(234, 88, 12);
  --dots-surface: color-mix(in srgb, rgb(245, 158, 11) 3%, var(--dsw-alias-bg-base));
  --dots-surface-layer: color-mix(in srgb, rgb(251, 146, 60) 8%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)));
  --dots-bubble-bot: color-mix(in srgb, rgb(245, 158, 11) 7%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)));
  --dots-bubble-user: color-mix(in srgb, rgb(234, 88, 12) 13%, var(--dsw-alias-bg-base));
  --dots-bubble-user-border: color-mix(in srgb, rgb(234, 88, 12) 32%, var(--dsw-alias-border-l1));
}
.dots-root *, .dots-root *::before, .dots-root *::after,
.dots-overlay *, .dots-overlay *::before, .dots-overlay *::after,
.dots-settings *, .dots-modal * {
  box-sizing: border-box;
}
:where(.dots-root, .dots-overlay, .dots-settings, .dots-modal) :where(button, input, select, textarea) {
  font: inherit;
}
.dots-root :focus-visible, .dots-overlay :focus-visible, .dots-settings :focus-visible, .dots-modal :focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)));
  outline-offset: 2px;
}
.dots-root .dots-composer-input:focus,
.dots-root .dots-composer-input:focus-visible,
.dots-root .dots-rpanel-search-input:focus,
.dots-root .dots-rpanel-search-input:focus-visible {
  outline: none;
  box-shadow: none;
}

@keyframes dots-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.42; transform: scale(0.84); }
}
@keyframes dots-popIn {
  from { opacity: 0; transform: translateY(6px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes dots-spin {
  to { transform: rotate(360deg); }
}
@keyframes dots-typing-bounce {
  0%, 80%, 100% { opacity: 0.38; }
  40% { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .dots-pulse-dot, .dots-spin, .dots-popover, .dots-call-drawer, .dots-call-pill, .dots-msg-row.is-jump-highlight, .dots-selection-reply-pop, .dots-msg-reply-btn, .dots-msg-pin-btn, .dots-msg-reply-quote, .dots-selection-reply-btn, .dots-pinned-jump, .dots-pinned-clear, .dots-pinned-clear-btn {
    animation: none !important;
    transition: none !important;
  }
  .dots-msg-row.is-jump-highlight {
    background: color-mix(in srgb, var(--dots-accent) 10%, transparent);
  }
}

/* --- Main Dots Studio Shell (2-pane: Fleet Rail + Right Workspace) --- */
.dots-studio {
  display: grid;
  grid-template-columns: 268px minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
}
@media (max-width: 820px) {
  .dots-studio {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }
}

/* --- Left Fleet Rail --- */
.dots-rail {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  padding: 14px 12px 16px;
  border-right: 1px solid var(--dsw-alias-border-l1);
  background: var(--dots-surface-layer);
  overflow-y: auto;
}
.dots-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dots-rail-brand {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dots-rail-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dots-rail-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--dsw-alias-label-tertiary);
  padding: 4px 6px 2px;
}

/* Kill Switch Button */
.dots-kill-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 36%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dots-kill-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent);
}
.dots-kill-btn.is-active {
  background: var(--dsw-alias-state-error-primary);
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-on-color, var(--dsw-alias-bg-base));
}

/* Prime & Bot Fleet Cards */
.dots-bot-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border-radius: var(--dsw-radius-sm, 9px);
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  text-align: left;
  width: 100%;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dots-bot-row:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dots-bot-row.is-selected {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 11%, var(--dsw-alias-bg-layer-2, transparent));
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 35%, transparent);
}
.dots-bot-row.is-prime {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 28%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 6%, var(--dsw-alias-bg-base));
}
.dots-bot-row.is-prime.is-selected {
  border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 13%, var(--dsw-alias-bg-base));
}
.dots-bot-avatar {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover));
  font-size: 14px;
  flex: none;
  position: relative;
}
.dots-bot-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dots-bot-name {
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-bot-sub {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.dots-bot-quick {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

/* Status Dots */
.dots-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  flex: none;
  background: var(--dsw-alias-label-tertiary);
}
.dots-dot.is-active {
  background: var(--dsw-alias-state-success-primary);
}
.dots-dot.is-paused {
  background: var(--dsw-alias-state-warn-primary);
}
.dots-dot.is-error {
  background: var(--dsw-alias-state-error-primary);
}
.dots-pulse-dot {
  animation: dots-pulse 1.9s ease-in-out infinite;
}

/* Nav Links inside Rail */
.dots-nav-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dots-nav-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-nav-btn.is-active {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l1);
}
.dots-nav-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

/* --- Right Main Pane --- */
.dots-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dots-surface);
}
.dots-main-header {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 20px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dots-surface-layer);
  flex: none;
}
.dots-main-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.dots-main-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 220px;
}
.dots-main-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-main-sub {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dots-main-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 20px 32px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* --- Shared UI Primitives --- */
.dots-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dots-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.dots-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dots-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.dots-btn-sm {
  height: 26px;
  padding: 0 9px;
  font-size: 11.5px;
}
.dots-btn-primary {
  background: var(--dots-accent);
  border-color: transparent;
  color: var(--dsw-alias-label-on-color, rgb(255, 255, 255));
  font-weight: 600;
}
.dots-btn-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dots-accent) 88%, rgb(0, 0, 0));
}
.dots-btn-call {
  background: var(--dsw-alias-state-success-primary);
  border-color: transparent;
  color: var(--dsw-alias-label-on-color, rgb(255, 255, 255));
  font-weight: 600;
}
.dots-btn-call:hover:not(:disabled) {
  opacity: 0.92;
}
.dots-btn-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, transparent);
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.dots-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent);
}
.dots-btn-danger-solid {
  background: var(--dsw-alias-state-error-primary);
  border-color: transparent;
  color: var(--dsw-alias-label-on-color, rgb(255, 255, 255));
  font-weight: 600;
}
.dots-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dots-btn-ghost:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 7px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  flex: none;
  transition: background-color 120ms ease, color 120ms ease;
}
.dots-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-icon-btn-xs {
  width: 24px;
  height: 24px;
  border-radius: 6px;
}
.dots-icon-btn.is-call {
  color: var(--dsw-alias-state-success-primary);
}
.dots-icon-btn.is-danger {
  color: var(--dsw-alias-state-error-primary);
}

/* Badges & Pills */
.dots-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.35;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.dots-tone-neutral {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover));
  color: var(--dsw-alias-label-secondary);
}
.dots-tone-accent {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 13%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-label-primary) 52%, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)));
}
.dots-tone-success {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-label-primary) 52%, var(--dsw-alias-state-success-primary));
}
.dots-tone-warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-label-primary) 52%, var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)));
}
.dots-tone-error {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-label-primary) 52%, var(--dsw-alias-state-error-primary));
}

.dots-route-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dots-route-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
}

/* Segmented Tabs (high contrast in both Light and Dark mode) */
.dots-seg {
  display: inline-flex;
  gap: 3px;
  padding: 3px;
  border-radius: var(--dsw-radius-md, 10px);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, var(--dsw-alias-bg-base));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
  flex-wrap: wrap;
}
.dots-seg-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  border-radius: var(--dsw-radius-sm, 7px);
  padding: 5px 11px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease, border-color 120ms ease;
}
.dots-seg-btn:hover {
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
}
.dots-seg-btn[data-active='true'] {
  background: var(--dsw-alias-bg-base);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

/* Cards, Banners, Grids, Form Inputs */
.dots-card {
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1));
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md, 11px);
  padding: 13px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.dots-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dots-card-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dots-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.dots-grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 760px) {
  .dots-grid-2, .dots-grid-3 {
    grid-template-columns: minmax(0, 1fr);
  }
}
.dots-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-radius: var(--dsw-radius-md, 10px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12.5px;
}
.dots-banner-error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-error-primary);
}
.dots-banner-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.dots-banner-success {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-success-primary);
}
.dots-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.dots-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dots-hint {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
.dots-input, .dots-select, .dots-textarea {
  width: 100%;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  padding: 7px 10px;
  font-size: 12.5px;
  outline: none;
}
.dots-input:focus, .dots-select:focus, .dots-textarea:focus {
  border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill));
}
.dots-textarea {
  resize: vertical;
  min-height: 88px;
  font-family: var(--dots-code-font);
  font-size: var(--dots-code-font-size);
  line-height: 1.5;
}
.dots-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 36px;
  height: 20px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(100, 116, 139, 0.36));
  padding: 2px;
  cursor: pointer;
  background: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.42)));
  transition: background-color 150ms ease, border-color 150ms ease;
  flex: none;
}
.dots-switch[data-on='true'] {
  border-color: transparent;
  background: var(--dots-accent, var(--dsw-alias-button-info-fill, var(--dsw-alias-state-business-primary, rgb(37, 99, 235))));
}
.dots-switch-knob {
  position: absolute;
  top: 1px;
  left: 1px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--dsw-alias-label-on-color, rgb(255, 255, 255));
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.22);
  transition: transform 150ms ease;
}
.dots-switch[data-on='true'] .dots-switch-knob {
  transform: translateX(16px);
}
.dots-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

/* Progress Meter */
.dots-meter {
  width: 100%;
  height: 7px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover));
  overflow: hidden;
  position: relative;
}
.dots-meter-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill));
  transition: width 220ms ease;
}
.dots-meter-fill.is-ok { background: var(--dsw-alias-state-success-primary); }
.dots-meter-fill.is-warn { background: var(--dsw-alias-state-warn-primary); }
.dots-meter-fill.is-err { background: var(--dsw-alias-state-error-primary); }
.dots-meter-marker {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: var(--dsw-alias-state-warn-primary);
}

/* Code / Inline Code / Pre */
.dots-inline-code {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--dsw-alias-bg-layer-2);
}
.dots-pre {
  margin: 0;
  padding: 9px 11px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow: auto;
}

/* Delivery Feed & Reaction Pills */
.dots-feed-item {
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1));
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md, 11px);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dots-feed-item.is-user {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 32%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 6%, var(--dsw-alias-bg-base));
}
.dots-reaction-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 6px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dots-react-pill {
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.dots-react-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-react-pill.is-selected {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 14%, transparent);
  border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill));
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill));
}

/* Chat Composer */
.dots-chat-composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 11px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.dots-chat-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.dots-suggestion-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dots-suggestion-chip {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  cursor: pointer;
}
.dots-suggestion-chip:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

/* Native dsh-visual Card Renderer */
.dots-visual {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-base);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dots-visual-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
}
.dots-visual-sub {
  margin: 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.dots-visual-grid {
  display: grid;
  gap: 8px;
}
.dots-visual-card {
  padding: 9px 11px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dots-visual-card.tone-blue, .dots-visual-card.tone-purple {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 35%, transparent);
}
.dots-visual-card.tone-green {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, transparent);
}
.dots-visual-card.tone-amber {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent);
}
.dots-visual-card.tone-rose {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
}
.dots-visual-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: 8px;
}
.dots-visual-metric {
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dots-visual-metric-val {
  font-size: 17px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.dots-visual-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.dots-visual-table th, .dots-visual-table td {
  text-align: left;
  padding: 5px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dots-visual-table th {
  color: var(--dsw-alias-label-secondary);
  font-weight: 600;
}

/* Popover & Modal */
.dots-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1180;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 52%, transparent);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.dots-modal {
  width: min(680px, calc(100vw - 32px));
  max-height: min(84vh, 760px);
  display: flex;
  flex-direction: column;
  border-radius: var(--dsw-radius-lg, 14px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(16px));
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.08));
  overflow: hidden;
  animation: dots-popIn 130ms ease-out;
}
.dots-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dots-modal-body {
  padding: 14px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dots-popover-anchor {
  position: relative;
  display: inline-flex;
}
.dots-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 1195;
  width: min(350px, calc(100vw - 24px));
  max-height: 440px;
  overflow-y: auto;
  padding: 12px;
  border-radius: var(--dsw-radius-lg, 13px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(16px));
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.08));
  display: flex;
  flex-direction: column;
  gap: 10px;
  animation: dots-popIn 120ms ease-out;
}
.dots-popover.is-up {
  top: auto;
  bottom: calc(100% + 8px);
}

/* Life Graph SVG Container */
.dots-graph-box {
  width: 100%;
  border-radius: var(--dsw-radius-md, 10px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  overflow: hidden;
}
.dots-graph-node {
  cursor: pointer;
  transition: opacity 120ms ease;
}
.dots-graph-node:hover {
  opacity: 0.85;
}

/* Full Markdown + GFM Table Renderer inside Chat Bubbles */
.dots-md-root, .dots-md {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.dots-md-p {
  margin: 0;
  font-size: inherit;
  line-height: 1.55;
  white-space: normal;
}
.dots-md-h2 {
  font-size: calc(var(--dots-font-size) + 2px);
  font-weight: 650;
  line-height: 1.35;
  margin-top: 4px;
  color: var(--dsw-alias-label-primary);
}
.dots-md-h3 {
  font-size: calc(var(--dots-font-size) + 0.5px);
  font-weight: 600;
  line-height: 1.35;
  margin-top: 2px;
  color: var(--dsw-alias-label-primary);
}
.dots-md-list {
  margin: 0;
  padding-left: 20px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: inherit;
}
.dots-md-list li {
  line-height: 1.55;
}
.dots-md-task {
  list-style: none;
  margin-left: -18px;
  display: flex;
  align-items: flex-start;
  gap: 6px;
}
.dots-md-check {
  flex: none;
  opacity: 0.78;
}
.dots-md-quote {
  margin: 0;
  padding: 4px 0 4px 11px;
  border-left: 3px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dots-md-hr {
  border: 0;
  border-top: 1px solid var(--dsw-alias-border-l1);
  margin: 4px 0;
}
.dots-md-link {
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill));
  text-decoration: underline;
  text-underline-offset: 2px;
}
.dots-md-table-wrap {
  width: 100%;
  overflow-x: auto;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.dots-md-table {
  width: 100%;
  border-collapse: collapse;
  font-size: calc(var(--dots-font-size) - 1.5px);
  line-height: 1.48;
}
.dots-md-table th, .dots-md-table td {
  padding: 7px 10px;
  text-align: left;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  vertical-align: top;
}
.dots-md-table th {
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-1);
  white-space: nowrap;
}
.dots-md-table tbody tr:last-child td {
  border-bottom: none;
}
.dots-md-table tbody tr:hover {
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)) 55%, transparent);
}
.dots-md-codewrap {
  border-radius: var(--dsw-radius-sm, 9px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  overflow: hidden;
}
.dots-md-codehead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.dots-md-codelang {
  font-family: var(--dots-code-font);
}
.dots-md-copybtn {
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 5px;
}
.dots-md-copybtn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-md-pre {
  margin: 0;
  padding: 10px 12px;
  overflow-x: auto;
  font-family: var(--dots-code-font);
  font-size: var(--dots-code-font-size);
  line-height: 1.5;
  white-space: pre;
}

/* --- Live Voice Call Overlay (shell.overlay) --- */
.dots-call-pill {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 1220;
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 7px 10px 7px 12px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l2));
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(16px));
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.08));
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  animation: dots-popIn 150ms ease-out;
  -webkit-app-region: no-drag;
  app-region: no-drag;
}
.dots-call-pill-main {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0;
}

.dots-call-drawer {
  position: fixed;
  right: clamp(8px, 2vw, 20px);
  bottom: clamp(8px, 2vh, 20px);
  z-index: 1225;
  width: min(440px, calc(100vw - 2 * clamp(8px, 2vw, 20px)));
  height: min(680px, calc(100vh - 2 * clamp(8px, 2vh, 20px)));
  container: dots-call-drawer / inline-size;
  display: flex;
  flex-direction: column;
  border-radius: var(--dsw-radius-lg, 16px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dots-surface-layer, var(--dsw-specific-menu, var(--dsw-alias-bg-overlay)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px));
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px));
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.08));
  overflow: hidden;
  animation: dots-popIn 160ms cubic-bezier(0.22, 1, 0.36, 1);
  -webkit-app-region: no-drag;
  app-region: no-drag;
}
.dots-call-head {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dots-call-orb-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 12px 14px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent);
  flex-shrink: 0;
}
.dots-call-orb-wrap.is-compact {
  padding: 6px 12px;
  gap: 4px;
}
.dots-call-orb-wrap.is-compact canvas {
  height: clamp(42px, 8vh, 68px) !important;
}
.dots-call-transcript {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.dots-bubble {
  max-width: 92%;
  padding: 8px 11px;
  border-radius: 12px;
  font-size: 12.5px;
  line-height: 1.45;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.dots-bubble-user {
  align-self: flex-end;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 15%, var(--dsw-alias-bg-base));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 32%, transparent);
}
.dots-bubble-bot {
  align-self: flex-start;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dots-bubble-amendment {
  align-self: stretch;
  max-width: 100%;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 8%, var(--dsw-alias-bg-base));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 34%, transparent);
}
.dots-partial-text {
  font-style: italic;
  color: var(--dsw-alias-label-secondary);
}
.dots-interrupted-tail {
  text-decoration: line-through;
  color: var(--dsw-alias-label-tertiary);
  opacity: 0.78;
}
.dots-deep-pill {
  align-self: center;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent);
}
.dots-call-text-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 65%, transparent);
}
.dots-call-dock {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 10px 12px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dots-surface-layer);
}
.dots-call-popover {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: calc(100% + 8px);
  top: auto;
  width: auto;
  max-height: min(360px, calc(100vh - 140px), 56dvh);
  overflow-y: auto;
  z-index: 1235;
}
@container dots-call-drawer (max-width: 360px) {
  .dots-call-head { padding: 8px 10px; }
  .dots-call-dock { padding: 8px 10px; gap: 4px; }
  .dots-dock-btn { padding: 0 7px; min-width: 32px; height: 32px; font-size: 11px; }
}
.dots-dock-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 36px;
  min-width: 36px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dots-dock-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dots-dock-btn.is-active {
  border-color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.dots-dock-btn.is-hangup {
  background: var(--dsw-alias-state-error-primary);
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-on-color, var(--dsw-alias-bg-base));
}
.dots-engine-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.dots-engine-opt:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dots-engine-opt.is-selected {
  border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 10%, transparent);
}

.dots-voice-choice { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dots-voice-choice:empty { display: none; }
.dots-voice-row { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
.dots-voice-row .dots-field { flex: 1 1 120px; }
.dots-voice-row .dots-select { min-width: 0; text-overflow: ellipsis; }
.dots-voice-sample { display: flex; gap: 10px; align-items: center; min-width: 0; }
.dots-voice-sample > span { min-width: 0; overflow-wrap: anywhere; }
.dots-voice-sample b { font-size: 13px; font-weight: 550; }
.dots-voice-sample .dots-hint { display: block; margin: 0; }
.dots-voice-sample .dots-voice-pick { margin-left: auto; flex: none; }
.dots-voice-sample .dots-voice-limit, .dots-voice-chosen {
  margin-inline-start: auto; max-width: 46%; text-align: end; line-height: 1.35;
}
.dots-voice-chosen { flex: none; font-size: 11.5px; color: var(--dots-accent-text); }
.dots-voice-choice .dots-example-play { min-height: 32px; border-radius: 8px; white-space: nowrap; color: var(--dots-accent-text); }
.dots-voice-choice .dots-example-play[aria-pressed=true] { background: var(--dots-accent); color: white; }
.dots-voice-sample .dots-example-play { width: 32px; flex: 0 0 32px; padding: 0; border-radius: 50%; }
.dots-voice-examples .dots-details-body { gap: 12px; }
@media (pointer: coarse) {
  .dots-voice-choice .dots-example-play { min-height: 40px; }
  .dots-voice-sample .dots-example-play { min-width: 40px; }
}

/* Settings & Toast */
.dots-settings {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 760px;
}
.dots-settings-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dots-toast-wrap {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  bottom: 20px;
  z-index: 1250;
  pointer-events: none;
}
.dots-toast {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 8px 12px;
  border-radius: var(--dsw-radius-md, 11px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(14px));
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.08));
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
}
.dots-toast.is-error { border-color: var(--dsw-alias-state-error-primary); }
.dots-toast.is-success { border-color: var(--dsw-alias-state-success-primary); }
.dots-empty {
  padding: 22px 14px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

/* =========================================================================
   Dots Studio v2 — Laconic Chat Canvas + Resizable Native Right Panel
   100% DSH --dsw-* design tokens, zero hardcoded hex colors
   ========================================================================= */

.dots-studio-v2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
}
.dots-studio-v2.has-rpanel {
  grid-template-columns: minmax(0, 1fr) min(var(--dots-rpanel-w, 336px), 45%);
}
.dots-mascot-svg {
  display: block;
  flex-shrink: 0;
  user-select: none;
}

/* Bare icon-only controls (no heavy bordered button chrome) */
.dots-bare-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dots-bare-icon:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
}
.dots-bare-icon.is-active {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
}
.dots-bare-icon.is-call-icon:hover:not(:disabled) {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
}
.dots-bare-icon.is-warn {
  color: var(--dsw-alias-state-warn-primary);
}
.dots-bare-icon:disabled {
  opacity: 0.45;
  cursor: default;
}

/* Chat Canvas Layout */
.dots-chat-canvas {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--dots-surface);
}
.dots-chat-topbar {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 10px;
  height: 52px;
  min-height: 52px;
  padding-top: 0;
  padding-bottom: 0;
  padding-inline-end: 16px;
  padding-inline-start: max(16px, var(--dsh-frame-leading-clearance, 16px));
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dots-surface);
  flex-shrink: 0;
}
.dots-chat-topbar-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.dots-model-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  max-width: 210px;
  padding: 0 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.dots-model-chip:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l2);
}
.dots-model-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dots-chat-topbar-left .dots-popover {
  left: 0;
  right: auto;
}
.dots-chat-topbar-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
}

/* Center Clickable Mascot + Bot Name Pill */
.dots-center-identity {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px 4px 5px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dots-center-identity:hover,
.dots-center-identity.is-open {
  background: var(--dsw-alias-bg-layer-1);
  border-color: var(--dsw-alias-border-l1);
}
.dots-center-identity-name {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

/* Let the route label yield space to the identity and the call controls. */
.dots-chat-topbar-left > .dots-popover-anchor { min-width: 0; }
.dots-chat-topbar-left .dots-model-chip { max-width: min(210px, 100%); }
.dots-center-identity { min-width: 0; }
.dots-center-identity-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 24vw;
}
@media (max-width: 600px) {
  .dots-chat-topbar {
    grid-template-columns: minmax(0, 1fr) minmax(0, auto) auto;
    gap: 4px;
    padding-inline-end: 6px;
    padding-inline-start: max(6px, var(--dsh-frame-leading-clearance, 6px));
  }
  .dots-chat-topbar-left .dots-hint { display: none; }
  .dots-chat-topbar-right { gap: 0; }
  .dots-center-identity { padding-inline: 3px; gap: 3px; }
  .dots-center-identity-name { max-width: 18vw; }
  .dots-chat-topbar-left .dots-model-chip { padding-inline: 5px; }
}

.dots-today-link {
  display: inline-flex; gap: 6px; align-items: center; flex: none; min-height: 30px;
  padding: 4px 8px; border: 0; border-radius: 9px; color: var(--dsw-alias-label-secondary);
  background: transparent; cursor: pointer; font: inherit; font-size: 12px; font-weight: 550;
}
.dots-today-link:hover { color: var(--dots-accent-text); background: var(--dsw-alias-interactive-bg-hover); }
.dots-today-link:focus-visible { outline: 2px solid var(--dots-accent); outline-offset: 1px; }
.dots-call-summary-wrap { display: flex; flex-direction: column; min-width: 0; gap: 6px; max-width: min(96%, 460px); }
.dots-msg-wrap:has(.dots-surface-card) { width: min(100%, 560px); }
.dots-msg-wrap:has(.dots-surface-card) .dots-msg-bubble { flex: 1 1 auto; }
@container dots-main (max-width: 670px) {
  .dots-today-link { padding-inline: 5px; }
  .dots-today-link span { display: none; }
}
@container dots-main (max-width: 430px) {
  .dots-msg-wrap:has(.dots-surface-card) { flex-direction: column; align-items: stretch; gap: 1px; }
  .dots-msg-wrap:has(.dots-surface-card) .dots-msg-actions { align-self: flex-end; }
  .dots-chat-topbar .dots-center-identity-name { max-width: 16cqw; }
}

/* More Dropdown Menu */
.dots-menu-pop {
  right: 0;
  width: min(220px, calc(100vw - 90px));
  max-height: min(440px, 67vh);
  overscroll-behavior: contain;
  padding: 6px;
  gap: 2px;
}
.dots-menu-pop > * { flex-shrink: 0; }
.dots-menu-item:focus-visible, .dots-card-example:focus-visible, .dots-profile-pill:focus-visible {
  outline: 2px solid var(--dots-accent);
  outline-offset: -2px;
}
.dots-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  border-radius: var(--dsw-radius-sm, 7px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.dots-menu-item:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
}
.dots-menu-item.is-danger {
  color: var(--dsw-alias-state-error-primary);
}
.dots-menu-sep {
  height: 1px;
  margin: 4px 2px;
  background: var(--dsw-alias-border-l1);
}

/* Chronological Chat Stream */
.dots-chat-stream {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 20px 24px;
}
.dots-chat-column {
  max-width: 760px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 100%;
}
.dots-chat-hero-empty {
  margin: auto;
  padding: 40px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.dots-chat-hero-name {
  font-size: 19px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--dsw-alias-label-primary);
}
.dots-day-divider {
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 10px 0 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.dots-msg-row {
  display: flex;
  width: 100%;
}
.dots-msg-row.is-left {
  justify-content: flex-start;
}
.dots-msg-row.is-right {
  justify-content: flex-end;
}
.dots-msg-bubble {
  max-width: min(680px, 90%);
  padding: 11px 15px;
  border-radius: 16px;
  font-size: var(--dots-font-size);
  line-height: 1.55;
  display: flex;
  flex-direction: column;
  gap: 6px;
  word-break: break-word;
}
.dots-msg-bubble.is-ack {
  max-width: min(500px, 84%);
  padding: 9px 13px;
  background: color-mix(in srgb, var(--dots-bubble-bot) 80%, transparent);
}
.dots-msg-bubble.is-bot {
  background: var(--dots-bubble-bot);
  border: 1px solid var(--dsw-alias-border-l1);
  border-bottom-left-radius: 5px;
  color: var(--dsw-alias-label-primary);
}
.dots-msg-bubble.is-user {
  background: var(--dots-bubble-user);
  border: 1px solid var(--dots-bubble-user-border);
  border-bottom-right-radius: 5px;
  color: var(--dsw-alias-label-primary);
}
.dots-msg-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
}
.dots-msg-route {
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
  opacity: 0.85;
}

/* Inline Call Ended Summary Card (Codex Akira style in native DSH tokens) */
.dots-call-summary-card {
  max-width: min(380px, 82%);
  text-align: left;
  padding: 12px 14px;
  border-radius: 15px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  display: flex;
  flex-direction: column;
  gap: 6px;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.dots-call-summary-card:hover {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 48%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, var(--dsw-alias-bg-layer-1));
}
.dots-call-summary-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
}
.dots-call-summary-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dots-call-summary-body {
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary);
}

/* Dot / Telegram Animated Typing Indicator Bubble */
.dots-typing-bubble {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 10px 14px;
  border-radius: 16px;
  border-bottom-left-radius: 5px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dots-typing-dots {
  display: inline-flex;
  align-items: center;
  gap: 3.5px;
  height: 12px;
}
.dots-typing-dots i {
  display: block;
  width: 5.5px;
  height: 5.5px;
  border-radius: 50%;
  background: var(--dsw-alias-label-secondary);
  animation: dots-typing-bounce 1.2s ease-in-out infinite;
}
.dots-typing-dots i:nth-child(2) { animation-delay: 0.16s; }
.dots-typing-dots i:nth-child(3) { animation-delay: 0.32s; }
.dots-typing-label {
  color: var(--dsw-alias-label-secondary);
}
.dots-typing-meta {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}

/* Native DSH-Style Bottom Pill Composer */
.dots-composer-dock {
  flex-shrink: 0;
  padding: 10px 20px 16px;
  background: var(--dots-surface);
}
.dots-composer-inner {
  max-width: 760px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dots-starters-pop {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px 2px;
}
.dots-card-example code { color: var(--dots-accent-text); margin-right: 5px; }
.dots-composer-pill {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  padding: 7px 8px 7px 10px;
  border-radius: var(--dsw-radius-panel, 22px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1));
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
.dots-composer-pill:focus-within {
  border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill)) 15%, transparent);
}
.dots-composer-pill.is-recording {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l2));
}
.dots-composer-input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 26px;
  max-height: 140px;
  padding: 4px 2px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  caret-color: var(--dots-accent);
  font-size: var(--dots-font-size);
  line-height: 1.5;
  resize: none;
  outline: none;
  overflow-y: auto;
}
.dots-composer-input::placeholder {
  color: var(--dsw-alias-label-tertiary);
}
.dots-dictation-live {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding-left: 4px;
  flex-shrink: 0;
}
.dots-rec-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dsw-alias-state-error-primary);
  animation: dots-pulse 1.2s ease-in-out infinite;
}
.dots-dictation-clock {
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-state-error-primary);
}
.dots-bare-icon.is-rec-active {
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent);
}
.dots-mini-spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  border: 1.8px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: dots-spin 0.8s linear infinite;
}
/* Native DSH Default Chat Send Button (InputBar.module.css .primary) */
.dots-send-dsh {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-button-info-fill, var(--dots-accent));
  color: var(--dsw-alias-label-on-color, rgb(255, 255, 255));
  cursor: pointer;
  transition: background-color 100ms ease, opacity 100ms ease;
}
.dots-send-dsh:hover:not(:disabled) {
  background: var(--dsw-alias-button-info-hover, var(--dsw-alias-state-business-primary));
}
.dots-send-dsh:disabled {
  opacity: 0.4;
  cursor: default;
}
.dots-send-dsh.is-stop {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary));
  color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base));
}
.dots-details {
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  padding: 9px 11px;
}
.dots-details > summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  user-select: none;
}
.dots-details > summary:hover {
  color: var(--dsw-alias-label-primary);
}
.dots-details-body {
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* =========================================================================
   Resizable, Collapsible Right Panel (DSH Start Panel + Telegram Chats + Profile)
   ========================================================================= */

.dots-rpanel {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-left: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.dots-rpanel-resizer {
  position: absolute;
  top: 0;
  left: -3px;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  z-index: 15;
  transition: background-color 120ms ease;
}
.dots-rpanel-resizer:hover {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent);
}
.dots-rpanel-inner {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
.dots-rpanel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 52px;
  min-height: 52px;
  padding: 0 12px 0 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  flex-shrink: 0;
}
.dots-rpanel-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dots-rpanel-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px 4px 4px;
  border: none;
  border-radius: var(--dsw-radius-sm, 7px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.dots-rpanel-back:hover {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}

/* Folder Tabs & Search (crisp contrast in Light & Dark mode) */
.dots-folder-bar {
  display: flex;
  align-items: center;
  gap: 3px;
  margin: 10px 12px 6px;
  padding: 3px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, var(--dsw-alias-bg-base));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
  flex-shrink: 0;
}
.dots-folder-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  flex: 1 1 0;
  padding: 5px 10px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease, border-color 120ms ease;
}
.dots-folder-pill:hover {
  color: var(--dsw-alias-label-primary);
}
.dots-folder-pill.is-active {
  background: var(--dsw-alias-bg-base);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dots-folder-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--dsw-alias-state-warn-primary);
  color: var(--dsw-alias-label-on-color, var(--dsw-alias-bg-base));
  font-size: 10px;
  font-weight: 600;
}
.dots-rpanel-search {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 4px 12px 8px;
  padding: 0 10px;
  height: 32px;
  border-radius: var(--dsw-radius-md, 10px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-tertiary);
  flex-shrink: 0;
}
.dots-rpanel-search-input {
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  outline: none;
}

.dots-rpanel-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 10px 18px;
}

/* Chats List Items */
.dots-chat-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dots-chat-row-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid transparent;
  cursor: pointer;
  transition: background-color 110ms ease, border-color 110ms ease;
}
.dots-chat-row-item:hover {
  background: var(--dsw-alias-bg-layer-1);
}
.dots-chat-row-item.is-selected {
  background: var(--dsw-alias-bg-layer-1);
  border-color: var(--dsw-alias-border-l1);
}
.dots-chat-row-avatar-wrap {
  position: relative;
  flex-shrink: 0;
}
.dots-avatar-presence {
  position: absolute;
  right: 0;
  bottom: 1px;
  width: 9px;
  height: 9px;
  border-radius: 999px;
  border: 2px solid var(--dsw-alias-bg-base);
}
.dots-avatar-presence.is-live {
  background: var(--dsw-alias-state-success-primary);
}
.dots-avatar-presence.is-paused {
  background: var(--dsw-alias-label-tertiary);
}
.dots-chat-row-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dots-chat-row-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
}
.dots-chat-row-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-chat-row-time {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  flex-shrink: 0;
}
.dots-chat-row-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dots-chat-row-preview {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-unread-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-on-color, var(--dsw-alias-bg-base));
  font-size: 10.5px;
  font-weight: 600;
  flex-shrink: 0;
}
.dots-row-call-hover {
  opacity: 0;
  flex-shrink: 0;
}
.dots-chat-row-item:hover .dots-row-call-hover,
.dots-chat-row-item.is-selected .dots-row-call-hover {
  opacity: 1;
}

/* Native DSH Start-Panel Capsules for Fleet Views */
.dots-fleet-capsules {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 8px 4px;
}
.dots-start-capsule {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 48px;
  padding: 10px 14px;
  border-radius: var(--dsw-radius-xl, 14px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dots-start-capsule:hover,
.dots-start-capsule.is-active {
  background: var(--dsw-alias-bg-layer-1);
  border-color: var(--dsw-alias-border-l2);
}
.dots-start-capsule-left {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

/* Bot Profile View inside Right Panel (Codex Screenshot 5 style) */
.dots-profile-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 16px 14px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  flex-shrink: 0;
}
.dots-profile-name {
  margin: 2px 0 0;
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--dsw-alias-label-primary);
}
.dots-profile-pills {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-top: 6px;
  padding: 3px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, var(--dsw-alias-bg-base));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
}
.dots-profile-pill {
  padding: 5px 12px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease, border-color 120ms ease;
}
.dots-profile-pill:hover {
  color: var(--dsw-alias-label-primary);
}
.dots-profile-pill.is-active {
  background: var(--dsw-alias-bg-base);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dots-profile-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 6px 4px;
}
.dots-profile-block {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 11px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.dots-runtime-kv {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  padding-top: 2px;
}

/* Activity Feed (Grouped by Day, Screenshot 5 style) */
.dots-activity-groups {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 6px 4px;
}
.dots-activity-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dots-activity-day {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-tertiary);
  padding: 2px 6px 4px;
}
.dots-activity-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 8px;
  border-radius: var(--dsw-radius-md, 11px);
  transition: background-color 110ms ease;
}
.dots-activity-row.is-clickable {
  cursor: pointer;
}
.dots-activity-row.is-clickable:hover {
  background: var(--dsw-alias-bg-layer-1);
}
.dots-activity-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  flex-shrink: 0;
}
.dots-activity-icon.is-accent {
  color: var(--dsw-alias-state-business-primary);
}
.dots-activity-icon.is-warn {
  color: var(--dsw-alias-state-warn-primary);
}
.dots-activity-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dots-activity-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-activity-sub {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.dots-activity-status {
  font-weight: 600;
}
.dots-activity-status.is-accent {
  color: var(--dsw-alias-state-business-primary);
}
.dots-activity-status.is-warn {
  color: var(--dsw-alias-state-warn-primary);
}

/* Voice Call Stack Pill & Info Popover */
.dots-stack-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.dots-stack-pill:hover {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
}
.dots-stack-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-warn-primary);
}
.dots-stack-pop {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: min(300px, calc(100vw - 48px));
  z-index: 1240;
}
.dots-stack-kv {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 5px 10px;
  font-size: 11.5px;
  align-items: baseline;
}

/* Global View Unified Header & Filter Toolbar */
.dots-gview-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 20px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dots-surface-layer);
  flex-shrink: 0;
}
.dots-gview-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}

/* First-Meet Onboarding Canvas */
.dots-onboard {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 20px 24px 36px;
  background:
    radial-gradient(ellipse at 18% 0%, color-mix(in srgb, var(--dots-accent) 14%, transparent), transparent 52%),
    radial-gradient(ellipse at 85% 95%, color-mix(in srgb, rgb(6, 182, 212) 10%, transparent), transparent 50%),
    var(--dots-surface);
}
.dots-onboard-inner {
  max-width: 620px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.dots-onboard-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
  padding-bottom: 4px;
}
.dots-onboard-title {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.025em;
  color: var(--dsw-alias-label-primary);
}
.dots-onboard-sub {
  margin: 0;
  max-width: 540px;
  font-size: 14px;
  color: var(--dsw-alias-label-secondary);
  line-height: 1.5;
}
.dots-onboard-card {
  min-width: 0;
  margin: 0;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 90%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 16px;
  padding: 18px 20px 5px;
  display: flex;
  flex-direction: column;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.04);
}
.dots-onboard-card .dots-field, .dots-onboard-card details > div { margin-block-end: 14px; }
.dots-onboard-card details { border-top: 1px solid var(--dsw-alias-border-l1); overflow-wrap: anywhere; }
.dots-onboard-card summary {
  cursor: pointer; display: flex; align-items: center; gap: 8px; min-height: 44px;
  padding: 8px 0; list-style: none; font-size: 13px; font-weight: 550;
  color: var(--dsw-alias-label-primary);
}
.dots-onboard-card summary::-webkit-details-marker { display: none; }
.dots-onboard-card summary > svg { flex: none; color: var(--dsw-alias-label-secondary); }
.dots-onboard-card details[open] > summary > svg { transform: rotate(90deg); }
.dots-onboard-card summary .dots-hint { margin-left: auto; max-width: 49%; text-align: end; font-weight: 400; }
.dots-onboard-card summary:hover { color: var(--dots-accent-text); }
.dots-onboard .dots-language { justify-content: center; }
.dots-onboard .dots-rhythm-chip { white-space: normal; }
.dots-first-zone {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  font-size: 13px;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dots-first-zone input { flex: none; margin: 0; width: 16px; height: 16px; accent-color: var(--dots-accent); }
.dots-onboard .dots-suggestion-chip[aria-pressed=true] {
  color: var(--dsw-alias-label-primary); border-color: var(--dots-accent);
  box-shadow: inset 0 0 0 1px var(--dots-accent);
}
@container dots-main (max-width: 560px) {
  .dots-onboard { padding: 12px 12px 24px; }
  .dots-onboard-inner { gap: 12px; }
  .dots-onboard-hero { gap: 6px; }
  .dots-onboard-sub { font-size: 13px; line-height: 1.4; }
  .dots-onboard-card { padding: 14px 12px 3px; }
  .dots-onboard-card .dots-species-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dots-onboard-card .dots-choice-grid { grid-template-columns: minmax(0, 1fr); }
  .dots-onboard-card .dots-seg-btn { padding-inline: 8px; }
  .dots-onboard-card summary { flex-wrap: wrap; gap: 3px 6px; }
  .dots-onboard-card summary .dots-hint { max-width: 100%; }
}
.dots-species-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 640px) {
  .dots-species-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.dots-species-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  padding: 10px 6px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease, transform 120ms ease;
}
.dots-species-card:hover {
  border-color: color-mix(in srgb, var(--dots-accent) 45%, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-label-primary);
  transform: translateY(-1px);
}
.dots-species-card.is-selected {
  border-color: var(--dots-accent);
  background: color-mix(in srgb, var(--dots-accent) 10%, var(--dsw-alias-bg-base));
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--dots-accent) 30%, transparent);
}
.dots-palette-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dots-swatch {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  border: 2px solid transparent;
  padding: 0;
  cursor: pointer;
  transition: transform 120ms ease, box-shadow 120ms ease;
}
.dots-swatch:hover {
  transform: scale(1.1);
}
.dots-swatch.is-selected {
  border-color: var(--dsw-alias-label-primary);
  box-shadow: 0 0 0 2px var(--dsw-alias-bg-base) inset;
}
.dots-choice-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 640px) {
  .dots-choice-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.dots-choice-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 11px 12px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  text-align: left;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.dots-choice-card:hover {
  border-color: var(--dsw-alias-border-l2);
}
.dots-choice-card.is-selected {
  border-color: var(--dots-accent);
  background: color-mix(in srgb, var(--dots-accent) 10%, var(--dsw-alias-bg-base));
}
.dots-theme-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.dots-theme-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 11px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.dots-theme-pill.is-selected {
  border-color: var(--dots-accent);
  background: color-mix(in srgb, var(--dots-accent) 12%, var(--dsw-alias-bg-base));
  font-weight: 600;
}
.dots-theme-dot {
  width: 11px;
  height: 11px;
  border-radius: 999px;
  flex: none;
}
.dots-rhythm-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 12px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  cursor: pointer;
}
.dots-rhythm-chip.is-selected {
  border-color: var(--dots-accent);
  background: color-mix(in srgb, var(--dots-accent) 12%, var(--dsw-alias-bg-base));
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dots-onboard-cta {
  max-width: 100%;
  height: 44px;
  padding: 0 28px;
  font-size: 14.5px;
  border-radius: 999px;
}
.dots-onboard-cta > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.dots-onboard-cta > svg { flex: none; }
/* The palest avatar themes need a darker fill behind the white label. */
.dots-onboard-cta, .dots-start-retry {
  background: color-mix(in srgb, var(--dots-accent) 70%, rgb(0, 0, 0));
}
.dots-onboard-cta:hover:not(:disabled), .dots-start-retry:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dots-accent) 65%, rgb(0, 0, 0));
}

/* Visual Rhythm Builder */
.dots-rhythm-builder {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 11px 12px;
  border-radius: 11px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 2.5%, var(--dsw-alias-bg-base));
}
.dots-day-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.dots-day-pill {
  min-width: 34px;
  height: 28px;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}
.dots-day-pill.is-active {
  background: var(--dots-accent);
  border-color: var(--dots-accent);
  color: rgb(255, 255, 255);
  font-weight: 600;
}

/* Auth Prompt Visual Card & Encrypted Vault Panel */
.dots-auth-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 13px 14px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--dots-accent) 36%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dots-accent) 5%, var(--dsw-alias-bg-base));
}
.dots-vault-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
  color: var(--dsw-alias-state-success-primary);
  font-size: 11.5px;
  font-weight: 500;
}
.dots-vault-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  flex-wrap: wrap;
}

/* Multimodal Composer Attachments, Plus Menu, Drop Zone & Active Lanes */
.dots-plus-menu {
  left: 0;
  right: auto;
  top: auto;
  bottom: calc(100% + 10px);
  width: 248px;
  padding: 6px;
  gap: 2px;
}
.dots-attach-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  padding: 2px 2px 4px;
}
.dots-attach-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 220px;
  padding: 5px 8px 5px 6px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 11.5px;
}
.dots-attach-thumb {
  width: 34px;
  height: 34px;
  object-fit: cover;
  border-radius: 6px;
  flex: none;
}
.dots-attach-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.dots-attach-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dots-bubble-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dots-bubble-img {
  max-width: 220px;
  max-height: 180px;
  object-fit: cover;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1);
}
.dots-drop-overlay {
  position: absolute;
  inset: 8px;
  z-index: 60;
  border-radius: 14px;
  border: 2px dashed var(--dots-accent);
  background: color-mix(in srgb, var(--dots-accent) 12%, var(--dots-surface));
  backdrop-filter: blur(4px);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--dots-accent);
  pointer-events: none;
}
.dots-lanes-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, var(--dsw-alias-bg-base));
}
.dots-lanes-summary {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  align-items: center;
  text-align: left;
  min-height: 28px;
  gap: 7px;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
}
.dots-lanes-summary [role=timer], .dots-lane-body { font-variant-numeric: tabular-nums; }
.dots-lanes-list {
  max-height: min(240px, 26vh);
  display: grid;
  gap: 5px;
  overflow: auto;
  overscroll-behavior: contain;
}
.dots-lanes-bar button:focus-visible { outline: 2px solid var(--dots-accent); outline-offset: 1px; }
.dots-lane-body {
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
}
.dots-lane-name {
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.dots-lane-delay { font-size: 11.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dots-lane-row {
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 75%, transparent);
  font-size: 12px;
}
.dots-lane-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.dots-lane-actions .dots-btn { height: 30px; padding: 0 7px; font-size: 12px; }
.dots-lane-actions .dots-icon-btn { height: 30px; width: 30px; }
@container dots-main (max-width: 410px) {
  .dots-lane-row { flex-wrap: wrap; gap: 4px; }
  .dots-lane-actions { margin-left: auto; }
}
.dots-graph-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--dots-accent) 38%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dots-accent) 9%, var(--dsw-alias-bg-base));
  color: var(--dots-accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.dots-graph-pill-btn:hover {
  background: color-mix(in srgb, var(--dots-accent) 16%, var(--dsw-alias-bg-base));
}
.dots-composer-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
}

/* --- Telegram-Inspired Reply UX (Quotes, Jump Highlight, Preview & Selection Pop) --- */
.dots-msg-wrap {
  display: inline-flex;
  align-items: flex-end;
  gap: 6px;
  max-width: min(744px, 94%);
  min-width: 0;
}
.dots-msg-wrap .dots-msg-bubble {
  max-width: min(680px, 100%);
  min-width: 0;
}
.dots-msg-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  padding-bottom: 4px;
}
.dots-msg-reply-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  opacity: 0;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease;
}
.dots-msg-row:hover .dots-msg-reply-btn,
.dots-msg-row:focus-within .dots-msg-reply-btn,
.dots-msg-reply-btn:focus-visible {
  opacity: 1;
}
@media (hover: none) {
  .dots-msg-reply-btn {
    opacity: 0.72;
  }
}
.dots-msg-reply-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-msg-reply-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dots-accent));
  outline-offset: 2px;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-msg-content {
  min-width: 0;
  user-select: text;
}
.dots-msg-reply-quote {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  max-width: 100%;
  margin: 0 0 2px;
  padding: 5px 9px 5px 10px;
  border: none;
  border-left: 2.5px solid var(--dots-accent);
  border-radius: 6px 8px 8px 6px;
  background: color-mix(in srgb, var(--dots-accent) 9%, var(--dsw-alias-bg-base));
  color: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 120ms ease;
}
.dots-msg-bubble.is-user .dots-msg-reply-quote {
  background: color-mix(in srgb, var(--dots-accent) 14%, var(--dsw-alias-bg-base));
}
.dots-msg-reply-quote:hover {
  background: color-mix(in srgb, var(--dots-accent) 16%, var(--dsw-alias-bg-base));
}
.dots-msg-reply-quote:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dots-accent));
  outline-offset: 2px;
}
.dots-msg-reply-quote-author {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dots-accent-text);
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-msg-reply-quote-text {
  font-size: 12px;
  line-height: 1.38;
  color: var(--dsw-alias-label-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
@keyframes dots-jump-flash {
  0% { background: color-mix(in srgb, var(--dots-accent) 22%, transparent); }
  70% { background: color-mix(in srgb, var(--dots-accent) 12%, transparent); }
  100% { background: transparent; }
}
.dots-msg-row.is-jump-highlight {
  border-radius: 16px;
  animation: dots-jump-flash 1.6s ease-out;
}
.dots-msg-row.is-jump-highlight .dots-msg-bubble {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dots-accent) 48%, transparent);
}
.dots-reply-preview {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 10px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--dots-accent) 24%, var(--dsw-alias-border-l1));
  border-left: 3px solid var(--dots-accent);
  background: color-mix(in srgb, var(--dots-accent) 7%, var(--dsw-alias-bg-layer-1));
  min-width: 0;
}
.dots-reply-preview > svg {
  color: var(--dots-accent-text);
  flex: none;
}
.dots-reply-preview-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dots-reply-preview-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dots-reply-preview-author {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dots-accent-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-reply-preview-tag {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dots-accent) 14%, transparent);
  color: var(--dots-accent-text);
  flex: none;
}
.dots-reply-preview-text {
  font-size: 12px;
  line-height: 1.35;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-reply-preview-close {
  flex: none;
}
.dots-reply-preview-close:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dots-accent));
  outline-offset: 2px;
}
@keyframes dots-reply-pop-in {
  from { opacity: 0; transform: translate(-50%, 4px) scale(0.985); }
  to { opacity: 1; transform: translate(-50%, 0) scale(1); }
}
.dots-selection-reply-pop {
  position: absolute;
  z-index: 80;
  transform: translate(-50%, 0);
  display: inline-flex;
  align-items: center;
  padding: 3px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(14px));
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.08));
  animation: dots-reply-pop-in 110ms ease-out;
}
.dots-selection-reply-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 110ms ease, color 110ms ease;
}
.dots-selection-reply-btn:hover {
  background: color-mix(in srgb, var(--dots-accent) 14%, transparent);
  color: var(--dots-accent-text);
}
.dots-selection-reply-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dots-accent));
  outline-offset: 2px;
  background: color-mix(in srgb, var(--dots-accent) 14%, transparent);
  color: var(--dots-accent-text);
}

/* --- Telegram-Inspired Pinned Message Strip & Pin Action --- */
.dots-pinned-strip {
  flex-shrink: 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dots-accent) 5%, var(--dots-surface));
  padding: 5px 16px;
  min-width: 0;
}
.dots-pinned-strip.is-stale {
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 88%, var(--dots-surface));
}
.dots-pinned-strip-inner {
  max-width: 760px;
  margin: 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dots-pinned-jump,
.dots-pinned-status {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 6px 3px 2px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  text-align: left;
}
.dots-pinned-jump {
  cursor: pointer;
  transition: background-color 120ms ease;
}
.dots-pinned-jump:hover {
  background: color-mix(in srgb, var(--dots-accent) 10%, transparent);
}
.dots-pinned-jump:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dots-accent));
  outline-offset: 2px;
  background: color-mix(in srgb, var(--dots-accent) 10%, transparent);
}
.dots-pinned-bar {
  width: 2.5px;
  height: 26px;
  border-radius: 999px;
  background: var(--dots-accent);
  flex: none;
}
.dots-pinned-strip.is-stale .dots-pinned-bar {
  background: var(--dsw-alias-border-l2, var(--dsw-alias-label-tertiary));
}
.dots-pinned-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dots-accent-text);
  flex: none;
}
.dots-pinned-strip.is-stale .dots-pinned-icon {
  color: var(--dsw-alias-label-tertiary);
}
.dots-pinned-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dots-pinned-head {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  line-height: 1.25;
}
.dots-pinned-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dots-accent-text);
  white-space: nowrap;
  flex: none;
}
.dots-pinned-strip.is-stale .dots-pinned-label {
  color: var(--dsw-alias-label-secondary);
}
.dots-pinned-author {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.dots-pinned-preview {
  font-size: 12px;
  line-height: 1.3;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-pinned-strip.is-stale .dots-pinned-preview,
.dots-pinned-strip.is-loading .dots-pinned-preview {
  color: var(--dsw-alias-label-tertiary);
}
.dots-pinned-clear,
.dots-pinned-clear-btn {
  flex: none;
}
.dots-pinned-clear:focus-visible,
.dots-pinned-clear-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dots-accent));
  outline-offset: 2px;
}
.dots-msg-pin-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  opacity: 0;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease;
}
.dots-msg-row:hover .dots-msg-pin-btn,
.dots-msg-row:focus-within .dots-msg-pin-btn,
.dots-msg-pin-btn:focus-visible {
  opacity: 1;
}
.dots-msg-pin-btn.is-pinned {
  opacity: 0.9;
  color: var(--dots-accent-text);
  background: color-mix(in srgb, var(--dots-accent) 12%, transparent);
}
@media (hover: none) {
  .dots-msg-pin-btn {
    opacity: 0.72;
  }
  .dots-msg-pin-btn.is-pinned {
    opacity: 1;
  }
}
.dots-msg-pin-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-msg-pin-btn.is-pinned:hover {
  background: color-mix(in srgb, var(--dots-accent) 18%, transparent);
  color: var(--dots-accent-text);
}
.dots-msg-pin-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dots-accent));
  outline-offset: 2px;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dots-msg-pinned-mark {
  display: inline-flex;
  align-items: center;
  color: var(--dots-accent-text);
  opacity: 0.85;
}
@media (max-width: 600px) {
  .dots-pinned-strip {
    padding: 5px 10px;
  }
}
/* Photos are rendered from owner-scoped object URLs. Reserve space while a
   thumbnail loads and use a native modal for Escape, focus and backdrop. */
.dots-photo-open, .dots-photo-zoom {
  display: grid;
  place-items: center;
  max-width: 100%;
  border: none;
  padding: 0;
  color: var(--dsw-alias-label-secondary);
  background: transparent;
  cursor: zoom-in;
}
.dots-photo-open {
  min-width: min(168px, 100%);
  min-height: 100px;
  overflow: hidden;
  border-radius: 12px;
  background: color-mix(in srgb, var(--dots-accent) 6%, transparent);
}
.dots-photo-open:disabled { cursor: progress; }
.dots-photo-open.is-thumb { min-width: 40px; min-height: 40px; border-radius: 7px; }
.dots-photo-open .dots-attach-thumb { width: 40px; height: 40px; }
.dots-photo-open .dots-bubble-img {
  max-width: min(310px, 100%); max-height: 250px;
  display: block; object-fit: contain; border: 0;
}
.dots-photo-missing {
  display: inline-flex; align-items: center; gap: 5px;
  font-size: 12px; color: var(--dsw-alias-label-secondary);
}
.dots-photo-dialog {
  max-width: 96vw; max-height: 94vh; padding: 0; border: 0;
  border-radius: 14px; background: var(--dsw-alias-bg-base);
  overscroll-behavior: contain;
}
.dots-photo-dialog::backdrop { background: rgb(0 0 0 / 72%); }
.dots-photo-dialog > .dots-bare-icon {
  position: fixed; top: 16px; right: 16px;
  z-index: 1; background: var(--dsw-alias-bg-base); border-radius: 50%;
  color: var(--dsw-alias-label-primary); width: 36px; height: 36px;
}
.dots-photo-zoom img { display: block; max-width: 96vw; max-height: 94vh; }
.dots-photo-zoom[aria-pressed='true'] { cursor: zoom-out; max-width: none; }
.dots-photo-zoom[aria-pressed='true'] img { max-width: none; max-height: none; }
.dots-attach-strip { flex-wrap: nowrap; overflow-x: auto; }
.dots-attach-chip { flex: 0 0 auto; }

/* Use the actual pane width, since DSH has its own resizable sidebars. */
.dots-studio-v2 { position: relative; }
.dots-studio-v2.is-compact.has-rpanel { grid-template-columns: minmax(0, 1fr); }
.dots-panel-scrim {
  position: absolute; inset: 0; z-index: 39; border: 0;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent);
}
.dots-studio-v2.is-compact .dots-rpanel {
  position: absolute; inset: 0 0 0 auto; z-index: 40; width: min(360px, 95%);
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgb(0 0 0 / 16%));
}
.dots-studio-v2.is-compact .dots-rpanel-resizer { display: none; }
.dots-studio-v2.is-compact .dots-rpanel:has(.is-selection-return) { width: min(440px, 100%); }
.dots-rpanel-inner.is-selection-return .dots-profile-hero {
  display: grid; grid-template-columns: 34px minmax(0, 1fr); align-items: center;
  padding: 8px 12px; gap: 7px 10px;
}
.is-selection-return .dots-profile-name { font-size: 15px; margin: 0; }
.is-selection-return .dots-profile-pills { grid-column: 1 / -1; justify-self: center; margin-top: 0; }
.dots-rpanel [data-dots-memory-access] .dots-btn { min-height: 34px; }
@media (pointer: coarse) {
  .dots-rpanel [data-dots-memory-access] .dots-btn { min-height: 42px; }
}
.dots-main { container: dots-main / inline-size; }
.dots-rpanel { container: dots-panel / inline-size; }
.dots-root .dots-chat-row-item {
  text-align: left; width: 100%; background: transparent;
  border-radius: 12px; border: none; padding: 11px 10px;
}
.dots-root .dots-chat-row-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dots-root .dots-chat-row-item.is-selected {
  background: color-mix(in srgb, var(--dots-accent) 9%, var(--dsw-alias-bg-base));
}
.dots-chat-row-preview.is-working { color: var(--dots-accent-text); }
.dots-chat-topbar {
  grid-template-columns: minmax(0, 1fr) minmax(0, auto) minmax(105px, 1fr);
  border-bottom-color: color-mix(in srgb, var(--dsw-alias-border-l1) 60%, transparent);
}
.dots-chat-topbar-left .dots-popover { width: min(360px, calc(100cqw - 38px)); max-height: min(490px, 68vh); }
.dots-chat-topbar-left .dots-popover.dots-switcher {
  max-height: min(660px, calc(100dvh - 82px));
  overscroll-behavior: contain;
  overflow-anchor: none;
}
.dots-model-groups { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dots-model-groups .dots-engine-opt > span:first-child { min-width: 0; white-space: normal; }
.dots-chat-topbar-left .dots-popover > * { flex: none; }
.dots-chat-topbar-left .dots-popover > .dots-card-head { flex-wrap: nowrap; align-items: flex-start; }
.dots-engine-opt, .dots-model-chip { overflow-wrap: anywhere; }
.dots-effort-field { display: grid; gap: 5px; font-size: 13px; min-width: 0; }
.dots-effort-field > label { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 10px; font-weight: 500; }
.dots-effort-field .dots-select { margin-inline-start: auto; width: auto; min-width: min(112px, 100%); max-width: 100%; }
.dots-effort-field > .dots-hint { white-space: normal; font-size: 12px; line-height: 1.4; }
.dots-popover > .dots-effort-field { padding: 9px 5px; border-block: 1px solid var(--dsw-alias-border-l1); }
.dots-engine-opt:disabled { cursor: default; opacity: .63; }
.dots-engine-opt > svg, .dots-model-chip > svg { flex: none; }
.dots-auto-model, .dots-resume {
  border: 0; background: transparent; padding: 7px 8px; border-radius: 8px;
  display: flex; align-items: center; gap: 5px; justify-content: space-between;
  color: var(--dsw-alias-label-primary); cursor: pointer; font-size: 12px; text-align: left;
}
.dots-auto-model[aria-pressed='true'], .dots-auto-model:hover {
  background: color-mix(in srgb, var(--dots-accent) 9%, transparent);
  color: var(--dots-accent-text);
}
.dots-resume { white-space: nowrap; color: var(--dsw-alias-state-warn-label, var(--dsw-alias-label-secondary)); }
.dots-model-advanced, .dots-response-details {
  border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 9px;
  font-size: 12px; color: var(--dsw-alias-label-secondary);
}
:is(.dots-model-advanced,.dots-response-details) summary { cursor: pointer; }
.dots-response-details .dots-md-table-wrap { margin-top: 12px; }
.dots-chat-hero-empty { gap: 9px; max-width: 520px; padding: 28px 4px; }
.dots-chat-hero-name { font-size: 22px; letter-spacing: -.025em; }
.dots-chat-intro {
  max-width: min(405px, 100%); font-size: 14px; line-height: 1.55; text-align: center;
  color: var(--dsw-alias-label-secondary); text-wrap: pretty; overflow-wrap: anywhere;
}
.dots-suggestion-chip {
  font-size: 12.5px; line-height: 1.4; padding: 7px 12px;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 58%, transparent);
  transition: background-color 120ms, border-color 120ms;
}
.dots-suggestion-chip:hover { background: var(--dsw-alias-bg-base); border-color: var(--dsw-alias-border-l2); }
.dots-chat-starters { margin-top: 6px; max-width: 100%; }
.dots-chat-hero-empty .dots-chat-starters { justify-content: center; }
.dots-chat-starters .dots-suggestion-chip {
  max-width: 100%; padding-inline: 9px; white-space: normal; overflow-wrap: anywhere;
}
.dots-msg-bubble.is-bot:not(.is-proactive) {
  padding: 6px 2px; border-color: transparent; background: transparent;
}
.dots-msg-bubble.is-bot .dots-msg-foot { justify-content: flex-start; }
.dots-msg-bubble.is-bot.is-ack { font-size: .94em; color: var(--dsw-alias-label-secondary); }
.dots-msg-route { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-family: inherit; }
.dots-msg-foot { font-size: 11px; }
.dots-msg-bubble.is-user { border-color: transparent; }
.dots-msg-content, .dots-md, .dots-settings-markdown { overflow-wrap: anywhere; max-width: 100%; min-width: 0; }
.dots-md-list { list-style: revert; }
.dots-md-pre { white-space: pre; max-width: 100%; word-break: normal; overflow-wrap: normal; }
.dots-md-codelang { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dots-md-table-wrap { max-width: 100%; }
.dots-composer-inner { position: relative; }
.dots-to-latest {
  position: absolute; inset: auto auto calc(100% + 15px) 50%; transform: translateX(-50%);
  display: grid; place-items: center; border-radius: 50%; width: 32px; height: 32px;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary); box-shadow: 0 2px 6px rgb(0 0 0 / 8%); cursor: pointer;
}
.dots-composer-pill { align-items: center; padding: 9px; }
.dots-composer-pill:focus-within { border-color: color-mix(in srgb, var(--dots-accent) 40%, var(--dsw-alias-border-l1)); }
.dots-typing-bubble {
  padding: 0 9px; gap: 8px; max-width: 100%; min-width: 0;
  background: none; border: 0; color: var(--dsw-alias-label-secondary); line-height: 1.5;
}
.dots-typing-dots i { background: var(--dots-accent); animation-duration: 1.8s; }
.dots-typing-label { overflow-wrap: anywhere; max-height: 4.5em; overflow-y: auto; }
.dots-typing-meta { white-space: nowrap; }
.dots-typing-model { max-width: 45%; text-overflow: ellipsis; overflow: hidden; }
.dots-settings { container: dots-settings / inline-size; width: 100%; }
.dots-settings .dots-card { padding: 17px 18px; gap: 14px; }
.dots-settings .dots-card-title { font-size: 15px; }
.dots-settings .dots-label, .dots-profile-stack .dots-label { font-size: 12.5px; }
.dots-settings .dots-hint, .dots-profile-stack .dots-hint { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dots-settings .dots-details { background: transparent; padding: 10px 12px; }
.dots-settings .dots-details summary { font-size: 13px; color: var(--dsw-alias-label-primary); }
.dots-settings .dots-settings-foot {
  position: sticky; bottom: 0; z-index: 1; padding-block: 12px;
  background: var(--dsw-alias-bg-base); flex-wrap: wrap;
}
.dots-settings .dots-input, .dots-settings .dots-select { font-size: 13px; min-width: 0; }
.dots-language { gap: 6px; flex-wrap: wrap; }
.dots-seg-btn { flex: 1 1 auto; }
.dots-profile-stack .dots-seg-btn, .dots-model-advanced .dots-seg-btn { padding-inline: 6px; }
.dots-soul-preview { max-height: 220px; overflow: auto; font-size: 13px; }
.dots-profile-pills { max-width: 100%; }
.dots-profile-pill { padding-inline: 8px; font-size: 12px; }
.dots-rpanel .dots-species-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; }
.dots-rpanel .dots-species-card { padding: 7px 1px; border-radius: 9px; font-size: 10.5px; }
.dots-rpanel .dots-species-card > span { max-width: 100%; overflow-wrap: anywhere; }
.dots-rpanel .dots-palette-row { justify-content: space-between; width: 100%; gap: 4px; }
.dots-rpanel .dots-swatch { width: 21px; height: 21px; }
.dots-rpanel .dots-swatch:hover, .dots-species-card:hover { transform: none; }
.dots-profile-name { max-width: 100%; overflow-wrap: anywhere; }
@container dots-panel (max-width: 306px) {
  .dots-profile-pill { padding-inline: 5px; font-size: 11.5px; }
  .dots-rpanel .dots-species-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dots-rpanel .dots-palette-row { justify-content: center; gap: 5px; }
}
@container dots-main (max-width: 550px) {
  .dots-chat-topbar { position: relative; grid-template-columns: minmax(0, 1fr) minmax(0, auto) auto; gap: 4px; padding-inline: 8px; }
  .dots-chat-topbar-left { gap: 3px; }
  .dots-chat-topbar-left > .dots-popover-anchor { position: static; }
  .dots-chat-topbar-left .dots-popover { left: 8px; top: 100%; width: min(360px, calc(100cqw - 16px)); }
  .dots-chat-topbar-right { gap: 0; }
  .dots-center-identity { padding: 4px; gap: 3px; }
  .dots-center-identity-name { max-width: 25cqw; }
  .dots-center-identity > svg:last-child { display: none; }
  .dots-chat-stream { padding: 12px 14px 18px; }
  .dots-msg-wrap { max-width: 100%; }
  .dots-composer-dock { padding: 8px 10px 12px; }
  .dots-typing-bubble { flex-wrap: wrap; row-gap: 2px; }
  .dots-composer-pill { padding: 6px; gap: 3px; }
  .dots-pinned-strip { padding-inline: 10px; }
  .dots-resume { padding-inline: 0; font-size: 0; }
}
@container dots-settings (max-width: 530px) {
  .dots-grid-2, .dots-grid-3 { grid-template-columns: minmax(0, 1fr); }
  .dots-settings-group .dots-card { padding-inline: 12px; }
  .dots-theme-pill { padding-inline: 7px; }
}
/* DeepDive Adaptive Command Capsule & Drawing Canvas */
.dots-dive-capsule {
  container: dots-dive-capsule / inline-size;
  width: min(clamp(288px, 34vw, 420px), calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  display: flex;
  flex-direction: column;
  border-radius: var(--dsw-radius-lg, 14px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dots-surface-layer, var(--dsw-specific-menu, var(--dsw-alias-bg-overlay)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(18px));
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(18px));
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.22));
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  -webkit-app-region: no-drag;
  app-region: no-drag;
}
.dots-dive-capsule.is-compact {
  width: auto;
  max-width: min(380px, calc(100vw - 16px));
  border-radius: 999px;
}
.dots-dive-capsule-pill {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  flex-wrap: wrap;
}
.dots-dive-capsule-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  overflow-y: auto;
  max-height: calc(100vh - 24px);
}
.dots-dive-capsule-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dots-dive-capsule-title {
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dots-dive-drag-handle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: grab;
  padding: 2px 4px;
  border-radius: 6px;
  font-size: 13px;
  line-height: 1;
  touch-action: none;
}
.dots-dive-drag-handle:active {
  cursor: grabbing;
}
.dots-dive-capsule-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.dots-dive-draw-toolbar,
.dots-dive-expanded-drawer,
.dots-dive-auto-panel,
.dots-dive-content-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dots-dive-tool-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(74px, 1fr));
  gap: 4px;
}
.dots-dive-palette-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.dots-dive-color-swatch {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--dsw-alias-border-l2) 80%, transparent);
  cursor: pointer;
  padding: 0;
}
.dots-dive-color-swatch.is-selected {
  outline: 2px solid var(--dots-accent, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dots-dive-layer-row {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}
.dots-dive-draw-surface.is-drawing {
  cursor: crosshair;
}
.dots-dive-draw-surface.is-click-through {
  pointer-events: none;
}
@container dots-dive-capsule (max-width: 320px) {
  .dots-dive-capsule-body { padding: 8px 10px; gap: 6px; }
  .dots-dive-tool-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (prefers-reduced-motion: reduce) {
  :is(.dots-root, .dots-overlay, .dots-settings, .dots-modal) * {
    animation: none !important;
    transition: none !important;
    scroll-behavior: auto !important;
  }
}
`;

    function ensureStyles() {
      if (typeof document === 'undefined') return;
      if (document.getElementById(STYLE_ID)) return;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = [
        CSS,
        typeof DOTS_SURFACE_CARD_CSS === 'string' ? DOTS_SURFACE_CARD_CSS : '',
        typeof DOTS_OFFER_CSS === 'string' ? DOTS_OFFER_CSS : '',
        typeof DOTS_TODAY_CSS === 'string' ? DOTS_TODAY_CSS : '',
        typeof DOTS_SETTINGS_CSS === 'string' ? DOTS_SETTINGS_CSS : '',
        typeof DOTS_PRESET_CSS === 'string' ? DOTS_PRESET_CSS : '',
      ].join('\n');
      document.head.appendChild(style);
    }

    function removeStyles() {
      if (typeof document === 'undefined') return;
      document.getElementById(STYLE_ID)?.remove();
    }

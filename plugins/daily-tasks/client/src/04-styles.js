    // -------------------------------------------------------------------------
    // Native Theme-Bound Stylesheet (100% `--dsw-*` tokens, zero hardcoded hex)
    // -------------------------------------------------------------------------

    const CSS = `
.dt-root {
  color: var(--dsw-alias-label-primary, currentColor);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13px;
  line-height: 1.45;
  box-sizing: border-box;
  min-width: 0;
  color-scheme: inherit;
}
.dt-root *, .dt-root *::before, .dt-root *::after {
  box-sizing: border-box;
}
:where(.dt-root) :where(button, input, select, textarea) {
  font: inherit;
}
.dt-root input[type='date'],
.dt-root input[type='time'],
.dt-root select {
  color-scheme: inherit;
}
.dt-root input[type='checkbox'] {
  accent-color: var(--dsw-alias-button-info-fill);
  cursor: pointer;
}
.dt-btn svg,
.dt-check svg,
.dt-header-trigger svg,
.dt-chip svg {
  display: block;
  pointer-events: none;
  flex: none;
}
.dt-root :focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

/* --- Main full page layout (matches Harness native first-level pages) --- */
.dt-page {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  background: var(--dsw-alias-bg-base);
  scrollbar-gutter: stable;
  --dsh-scrollbar-width: 9px;
  --dsh-scrollbar-thumb-border: 2px;
}
.dt-page-inner {
  width: 100%;
  max-width: 1060px;
  margin: 0 auto;
  padding: 28px clamp(20px, 3.5vw, 44px) 48px;
}
[data-platform='darwin'] .dt-page-inner {
  padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px));
}
.dt-page-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 20px;
}
.dt-page-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  display: inline-flex;
  align-items: center;
  gap: 10px;
}
.dt-page-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(260px, 0.95fr);
  gap: 20px;
  align-items: start;
}
@media (max-width: 860px) {
  .dt-page-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* --- Right dock tab surface --- */
.dt-tab {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--dsw-alias-bg-base);
}
.dt-tab-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dt-tab-title-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dt-tab-count {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}

/* --- Cards & containers --- */
.dt-card {
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1));
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-lg, 14px);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.dt-card-flat {
  padding: 10px 12px;
  gap: 8px;
}
.dt-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dt-row-wrap {
  flex-wrap: wrap;
}
.dt-between {
  justify-content: space-between;
}
.dt-muted {
  color: var(--dsw-alias-label-secondary);
}
.dt-subtle {
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}

/* --- Date navigation bar --- */
.dt-datebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.dt-date-nav {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.dt-date-label {
  font-weight: 600;
  font-size: 14px;
  color: var(--dsw-alias-label-primary);
  padding: 0 4px;
  font-variant-numeric: tabular-nums;
}
.dt-date-input {
  height: 28px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

/* --- Buttons & Pills --- */
.dt-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  -webkit-app-region: no-drag;
  app-region: no-drag;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.dt-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dt-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.dt-btn-primary {
  background: var(--dsw-alias-button-info-fill);
  border-color: transparent;
  color: var(--dsw-alias-label-on-color);
}
.dt-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-info-hover);
  color: var(--dsw-alias-label-on-color);
}
.dt-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dt-btn-ghost:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dt-btn-icon-active {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dt-btn-icon-copied {
  color: var(--dsw-alias-button-info-fill);
}
.dt-btn-danger:hover:not(:disabled) {
  color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}
.dt-btn-icon {
  width: 28px;
  height: 28px;
  padding: 0;
  flex: none;
}
.dt-btn-xs {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  border-radius: var(--dsw-radius-xs, 6px);
}
.dt-btn-icon-xs {
  width: 24px;
  height: 24px;
  padding: 0;
  flex: none;
  border-radius: var(--dsw-radius-xs, 6px);
}
.dt-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  -webkit-app-region: no-drag;
  app-region: no-drag;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.dt-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dt-pill[aria-pressed='true'], .dt-pill-active {
  background: var(--dsw-alias-button-ghost-active-fill, var(--dsw-alias-state-business-tertiary));
  border-color: var(--dsw-alias-button-ghost-active-border, var(--dsw-alias-state-business-primary));
  color: var(--dsw-alias-label-primary);
}

/* --- Progress bar --- */
.dt-progress-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dt-progress-track {
  flex: 1;
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
}
.dt-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-button-info-fill);
  transition: width 180ms ease;
}
.dt-progress-num {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}

/* --- Rollover banner --- */
.dt-rollover {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-state-business-tertiary, var(--dsw-alias-bg-layer-2));
  border: 1px solid var(--dsw-alias-border-l2);
  font-size: 12px;
}

/* --- Quick Add bar --- */
.dt-add-form {
  display: flex;
  align-items: stretch;
  gap: 6px;
}
.dt-input, .dt-select, .dt-textarea {
  width: 100%;
  min-width: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  padding: 6px 10px;
  font-size: 13px;
  -webkit-app-region: no-drag;
  app-region: no-drag;
  transition: border-color 120ms ease;
}
.dt-input::placeholder, .dt-textarea::placeholder {
  color: var(--dsw-alias-label-tertiary);
}
.dt-input:focus, .dt-select:focus, .dt-textarea:focus {
  border-color: var(--dsw-alias-state-business-primary);
  outline: none;
}
.dt-select {
  width: auto;
  height: 28px;
  padding: 0 8px;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dt-textarea {
  min-height: 60px;
  resize: vertical;
}

/* --- Task List & Item Rows --- */
.dt-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dt-item {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md, 10px);
  border: 1px solid transparent;
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base));
  transition: background-color 140ms ease, border-color 140ms ease, opacity 160ms ease;
}
.dt-item-compact {
  gap: 4px;
  padding: 6px 8px;
}
.dt-item-compact .dt-item-notes {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.dt-item:hover {
  background: var(--dsw-alias-card-fill-hover, var(--dsw-alias-interactive-bg-hover));
  border-color: var(--dsw-alias-border-l1);
}
.dt-item-dragging {
  opacity: 0.45;
  border-color: var(--dsw-alias-border-selected, var(--dsw-alias-state-business-primary));
}
.dt-item-dragover {
  border-top: 2px solid var(--dsw-alias-state-business-primary);
}
.dt-item-done {
  background: transparent;
  border-color: var(--dsw-alias-border-l1);
}
.dt-item-done:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dt-item-main {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  min-width: 0;
}

/* Native-feel accessible checkbox */
.dt-check {
  flex: none;
  width: 18px;
  height: 18px;
  margin-top: 1px;
  padding: 0;
  border-radius: 5px;
  border: 1.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-label-tertiary));
  background: transparent;
  color: var(--dsw-alias-label-on-color);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  -webkit-app-region: no-drag;
  app-region: no-drag;
  transition: background-color 140ms ease, border-color 140ms ease, transform 100ms ease;
}
.dt-check:hover {
  border-color: var(--dsw-alias-button-info-fill);
}
.dt-check-done {
  border-color: var(--dsw-alias-button-info-fill);
  background: var(--dsw-alias-button-info-fill);
}
.dt-check-done:hover {
  border-color: var(--dsw-alias-button-info-hover);
  background: var(--dsw-alias-button-info-hover);
}

.dt-item-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dt-item-title-row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}
.dt-item-idx {
  flex: none;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.dt-item-title {
  font-size: 13px;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
  transition: color 160ms ease, opacity 160ms ease;
}
.dt-item-done .dt-item-title {
  text-decoration: line-through;
  text-decoration-thickness: 1.5px;
  color: var(--dsw-alias-label-tertiary);
}
.dt-item-notes {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dt-item-done .dt-item-notes {
  color: var(--dsw-alias-label-dimmed, var(--dsw-alias-label-tertiary));
}

/* Badges / metadata chips */
.dt-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: 1px;
}
.dt-item-done .dt-meta {
  opacity: 0.68;
}
.dt-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  line-height: 15px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.dt-chip-high {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
  border: 1px solid var(--dsw-alias-state-warn-primary);
  background: transparent;
}
.dt-chip-time {
  color: var(--dsw-alias-brand-text, var(--dsw-alias-state-business-primary));
  background: var(--dsw-alias-state-business-tertiary, var(--dsw-alias-bg-layer-2));
  font-variant-numeric: tabular-nums;
}
.dt-chip-agent {
  color: var(--dsw-alias-label-secondary);
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
}
.dt-chip-link {
  cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l1);
}
.dt-chip-link:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dt-chip-link:disabled {
  opacity: 0.45;
  cursor: default;
}

.dt-item-actions {
  position: absolute;
  top: 5px;
  right: 6px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 2px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill-hover, var(--dsw-alias-bg-layer-1));
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
}
.dt-item:hover .dt-item-actions,
.dt-item:focus-within .dt-item-actions {
  opacity: 1;
  pointer-events: auto;
}
@media (hover: none) {
  .dt-item-actions {
    position: static;
    background: transparent;
    opacity: 1;
    pointer-events: auto;
  }
}

/* Inline / expanded task editor */
.dt-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dt-editor-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: 6px;
}
.dt-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.dt-field-label {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}

/* --- Compact filter toolbar & export flyout --- */
.dt-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dt-toolbar-filters {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1 1 auto;
}
.dt-toolbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  padding-left: 8px;
  border-left: 1px solid var(--dsw-alias-border-l1);
  flex: none;
}
.dt-export-popover {
  position: fixed;
  z-index: 1150;
  width: min(356px, calc(100vw - 24px));
  max-height: min(480px, calc(100vh - 32px));
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--dsw-radius-lg, 14px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-primary);
  -webkit-app-region: no-drag;
  app-region: no-drag;
}
.dt-export-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dt-export-divider {
  height: 1px;
  background: var(--dsw-alias-border-l1);
}
.dt-export-grid {
  display: grid;
  grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr);
  gap: 6px;
}
.dt-export-grid .dt-select {
  width: 100%;
}
.dt-export-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dt-export-ics-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dt-preview {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 160px;
  overflow: auto;
}

/* --- Month Calendar (History sidebar) --- */
.dt-cal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dt-cal-title {
  font-size: 13px;
  font-weight: 600;
}
.dt-cal-weekdays, .dt-cal-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 3px;
}
.dt-cal-wd {
  text-align: center;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
  padding: 2px 0;
}
.dt-cal-day {
  position: relative;
  height: 32px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  cursor: pointer;
  padding: 0;
}
.dt-cal-day:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dt-cal-day-today {
  border-color: var(--dsw-alias-button-info-fill);
  font-weight: 600;
}
.dt-cal-day-selected {
  background: var(--dsw-alias-button-info-fill);
  color: var(--dsw-alias-label-on-color);
  border-color: transparent;
  font-weight: 600;
}
.dt-cal-day-selected:hover {
  background: var(--dsw-alias-button-info-hover);
  color: var(--dsw-alias-label-on-color);
}
.dt-cal-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--dsw-alias-state-business-primary);
}
.dt-cal-dot-done {
  background: var(--dsw-alias-button-info-fill);
}
.dt-cal-day-selected .dt-cal-dot,
.dt-cal-day-selected .dt-cal-dot-done {
  background: currentColor;
}

/* --- Cross-History Search results --- */
.dt-search-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 280px;
  overflow: auto;
}
.dt-search-hit {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.dt-search-hit-btn {
  flex: 1;
  min-width: 0;
  border: 0;
  background: none;
  padding: 0;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dt-search-hit-title {
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dt-search-hit-done {
  text-decoration: line-through;
  color: var(--dsw-alias-label-tertiary);
}

/* --- Conversation Session Header Trigger --- */
.dt-header-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  min-width: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  -webkit-app-region: no-drag;
  app-region: no-drag;
  transition: background-color 120ms ease, color 120ms ease;
}
.dt-header-trigger:hover,
.dt-header-trigger[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dt-header-trigger-done {
  color: var(--dsw-alias-button-info-fill);
}

/* --- Floating Popover in shell.overlay --- */
.dt-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1090;
  background: transparent;
  -webkit-app-region: no-drag;
  app-region: no-drag;
}
.dt-popover {
  position: fixed;
  z-index: 1100;
  width: min(368px, calc(100vw - 24px));
  max-height: min(520px, calc(100vh - 96px));
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: var(--dsw-elevation-prominent);
  overflow: hidden;
  -webkit-app-region: no-drag;
  app-region: no-drag;
}
.dt-popover-list {
  overflow: auto;
  max-height: 260px;
  padding-right: 2px;
}

/* --- Global Toast in shell.overlay --- */
.dt-toast-wrap {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 1200;
  pointer-events: none;
}
.dt-toast {
  pointer-events: auto;
  -webkit-app-region: no-drag;
  app-region: no-drag;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  max-width: min(440px, calc(100vw - 32px));
  padding: 9px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
}
.dt-toast-error {
  border-color: var(--dsw-alias-state-error-primary);
}

/* --- Settings page inside Plugins → Daily Tasks --- */
.dt-settings {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 720px;
}
.dt-settings-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}
.dt-empty {
  padding: 18px 12px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: center;
}
.dt-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-button-info-fill);
  display: inline-block;
}
.dt-status-dot-off {
  background: var(--dsw-alias-state-warn-primary);
}

@media (prefers-reduced-motion: reduce) {
  .dt-root * {
    transition: none !important;
    animation: none !important;
  }
}
`

    let styleRefCount = 0

    function removeStyleElement() {
      styleRefCount = 0
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return
      const current = document.getElementById(STYLE_ID)
      if (current && current.getAttribute?.('data-plugin') === PKG_NAME) {
        current.remove?.()
      }
    }

    function acquireStyles() {
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return () => {}
      let el = document.getElementById(STYLE_ID)
      if (!el && typeof document.createElement === 'function' && document.head?.appendChild) {
        el = document.createElement('style')
        el.id = STYLE_ID
        el.setAttribute('data-plugin', PKG_NAME)
        el.textContent = CSS
        document.head.appendChild(el)
      } else if (el && el.textContent !== CSS) {
        el.textContent = CSS
      }
      styleRefCount += 1
      let released = false
      return () => {
        if (released) return
        released = true
        styleRefCount = Math.max(0, styleRefCount - 1)
        if (styleRefCount === 0) removeStyleElement()
      }
    }


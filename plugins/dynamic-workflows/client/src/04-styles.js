    const CSS = `
.dw-root {
  color: var(--dsw-alias-label-primary, currentColor);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13px;
  line-height: 1.45;
  box-sizing: border-box;
  min-width: 0;
  color-scheme: inherit;
}
.dw-root *, .dw-root *::before, .dw-root *::after {
  box-sizing: border-box;
}
:where(.dw-root) :where(button, input, select, textarea) {
  font: inherit;
}
.dw-page {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  background: var(--dsw-alias-bg-base);
}
.dw-page-inner {
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 28px clamp(20px, 3.5vw, 44px) 48px;
}
[data-platform='darwin'] .dw-page-inner {
  padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px));
}
.dw-page-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
}
.dw-page-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  display: inline-flex;
  align-items: center;
  gap: 10px;
}
.dw-tab {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--dsw-alias-bg-base);
}
.dw-tab-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px;
}
.dw-card {
  background: var(--dsw-alias-bg-l1, var(--dsw-alias-bg-base));
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dw-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dw-between {
  justify-content: space-between;
}
.dw-wrap {
  flex-wrap: wrap;
}
.dw-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.dw-muted {
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary));
}
.dw-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
}
.dw-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-l2, transparent);
  color: var(--dsw-alias-label-primary);
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.dw-btn:hover:not(:disabled) {
  background: var(--dsw-alias-bg-hover, var(--dsw-alias-bg-l2));
}
.dw-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.dw-btn-primary {
  background: var(--dsw-alias-button-info-fill);
  border-color: var(--dsw-alias-button-info-fill);
  color: var(--dsw-alias-button-info-label, var(--dsw-alias-label-on-primary, #fff));
}
.dw-btn-danger {
  border-color: var(--dsw-alias-state-danger-primary, currentColor);
  color: var(--dsw-alias-state-danger-primary, currentColor);
}
.dw-btn-ghost {
  border-color: transparent;
  background: transparent;
}
.dw-btn-xs {
  padding: 3px 7px;
  font-size: 11px;
}
.dw-btn-icon {
  padding: 4px;
  width: 26px;
  height: 26px;
}
.dw-input, .dw-select, .dw-textarea {
  width: 100%;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  padding: 6px 9px;
  font-size: 12.5px;
}
.dw-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid var(--dsw-alias-border-l1);
}
.dw-badge-info {
  color: var(--dsw-alias-state-business-primary);
  border-color: var(--dsw-alias-state-business-primary);
}
.dw-badge-success {
  color: var(--dsw-alias-state-success-primary);
  border-color: var(--dsw-alias-state-success-primary);
}
.dw-badge-error {
  color: var(--dsw-alias-state-danger-primary);
  border-color: var(--dsw-alias-state-danger-primary);
}
.dw-badge-warn {
  color: var(--dsw-alias-state-warning-primary);
  border-color: var(--dsw-alias-state-warning-primary);
}
.dw-badge-muted {
  color: var(--dsw-alias-label-secondary);
}
.dw-tabs {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.dw-tab-btn {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  padding: 4px 10px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
}
.dw-tab-btn-active {
  background: var(--dsw-alias-bg-l2, var(--dsw-alias-bg-l1));
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.dw-phase-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dw-phase-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 11.5px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.dw-phase-chip-active {
  border-color: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-state-business-primary);
}
.dw-agent-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 8px;
}
.dw-agent-card {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  padding: 8px 10px;
  background: var(--dsw-alias-bg-base);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dw-log-box {
  max-height: 240px;
  overflow: auto;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  padding: 8px;
  background: var(--dsw-alias-bg-base);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}
.dw-run-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dw-run-item {
  text-align: left;
  width: 100%;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  padding: 8px 10px;
  background: var(--dsw-alias-bg-base);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dw-run-item-selected {
  border-color: var(--dsw-alias-state-business-primary);
}
.dw-header-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 4px 6px;
  border-radius: 6px;
  font-size: 12px;
}
.dw-header-trigger:hover {
  background: var(--dsw-alias-bg-hover, var(--dsw-alias-bg-l2));
}
.dw-backdrop {
  position: fixed;
  inset: 0;
  z-index: 990;
}
.dw-popover {
  position: fixed;
  z-index: 995;
  width: min(380px, calc(100vw - 24px));
  max-height: 75vh;
  overflow: auto;
  background: var(--dsw-alias-bg-l1, var(--dsw-alias-bg-base));
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dw-toast-wrap {
  position: fixed;
  bottom: 20px;
  right: 20px;
  z-index: 1000;
}
.dw-toast {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-l1, var(--dsw-alias-bg-base));
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  font-size: 12.5px;
}
.dw-toast-error {
  border-color: var(--dsw-alias-state-danger-primary);
}
.dw-settings {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 680px;
}
.dw-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.dw-field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
`

    let styleRefCount = 0
    function acquireStyles() {
      if (typeof document === 'undefined') return () => {}
      styleRefCount += 1
      let el = document.getElementById(STYLE_ID)
      if (!el) {
        el = document.createElement('style')
        el.id = STYLE_ID
        el.textContent = CSS
        document.head.appendChild(el)
      }
      return () => {
        styleRefCount = Math.max(0, styleRefCount - 1)
        if (styleRefCount === 0) {
          document.getElementById(STYLE_ID)?.remove()
        }
      }
    }

    function removeStyleElement() {
      styleRefCount = 0
      if (typeof document !== 'undefined') {
        document.getElementById(STYLE_ID)?.remove()
      }
    }

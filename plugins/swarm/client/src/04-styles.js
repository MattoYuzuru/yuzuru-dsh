    const CSS = `
.sw-root {
  color: var(--dsw-alias-label-primary, currentColor);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13px;
  line-height: 1.45;
  box-sizing: border-box;
  min-width: 0;
  color-scheme: inherit;
}
.sw-root *, .sw-root *::before, .sw-root *::after {
  box-sizing: border-box;
}
:where(.sw-root) :where(button, input, select, textarea) {
  font: inherit;
}
.sw-root :focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.sw-page {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  background: var(--dsw-alias-bg-base);
}
.sw-page-inner {
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px clamp(16px, 3vw, 36px) 44px;
}
[data-platform='darwin'] .sw-page-inner {
  padding-top: calc(24px + var(--dsh-frame-top-clearance, 0px));
}
.sw-tab {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--dsw-alias-bg-base);
}
.sw-tab-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sw-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}
.sw-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.sw-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sw-between {
  justify-content: space-between;
}
.sw-tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  padding-bottom: 6px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.sw-tab-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  padding: 5px 10px;
  border-radius: 6px;
  cursor: pointer;
  font-weight: 500;
}
.sw-tab-btn:hover {
  background: var(--dsw-alias-bg-l2);
  color: var(--dsw-alias-label-primary);
}
.sw-tab-btn-active {
  background: var(--dsw-alias-bg-l2);
  border-color: var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
}
.sw-card {
  background: var(--dsw-alias-bg-l1);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sw-input, .sw-select {
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  border-radius: 7px;
  padding: 6px 9px;
  font-size: 12.5px;
  min-width: 0;
}
.sw-input-grow {
  flex: 1;
  min-width: 140px;
}
.sw-btn {
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-l2);
  color: var(--dsw-alias-label-primary);
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.sw-btn:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l2);
}
.sw-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sw-btn-primary {
  background: var(--dsw-alias-button-info-fill);
  color: var(--dsw-alias-button-info-label, #fff);
  border-color: transparent;
}
.sw-btn-danger {
  color: var(--dsw-alias-state-error);
  border-color: var(--dsw-alias-border-l1);
}
.sw-btn-ghost {
  background: transparent;
  border-color: transparent;
}
.sw-btn-xs {
  padding: 3px 7px;
  font-size: 11.5px;
}
.sw-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: 500;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
}
.sw-badge-working {
  color: var(--dsw-alias-state-success);
  border-color: var(--dsw-alias-state-success);
}
.sw-badge-waiting {
  color: var(--dsw-alias-state-business-primary);
}
.sw-badge-killed, .sw-badge-stopped {
  color: var(--dsw-alias-label-tertiary);
}
.sw-post-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 460px;
  overflow: auto;
  padding-right: 2px;
}
.sw-post {
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  border-radius: 8px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sw-post-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.sw-seq {
  font-family: var(--dsw-font-mono, monospace);
  font-weight: 600;
  color: var(--dsw-alias-state-business-primary);
}
.sw-post-body {
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12.5px;
}
.sw-member-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 10px;
}
.sw-member-card {
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sw-graph-wrap {
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  border-radius: 8px;
  padding: 8px;
  overflow: hidden;
}
.sw-graph-svg {
  width: 100%;
  height: auto;
  display: block;
}
.sw-progress-track {
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-l2);
  overflow: hidden;
}
.sw-progress-fill {
  height: 100%;
  background: var(--dsw-alias-state-business-primary);
}
.sw-header-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  font-size: 12px;
}
.sw-header-trigger:hover {
  background: var(--dsw-alias-bg-l2);
  color: var(--dsw-alias-label-primary);
}
.sw-header-trigger-active {
  color: var(--dsw-alias-state-success);
}
.sw-backdrop {
  position: fixed;
  inset: 0;
  z-index: 990;
}
.sw-popover {
  position: fixed;
  z-index: 995;
  width: 372px;
  max-width: calc(100vw - 24px);
  background: var(--dsw-alias-bg-l1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  padding: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sw-toast-wrap {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 999;
}
.sw-toast {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-l1);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.2);
}
.sw-toast-error {
  border-color: var(--dsw-alias-state-error);
  color: var(--dsw-alias-state-error);
}
.sw-muted {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.sw-settings {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 720px;
}
.sw-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sw-field-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
`

    let styleUsers = 0
    function acquireStyles() {
      styleUsers += 1
      if (typeof document !== 'undefined' && !document.getElementById(STYLE_ID)) {
        const el = document.createElement('style')
        el.id = STYLE_ID
        el.textContent = CSS
        document.head.appendChild(el)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        styleUsers = Math.max(0, styleUsers - 1)
        if (styleUsers === 0 && typeof document !== 'undefined') {
          document.getElementById(STYLE_ID)?.remove()
        }
      }
    }

    function removeStyleElement() {
      styleUsers = 0
      if (typeof document !== 'undefined') {
        document.getElementById(STYLE_ID)?.remove()
      }
    }

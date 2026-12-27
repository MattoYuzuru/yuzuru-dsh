    const CSS_TEXT = `
.tw-root {
  font-family: var(--dsw-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  color: var(--dsw-alias-text-primary, inherit);
  font-size: 13px;
  line-height: 1.45;
  box-sizing: border-box;
}
.tw-root *, .tw-root *::before, .tw-root *::after { box-sizing: border-box; }
.tw-page { padding: 20px; max-width: 1180px; margin: 0 auto; }
.tw-tab { height: 100%; overflow-y: auto; padding: 12px; }
.tw-grid { display: grid; grid-template-columns: 280px 1fr; gap: 16px; align-items: start; }
@media (max-width: 820px) { .tw-grid { grid-template-columns: 1fr; } }
.tw-card {
  background: var(--dsw-alias-bg-surface, rgba(127, 127, 127, 0.06));
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18));
  border-radius: 10px;
  padding: 12px 14px;
  margin-bottom: 12px;
}
.tw-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tw-between { justify-content: space-between; }
.tw-muted { color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85)); font-size: 12px; }
.tw-title { font-size: 18px; font-weight: 600; margin: 0; }
.tw-h3 { font-size: 13.5px; font-weight: 600; margin: 0 0 8px; }
.tw-badge {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-bg-elevated, rgba(127, 127, 127, 0.1));
}
.tw-badge-pass { color: var(--dsw-alias-status-success, #16a34a); border-color: rgba(22, 163, 74, 0.35); background: rgba(22, 163, 74, 0.12); }
.tw-badge-fail { color: var(--dsw-alias-status-danger, #dc2626); border-color: rgba(220, 38, 38, 0.35); background: rgba(220, 38, 38, 0.12); }
.tw-badge-run { color: var(--dsw-alias-accent, #2563eb); border-color: rgba(37, 99, 235, 0.35); background: rgba(37, 99, 235, 0.12); }
.tw-badge-wait { color: var(--dsw-alias-status-warning, #d97706); border-color: rgba(217, 119, 6, 0.35); background: rgba(217, 119, 6, 0.12); }
.tw-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  padding: 6px 11px; border-radius: 7px; font-size: 12px; font-weight: 500;
  cursor: pointer; border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-bg-elevated, rgba(127, 127, 127, 0.08));
  color: inherit;
}
.tw-btn:hover { opacity: 0.9; }
.tw-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.tw-btn-primary {
  background: var(--dsw-alias-accent, #2563eb);
  border-color: transparent;
  color: #fff;
}
.tw-input, .tw-select, .tw-textarea {
  width: 100%; padding: 7px 10px; border-radius: 7px; font-size: 12.5px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-bg-input, transparent);
  color: inherit;
}
.tw-list-item {
  width: 100%; text-align: left; padding: 8px 10px; border-radius: 8px;
  border: 1px solid transparent; background: transparent; color: inherit; cursor: pointer;
}
.tw-list-item:hover { background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.08)); }
.tw-list-item-active {
  border-color: var(--dsw-alias-accent, #2563eb);
  background: rgba(37, 99, 235, 0.08);
}
.tw-code {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px; word-break: break-all;
}
.tw-pre {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px; white-space: pre-wrap; max-height: 220px; overflow-y: auto;
  padding: 8px 10px; border-radius: 7px;
  background: var(--dsw-alias-bg-elevated, rgba(127, 127, 127, 0.06));
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16));
}
.tw-gates-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.tw-toast-wrap { position: fixed; right: 18px; bottom: 18px; z-index: 9999; }
.tw-toast {
  display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-radius: 9px;
  background: var(--dsw-alias-bg-elevated, #1e293b); color: var(--dsw-alias-text-primary, #f8fafc);
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.3));
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
}
.tw-settings { display: flex; flex-direction: column; gap: 12px; max-width: 720px; }
.tw-field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 10px; }
.tw-field-label { font-size: 12px; font-weight: 500; }
`

    let styleRefCount = 0
    function acquireStyles() {
      styleRefCount += 1
      if (typeof document !== 'undefined' && !document.getElementById(STYLE_ID)) {
        const el = document.createElement('style')
        el.id = STYLE_ID
        el.textContent = CSS_TEXT
        document.head?.appendChild(el)
      }
      return () => {
        styleRefCount = Math.max(0, styleRefCount - 1)
        if (styleRefCount === 0 && typeof document !== 'undefined') {
          document.getElementById(STYLE_ID)?.remove()
        }
      }
    }

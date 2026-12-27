    const DOTS_SETTINGS_CSS = `
.dots-root .dots-preferences-scroll { padding: clamp(12px, 3cqw, 28px); padding-bottom: 0; }
.dots-settings:has(.dots-settings-layout) {
  max-width: 1000px;
  margin-inline: auto;
  gap: 12px;
  flex: none;
  align-self: stretch;
}
.dots-settings .dots-settings-search {
  position: relative;
  min-width: 0;
  z-index: 4;
}
.dots-settings .dots-settings-search > svg {
  position: absolute;
  inset-inline-start: 11px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--dsw-alias-label-secondary);
  pointer-events: none;
}
.dots-settings .dots-settings-search input { padding-inline-start: 34px; min-height: 36px; }
.dots-settings .dots-search-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.dots-settings :is(.dots-search-results, .dots-search-empty) {
  position: absolute;
  top: calc(100% + 4px);
  inset-inline: 0;
  padding: 4px;
  max-height: min(42vh, 300px);
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-base);
  box-shadow: 0 8px 25px rgb(0 0 0 / 12%);
  overflow-wrap: anywhere;
}
.dots-settings .dots-search-empty { padding: 12px; }
.dots-settings .dots-search-results [role=option] {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  padding: 8px 10px;
  font-size: 13px;
  line-height: 1.4;
  border-radius: 8px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dots-settings .dots-search-results strong { font-weight: 550; }
.dots-settings .dots-search-results [role=option]:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--dots-surface-layer));
}
.dots-settings .dots-search-results [aria-selected=true] {
  color: var(--dots-accent-text);
  background: color-mix(in srgb, var(--dots-accent) 10%, transparent);
  box-shadow: inset 3px 0 var(--dots-accent-text);
}
.dots-settings .dots-settings-layout {
  display: grid;
  align-items: start;
  grid-template-columns: minmax(164px, 22%) minmax(0, 1fr);
  gap: 18px;
}
.dots-settings .dots-settings-group {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 16px;
  margin: 0;
  padding: 0;
  border: none;
  container: dots-form / inline-size;
}
.dots-settings .dots-settings-group > [hidden],
.dots-settings .dots-settings-foot[hidden] { display: none; }
.dots-settings .dots-settings-nav { display: grid; gap: 3px; position: sticky; top: 0; }
.dots-settings .dots-settings-nav button, .dots-settings .dots-settings-start button {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 9px;
  padding: 9px 10px;
  border-radius: 9px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-weight: 500;
  cursor: pointer;
  text-align: start;
  font-size: 13px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.dots-settings .dots-settings-nav button[data-dots-section='reset'] {
  margin-top: 8px;
  color: var(--dsw-alias-state-error-primary);
}
.dots-settings .dots-settings-nav button:hover, .dots-settings .dots-settings-start button:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--dots-surface-layer));
  color: var(--dsw-alias-label-primary);
}
.dots-settings .dots-settings-nav button[aria-current] {
  background: color-mix(in srgb, var(--dots-accent) 10%, transparent);
  color: var(--dots-accent-text);
  font-weight: 600;
}
.dots-settings .dots-settings-nav svg, .dots-settings .dots-settings-start svg { flex: none; }
.dots-settings .dots-settings-select { display: none; }
.dots-settings .dots-settings-start {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  border: 1px solid var(--dsw-alias-border-l1);
  padding: 5px;
  gap: 2px;
  background: color-mix(in srgb, var(--dots-accent) 4%, var(--dots-surface));
  border-radius: 15px;
}
.dots-settings .dots-settings-start button > span {
  flex: 1;
  display: grid;
  gap: 2px;
  font-size: 12px;
  font-weight: 400;
}
.dots-settings .dots-settings-start button svg:first-child { color: var(--dots-accent-text); }
.dots-settings .dots-settings-start strong { color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 600; }
.dots-settings .dots-settings-extension {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  overflow-wrap: anywhere;
}
.dots-settings .dots-settings-group :is(.dots-field, .dots-card, .dots-toggle-row, .dots-details, .dots-grid-2, .dots-grid-3),
.dots-settings .dots-settings-extension > * {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.dots-settings .dots-settings-group .dots-card { border-radius: 15px; }
.dots-settings .dots-settings-foot { z-index: 3; }
@container dots-settings (max-width: 710px) {
  .dots-settings .dots-settings-layout { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .dots-settings .dots-settings-nav button { display: none; }
  .dots-settings [data-dots-pane] { scroll-margin-block-start: 54px; }
  .dots-settings .dots-settings-nav {
    z-index: 2;
    padding-block: 4px;
    background: var(--dsw-alias-bg-base);
  }
  .dots-settings .dots-settings-select { display: block; width: 100%; font-weight: 550; }
}
@container dots-form (max-width: 525px) {
  .dots-settings .dots-grid-2, .dots-settings .dots-grid-3, .dots-settings .dots-settings-start {
    grid-template-columns: minmax(0, 1fr);
  }
  .dots-settings .dots-settings-group .dots-card { padding-inline: 12px; }
  .dots-settings .dots-settings-group :is(.dots-btn, .dots-seg-btn, .dots-theme-pill) {
    max-width: 100%; height: auto; min-height: 28px; white-space: normal;
  }
}
`;

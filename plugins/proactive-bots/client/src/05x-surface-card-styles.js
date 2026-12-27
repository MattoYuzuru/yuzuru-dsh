    const DOTS_SURFACE_CARD_CSS = `
.dots-surface-card {
  --pick-line: var(--dsw-alias-border-l1);
  --pick-muted: var(--dsw-alias-label-secondary);
  --pick-tint: color-mix(in srgb, var(--dots-accent) 9%, var(--dots-surface));
  --pick-border: color-mix(in srgb, var(--dots-accent) 52%, var(--pick-line));
  --pick-on: var(--dsw-alias-label-on-color, white);
  width: 540px; max-width: 100%; min-width: 0; container: dots-pick / inline-size;
  background: var(--dots-surface-layer); border: 1px solid var(--pick-line); border-radius: 17px;
  color: var(--dsw-alias-label-primary); font-size: .94em; line-height: 1.45;
  overflow-wrap: anywhere; word-break: normal;
}
.dots-surface-head, .dots-surface-actions, .dots-surface-label, .dots-surface-selected,
.dots-surface-pills, .dots-surface-legend {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0;
}
.dots-surface-head {
  color: var(--dots-accent-text); font-size: .89em; font-weight: 600;
  padding: 14px 16px 0; border-radius: 16px 16px 0 0;
}
.dots-surface-body, .dots-surface-field, .dots-surface-summary, .dots-surface-foot, .dots-surface-seats {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0;
}
.dots-surface-body { padding: 12px 16px 16px; gap: 14px; }
.dots-surface-body hr { width: 100%; border: 0; border-top: 1px solid var(--pick-line); margin: 0; }
.dots-surface-body .dots-surface-text, .dots-surface-answer { margin: 0; white-space: pre-wrap; }
.dots-surface-body h3 { font-size: 1.22em; line-height: 1.24; letter-spacing: -.02em; }
.dots-surface-body h4 { font-size: 1.1em; }
.dots-surface-body h5 { font-size: 1em; }
.dots-surface-label, .dots-surface-selected { justify-content: space-between; }
.dots-surface-label strong, .dots-surface-selected strong { font-weight: 600; }
.dots-surface-label > span, .dots-surface-card small, .dots-surface-legend, .dots-surface-seats [role=status] {
  font-size: .88em; color: var(--pick-muted); font-variant-numeric: tabular-nums;
}
.dots-surface-options {
  display: grid; gap: 6px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
  max-height: min(22rem, 55vh); max-height: clamp(9rem, 55dvh, 22rem);
  overflow-y: auto; padding: 5px; margin: -5px; scroll-padding-block: 6px;
}
.dots-surface-option, .dots-surface-input, .dots-surface-seat {
  appearance: none; background: var(--dots-surface); color: inherit; border: 1px solid var(--dsw-alias-border-l2);
  font: inherit; line-height: inherit; padding: 9px 11px; border-radius: 10px;
  width: 100%; min-width: 0; overflow-wrap: anywhere; white-space: normal;
}
.dots-surface-input { resize: vertical; white-space: pre-wrap; }
.dots-surface-date label { display: grid; gap: 7px; grid-template-columns: minmax(0, 1fr); }
.dots-surface-date input {
  appearance: auto; resize: none; line-height: 1.4; min-height: 40px;
  white-space: nowrap; font-variant-numeric: tabular-nums; max-width: 100%; color-scheme: inherit;
}
.dots-surface-date input:disabled { opacity: .65; }
.dots-surface-input[aria-invalid=true] { border-color: var(--dsw-alias-state-error-primary); }
.dots-surface-field [role=alert] { color: var(--dsw-alias-state-error-primary); }
.dots-surface-quick { display: flex; flex-wrap: wrap; gap: 6px; }
.dots-surface-quick .dots-btn {
  padding: 6px 10px; height: auto; min-height: 34px; min-width: 0; max-width: 100%;
  font-variant-numeric: tabular-nums; white-space: normal; border-radius: 12px;
}
.dots-surface-quick .dots-btn[aria-pressed=true] {
  background: var(--pick-tint); color: var(--dots-accent-text); border-color: var(--pick-border);
  font-weight: 600;
}
.dots-surface-summary time { font-weight: 550; font-variant-numeric: tabular-nums; }
.dots-surface-option, .dots-surface-seat {
  cursor: pointer; transition: background-color 120ms, border-color 120ms;
  display: flex; align-items: center; gap: 9px; text-align: start;
}
.dots-surface-option > span {
  display: grid; place-items: center; flex: none; width: 17px; height: 17px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 50%;
}
.dots-surface-option > span.is-multi { border-radius: 5px; }
.dots-surface-option[aria-pressed=true], .dots-surface-option:enabled:hover,
.dots-surface-seat[aria-disabled=false]:hover {
  background: var(--pick-tint); border-color: var(--pick-border);
}
.dots-surface-option[aria-pressed=true] > span, .dots-surface-seat[aria-pressed=true],
.dots-surface-seat[aria-pressed=true]:hover, .dots-surface-legend span:nth-child(2)::before {
  background: var(--dots-accent); color: var(--pick-on); border-color: transparent;
}
.dots-surface-option:disabled, .dots-surface-seat[aria-disabled=true]:enabled {
  opacity: .58; cursor: default;
}
.dots-surface-theatre {
  display: flex; align-items: stretch; gap: 10px; padding: 10px; background: var(--dots-surface);
  border: 1px solid var(--pick-line); border-radius: 13px;
}
.dots-surface-theatre[data-screen=top] { flex-direction: column; }
.dots-surface-theatre[data-screen=bottom] { flex-direction: column-reverse; }
.dots-surface-theatre[data-screen=right] { flex-direction: row-reverse; }
.dots-surface-screen {
  display: grid; place-items: center; gap: 3px; margin-inline: 8%; text-transform: uppercase;
  font-size: .73em; letter-spacing: .14em; color: var(--pick-muted); font-weight: 600;
}
.dots-surface-screen::before {
  content: ''; width: 100%; height: 6px; border-top: 3px solid var(--pick-border); border-radius: 50% 50% 0 0;
  background: linear-gradient(180deg, var(--pick-tint), transparent);
}
.dots-surface-theatre[data-screen=bottom] .dots-surface-screen::before { order: 1; transform: rotate(180deg); }
.dots-surface-theatre:is([data-screen=left], [data-screen=right]) .dots-surface-screen {
  writing-mode: vertical-rl; margin-inline: 8px;
}
.dots-surface-theatre[data-screen=left] .dots-surface-screen { transform: rotate(180deg); }
.dots-surface-theatre:is([data-screen=left], [data-screen=right]) .dots-surface-screen::before {
  width: 6px; height: 100%; border: 0; border-right: 3px solid var(--pick-border); border-radius: 0 50% 50% 0;
  background: linear-gradient(-90deg, var(--pick-tint), transparent);
}
.dots-surface-viewport {
  overflow: auto; min-width: 0; max-height: 350px; flex: 1 1 auto; scroll-padding: 7px 7px 7px 46px;
  overscroll-behavior-x: contain;
  max-height: clamp(9rem, 52dvh, 350px);
}
.dots-surface-plan {
  --seat-width: 34px; --aisle-width: 14px; --seat-axis: 2.4em;
  width: max-content; margin-inline: auto; padding: 5px; display: grid; gap: 6px;
}
.dots-surface-row {
  display: grid; grid-template-columns: var(--seat-axis) var(--seat-tracks);
  align-items: stretch; gap: 6px; font-size: .88em; font-variant-numeric: tabular-nums;
}
.dots-surface-axis {
  position: sticky; left: 0; z-index: 1; display: grid; place-items: center;
  font-weight: 600; color: var(--pick-muted); background: var(--dots-surface);
  min-width: 0; text-align: center;
}
.dots-surface-seat {
  min-height: 32px; justify-content: center; font-weight: 600; text-align: center;
  background: var(--dots-surface-layer); border-radius: 8px 8px 5px 5px; padding: 3px 1px;
  position: relative; flex-direction: column; gap: 1px; border-bottom-width: 3px;
}
.dots-surface-theatre[data-screen=bottom] .dots-surface-seat { border-width: 3px 1px 1px; border-radius: 5px 5px 8px 8px; }
.dots-surface-theatre[data-screen=left] .dots-surface-seat { border-width: 1px 3px 1px 1px; border-radius: 5px 8px 8px 5px; }
.dots-surface-theatre[data-screen=right] .dots-surface-seat { border-width: 1px 1px 1px 3px; border-radius: 8px 5px 5px 8px; }
.dots-surface-seat svg[data-type] { width: 10px; height: 10px; }
.dots-surface-seat[aria-pressed=true] svg[data-type] { color: inherit; }
.dots-surface-card svg[data-type=standard] { color: var(--pick-muted); }
.dots-surface-card svg[data-type=comfort] { color: var(--dots-accent-text); }
.dots-surface-card svg[data-type=vip] { color: var(--dsw-alias-state-warning-primary, var(--pick-muted)); }
.dots-surface-card svg[data-type=accessible] { color: var(--dsw-alias-state-success-primary, var(--pick-muted)); }
.dots-surface-tick {
  position: absolute; top: -5px; right: -5px; display: grid; place-items: center;
  width: 14px; height: 14px; background: var(--dots-surface); color: var(--dots-accent-text);
  border: 1px solid var(--pick-border); border-radius: 50%;
}
.dots-surface-types {
  display: flex; justify-content: center; flex-wrap: wrap; gap: 6px 12px; font-size: .88em;
}
.dots-surface-types > span { display: inline-flex; gap: 5px; align-items: center; }
.dots-surface-types svg { flex: none; }
.dots-surface-seat:disabled {
  cursor: default; color: var(--pick-muted); background: transparent; border: 1px dashed var(--pick-line);
}
.dots-surface-seat[aria-pressed=true] { box-shadow: inset 0 -2px 0 color-mix(in srgb, currentColor 50%, transparent); }
.dots-surface-pair {
  display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 2px 8px;
  padding: 8px 11px; border-radius: 11px; border: 1px solid var(--pick-border);
  background: var(--pick-tint); color: var(--dots-accent-text); cursor: pointer;
  font: inherit; text-align: start; font-size: .94em; font-variant-numeric: tabular-nums;
}
.dots-surface-pair small { flex: 1 1 100%; }
.dots-surface-pair:hover { border-color: var(--dots-accent); }
.dots-surface-pair:focus-visible, .dots-surface-seat:focus-visible {
  outline: 2px solid var(--dots-accent); outline-offset: 2px;
}
.dots-surface-legend { justify-content: center; gap: 6px 14px; }
.dots-surface-legend span { display: inline-flex; align-items: center; gap: 5px; }
.dots-surface-legend span:not(:last-child)::before {
  content: ''; width: 11px; height: 11px; border-radius: 4px 4px 2px 2px; border: 1px solid var(--dsw-alias-border-l2);
}
.dots-surface-seats [role=status]:empty {
  position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);
}
.dots-surface-summary { gap: 4px; }
.dots-surface-selected { padding-block: 4px; color: var(--dsw-alias-label-primary); }
.dots-surface-pills span {
  background: var(--pick-tint); border: 1px solid var(--pick-border); border-radius: 8px; padding: 4px 8px;
}
.dots-surface-foot { border-top: 1px solid var(--pick-line); padding: 12px 16px; }
.dots-surface-foot [role=alert] { color: var(--dsw-alias-state-error-primary); }
.dots-surface-actions { justify-content: flex-end; }
.dots-surface-progress { flex: 1 1 12em; }
.dots-surface-actions .dots-btn { min-height: 34px; height: auto; white-space: normal; padding-block: 6px; max-width: 100%; }
@container dots-pick (max-width: 380px) {
  .dots-surface-actions .dots-btn { flex: 1 1 100%; }
  .dots-surface-quick .dots-btn { flex: 1 1 5em; padding-inline: 5px; }
  .dots-surface-head, .dots-surface-body, .dots-surface-foot { padding-inline: 10px; }
  .dots-surface-theatre { gap: 5px; padding: 4px; }
  .dots-surface-seats { gap: 6px; }
  .dots-surface-field:has(> .dots-surface-seats) { gap: 6px; }
  .dots-surface-label:has(+ .dots-surface-seats) {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: baseline;
  }
  .dots-surface-seats .dots-surface-selected { padding-block: 1px 3px; }
  .dots-surface-seats .dots-surface-pills span { padding-block: 3px; }
  .dots-surface-plan { --seat-width: 30px; --aisle-width: 8px; --seat-axis: 20px; }
  .dots-surface-row { gap: 4px; }
  .dots-surface-viewport { scroll-padding-inline-start: 28px; }
}
@media (pointer: coarse) {
  .dots-surface-option, .dots-surface-seat, .dots-surface-date input, .dots-surface-quick .dots-btn,
  .dots-surface-actions .dots-btn { min-height: 44px; }
  .dots-surface-date input { font-size: max(16px, 1em); }
}
@media (forced-colors: active) {
  .dots-surface-seat[aria-pressed=true] { outline: 2px solid Highlight; outline-offset: -4px; }
}
`;

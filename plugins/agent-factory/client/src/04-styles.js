    // -------------------------------------------------------------------------
    // Native Theme-Bound Stylesheet (100% `--dsw-alias-*`, ZERO hardcoded hexes)
    // -------------------------------------------------------------------------

    const CHEVRON_SVG = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='gray' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`;

    const CSS = `
/* --- Session Header Trigger (borderless ghost trigger matching daily-tasks) --- */
.af-header-trigger{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;min-width:28px;padding:0 7px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:12px;line-height:1;font-variant-numeric:tabular-nums;cursor:pointer;-webkit-app-region:no-drag;app-region:no-drag;transition:background-color 120ms ease,color 120ms ease}
@media (hover:hover){.af-header-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.af-header-trigger.is-live{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}
.af-header-trigger svg{display:block;pointer-events:none;flex:none}
.af-header-trigger:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)))}

/* --- Composer Trigger (borderless ghost control + narrow icon-only collapse) --- */
.af-composer-group{display:inline-flex;align-items:center;flex:none;height:28px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);transition:background-color 120ms ease,color 120ms ease}
@media (hover:hover){.af-composer-group:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.af-composer-group.is-open{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.af-composer-group.is-armed{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 11%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}
@media (hover:hover){.af-composer-group.is-armed:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 16%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}}
.af-composer-main{position:relative;display:inline-flex;align-items:center;gap:6px;height:28px;margin:0;padding:0 5px 0 7px;border:0;border-radius:var(--dsw-radius-sm,8px) 0 0 var(--dsw-radius-sm,8px);background:transparent;color:inherit;font-family:inherit;font-size:13px;line-height:20px;font-weight:400;white-space:nowrap;cursor:pointer}
.af-composer-caret{display:inline-flex;align-items:center;justify-content:center;width:20px;height:28px;margin:0;padding:0;border:0;border-radius:0 var(--dsw-radius-sm,8px) var(--dsw-radius-sm,8px) 0;background:transparent;color:inherit;opacity:.7;cursor:pointer;transition:opacity 120ms ease,background-color 120ms ease}
@media (hover:hover){.af-composer-caret:hover{opacity:1;background:color-mix(in srgb,currentColor 10%,transparent)}}
.af-composer-main:focus-visible,.af-composer-caret:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)))}
.af-composer-main svg,.af-composer-caret svg{display:block;pointer-events:none;flex:none}
.af-composer-icon-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center}
.af-composer-corner-dot{position:absolute;top:-1px;right:-2px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1)}
.af-composer-group.is-compact .af-composer-label{display:none}
.af-composer-group.is-compact .af-composer-main{padding:0 5px 0 6px}
.af-composer-group.is-compact .af-composer-caret{width:16px}
@media (max-width:720px){.af-composer-group .af-composer-label{display:none}.af-composer-group .af-composer-main{padding:0 5px 0 6px}.af-composer-group .af-composer-caret{width:16px}}

/* --- Subtle Calm Animations --- */
.af-trigger-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));animation:af-pulse 1.9s ease-in-out infinite}
@keyframes af-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.42;transform:scale(.82)}}
@keyframes af-popIn{from{opacity:0;transform:translateY(4px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}
@keyframes af-slideUpFade{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
@keyframes af-dash{to{stroke-dashoffset:-24}}
@keyframes af-ring{0%{stroke-opacity:.75;stroke-width:1.8}50%{stroke-opacity:.22;stroke-width:3.4}100%{stroke-opacity:.75;stroke-width:1.8}}
@keyframes af-spin{to{transform:rotate(360deg)}}
.af-edge-active-flow{stroke-dasharray:6 6;animation:af-dash .95s linear infinite}
.af-node-active-ring{animation:af-ring 1.8s ease-in-out infinite}
.af-spin{display:inline-block;animation:af-spin 1.1s linear infinite}

/* Progressive reveal transitions */
.af-reveal-node{transition:opacity 360ms cubic-bezier(.22,1,.36,1),transform 360ms cubic-bezier(.22,1,.36,1);transform-box:fill-box;transform-origin:center}
.af-reveal-edge{transition:stroke-dashoffset 380ms cubic-bezier(.22,1,.36,1),opacity 260ms ease}

/* --- Borderless Ghost Icon Buttons --- */
.af-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;flex:none;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;-webkit-app-region:no-drag;app-region:no-drag;transition:background-color 120ms ease,color 120ms ease}
@media (hover:hover){.af-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.af-icon-btn:disabled{opacity:.42;cursor:default}
.af-icon-btn.is-danger:hover:not(:disabled){color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-interactive-bg-hover-danger,color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent))}
.af-icon-btn.is-accent{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}
.af-icon-btn-xs{width:24px;height:24px;border-radius:var(--dsw-radius-xs,6px)}
.af-icon-btn svg{display:block;pointer-events:none;flex:none}

/* --- Native Glass Popover (shell.overlay) --- */
.af-backdrop{position:fixed;inset:0;z-index:1190;background:transparent;-webkit-app-region:no-drag;app-region:no-drag}
.af-popover{position:fixed;z-index:1200;width:min(424px,calc(100vw - 24px));max-height:min(82vh,680px);overflow:auto;box-sizing:border-box;padding:14px 15px;border-radius:var(--dsw-radius-lg,16px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(16px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(16px));color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);display:flex;flex-direction:column;gap:12px;font-family:var(--dsw-font-family,inherit);font-size:12.5px;line-height:1.45;animation:af-popIn 130ms cubic-bezier(.22,1,.36,1);-webkit-app-region:no-drag;app-region:no-drag;container-type:inline-size}
.af-popover *,.af-shell *,.af-settings *{box-sizing:border-box}
.af-pop-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.af-pop-title{font-size:14px;font-weight:600;margin:0;color:var(--dsw-alias-label-primary);display:flex;align-items:center;gap:7px}
.af-pop-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary);margin:2px 0 0;line-height:1.4}
.af-pop-tools{display:inline-flex;align-items:center;gap:2px;flex:none}

/* --- Native DSH Switch & Segmented Tabs --- */
.af-toggle-row{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12.5px;color:var(--dsw-alias-label-primary)}
.af-toggle-main{display:flex;flex-direction:column;gap:2px;min-width:0}
.af-toggle-title{font-weight:500;color:var(--dsw-alias-label-primary);font-size:12.5px}
.af-toggle-hint{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.4}
.af-switch{position:relative;display:inline-flex;align-items:center;justify-content:flex-start;width:34px;height:20px;min-width:34px;border-radius:999px;border:0;padding:2px;cursor:pointer;background:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));transition:background-color 150ms ease;flex-shrink:0}
.af-switch[data-on="true"]{background:var(--dsw-alias-button-info-fill,var(--dsw-alias-state-business-primary))}
.af-switch:disabled{opacity:.48;cursor:default}
.af-switch-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:999px;background:var(--dsw-alias-label-on-color,var(--dsw-alias-bg-base));transform:translateX(0);transition:transform 150ms ease;pointer-events:none}
.af-switch[data-on="true"] .af-switch-knob{transform:translateX(14px)}

.af-seg{display:inline-flex;gap:3px;padding:3px;border-radius:var(--dsw-radius-md,9px);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover));flex-wrap:wrap;width:fit-content;max-width:100%}
.af-seg-full{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;width:100%}
.af-seg-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary);border-radius:var(--dsw-radius-sm,6px);padding:5px 10px;font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 120ms ease,color 120ms ease}
.af-seg-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.af-seg-btn[data-active="true"]{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px color-mix(in srgb,currentColor 10%,transparent)}

/* --- Workspace Shell, Right Dock & Full Studio --- */
.af-shell{display:flex;flex-direction:column;height:100%;min-height:0;min-width:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family,inherit);font-size:12.5px;container-type:inline-size}
.af-header{display:flex;flex-direction:column;gap:8px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));flex:0 0 auto;min-width:0}
[data-platform='darwin'] .af-studio-header{padding-top:calc(10px + var(--dsh-frame-top-clearance,0px))}
.af-header-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;flex-wrap:wrap}
.af-title-group{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 180px}
.af-title-text{font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-primary)}
.af-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap}

/* --- Badges & Tones (calm native tints, zero neon hexes) --- */
.af-badge{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;line-height:1.35;white-space:nowrap;border:0;font-variant-numeric:tabular-nums}
.af-tone-neutral{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-secondary)}
.af-tone-accent,.af-tone-info{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 12%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}
.af-tone-success{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 13%,transparent);color:var(--dsw-alias-state-success-primary)}
.af-tone-warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 13%,transparent);color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.af-tone-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary)}

/* --- Progress Bar & Clickable Limits Chip --- */
.af-progress-strip{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.af-meter{flex:1 1 90px;min-width:60px;height:5px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover));overflow:hidden}
.af-meter-fill{height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));transition:width 240ms ease}
.af-meter-fill.is-ok{background:var(--dsw-alias-state-success-primary)}
.af-meter-fill.is-warn{background:var(--dsw-alias-state-warn-primary)}
.af-meter-fill.is-err{background:var(--dsw-alias-state-error-primary)}

.af-chip-btn{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}
.af-chip-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.af-chip-btn[aria-pressed="true"],.af-chip-btn.is-active{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 11%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 40%,transparent);color:var(--dsw-alias-label-primary)}
.af-chip-btn.is-warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent);color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.af-chip-btn.is-err{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary)}

.af-tabs{display:inline-flex;gap:3px;padding:3px;border-radius:var(--dsw-radius-md,9px);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover));align-self:flex-start}
.af-tab{padding:4px 10px;border-radius:var(--dsw-radius-sm,6px);border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color 120ms ease,color 120ms ease}
.af-tab:hover{color:var(--dsw-alias-label-primary)}
.af-tab.is-active{background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px color-mix(in srgb,currentColor 10%,transparent)}

/* --- Buttons --- */
.af-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 11px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 120ms ease,border-color 120ms ease,opacity 120ms ease}
.af-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.af-btn:disabled{opacity:.45;cursor:default}
.af-btn-sm{height:26px;padding:0 9px;font-size:11.5px;border-radius:var(--dsw-radius-sm,7px)}
.af-btn-block{width:100%}
.af-btn-primary{background:var(--dsw-alias-button-info-fill,var(--dsw-alias-button-primary-fill));border-color:transparent;color:var(--dsw-alias-label-on-color,var(--dsw-alias-label-primary-foreground))}
.af-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-info-hover,var(--dsw-alias-button-primary-hover))}
.af-btn-ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary)}
.af-btn-ghost:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.af-btn-danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 38%,transparent);color:var(--dsw-alias-state-error-primary)}
.af-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent))}

/* --- Banners & Notices --- */
.af-banner{padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 7%,var(--dsw-alias-bg-layer-1,transparent));display:flex;flex-direction:column;gap:8px;flex:0 0 auto}
.af-banner-info{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 6%,var(--dsw-alias-bg-layer-1,transparent))}
.af-banner-err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,var(--dsw-alias-bg-layer-1,transparent))}
.af-banner-title{font-weight:600;color:var(--dsw-alias-label-primary);display:flex;align-items:center;gap:6px;font-size:12.5px}
.af-banner-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.45}

/* --- Workspace Split, Resizer & Canvas --- */
.af-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.af-body-split{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:minmax(0,1fr) 6px var(--af-inspector-w,400px);overflow:hidden}
.af-resizer{position:relative;width:6px;cursor:col-resize;background:transparent;border:0;padding:0;margin:0;flex:none;touch-action:none;user-select:none;transition:background-color 140ms ease}
.af-resizer::after{content:'';position:absolute;top:0;bottom:0;left:2px;width:2px;border-radius:2px;background:var(--dsw-alias-border-l1);transition:background-color 140ms ease,width 140ms ease}
.af-resizer:hover::after,.af-resizer.is-dragging::after{background:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));width:2px}
@container (max-width:840px){.af-body-split{grid-template-columns:1fr;grid-template-rows:minmax(320px,1fr) minmax(200px,45%)}.af-resizer{display:none}}

/* --- Animated 36x36 Morphing Run Control Buttons --- */
.af-morph-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;padding:0;flex:none;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);cursor:pointer;overflow:hidden;transition:background-color 160ms ease,border-color 160ms ease,color 160ms ease,transform 140ms ease,box-shadow 160ms ease}
@media (hover:hover){.af-morph-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));transform:translateY(-0.5px)}}
.af-morph-btn:active:not(:disabled){transform:scale(.94)}
.af-morph-btn:disabled{opacity:.42;cursor:default}
.af-morph-btn.is-resume{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 46%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 12%,var(--dsw-alias-bg-layer-1,transparent));color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}
.af-morph-btn.is-stop{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 34%,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-error-primary)}
@media (hover:hover){.af-morph-btn.is-stop:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent));border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,transparent);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}}
.af-morph-svg{display:block;pointer-events:none}
.af-morph-layer{transform-box:fill-box;transform-origin:center;transition:opacity 220ms cubic-bezier(.22,1,.36,1),transform 240ms cubic-bezier(.22,1,.36,1)}
.af-morph-layer.is-shown{opacity:1;transform:scale(1) rotate(0deg)}
.af-morph-layer.is-hidden-cw{opacity:0;transform:scale(.55) rotate(65deg)}
.af-morph-layer.is-hidden-ccw{opacity:0;transform:scale(.55) rotate(-65deg)}

/* --- Clean Single-Row Fallback Notice --- */
.af-fallback-banner{padding:9px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 7%,var(--dsw-alias-bg-layer-1,transparent));display:flex;align-items:center;justify-content:space-between;gap:12px;flex:0 0 auto;min-width:0}
.af-fallback-main{display:flex;align-items:flex-start;gap:8px;min-width:0;flex:1 1 auto}
.af-fallback-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.af-fallback-actions{display:inline-flex;align-items:center;gap:6px;flex:none}

.af-canvas-wrap{position:relative;flex:1 1 auto;min-height:240px;overflow:hidden;background:radial-gradient(circle at 1px 1px,var(--dsw-alias-border-l1) 1px,transparent 0);background-size:22px 22px;background-color:var(--dsw-alias-bg-base);cursor:grab;user-select:none;touch-action:none}
.af-canvas-wrap.is-panning,.af-canvas-wrap:active{cursor:grabbing}
.af-zoom-pill{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;padding:0 5px;height:24px;border-radius:var(--dsw-radius-xs,6px);cursor:pointer;min-width:40px;text-align:center;transition:background-color 120ms ease,color 120ms ease}
.af-zoom-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.af-canvas-tools{position:absolute;top:10px;right:10px;display:inline-flex;align-items:center;gap:4px;z-index:6;background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,10px);padding:3px 4px;box-shadow:var(--dsw-elevation-prominent)}
.af-plan-overlay{position:absolute;inset:0;z-index:5;display:flex;align-items:center;justify-content:center;padding:20px;pointer-events:auto;background:color-mix(in srgb,var(--dsw-alias-bg-base) 82%,transparent)}
.af-plan-floating{position:absolute;top:12px;left:12px;right:12px;z-index:7;max-width:540px;margin:0 auto}
.af-plan-card{width:min(460px,100%);background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);padding:16px 18px;display:flex;flex-direction:column;gap:12px;box-shadow:var(--dsw-elevation-prominent)}
.af-plan-steps{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
.af-plan-step{display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);font-size:11px;color:var(--dsw-alias-label-tertiary);text-align:center}
.af-plan-step.is-active{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 50%,transparent);color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 8%,var(--dsw-alias-bg-base))}
.af-plan-step.is-done{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent);color:var(--dsw-alias-state-success-primary)}

/* --- Inspector --- */
.af-inspector{flex:0 0 auto;max-height:48%;overflow:auto;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));padding:12px 14px;display:flex;flex-direction:column;gap:10px;container-type:inline-size}
.af-inspector-side{border-top:none;border-left:1px solid var(--dsw-alias-border-l1);max-height:none;height:100%}
.af-insp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap}
.af-insp-title{font-weight:600;font-size:13.5px;display:flex;align-items:center;gap:7px;flex-wrap:wrap;color:var(--dsw-alias-label-primary);line-height:1.35}
.af-attempt-tabs{display:flex;gap:5px;flex-wrap:wrap}
.af-attempt-tab{padding:3px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;font-variant-numeric:tabular-nums;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}
.af-attempt-tab.is-active{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 10%,transparent)}

/* --- Cards, Problem Card & Inputs --- */
.af-card{background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,10px);padding:11px 12px;display:flex;flex-direction:column;gap:8px;min-width:0;flex-shrink:0}
.af-problem-card{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 6%,var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1)));border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,var(--dsw-alias-border-l1));border-radius:var(--dsw-radius-md,10px);padding:12px;display:flex;flex-direction:column;gap:9px;flex-shrink:0}
.af-card-title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);text-transform:uppercase;letter-spacing:.03em;display:flex;align-items:center;justify-content:space-between;gap:8px}
.af-code{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;line-height:1.45;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,7px);padding:7px 9px;overflow:auto;max-height:180px;white-space:pre-wrap;word-break:break-word;margin:0;color:var(--dsw-alias-label-primary)}
.af-disclosure{border:0;background:transparent;padding:0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:5px;align-self:flex-start}
.af-disclosure:hover{color:var(--dsw-alias-label-primary)}

.af-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.af-label{font-size:11.5px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.af-field-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1.4}
.af-input,.af-select,.af-textarea{width:100%;min-width:0;max-width:100%;box-sizing:border-box;padding:6px 10px;border-radius:var(--dsw-radius-sm,7px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;transition:border-color 120ms ease}
.af-input:hover:not(:disabled),.af-select:hover:not(:disabled),.af-textarea:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}
.af-input:focus,.af-select:focus,.af-textarea:focus{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));outline:none}
.af-select{height:32px;padding:0 28px 0 10px;appearance:none;-webkit-appearance:none;background-image:${CHEVRON_SVG};background-repeat:no-repeat;background-position:right 9px center;cursor:pointer;text-overflow:ellipsis}
.af-select-compact{height:29px;padding:0 26px 0 8px;font-size:12px}
.af-select:disabled{opacity:.5;cursor:default}
.af-textarea{min-height:64px;resize:vertical}

.af-row{display:flex;align-items:center;gap:8px;min-width:0}
.af-row-wrap{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.af-row-between{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.af-col{display:flex;flex-direction:column;gap:8px;min-width:0}
.af-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.af-route-grid{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;align-items:center}
@container (max-width:340px){.af-grid-2,.af-route-grid{grid-template-columns:1fr}}

/* --- Inline Limits Editor & Quota Rows --- */
.af-limits-panel{padding:11px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));display:flex;flex-direction:column;gap:10px;flex:0 0 auto}
.af-quota-row{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.af-quota-controls{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr) minmax(72px,.65fr);gap:6px;align-items:center}
@container (max-width:420px){.af-quota-controls{grid-template-columns:1fr}}

/* --- Native DSH Plugin Settings Page --- */
.af-settings{display:flex;flex-direction:column;gap:14px;max-width:780px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family,inherit);font-size:13px;min-width:0;padding-bottom:16px}
.af-scard{background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1)));border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-lg,12px);overflow:hidden}
.af-scard-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:13px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.af-scard-head-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 260px}
.af-scard-title{font-size:14px;font-weight:600;margin:0;color:var(--dsw-alias-label-primary);display:flex;align-items:center;gap:8px}
.af-scard-sub{font-size:12px;color:var(--dsw-alias-label-secondary);margin:0;line-height:1.42}
.af-scard-body{padding:14px 16px;display:flex;flex-direction:column;gap:13px}
.af-subpanel{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-module-platform));border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,9px);padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.af-explain-item{display:flex;flex-direction:column;gap:2px;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary)}
.af-explain-item strong{color:var(--dsw-alias-label-primary);font-weight:600;font-size:12px}
.af-sgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.af-divider{height:1px;background:var(--dsw-alias-border-l1)}
.af-quota-pills{display:flex;flex-wrap:wrap;gap:6px}
.af-quota-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;font-size:11.5px;font-weight:500;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-secondary)}
.af-qdot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}
.af-qdot-ok{background:var(--dsw-alias-state-success-primary)}
.af-qdot-warn{background:var(--dsw-alias-state-warn-primary)}
.af-qdot-critical{background:var(--dsw-alias-state-error-primary)}
.af-role-list{display:flex;flex-direction:column}
.af-role-row{display:flex;flex-direction:column;gap:8px;padding:11px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.af-role-row:last-child{border-bottom:none}
.af-role-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.af-role-meta{display:flex;align-items:center;gap:8px;min-width:0}
.af-role-name{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.af-role-desc{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.35}
.af-settings-foot{position:sticky;bottom:0;z-index:4;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 14px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));box-shadow:var(--dsw-elevation-prominent)}

/* --- Dashboard & Tables --- */
.af-scroll{flex:1 1 auto;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:12px;min-height:0}
.af-kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}
.af-kpi{background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,10px);padding:11px 13px;display:flex;flex-direction:column;gap:4px}
.af-kpi-val{font-size:17px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.af-kpi-label{font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.af-kpi-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}

.af-table-wrap{overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,8px)}
.af-table{width:100%;border-collapse:collapse;font-size:11.5px;font-variant-numeric:tabular-nums}
.af-table th{text-align:left;padding:7px 9px;font-weight:600;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap}
.af-table td{padding:7px 9px;border-bottom:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);vertical-align:top}
.af-table tr:last-child td{border-bottom:none}

.af-waterfall-row{display:grid;grid-template-columns:minmax(100px,160px) 1fr 58px;align-items:center;gap:8px;font-size:11.5px;font-variant-numeric:tabular-nums;cursor:pointer;padding:2px 4px;border-radius:6px}
.af-waterfall-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.af-waterfall-track{position:relative;height:14px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.af-waterfall-bar{position:absolute;top:2px;bottom:2px;border-radius:3px;min-width:4px}

.af-dock-pill{display:inline-flex;align-items:center;gap:6px;padding:1px 7px;border-radius:6px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:20px;cursor:pointer;font-variant-numeric:tabular-nums;white-space:nowrap}
.af-dock-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.af-dock-pill.is-live{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}

.af-empty{flex:1 1 auto;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:28px 20px;gap:10px;color:var(--dsw-alias-label-secondary)}
.af-empty-title{font-size:14.5px;font-weight:600;color:var(--dsw-alias-label-primary)}

/* --- Dismissible Toast --- */
.af-toast{position:fixed;right:18px;bottom:18px;z-index:1260;display:inline-flex;align-items:center;gap:10px;max-width:min(440px,calc(100vw - 32px));padding:9px 12px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));color:var(--dsw-alias-label-primary);font-size:12.5px;box-shadow:var(--dsw-elevation-prominent);-webkit-app-region:no-drag;app-region:no-drag}
.af-toast.is-error{border-color:var(--dsw-alias-state-error-primary)}
.af-toast.is-success{border-color:var(--dsw-alias-state-success-primary)}

/* --- V3 Studio Launchpad & Ambition Cards --- */
.af-launchpad-wrap{flex:1 1 auto;overflow:auto;padding:24px 20px 36px;display:flex;flex-direction:column;align-items:center;gap:16px;min-height:0}
.af-launchpad{width:min(780px,100%);display:flex;flex-direction:column;gap:16px}
.af-last-run-pill{display:inline-flex;align-items:center;gap:8px;align-self:center;padding:5px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}
.af-last-run-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.af-launchpad-hero{display:flex;flex-direction:column;gap:6px;text-align:center;padding:4px 0}
.af-launchpad-h1{margin:0;font-size:20px;font-weight:600;color:var(--dsw-alias-label-primary);letter-spacing:-0.01em}
.af-launchpad-sub{margin:0;font-size:13px;color:var(--dsw-alias-label-secondary);line-height:1.5}
.af-launchpad-box{background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);padding:16px 18px;display:flex;flex-direction:column;gap:14px}
.af-prompt-composer{display:flex;flex-direction:column;border-radius:var(--dsw-radius-md,12px);border:1.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);transition:border-color 150ms ease,box-shadow 150ms ease;overflow:hidden}
.af-prompt-composer:hover{border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}
.af-prompt-composer:focus-within{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 14%,transparent)}
.af-prompt-composer-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px 0;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.af-prompt-composer-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px 8px;border-top:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 75%,transparent);font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.af-launchpad-prompt{width:100%;min-height:112px;resize:vertical;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13.5px;line-height:1.58;outline:none;padding:8px 12px 10px}
.af-launchpad-prompt::placeholder{color:var(--dsw-alias-label-tertiary)}
.af-ambition-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
@container (max-width:620px){.af-ambition-grid{grid-template-columns:1fr}}
.af-ambition-card{display:flex;flex-direction:column;align-items:flex-start;gap:5px;padding:11px 12px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer;transition:border-color 140ms ease,background-color 140ms ease}
.af-ambition-card:hover{background:var(--dsw-alias-interactive-bg-hover)}
.af-ambition-card[data-active="true"]{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 9%,var(--dsw-alias-bg-base))}
.af-ambition-head{display:flex;align-items:center;justify-content:space-between;width:100%;gap:6px;font-weight:600;font-size:12.5px}
.af-ambition-desc{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.42}
.af-tpl-chips{display:flex;flex-wrap:wrap;gap:6px}
.af-tpl-chip{display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.af-tpl-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.af-tpl-chip[data-active="true"]{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 11%,var(--dsw-alias-bg-base));color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}

/* --- V5 Animated Adaptive Pre-Flight Panel --- */
.af-intake{background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);padding:16px 18px;display:flex;flex-direction:column;gap:14px;animation:af-slideUpFade 240ms cubic-bezier(.22,1,.36,1)}
.af-intake-anim{animation:af-slideUpFade 260ms cubic-bezier(.22,1,.36,1) both}
.af-intake-ready{display:flex;flex-direction:column;gap:5px;padding:12px 14px;border-radius:var(--dsw-radius-md,10px);border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary) 38%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 7%,var(--dsw-alias-bg-base));animation:af-slideUpFade 260ms cubic-bezier(.22,1,.36,1) both}
.af-extracted-pill{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:999px;font-size:11.5px;font-weight:500;border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary) 30%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary)}
.af-clarify-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);animation:af-slideUpFade 280ms cubic-bezier(.22,1,.36,1) both}
.af-clarify-opt{display:flex;flex-direction:column;align-items:flex-start;gap:2px;padding:8px 11px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer;transition:border-color 140ms ease,background-color 140ms ease,transform 120ms ease}
.af-clarify-opt:hover{background:var(--dsw-alias-interactive-bg-hover)}
.af-clarify-opt:active{transform:scale(.99)}
.af-clarify-opt[data-selected="true"]{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 11%,var(--dsw-alias-bg-base))}
.af-cap-strip{display:flex;flex-wrap:wrap;gap:6px}
.af-cap-pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:500;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary)}
.af-cap-pill.is-on{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,var(--dsw-alias-border-l1));color:var(--dsw-alias-label-primary)}
.af-chat-thread{display:flex;flex-direction:column;gap:8px;max-height:220px;overflow:auto;padding:2px 0}
.af-chat-msg{padding:9px 12px;border-radius:var(--dsw-radius-md,10px);font-size:12.5px;line-height:1.5;max-width:92%;flex-shrink:0}
.af-chat-msg.is-assistant{align-self:flex-start;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.af-chat-msg.is-user{align-self:flex-end;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 12%,var(--dsw-alias-bg-base));border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 30%,transparent);color:var(--dsw-alias-label-primary)}
.af-a2ui-ctrl{display:flex;flex-direction:column;gap:7px;padding:10px 12px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);flex-shrink:0}
.af-a2ui-chips{display:flex;flex-wrap:wrap;gap:6px}
.af-a2ui-chip{display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;transition:all 120ms ease}
.af-a2ui-chip:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.af-a2ui-chip[data-selected="true"]{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 11%,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);font-weight:500}
.af-slider-row{display:flex;align-items:center;gap:10px}
.af-slider{flex:1 1 auto;accent-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));cursor:pointer}

/* --- V3 Safe React Markdown & File Pills --- */
.af-md{display:flex;flex-direction:column;gap:6px;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary);min-width:0;word-break:break-word}
.af-md-h2{font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary);margin-top:4px}
.af-md-h3{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);margin-top:3px}
.af-md-p{margin:0}
.af-md-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:3px}
.af-md-code{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;padding:1px 5px;border-radius:5px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover));border:1px solid var(--dsw-alias-border-l1)}
.af-md-pre{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;line-height:1.5;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,7px);padding:8px 10px;overflow:auto;max-height:320px;margin:0;white-space:pre;tab-size:2;color:var(--dsw-alias-label-primary)}
.af-md-quote{margin:0;padding:6px 10px;border-left:3px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));background:var(--dsw-alias-bg-layer-2,transparent);border-radius:0 6px 6px 0;color:var(--dsw-alias-label-secondary)}
.af-md-hr{border:0;height:1px;background:var(--dsw-alias-border-l1);margin:4px 0}
.af-file-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:6px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 34%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 9%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;cursor:pointer;vertical-align:baseline;transition:background-color 120ms ease}
.af-file-pill:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 17%,transparent)}
.af-file-pill-planned{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:6px;border:1px dashed var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;cursor:default}

/* --- V5 Lightweight Syntax Highlighting (theme-native, zero heavy deps) --- */
.af-code-viewer{flex:1 1 auto;min-height:0;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;line-height:1.54;tab-size:2;padding:8px 0}
.af-code-line{display:flex;align-items:flex-start;padding:0 12px 0 0;min-width:max-content}
.af-code-line:hover{background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 55%,transparent)}
.af-code-ln{flex:none;width:44px;padding-right:12px;text-align:right;user-select:none;color:var(--dsw-alias-label-tertiary);opacity:.7;font-variant-numeric:tabular-nums}
.af-code-src{white-space:pre;color:var(--dsw-alias-label-primary)}
.af-tok-kw{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));font-weight:500}
.af-tok-str{color:var(--dsw-alias-state-success-primary)}
.af-tok-num,.af-tok-bool{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.af-tok-com{color:var(--dsw-alias-label-tertiary);font-style:italic}
.af-tok-key{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}
.af-tok-type{color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 72%,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)))}
.af-tok-fn{color:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 74%,var(--dsw-alias-label-primary))}
.af-csv-wrap{flex:1 1 auto;min-height:0;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-base)}
.af-csv-wrap .af-table thead th{position:sticky;top:0;z-index:1}

/* --- V3/V5 Collapsible Details Accordions (flex-shrink:0 prevents squashing inside scrollable flex columns!) --- */
.af-details-acc{background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,10px);overflow:hidden;flex:0 0 auto;flex-shrink:0}
.af-details-acc > summary{list-style:none;cursor:pointer;padding:9px 12px;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);text-transform:uppercase;letter-spacing:.03em;display:flex;align-items:center;justify-content:space-between;gap:8px;user-select:none}
.af-details-acc > summary::-webkit-details-marker{display:none}
.af-details-acc > summary:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.af-details-body{padding:10px 12px;border-top:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:8px}

/* --- V3/V5 Artifacts Hub & Inline Previewer --- */
.af-artifacts-wrap{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:minmax(260px,360px) minmax(0,1fr);overflow:hidden}
@container (max-width:760px){.af-artifacts-wrap{grid-template-columns:1fr;grid-template-rows:minmax(220px,46%) minmax(220px,1fr)}}
.af-artifacts-list{overflow:auto;padding:12px;border-right:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:10px;min-height:0}
.af-artifacts-list > *{flex-shrink:0}
@container (max-width:760px){.af-artifacts-list{border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1)}}
.af-artifact-spotlight{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 7%,var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1)));border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 32%,var(--dsw-alias-border-l1));border-radius:var(--dsw-radius-md,10px);padding:11px 12px;display:flex;flex-direction:column;gap:8px;flex:0 0 auto;flex-shrink:0}
.af-artifact-row{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:6px 8px;border:1px solid transparent;border-radius:var(--dsw-radius-sm,7px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease}
.af-artifact-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.af-artifact-row.is-active{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 11%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 35%,transparent)}
.af-artifact-preview{overflow:auto;padding:14px;display:flex;flex-direction:column;gap:10px;min-height:0;background:var(--dsw-alias-bg-base)}
.af-code-tall{max-height:none;flex:1 1 auto}

/* --- V3 Expandable Mission Dossiers (Запуски фабрик) --- */
.af-run-card{background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,10px);overflow:hidden;flex-shrink:0}
.af-run-head{width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 14px;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;flex-wrap:wrap;transition:background-color 120ms ease}
.af-run-head:hover{background:var(--dsw-alias-interactive-bg-hover)}
.af-run-body{padding:12px 14px;border-top:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-base)}

/* --- V3 8-Template Bilingual Gallery --- */
.af-bp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:12px}
.af-bp-card{background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,11px);padding:13px 14px;display:flex;flex-direction:column;gap:9px;justify-content:space-between}
.af-bp-icon{width:28px;height:28px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;flex:none;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 11%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}

/* --- V3 Canvas Flow Observer & Minimap --- */
.af-observer-dock{position:absolute;top:10px;left:10px;z-index:6;display:flex;flex-direction:column;align-items:flex-start;gap:6px;max-width:min(360px,calc(100% - 160px))}
.af-observer-pill{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;box-shadow:var(--dsw-elevation-prominent)}
.af-observer-pop{width:100%;max-height:280px;overflow:auto;padding:10px 12px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));box-shadow:var(--dsw-elevation-prominent);display:flex;flex-direction:column;gap:8px}
.af-minimap{position:absolute;left:10px;bottom:10px;z-index:6;width:168px;height:102px;padding:5px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(10px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(10px));box-shadow:var(--dsw-elevation-prominent);cursor:grab;overflow:hidden;touch-action:none;transition:border-color 140ms ease,box-shadow 140ms ease}
.af-minimap:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 45%,var(--dsw-alias-border-l2))}
.af-minimap.is-dragging{cursor:grabbing;border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}

/* --- v0.7.0 Accessibility Focus Rings, Controlled Accordions, Route Editor, Lineup, Pre-Flight & Priority Rail --- */
.af-tab-btn:focus-visible,.af-btn:focus-visible,.af-icon-btn:focus-visible,.af-acc-head:focus-visible,.af-chip-btn:focus-visible,.af-artifact-row:focus-visible,.af-run-head:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)))}
.af-node-g:focus-visible{outline:none}
.af-node-g:focus-visible .af-node-box{stroke:var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)));stroke-width:2.5}
.af-acc{background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,10px);overflow:hidden;flex:0 0 auto;flex-shrink:0}
.af-acc-head{width:100%;border:0;background:transparent;cursor:pointer;padding:9px 12px;font-family:inherit;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);text-transform:uppercase;letter-spacing:.03em;display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;transition:background-color 120ms ease,color 120ms ease}
.af-acc-head:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.af-acc-body{padding:10px 12px;border-top:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:8px}
.af-priority-rail{display:flex;flex-direction:column;gap:6px;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 70%,var(--dsw-alias-bg-base));flex:0 0 auto}
.af-priority-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1))}
.af-priority-card.is-warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 7%,var(--dsw-alias-bg-layer-1))}
.af-priority-card.is-accent{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 40%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 6%,var(--dsw-alias-bg-layer-1))}
.af-priority-card.is-danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,var(--dsw-alias-bg-layer-1))}
.af-route-editor{display:flex;flex-direction:column;gap:8px;padding:10px 11px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.af-phase-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);color:var(--dsw-alias-state-success-primary)}
.af-phase-pill.is-active{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent);color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.af-phase-pill.is-locked{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-tertiary)}
.af-badge-failover{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:500;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 12%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))}
.af-badge-verify{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:500;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);color:var(--dsw-alias-state-success-primary)}
.af-badge-partial{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:500;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent);color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.af-lineup-drawer{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);max-height:310px;overflow:auto;flex:0 0 auto}
.af-lineup-row{display:grid;grid-template-columns:minmax(110px,1fr) minmax(150px,1.2fr) minmax(150px,1.2fr);gap:8px;align-items:center;padding:6px 8px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
@container (max-width:680px){.af-lineup-row{grid-template-columns:1fr}}
.af-preflight-strip{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:7px 10px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);font-size:11.5px}
.af-preflight-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:500;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary)}
.af-preflight-pill.is-ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent)}
.af-preflight-pill.is-warn{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,transparent)}
.af-preflight-pill.is-err{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent)}
.af-chip-btn{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:11.5px;font-weight:500;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.af-chip-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.af-chip-btn.is-active{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 48%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 9%,transparent)}
.af-auto-ta{width:100%;min-height:56px;max-height:220px;resize:vertical;padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12.5px;line-height:1.45;outline:none;transition:border-color 120ms ease,box-shadow 120ms ease}
.af-auto-ta:focus{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill));box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 18%,transparent)}
.af-hitl-nav{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.af-menu-wrap{position:relative;display:inline-flex}
.af-menu-pop{position:absolute;top:calc(100% + 4px);right:0;z-index:20;min-width:190px;padding:4px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(14px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(14px));box-shadow:var(--dsw-elevation-prominent);display:flex;flex-direction:column;gap:2px}
.af-menu-item{display:flex;align-items:center;gap:7px;width:100%;padding:6px 9px;border:0;border-radius:var(--dsw-radius-sm,7px);background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;text-align:left;cursor:pointer}
.af-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.af-menu-item:disabled{opacity:.45;cursor:not-allowed}

/* --- Reduced Motion --- */
@media (prefers-reduced-motion:reduce){
  .af-shell *,.af-popover *,.af-settings *,.af-toast,.af-trigger-dot,.af-edge-active-flow,.af-node-active-ring,.af-spin,.af-reveal-node,.af-reveal-edge,.af-morph-btn,.af-morph-layer,.af-intake,.af-intake-anim,.af-intake-ready,.af-clarify-card{
    animation:none !important;
    transition:none !important;
  }
}
`;


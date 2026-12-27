export function createSettingsModule(React, dictionaries, { tx, errorText, summarize, ControlIcon, useLoad, useTicker, formatClock, styleState }) {
  const { createElement: h, useState, useEffect } = React;
  const chevronSvg = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`;
  const settingsCss = `
    .lv-stack{display:flex;flex-direction:column;gap:14px}
    .lv-topbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:2px 0 4px}
    .lv-card{background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1,transparent));border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(127,127,127,.2)));border-radius:var(--dsw-radius-lg,12px);overflow:hidden}
    .lv-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:13px 16px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14))}
    .lv-card-head-main{display:flex;flex-direction:column;gap:2px;min-width:0}
    .lv-card-title{font-size:14px;font-weight:600;margin:0;color:var(--dsw-alias-label-primary,inherit);display:flex;align-items:center;gap:8px}
    .lv-card-sub{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);margin:0;line-height:1.4}
    .lv-card-body{padding:14px 16px;display:flex;flex-direction:column;gap:12px}
    .lv-subpanel{background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.035));border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14));border-radius:var(--dsw-radius-md,9px);padding:10px 12px;display:flex;flex-direction:column;gap:10px}
    .lv-between{justify-content:space-between}
    .lv-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
    .lv-grid-2{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(140px,0.8fr);gap:10px}
    .lv-field{display:flex;flex-direction:column;gap:4px;min-width:0}
    .lv-field>span{font-size:11.5px;font-weight:500;color:var(--dsw-alias-label-secondary,#6b7280)}
    .lv-muted{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
    .lv-root input:not([type=checkbox]),.lv-root select,.lv-root textarea{font:inherit;font-size:12.5px;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-1,var(--dsw-specific-menu,Canvas));border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.28));border-radius:var(--dsw-radius-sm,7px);padding:6px 10px;min-width:0;max-width:100%;box-sizing:border-box;transition:border-color .12s ease,background .12s ease}
    .lv-root select{height:33px;padding-right:28px;appearance:none;-webkit-appearance:none;background-image:${chevronSvg};background-repeat:no-repeat;background-position:right 9px center;cursor:pointer}
    .lv-root select.lv-select-compact{height:29px;padding:3px 26px 3px 9px;font-size:12px}
    .lv-root input:not([type=checkbox]):hover:not(:disabled),.lv-root select:hover:not(:disabled),.lv-root textarea:hover:not(:disabled){border-color:var(--dsw-alias-border-l4,rgba(127,127,127,.45))}
    .lv-root input[type=checkbox]{accent-color:var(--dsw-alias-button-primary-fill,#111827);width:15px;height:15px}
    .lv-root button.lv-primary{background:var(--dsw-alias-button-primary-fill,#111827);color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent!important}
    .lv-root button.lv-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#1f2937);filter:brightness(1.04)}
    .lv-root button[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary,#4176e6)!important;color:var(--dsw-alias-state-business-primary,#4176e6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 10%,transparent)}
    .lv-root h3,.lv-root h4,.lv-root p{margin:0}
    .lv-help{font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary,#6b7280)}
    .lv-alert{padding:9px 12px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;line-height:1.45;background:rgba(220,38,38,.11);color:var(--dsw-alias-state-error-primary,#dc2626);overflow-wrap:anywhere}
    .lv-banner{padding:9px 12px;border-radius:var(--dsw-radius-sm,8px);font-size:12.5px;line-height:1.5;background:rgba(22,163,74,.10);color:var(--dsw-alias-label-primary,inherit);border:1px solid rgba(22,163,74,.22)}
    .lv-banner--warn{background:rgba(217,119,6,.11);border-color:rgba(217,119,6,.24)}
    .lv-banner--info{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 11%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 32%,transparent)}
    .lv-inline-spin{display:inline-block;width:13px;height:13px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:lv-spin .75s linear infinite;flex:none}
    .lv-progress-track{position:relative;height:4px;margin-top:8px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 18%,transparent)}
    .lv-progress-fill{position:absolute;top:0;bottom:0;width:38%;border-radius:999px;background:var(--dsw-alias-state-business-primary,#4176e6);animation:lv-indet 1.35s ease-in-out infinite}
    @keyframes lv-indet{0%{left:-38%}100%{left:100%}}
    .lv-preset-card[data-installed="true"]{border-color:rgba(22,163,74,.38);background:rgba(22,163,74,.05)}
    .lv-preset-card[data-selected="true"]{border-color:var(--dsw-alias-state-business-primary,#4176e6)}
    .lv-preset-check{display:flex;align-items:center;gap:7px;cursor:pointer;min-width:0}
    .lv-pill,.lv-chip{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:500;line-height:1.3;padding:3px 9px;border-radius:999px;white-space:nowrap;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.11));color:var(--dsw-alias-label-secondary,#6b7280);border:none}
    .lv-chip-ok{background:rgba(22,163,74,.14);color:var(--dsw-alias-state-success-primary,#15803d)}
    .lv-chip-warn{background:rgba(217,119,6,.14);color:var(--dsw-alias-state-warn-label,#b45309)}
    .lv-chip-err{background:rgba(220,38,38,.14);color:var(--dsw-alias-state-error-primary,#b91c1c)}
    .lv-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary,#16a34a)}
    .lv-dot--cold{background:var(--dsw-alias-label-tertiary,#9ca3af)}
    .lv-dot--starting{background:var(--dsw-alias-state-warn-label,#d97706)}
    .lv-dot--warn{background:var(--dsw-alias-state-error-primary,#dc2626)}
    .lv-tabs{display:inline-flex;gap:3px;padding:3px;border-radius:var(--dsw-radius-md,9px);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));flex-wrap:wrap}
    .lv-root button.lv-tab{border:none!important;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);border-radius:var(--dsw-radius-sm,6px);padding:5px 11px;font-size:12px;font-weight:500;box-shadow:none}
    .lv-root button.lv-tab:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit);background:rgba(127,127,127,.07)}
    .lv-root button.lv-tab[data-active="true"]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,inherit);box-shadow:0 1px 2px rgba(0,0,0,.1)}
    .lv-toggle-row{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12.5px;color:var(--dsw-alias-label-primary,inherit)}
    .lv-toggle-main{display:flex;flex-direction:column;gap:2px;min-width:0}
    .lv-root button.lv-switch{position:relative;display:inline-flex;align-items:center;justify-content:flex-start;width:34px;height:20px;min-width:34px;box-sizing:border-box;border-radius:999px;border:none!important;padding:2px!important;cursor:pointer;background:var(--dsw-alias-border-l4,rgba(127,127,127,.35));transition:background .15s ease;flex-shrink:0;overflow:hidden}
    .lv-root button.lv-switch[data-on="true"]{background:var(--dsw-alias-button-primary-fill,#111827)}
    .lv-switch-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:999px;background:#fff;transform:translateX(0);transition:transform .15s ease;box-shadow:0 1px 2px rgba(0,0,0,.22);pointer-events:none}
    .lv-root button.lv-switch[data-on="true"] .lv-switch-knob{transform:translateX(14px)}
    .lv-kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:8px}
    .lv-kpi{background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.04));border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14));border-radius:var(--dsw-radius-md,9px);padding:9px 11px;display:flex;flex-direction:column;gap:2px;min-width:0}
    .lv-kpi-label{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);font-weight:500}
    .lv-kpi-val{font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit)}
    .lv-kpi-sub{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .lv-chart-box{background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.035));border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14));border-radius:var(--dsw-radius-md,9px);padding:10px 12px;display:flex;flex-direction:column;gap:8px}
    .lv-chart-title{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#6b7280);display:flex;align-items:center;justify-content:space-between;gap:8px}
    .lv-bar-chart{display:flex;align-items:flex-end;gap:4px;height:78px;padding-top:8px}
    .lv-root button.lv-bar-col{flex:1 1 0;min-width:10px;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:3px;padding:2px 1px;border:none!important;background:transparent;border-radius:5px}
    .lv-root button.lv-bar-col:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
    .lv-root button.lv-bar-col[data-selected="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 14%,transparent)}
    .lv-bar-fill{width:100%;max-width:20px;border-radius:4px 4px 2px 2px;background:var(--dsw-alias-state-business-primary,#4176e6);opacity:.78;transition:height .2s ease,opacity .15s ease;min-height:3px}
    .lv-root button.lv-bar-col:hover .lv-bar-fill,.lv-root button.lv-bar-col[data-selected="true"] .lv-bar-fill{opacity:1}
    .lv-bar-lbl{font-size:9.5px;color:var(--dsw-alias-label-secondary,#6b7280);line-height:1;font-variant-numeric:tabular-nums}
    .lv-seg-bar{display:flex;height:9px;border-radius:999px;overflow:hidden;gap:2px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
    .lv-seg-part{height:100%;cursor:pointer;border:none;padding:0;min-width:6px;transition:opacity .15s ease}
    .lv-seg-part:hover{opacity:.82}
    .lv-root button.lv-scope-btn{display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:500;padding:2px 8px;height:24px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:transparent;color:var(--dsw-alias-label-secondary,#6b7280)}
    .lv-root button.lv-scope-btn[data-shared="true"]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 35%,transparent);color:var(--dsw-alias-state-business-primary,#4176e6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 9%,transparent)}
    .lv-preset-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px}
    .lv-preset-card{background:var(--dsw-alias-bg-layer-1,transparent);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16));border-radius:var(--dsw-radius-sm,8px);padding:9px 11px;display:flex;flex-direction:column;justify-content:space-between;gap:8px}
    .lv-quick-add{display:grid;grid-template-columns:minmax(130px,1fr) minmax(160px,1.4fr) auto;gap:8px;align-items:center}
    @media(max-width:600px){.lv-quick-add{grid-template-columns:1fr}}
    .lv-list{display:flex;flex-direction:column;max-height:320px;overflow:auto;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14));border-radius:var(--dsw-radius-md,9px)}
    .lv-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.12))}
    .lv-item:last-child{border-bottom:none}
    .lv-item-main{min-width:0;display:flex;flex-direction:column;gap:2px}
    .lv-item-line{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;min-width:0;font-size:12.5px}
    .lv-item-actions{display:flex;gap:4px;flex:none}
    .lv-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0!important}
    .lv-sessions{max-height:180px;overflow:auto;display:grid;gap:6px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14));border-radius:var(--dsw-radius-sm,8px)}
    .lv-sessions label{display:flex;gap:8px;align-items:flex-start;font-size:12px}
    .lv-sessions small{display:block;color:var(--dsw-alias-label-secondary,#6b7280)}
    .lv-textarea{width:100%;min-height:66px;resize:vertical}
    .lv-details{border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14));padding-top:10px}
    .lv-details>summary{cursor:pointer;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#6b7280);user-select:none}
    .lv-details>summary:hover{color:var(--dsw-alias-label-primary,inherit)}
    .lv-details-body{padding-top:10px;display:flex;flex-direction:column;gap:10px}
    @media(max-width:600px){.lv-grid-2,.lv-grid{grid-template-columns:1fr}.lv-card-head,.lv-card-body{padding:12px}}
  `;
  function SettingsStyle() { return styleState.hasSettingsHeadStyle ? null : h('style', null, settingsCss); }
  function Field({ label, children }) { return h('label', { className: 'lv-field' }, h('span', null, label), children); }
  function Toggle({ checked, disabled, label, hint, onChange }) {
    return h('div', { className: 'lv-toggle-row' },
      h('div', { className: 'lv-toggle-main' },
        h('span', null, label),
        hint && h('span', { className: 'lv-help' }, hint)),
      h('button', { type: 'button', role: 'switch', 'aria-checked': Boolean(checked), 'aria-label': label, className: 'lv-switch', 'data-on': checked ? 'true' : 'false', disabled, onClick: () => onChange(!checked) },
        h('span', { className: 'lv-switch-knob' })));
  }
  function Segmented({ value, options, disabled, onChange }) {
    return h('div', { className: 'lv-tabs', role: 'tablist' },
      ...options.map(opt => h('button', {
        key: opt.value, type: 'button', role: 'tab', 'aria-selected': value === opt.value,
        className: 'lv-tab', 'data-active': value === opt.value ? 'true' : 'false', disabled,
        onClick: () => { if (value !== opt.value) onChange(opt.value); }
      }, opt.label)));
  }
  const formatDurationShort = seconds => { const s = Math.max(0, Math.round(seconds || 0)); if (s < 60) return `${s}s`; const m = Math.floor(s / 60), rem = s % 60; return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : rem ? `${m}m ${rem}s` : `${m}m`; };
  const formatTokens = count => { const n = Number(count || 0); return n >= 1000 ? `~${Math.round(n / 1000)}k` : `~${n}`; };
  const formatDate = value => { try { return new Date(value).toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' }); } catch { return ''; } };
  const entrySnippet = entry => {
    const refs = entry?.sourceRefs ?? [];
    const quote = refs.find(ref => ref.startsWith('quote:'))?.slice(6) ?? '';
    const why = refs.find(ref => ref.startsWith('why:'))?.slice(4) ?? '';
    return quote || why;
  };

  function Settings(props) {
    const { api } = props; const t = key => tx(props, key);
    const [refresh, setRefresh] = useState(0);
    const [projectId, setProjectId] = useState('@all');
    const [settings, setSettings] = useState(null);
    const [modelKey, setModelKey] = useState('');
    const [effortKey, setEffortKey] = useState('auto');
    const [auditScope, setAuditScope] = useState('new');
    const [sessionsList, setSessionsList] = useState(null);
    const [selectedSessions, setSelectedSessions] = useState([]);
    const [estimate, setEstimate] = useState(null);
    const [estimating, setEstimating] = useState(false);
    const [startingAudit, setStartingAudit] = useState(false);
    const [auditStartedClientAt, setAuditStartedClientAt] = useState(0);
    const [job, setJob] = useState(null);
    const [selectedPacks, setSelectedPacks] = useState([]);
    const [presetNotice, setPresetNotice] = useState('');
    const [presetsOpen, setPresetsOpen] = useState(false);
    const [search, setSearch] = useState('');
    const [canonical, setCanonical] = useState('');
    const [aliases, setAliases] = useState('');
    const [editingId, setEditingId] = useState(null);
    const [editCanonical, setEditCanonical] = useState('');
    const [editAliases, setEditAliases] = useState('');
    const [contextDraft, setContextDraft] = useState('');
    const [undoTarget, setUndoTarget] = useState(null);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [runtimeBusy, setRuntimeBusy] = useState(false);
    const [sandboxInput, setSandboxInput] = useState('');
    const [sandboxResult, setSandboxResult] = useState(null);
    const [sandboxBusy, setSandboxBusy] = useState(false);
    const [statsRange, setStatsRange] = useState('30d');
    const [selectedDay, setSelectedDay] = useState(null);
    const [selectedModelStat, setSelectedModelStat] = useState(null);
    const [selectedLatencyIdx, setSelectedLatencyIdx] = useState(null);

    const status = useLoad(signal => api.call('status', {}, signal), [refresh]);
    const isGlobalView = projectId === '@all' || projectId === '@global';
    const scope = isGlobalView ? { global: true } : { projectId };
    const dictRequest = projectId === '@all'
      ? { operation: 'get', global: true, all: true }
      : projectId === '@global'
        ? { operation: 'get', global: true }
        : { operation: 'get', projectId, includeGlobal: true };
    const dictionary = useLoad(signal => api.call('dictionary', dictRequest, signal), [projectId, refresh]);

    useEffect(() => {
      if (!status.value) return;
      const value = status.value;
      setSettings(value.settings);
      if (value.settings) api.dictation?.syncSettings?.(value.settings, { force: true });
      if (value.settings?.auditReasoningEffort) setEffortKey(value.settings.auditReasoningEffort);
      const currentModel = value.model;
      if (!modelKey && currentModel?.provider && currentModel?.model) setModelKey(`${currentModel.provider}::${currentModel.model}`);
      if (!job && value.activeJobs?.length) setJob(value.activeJobs[0]);
    }, [status.value]);

    useEffect(() => {
      if (!dictionary.value) return;
      setContextDraft(isGlobalView ? (dictionary.value.contexts?.global ?? '') : (dictionary.value.contexts?.own ?? ''));
    }, [dictionary.value?.revision, projectId]);

    const auditSummaryText = report => {
      const parts = [];
      if (report.added) parts.push(`+${report.added} ${t('addedUnit')}`);
      if (report.merged) parts.push(`${report.merged} ${t('mergedUnit')}`);
      if (report.pending) parts.push(`${report.pending} ${t('pendingUnit')}`);
      const main = parts.length ? parts.join(', ') : t('auditNothingNew');
      const fixes = report.metrics?.fixes ? ` · ${report.metrics.fixes} ${t('fixesUnit')}` : '';
      return `${t('lastAudit')} ${formatDate(report.at)}: ${main}${fixes}`;
    };

    useEffect(() => {
      if (!job || !['queued', 'running'].includes(job.status)) return;
      const controller = new AbortController(); let timer;
      async function poll() {
        try {
          const result = await api.call('audit', { operation: 'status', jobId: job.id }, controller.signal);
          if (controller.signal.aborted) return;
          setJob(result);
          if (['queued', 'running'].includes(result.status)) timer = setTimeout(poll, 1000);
          else {
            setEstimate(null);
            if (result.status === 'complete' && result.report) setNotice(auditSummaryText(result.report));
            setRefresh(v => v + 1);
          }
        } catch (err) { if (!controller.signal.aborted) setError(errorText(err)); }
      }
      timer = setTimeout(poll, 500);
      return () => { controller.abort(); clearTimeout(timer); };
    }, [job?.id, job?.status]);

    const parseModel = key => { const index = String(key || '').indexOf('::'); return index > 0 ? { provider: key.slice(0, index), model: key.slice(index + 2) } : status.value?.model; };

    async function perform(operation) {
      if (busy) return;
      setBusy(true); setError(''); setNotice('');
      try { await operation(); }
      catch (err) { setError(errorText(err)); }
      finally { setBusy(false); }
    }

    async function patchSettings(patch, message = 'saved') {
      const result = await api.call('settings', { expectedRevision: settings.revision, ...patch });
      setSettings(result);
      api.dictation?.syncSettings?.(result, { force: true });
      if (message) setNotice(t(message));
      if (patch.sttModelId !== undefined || patch.parakeetDecodeMode !== undefined) setRefresh(v => v + 1);
      return result;
    }

    async function runRuntimeAction(operation, extra = {}, successKey = 'saved') {
      if (runtimeBusy || busy) return;
      setRuntimeBusy(true); setError(''); setNotice('');
      try {
        await api.call('runtime', { operation, ...extra });
        if (successKey) setNotice(t(successKey));
        setRefresh(v => v + 1);
      } catch (err) { setError(errorText(err)); }
      finally { setRuntimeBusy(false); }
    }

    async function runSandboxPolish() {
      if (sandboxBusy || !sandboxInput.trim()) return;
      setSandboxBusy(true); setError(''); setSandboxResult(null);
      try {
        const pp = settings.postProcess ?? {};
        const result = await api.call('polish', {
          text: sandboxInput,
          projectId: projectId && projectId !== '@global' && projectId !== '@all' ? projectId : undefined,
          mode: pp.mode === 'off' ? 'clean' : pp.mode,
          backend: pp.backend,
          model: pp.model,
          ggufPath: pp.ggufPath,
          keepAlive: pp.keepAlive,
          useChatContext: false
        });
        setSandboxResult(result);
      } catch (err) { setError(errorText(err)); }
      finally { setSandboxBusy(false); }
    }

    async function loadSessionsIfNeeded(nextScope) {
      setAuditScope(nextScope); setEstimate(null);
      if (nextScope !== 'selected' || sessionsList !== null) return;
      try {
        const result = await api.call('audit', { operation: 'sessions' });
        setSessionsList(result.sessions ?? []);
      } catch (err) { setError(errorText(err)); }
    }

    async function runEstimate() {
      if (estimating) return;
      setEstimating(true); setError('');
      try {
        const result = await api.call('audit', {
          operation: 'estimate', scope: auditScope,
          ...(auditScope === 'selected' ? { sessionIds: selectedSessions } : {}),
          tokenBudget: settings.auditTokenBudget
        });
        setEstimate(result);
      } catch (err) { setError(errorText(err)); }
      finally { setEstimating(false); }
    }

    async function startAudit() {
      const model = parseModel(modelKey);
      const selectedModelObj = (status.value?.models ?? []).find(item => `${item.provider}::${item.id}` === modelKey);
      const efforts = Array.isArray(selectedModelObj?.efforts) ? selectedModelObj.efforts : [];
      const effectiveEffort = efforts.some(e => e.id === effortKey) ? effortKey : 'auto';
      setStartingAudit(true);
      setAuditStartedClientAt(Date.now());
      setJob(null);
      setError('');
      try {
        const result = await api.call('audit', {
          operation: 'start', scope: auditScope,
          ...(auditScope === 'selected' ? { sessionIds: selectedSessions } : {}),
          model, reasoningEffort: effectiveEffort, tokenBudget: settings.auditTokenBudget, requestId: api.id()
        });
        setJob(result);
      } finally {
        setStartingAudit(false);
      }
    }

    async function applyPresets(packIds, mode = 'install') {
      setPresetsOpen(true);
      const op = mode === 'remove' ? 'removePreset' : 'installPreset';
      const res = await api.call('dictionary', {
        operation: op, global: true, packIds,
        expectedRevision: dictionary.value.revision, requestId: api.id()
      });
      const d = res.presetDelta ?? {};
      let msg;
      if (mode === 'remove') {
        msg = d.removed > 0
          ? `${t('presetRemoved')}: −${d.removed} ${t('presetRemovedUnit')}${d.keptEdited ? ` (${d.keptEdited} ${t('presetKeptEditedUnit')})` : ''}`
          : (d.keptEdited ? `${t('presetNothingToRemove')} (${d.keptEdited} ${t('presetKeptEditedUnit')})` : t('presetNothingToRemove'));
      } else {
        const parts = [];
        if (d.added) parts.push(`+${d.added} ${t('addedUnit')}`);
        if (d.merged) parts.push(`${d.merged} ${t('mergedUnit')}`);
        msg = parts.length ? `${t('presetInstalled')}: ${parts.join(', ')}` : t('presetAlreadyInstalled');
      }
      setPresetNotice(msg);
      setNotice(msg);
      if (res.journalId) setUndoTarget({ journalId: res.journalId, scope: { global: true } });
      setSelectedPacks([]);
      setRefresh(v => v + 1);
    }

    async function rollbackAudit(auditId) {
      await api.call('audit', { operation: 'rollback', auditId, requestId: api.id() });
      setNotice(t('rolledBack')); setRefresh(v => v + 1);
    }

    const scopeOf = entry => entry.scope?.global ? { global: true } : { projectId: entry.scope.projectId };
    async function mutateEntry(entryScope, operation, extra = {}, rememberUndo = false) {
      const result = await api.call('dictionary', {
        operation, ...entryScope, includeGlobal: projectId !== '@global',
        expectedRevision: dictionary.value.revision, requestId: api.id(), ...extra
      });
      setUndoTarget(rememberUndo && result.journalId ? { journalId: result.journalId, scope: entryScope } : null);
      setRefresh(v => v + 1);
      return result;
    }

    async function approveAllPending(items) {
      const byScope = new Map();
      for (const item of items) {
        const key = item.scope?.global ? '@global' : item.scope.projectId;
        const list = byScope.get(key) ?? []; list.push(item.id); byScope.set(key, list);
      }
      let rev = dictionary.value.revision;
      for (const [key, ids] of byScope) {
        const target = key === '@global' ? { global: true } : { projectId: key };
        const result = await api.call('dictionary', { operation: 'review', ...target, expectedRevision: rev, requestId: api.id(), ids, status: 'confirmed' });
        rev = result.revision;
      }
      setRefresh(v => v + 1);
    }

    const active = Boolean(job && ['queued', 'running'].includes(job.status));
    const auditRunning = active || startingAudit;
    useTicker(auditRunning, 1000);

    const value = status.value;
    if (!value || !settings) {
      return h('div', { className: 'lv-root' }, h(SettingsStyle),
        h('p', { role: status.error ? 'alert' : 'status', title: status.error || undefined }, status.error ? summarize(status.error, t) : t('loading')),
        h('button', { type: 'button', onClick: () => setRefresh(v => v + 1) }, t('refresh')));
    }

    const entries = dictionary.value?.entries ?? [];
    const q = search.trim().toLocaleLowerCase();
    const matchesSearch = entry => !q || [entry.canonical, ...entry.aliases].some(term => term.toLocaleLowerCase().includes(q));
    const confirmed = entries.filter(entry => entry.status === 'confirmed' && matchesSearch(entry));
    const pending = entries.filter(entry => entry.status === 'pending');
    const disabled = entries.filter(entry => entry.status === 'rejected');
    const provider = value.providers.find(item => item.id === settings.providerId);
    const lastAudit = value.audits?.[0] ?? null;

    const groupedModels = new Map();
    for (const item of value.models ?? []) {
      const group = groupedModels.get(item.provider) ?? { label: item.providerName ?? item.provider, items: [] };
      group.items.push(item); groupedModels.set(item.provider, group);
    }
    const hasCurrentModel = (value.models ?? []).some(item => `${item.provider}::${item.id}` === modelKey);

    const progressLabel = () => {
      const p = job?.progress;
      if (!p || p.phase === 'reading') return t('auditReading');
      if (p.phase === 'applying') return t('auditApplying');
      return `${t('auditRunning')} ${p.batch}/${p.batches || 1}${p.found ? ` · +${p.found}` : ''}`;
    };

    return h('div', { className: 'lv-root lv-stack' }, h(SettingsStyle),
      h('div', { className: 'lv-topbar' },
        h('div', { className: 'lv-row' },
          h('h3', { style: { fontSize: 15, fontWeight: 600 } }, t('title')),
          h('span', { className: `lv-chip ${value.engine.ready ? 'lv-chip-ok' : 'lv-chip-err'}`, role: 'status' },
            h('span', { className: `lv-dot${value.engine.ready ? '' : ' lv-dot--warn'}` }),
            t(value.engine.ready ? 'modelReady' : 'modelMissing'))),
        h('div', { className: 'lv-row' },
          h('select', { className: 'lv-select-compact', value: settings.language, 'aria-label': t('language'), disabled: busy, onChange: e => perform(() => patchSettings({ language: e.target.value })) },
            ...(provider?.languages ?? ['ru', 'en', 'auto']).map(language => h('option', { key: language, value: language }, dictionaries.en[language] ? t(language) : language))),
          h('select', { className: 'lv-select-compact', value: settings.hotkey ?? 'option', 'aria-label': t('hotkey'), title: t('hotkeyHint'), disabled: busy, onChange: e => perform(() => patchSettings({ hotkey: e.target.value })) },
            h('option', { value: 'option' }, t('hotkeyOption')),
            h('option', { value: 'right-option' }, t('hotkeyRightOption')),
            h('option', { value: 'double-option' }, t('hotkeyDoubleOption')),
            h('option', { value: 'right-cmd' }, t('hotkeyRightCmd')),
            h('option', { value: 'alt-space' }, t('hotkeyAltSpace')),
            h('option', { value: 'ctrl-shift-space' }, t('hotkeyCtrlShiftSpace')),
            h('option', { value: 'off' }, t('hotkeyOff'))),
          h('button', { type: 'button', className: 'lv-ghost', onClick: () => setRefresh(v => v + 1), disabled: busy }, t('refresh')))),
      (error || dictionary.error) && h('p', { className: 'lv-alert', role: 'alert' }, error || dictionary.error),
      notice && h('p', { role: 'status', className: 'lv-banner' }, notice),

      value.analytics && (() => {
        const an = value.analytics;
        const totals = an.totals ?? { dictations: 0, seconds: 0, words: 0, fixes: 0, avgRtfx: null, avgPolishMs: null };
        const allDays = an.byDay ?? [];
        const daysWindow = statsRange === '7d' ? allDays.slice(-7) : statsRange === '30d' ? allDays.slice(-30) : allDays;
        const maxDaySec = Math.max(1, ...daysWindow.map(d => d.seconds || 0));
        const activeDay = selectedDay ? daysWindow.find(d => d.date === selectedDay) : null;
        const modelsUsed = an.byModel ?? [];
        const totalModelSec = Math.max(1, modelsUsed.reduce((s, m) => s + (m.seconds || 0), 0));
        const modelColors = ['#4176e6', '#16a34a', '#9333ea', '#d97706', '#0891b2'];
        const activeModelStat = selectedModelStat ? modelsUsed.find(m => m.modelId === selectedModelStat) : null;
        const recentLat = (an.recent ?? []).filter(r => r.sttMs !== null || r.polishMs !== null).slice(0, 12).reverse();
        const maxLatMs = Math.max(200, ...recentLat.map(r => (r.sttMs ?? 0) + (r.polishMs ?? 0)));
        const activeLat = selectedLatencyIdx !== null ? recentLat[selectedLatencyIdx] : null;
        const topFixes = an.topFixes ?? [];
        const activeSttName = value.catalog?.find(m => m.id === (settings.sttModelId ?? 'whisper-turbo'))?.name ?? settings.sttModelId ?? 'whisper-turbo';
        return h('section', { className: 'lv-card' },
          h('div', { className: 'lv-card-head' },
            h('div', { className: 'lv-card-head-main' },
              h('h4', { className: 'lv-card-title' }, t('statsSection'), totals.dictations > 0 && h('span', { className: 'lv-chip' }, `${totals.dictations} ${t('dictationsUnit')}`)),
              h('p', { className: 'lv-card-sub' }, t('statsSubtitle'))),
            totals.dictations > 0 && h(Segmented, {
              value: statsRange, disabled: false,
              options: [{ value: '7d', label: t('statsRange7d') }, { value: '30d', label: t('statsRange30d') }, { value: 'all', label: t('statsRangeAll') }],
              onChange: next => { setStatsRange(next); setSelectedDay(null); }
            })),
          h('div', { className: 'lv-card-body' },
            totals.dictations === 0
              ? h('p', { className: 'lv-help' }, t('statsEmpty'))
              : h(React.Fragment, null,
                h('div', { className: 'lv-kpi-grid' },
                  h('div', { className: 'lv-kpi' },
                    h('span', { className: 'lv-kpi-label' }, t('statsDictatedTime')),
                    h('span', { className: 'lv-kpi-val' }, formatDurationShort(totals.seconds)),
                    h('span', { className: 'lv-kpi-sub' }, `${totals.dictations} ${t('dictationsUnit')}`)),
                  h('div', { className: 'lv-kpi' },
                    h('span', { className: 'lv-kpi-label' }, t('statsWords')),
                    h('span', { className: 'lv-kpi-val' }, String(totals.words ?? 0)),
                    h('span', { className: 'lv-kpi-sub' }, activeSttName)),
                  h('div', { className: 'lv-kpi' },
                    h('span', { className: 'lv-kpi-label' }, t('statsAutoFixes')),
                    h('span', { className: 'lv-kpi-val' }, String(totals.fixes ?? 0)),
                    h('span', { className: 'lv-kpi-sub' }, `${confirmed.length} ${t('dictionary').toLowerCase()}`)),
                  h('div', { className: 'lv-kpi' },
                    h('span', { className: 'lv-kpi-label' }, t('statsSpeed')),
                    h('span', { className: 'lv-kpi-val' }, totals.avgRtfx ? `${totals.avgRtfx}×` : '—'),
                    h('span', { className: 'lv-kpi-sub' }, totals.avgPolishMs ? `LLM ~${totals.avgPolishMs} ms` : (settings.postProcess?.mode && settings.postProcess.mode !== 'off' ? `${settings.postProcess.model}` : t('ppOff'))))),
                daysWindow.length > 0 && h('div', { className: 'lv-chart-box' },
                  h('div', { className: 'lv-chart-title' },
                    h('span', null, t('statsDailyChart')),
                    activeDay && h('button', { type: 'button', className: 'lv-ghost', style: { padding: '2px 6px', fontSize: 11 }, onClick: () => setSelectedDay(null) }, t('statsClearSelection'))),
                  h('div', { className: 'lv-bar-chart' },
                    ...daysWindow.map(day => {
                      const pct = Math.max(8, Math.round(((day.seconds || 0) / maxDaySec) * 100));
                      const isSel = selectedDay === day.date;
                      const lbl = day.date.slice(5);
                      return h('button', {
                        key: day.date, type: 'button', className: 'lv-bar-col', 'data-selected': isSel ? 'true' : 'false',
                        title: `${day.date}: ${formatDurationShort(day.seconds)} · ${day.dictations} ${t('dictationsUnit')} · ${day.words} ${t('statsWords').toLowerCase()}`,
                        onClick: () => setSelectedDay(isSel ? null : day.date)
                      },
                        h('span', { className: 'lv-bar-fill', style: { height: `${pct}%` } }),
                        h('span', { className: 'lv-bar-lbl' }, lbl));
                    })),
                  activeDay && h('div', { className: 'lv-row lv-between', style: { paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14))' } },
                    h('span', { className: 'lv-help' }, `${t('statsDayDetail')} ${activeDay.date}: ${formatDurationShort(activeDay.seconds)} · ${activeDay.dictations} ${t('dictationsUnit')} · ${activeDay.words} ${t('statsWords').toLowerCase()} · ${activeDay.fixes} ${t('fixesUnit')}`),
                    h('span', { className: 'lv-chip' }, Object.keys(activeDay.models ?? {}).join(', ')))),
                modelsUsed.length > 0 && h('div', { className: 'lv-chart-box' },
                  h('div', { className: 'lv-chart-title' },
                    h('span', null, t('statsModelsChart')),
                    activeModelStat && h('span', { className: 'lv-muted' }, `${activeModelStat.modelId}: ${formatDurationShort(activeModelStat.seconds)} · ${activeModelStat.dictations} ${t('dictationsUnit')}${activeModelStat.avgRtfx ? ` · ${activeModelStat.avgRtfx}×` : ''}`)),
                  h('div', { className: 'lv-seg-bar' },
                    ...modelsUsed.map((m, idx) => h('button', {
                      key: m.modelId, type: 'button', className: 'lv-seg-part',
                      style: { width: `${Math.max(4, Math.round((m.seconds / totalModelSec) * 100))}%`, background: modelColors[idx % modelColors.length] },
                      title: `${m.modelId}: ${formatDurationShort(m.seconds)} (${m.dictations})`,
                      onClick: () => setSelectedModelStat(selectedModelStat === m.modelId ? null : m.modelId)
                    }))),
                  h('div', { className: 'lv-row' },
                    ...modelsUsed.map((m, idx) => h('button', {
                      key: m.modelId, type: 'button', className: 'lv-ghost', style: { padding: '2px 7px', fontSize: 11.5 },
                      'aria-pressed': selectedModelStat === m.modelId,
                      onClick: () => setSelectedModelStat(selectedModelStat === m.modelId ? null : m.modelId)
                    }, h('span', { className: 'lv-dot', style: { background: modelColors[idx % modelColors.length] } }), `${m.modelId} (${formatDurationShort(m.seconds)})`)))),
                recentLat.length > 0 && h('div', { className: 'lv-chart-box' },
                  h('div', { className: 'lv-chart-title' },
                    h('span', null, t('statsLatency')),
                    activeLat && h('span', { className: 'lv-muted' }, `${formatDurationShort(activeLat.seconds)} → STT ${activeLat.sttMs ?? 0}ms${activeLat.polishMs ? ` + LLM ${activeLat.polishMs}ms (${activeLat.polishMode ?? ''})` : ''}`)),
                  h('div', { className: 'lv-bar-chart', style: { height: 54 } },
                    ...recentLat.map((item, idx) => {
                      const sttH = Math.max(3, Math.round(((item.sttMs ?? 0) / maxLatMs) * 100));
                      const polH = item.polishMs ? Math.max(3, Math.round((item.polishMs / maxLatMs) * 100)) : 0;
                      const isSel = selectedLatencyIdx === idx;
                      return h('button', {
                        key: item.dictationId, type: 'button', className: 'lv-bar-col', 'data-selected': isSel ? 'true' : 'false',
                        title: `STT ${item.sttMs ?? 0}ms${item.polishMs ? ` + Cleanup ${item.polishMs}ms` : ''} (${item.modelId})`,
                        onClick: () => setSelectedLatencyIdx(isSel ? null : idx)
                      },
                        polH > 0 && h('span', { style: { width: '100%', maxWidth: 16, height: `${polH}%`, background: '#d97706', borderRadius: '3px 3px 0 0' } }),
                        h('span', { style: { width: '100%', maxWidth: 16, height: `${sttH}%`, background: '#4176e6', borderRadius: polH ? '0 0 2px 2px' : '3px 3px 2px 2px' } }));
                    }))),
                topFixes.length > 0 && h('div', { className: 'lv-chart-box' },
                  h('div', { className: 'lv-chart-title' }, h('span', null, t('statsTopFixes'))),
                  h('div', { className: 'lv-row' },
                    ...topFixes.slice(0, 8).map(fix => h('button', {
                      key: fix.term, type: 'button', className: 'lv-chip', style: { cursor: 'pointer' },
                      onClick: () => setSearch(fix.term)
                    }, `${fix.term} ×${fix.count}`)))))));
      })(),

      Array.isArray(value.catalog) && value.catalog.length > 0 && (() => {
        const activeModelId = settings.sttModelId ?? 'whisper-turbo';
        const selectedModel = value.catalog.find(m => m.id === activeModelId) ?? value.catalog[0];
        const rt = value.runtime ?? { state: 'cold' };
        const rtChipClass = rt.state === 'warm' ? 'lv-chip lv-chip-ok'
          : rt.state === 'starting' ? 'lv-chip lv-chip-warn'
            : rt.state === 'error' ? 'lv-chip lv-chip-err' : 'lv-chip';
        const rtDotClass = rt.state === 'warm' ? 'lv-dot'
          : rt.state === 'starting' ? 'lv-dot lv-dot--starting'
            : rt.state === 'error' ? 'lv-dot lv-dot--warn' : 'lv-dot lv-dot--cold';
        const rtLabel = rt.state === 'warm'
          ? `${t('runtimeWarm')}${rt.ramMb ? ` · ${rt.ramMb} MB` : ''}`
          : rt.state === 'starting' ? t('runtimeStarting')
            : rt.state === 'error' ? t('runtimeError') : t('runtimeCold');
        const byFamily = new Map();
        for (const item of value.catalog) {
          const grp = byFamily.get(item.family) ?? [];
          grp.push(item); byFamily.set(item.family, grp);
        }
        const familyTitle = fam => fam === 'whisper' ? 'Whisper (whisper.cpp)' : fam === 'parakeet' ? 'Parakeet / Fluid (Apple MLX)' : fam === 'gigaam' ? 'GigaAM (Apple MPS)' : fam;
        const hasEngineOpts = selectedModel?.family === 'whisper' || selectedModel?.capabilities?.boost || selectedModel?.capabilities?.cleanMode || selectedModel?.id === 'gigaam-v2';
        const recText = selectedModel?.recommendedForKey ? t(selectedModel.recommendedForKey) : selectedModel?.recommendedFor;
        return h('section', { className: 'lv-card' },
          h('div', { className: 'lv-card-head' },
            h('div', { className: 'lv-card-head-main' },
              h('h4', { className: 'lv-card-title' }, t('sttSection')),
              h('p', { className: 'lv-card-sub' }, t('sttSubtitle'))),
            h('div', { className: 'lv-row' },
              h('span', { className: rtChipClass, role: 'status' }, h('span', { className: rtDotClass }), rtLabel),
              h('button', { type: 'button', disabled: busy || runtimeBusy || !selectedModel?.installed, onClick: () => runRuntimeAction('prepare', { modelId: activeModelId }, 'runtimeWarm') }, runtimeBusy ? t('runtimeWarming') : t('warmUp')),
              rt.state !== 'cold' && h('button', { type: 'button', className: 'lv-ghost', disabled: busy || runtimeBusy, onClick: () => runRuntimeAction('unload', {}, 'runtimeUnloaded') }, t('unloadRuntime')))),
          h('div', { className: 'lv-card-body' },
            h('div', { className: 'lv-grid-2' },
              h(Field, { label: t('sttModel') },
                h('select', { value: activeModelId, 'aria-label': t('sttModel'), disabled: busy || runtimeBusy, onChange: e => perform(() => patchSettings({ sttModelId: e.target.value })) },
                  ...[...byFamily.entries()].map(([fam, items]) =>
                    h('optgroup', { key: fam, label: familyTitle(fam) },
                      ...items.map(item => h('option', { key: item.id, value: item.id },
                        `${item.name}${item.installed ? '' : ` (${t('missingBadge')})`}`)))))),
              h(Field, { label: t('sttIdleUnload') },
                h('select', { value: String(settings.sttIdleUnloadMs ?? 600000), 'aria-label': t('sttIdleUnload'), disabled: busy, onChange: e => perform(() => patchSettings({ sttIdleUnloadMs: Number(e.target.value) })) },
                  h('option', { value: '120000' }, t('idle2m')),
                  h('option', { value: '300000' }, t('idle5m')),
                  h('option', { value: '600000' }, t('idle10m')),
                  h('option', { value: '1800000' }, t('idle30m')),
                  h('option', { value: '0' }, t('idleNever'))))),
            selectedModel && h('div', { className: 'lv-row' },
              h('span', { className: 'lv-chip' }, selectedModel.speedLabel),
              h('span', { className: 'lv-chip' }, selectedModel.sizeLabel),
              h('span', { className: `lv-chip ${selectedModel.installed ? 'lv-chip-ok' : 'lv-chip-warn'}` }, t(selectedModel.installed ? 'installedBadge' : 'missingBadge')),
              recText && h('span', { className: 'lv-muted' }, recText)),
            hasEngineOpts && h('div', { className: 'lv-subpanel' },
              selectedModel?.family === 'whisper' && h(Toggle, {
                checked: settings.whisperCarryPrompt !== false, disabled: busy, label: t('whisperCarryPrompt'), hint: t('whisperCarryHint'),
                onChange: next => perform(() => patchSettings({ whisperCarryPrompt: next }))
              }),
              selectedModel?.capabilities?.boost && h('div', { className: 'lv-row lv-between' },
                h(Field, { label: t('parakeetMode') },
                  h(Segmented, {
                    value: settings.parakeetDecodeMode ?? 'greedy', disabled: busy || runtimeBusy,
                    options: [{ value: 'greedy', label: t('parakeetGreedy') }, { value: 'beam-boost', label: t('parakeetBeamBoost') }],
                    onChange: next => perform(() => patchSettings({ parakeetDecodeMode: next }))
                  })),
                (settings.parakeetDecodeMode === 'beam-boost') && h(Field, { label: t('parakeetBoostWeight') },
                  h('select', { className: 'lv-select-compact', value: String(settings.parakeetBoostWeight ?? 2.0), 'aria-label': t('parakeetBoostWeight'), disabled: busy, onChange: e => perform(() => patchSettings({ parakeetBoostWeight: Number(e.target.value) })) },
                    ...[1.0, 1.5, 2.0, 2.5, 3.0].map(w => h('option', { key: w, value: String(w) }, String(w)))))),
              selectedModel?.capabilities?.cleanMode && h(Toggle, {
                checked: Boolean(settings.fluidCleanMode), disabled: busy, label: t('fluidCleanMode'),
                onChange: next => perform(() => patchSettings({ fluidCleanMode: next }))
              }),
              selectedModel?.id === 'gigaam-v2' && h(Field, { label: t('gigaamLanguage') },
                h(Segmented, {
                  value: settings.gigaamLanguage ?? 'auto', disabled: busy,
                  options: [{ value: 'auto', label: t('gigaamAuto') }, { value: 'follow', label: t('gigaamFollow') }],
                  onChange: next => perform(() => patchSettings({ gigaamLanguage: next }))
                })))));
      })(),

      settings.postProcess && (() => {
        const pp = settings.postProcess;
        const ppStat = value.postProcessStatus;
        const ollamaModels = ppStat?.ollama?.models ?? [];
        const hasPpModel = ollamaModels.some(m => m.name === pp.model);
        const runningText = ppStat?.ollama?.running?.length
          ? ppStat.ollama.running.map(m => `${m.name}${m.sizeVramMb ? ` · ${m.sizeVramMb} MB` : ''}`).join(', ')
          : null;
        const dshLlmOk = Boolean(ppStat?.dshLlm?.available);
        const llmOk = Boolean(ppStat?.ollama?.available || ppStat?.llamaServer?.available || (pp.backend === 'dsh-llm' && dshLlmOk));
        const backendOptions = [
          { value: 'ollama', label: t('ppBackendOllama') },
          { value: 'llama-server', label: t('ppBackendLlama') },
          ...(dshLlmOk || pp.backend === 'dsh-llm' ? [{ value: 'dsh-llm', label: t('ppBackendDshLlm') }] : [])
        ];
        const modeHintKey = pp.mode === 'light' ? 'ppModeHintLight' : pp.mode === 'clean' ? 'ppModeHintClean' : pp.mode === 'structured' ? 'ppModeHintStructured' : 'ppModeHintOff';
        return h('section', { className: 'lv-card' },
          h('div', { className: 'lv-card-head' },
            h('div', { className: 'lv-card-head-main' },
              h('h4', { className: 'lv-card-title' }, t('superEditSection')),
              h('p', { className: 'lv-card-sub' }, t('superEditDescription'))),
            h('div', { className: 'lv-row' },
              ppStat && h('span', { className: `lv-chip ${llmOk ? 'lv-chip-ok' : 'lv-chip-err'}`, role: 'status' },
                h('span', { className: `lv-dot${llmOk ? '' : ' lv-dot--warn'}` }),
                runningText || t(ppStat.ollama?.available ? 'ollamaReady' : 'ollamaOffline')),
              pp.mode !== 'off' && llmOk && pp.backend !== 'dsh-llm' && h('button', { type: 'button', disabled: busy || runtimeBusy, onClick: () => runRuntimeAction('warmLlm', {}, 'llmWarmed') }, runtimeBusy ? t('llmWarming') : t('warmUpLlm')),
              (runningText || (pp.mode !== 'off' && pp.backend !== 'dsh-llm')) && h('button', { type: 'button', className: 'lv-ghost', disabled: busy || runtimeBusy, onClick: () => runRuntimeAction('unloadLlm', {}, 'llmUnloaded') }, t('unloadLlm')))),
          h('div', { className: 'lv-card-body' },
            h(Field, { label: t('postProcessMode') },
              h(Segmented, {
                value: pp.mode, disabled: busy,
                options: [
                  { value: 'off', label: t('ppOff') },
                  { value: 'light', label: t('ppLight') },
                  { value: 'clean', label: t('ppClean') },
                  { value: 'structured', label: t('ppStructured') }
                ],
                onChange: next => perform(() => patchSettings({ postProcess: { mode: next } }))
              })),
            h('p', { className: 'lv-help' }, t(modeHintKey)),
            pp.mode !== 'off' && h('div', { className: 'lv-subpanel' },
              h('div', { className: 'lv-grid' },
                h(Field, { label: t('postProcessBackend') },
                  h(Segmented, {
                    value: pp.backend, disabled: busy,
                    options: backendOptions,
                    onChange: next => perform(() => patchSettings({ postProcess: { backend: next } }))
                  })),
                pp.backend === 'ollama'
                  ? h(Field, { label: t('postProcessModel') },
                    h('select', { value: pp.model, 'aria-label': t('postProcessModel'), disabled: busy, onChange: e => perform(() => patchSettings({ postProcess: { model: e.target.value } })) },
                      !hasPpModel && pp.model && h('option', { value: pp.model }, pp.model),
                      ...ollamaModels.map(m => h('option', { key: m.name, value: m.name }, `${m.name}${m.sizeMb ? ` · ${m.sizeMb} MB` : ''}`))))
                  : pp.backend === 'dsh-llm'
                    ? h(Field, { label: t('postProcessModel') },
                      h('select', { value: pp.model, 'aria-label': t('postProcessModel'), disabled: busy, onChange: e => perform(() => patchSettings({ postProcess: { model: e.target.value } })) },
                        ![...groupedModels.values()].some(g => g.items.some(i => `${i.provider}::${i.id}` === pp.model)) && pp.model && h('option', { value: pp.model }, pp.model),
                        ...[...groupedModels.entries()].map(([provId, group]) =>
                          h('optgroup', { key: provId, label: group.label },
                            ...group.items.map(item => h('option', { key: `${provId}::${item.id}`, value: `${provId}::${item.id}` }, item.name))))))
                    : h(Field, { label: t('postProcessGguf') },
                      h('div', { className: 'lv-row' },
                        h('input', { value: pp.ggufPath ?? '', style: { flex: '1 1 160px' }, onChange: e => setSettings(cur => ({ ...cur, postProcess: { ...cur.postProcess, ggufPath: e.target.value } })) }),
                        h('button', { type: 'button', disabled: busy, onClick: () => perform(() => patchSettings({ postProcess: { ggufPath: pp.ggufPath } })) }, t('save')))),
                pp.backend !== 'dsh-llm' && h(Field, { label: t('postProcessKeepAlive') },
                  h('select', { value: pp.keepAlive, 'aria-label': t('postProcessKeepAlive'), disabled: busy, onChange: e => perform(() => patchSettings({ postProcess: { keepAlive: e.target.value } })) },
                    h('option', { value: '0' }, t('keepAlive0')),
                    h('option', { value: '2m' }, t('keepAlive2m')),
                    h('option', { value: '5m' }, t('keepAlive5m')),
                    h('option', { value: '15m' }, t('keepAlive15m'))))),
              h(Toggle, {
                checked: pp.useChatContext !== false, disabled: busy, label: t('postProcessChatContext'),
                onChange: next => perform(() => patchSettings({ postProcess: { useChatContext: next } }))
              })),
            h('details', { className: 'lv-details' },
              h('summary', null, t('sandboxSection')),
              h('div', { className: 'lv-details-body' },
                h('textarea', { className: 'lv-textarea', value: sandboxInput, placeholder: t('sandboxPlaceholder'), onChange: e => setSandboxInput(e.target.value) }),
                h('div', { className: 'lv-row' },
                  h('button', { type: 'button', className: 'lv-primary', disabled: sandboxBusy || !sandboxInput.trim(), onClick: runSandboxPolish }, sandboxBusy ? t('sandboxRunning') : t('sandboxRun')),
                  sandboxResult && h('span', { className: 'lv-chip' }, `${sandboxResult.latencyMs} ms${sandboxResult.tokensPerSec ? ` · ${sandboxResult.tokensPerSec} tok/s` : ''}${sandboxResult.fallbackReason ? ` · ${t('sandboxFallback')}: ${sandboxResult.fallbackReason}` : ''}`)),
                sandboxResult && h('p', { className: 'lv-banner' }, sandboxResult.text)))));
      })(),

      (() => {
        const selectedAuditModel = (value.models ?? []).find(item => `${item.provider}::${item.id}` === modelKey);
        const supportedEfforts = Array.isArray(selectedAuditModel?.efforts) ? selectedAuditModel.efforts : [];
        const autoEffortName = supportedEfforts.length ? supportedEfforts[Math.floor((supportedEfforts.length - 1) / 2)]?.name : null;
        const startedTs = job?.startedAt || auditStartedClientAt;
        const activeElapsedSec = startedTs ? Math.max(0, Math.floor((Date.now() - startedTs) / 1000)) : 0;
        const activeModelObj = job?.model ? (value.models ?? []).find(m => m.provider === job.model.provider && m.id === job.model.model) : selectedAuditModel;
        const activeModelTitle = activeModelObj?.name ?? job?.model?.model ?? selectedAuditModel?.name ?? '';
        const rawEffort = job?.reasoningEffort && job.reasoningEffort !== 'auto'
          ? job.reasoningEffort
          : (supportedEfforts.some(e => e.id === effortKey) ? effortKey : '');
        const activeEffortTitle = rawEffort
          ? (activeModelObj?.efforts?.find(e => e.id === rawEffort)?.name ?? rawEffort)
          : (autoEffortName ?? '');
        return h('section', { className: 'lv-card' },
          h('div', { className: 'lv-card-head' },
            h('div', { className: 'lv-card-head-main' },
              h('h4', { className: 'lv-card-title' }, t('audit')),
              h('p', { className: 'lv-card-sub' }, t('auditDescription'))),
            auditRunning
              ? h('span', { className: 'lv-chip lv-chip-warn', role: 'status' }, h('span', { className: 'lv-inline-spin', 'aria-hidden': true }), `${t('auditInProgress')} ${formatClock(activeElapsedSec)}`)
              : value.journal?.remind && h('span', { className: 'lv-chip lv-chip-warn', role: 'status' }, `${value.journal.sinceLastAudit.dictations} ${t('dictationsUnit')}`)),
          h('div', { className: 'lv-card-body' },
            h('div', { className: 'lv-grid-2' },
              h(Field, { label: t('auditModel') },
                h('select', {
                  value: modelKey, 'aria-label': t('auditModel'), disabled: auditRunning,
                  onChange: e => {
                    const nextKey = e.target.value;
                    setModelKey(nextKey);
                    const parsed = parseModel(nextKey);
                    if (parsed?.provider && parsed?.model) void perform(() => patchSettings({ model: parsed }, ''));
                  }
                },
                  !hasCurrentModel && modelKey && h('option', { value: modelKey }, modelKey.replace('::', ' / ')),
                  ...[...groupedModels.entries()].map(([provId, group]) =>
                    h('optgroup', { key: provId, label: group.label },
                      ...group.items.map(item => h('option', { key: `${provId}::${item.id}`, value: `${provId}::${item.id}` }, item.name)))))),
              h(Field, { label: t('auditEffort') },
                supportedEfforts.length > 0
                  ? h('select', { value: supportedEfforts.some(e => e.id === effortKey) ? effortKey : 'auto', 'aria-label': t('auditEffort'), disabled: auditRunning || busy, onChange: e => { setEffortKey(e.target.value); void perform(() => patchSettings({ auditReasoningEffort: e.target.value }, '')); } },
                    h('option', { value: 'auto' }, `${t('effortAuto')}${autoEffortName ? ` (${autoEffortName})` : ''}`),
                    ...supportedEfforts.map(ef => h('option', { key: ef.id, value: ef.id }, ef.name ?? ef.id)))
                  : h('select', { value: 'auto', 'aria-label': t('auditEffort'), disabled: true },
                    h('option', { value: 'auto' }, t('effortFixed'))))),
            h(Field, { label: t('auditScope') },
              h(Segmented, {
                value: auditScope, disabled: auditRunning,
                options: [
                  { value: 'new', label: settings.lastAuditAt ? t('scopeNew') : t('scopeNewFirst') },
                  { value: '30d', label: t('scope30d') },
                  { value: 'all', label: t('scopeAll') },
                  { value: 'selected', label: t('scopeSelected') }
                ],
                onChange: next => void loadSessionsIfNeeded(next)
              })),
            auditScope === 'selected' && h('div', { className: 'lv-sessions' },
              !sessionsList ? h('p', { className: 'lv-help' }, t('loading'))
                : !sessionsList.length ? h('p', { className: 'lv-help' }, t('noSessions'))
                  : sessionsList.map(item => h('label', { key: item.id },
                    h('input', { type: 'checkbox', checked: selectedSessions.includes(item.id), onChange: e => { setEstimate(null); setSelectedSessions(ids => e.target.checked ? [...new Set([...ids, item.id])] : ids.filter(id => id !== item.id)); } }),
                    h('span', null, item.title || item.id, h('small', null, `${item.projectTitle} · ${formatDate(item.createdAt)}`))))),
            h('div', { className: 'lv-row lv-between' },
              h('div', { className: 'lv-row' },
                h('button', { type: 'button', className: 'lv-primary', disabled: busy || auditRunning || !modelKey || (auditScope === 'selected' && !selectedSessions.length), onClick: () => perform(startAudit) },
                  auditRunning && h('span', { className: 'lv-inline-spin', 'aria-hidden': true }),
                  auditRunning ? t('auditInProgress') : t('startAudit')),
                active
                  ? h('button', { type: 'button', onClick: () => perform(async () => setJob(await api.call('audit', { operation: 'cancel', jobId: job.id }))) }, t('stopAudit'))
                  : h('button', { type: 'button', title: t('estimateHint'), disabled: busy || startingAudit || estimating || (auditScope === 'selected' && !selectedSessions.length), onClick: runEstimate }, estimating ? t('estimating') : t('estimate'))),
              estimate && !auditRunning && h('span', { className: 'lv-chip lv-chip-ok' }, `${estimate.sessions} ${t('sessionsUnit')} · ${estimate.dictations} ${t('dictationsUnit')} · ${estimate.batches} ${t('batchesUnit')} · ${formatTokens(estimate.tokens)} ${t('tokensUnit')} · ${t('zeroCostNote')}`)),
            !auditRunning && !estimate && h('p', { className: 'lv-help' }, t('estimateHint')),
            auditRunning && h('div', { role: 'status', className: 'lv-banner lv-banner--info' },
              h('div', { className: 'lv-row lv-between' },
                h('div', { className: 'lv-row' },
                  h('span', { className: 'lv-inline-spin', 'aria-hidden': true }),
                  h('strong', null, startingAudit && !active ? t('auditStarting') : progressLabel())),
                h('div', { className: 'lv-row' },
                  activeModelTitle && h('span', { className: 'lv-chip' }, `${activeModelTitle}${activeEffortTitle ? ` · ${activeEffortTitle}` : ''}`),
                  h('span', { className: 'lv-chip' }, formatClock(activeElapsedSec)))),
              h('div', { className: 'lv-progress-track', 'aria-hidden': true }, h('div', { className: 'lv-progress-fill' }))),
            job && !auditRunning && job.error && h('p', { role: 'alert', className: 'lv-alert' }, job.error.message),
            lastAudit && h('div', { className: 'lv-subpanel' },
              h('div', { className: 'lv-row lv-between' },
                h('span', { className: 'lv-help' }, auditSummaryText(lastAudit)),
                lastAudit.journalId && !lastAudit.undone && h('button', { type: 'button', className: 'lv-ghost', disabled: busy || auditRunning, onClick: () => perform(() => rollbackAudit(lastAudit.id)) }, t('rollbackAudit')),
                lastAudit.undone && h('span', { className: 'lv-chip' }, t('rolledBack')))),
            h('details', { className: 'lv-details' },
              h('summary', null, t('advanced')),
              h('div', { className: 'lv-details-body' },
                h('div', { className: 'lv-grid' },
                  h(Field, { label: t('recognizer') },
                    h('select', { value: settings.providerId, 'aria-label': t('recognizer'), disabled: busy, onChange: e => { const next = value.providers.find(p => p.id === e.target.value); const nextLang = next.languages.includes(settings.language) ? settings.language : next.languages[0]; perform(() => patchSettings({ providerId: next.id, language: nextLang })); } },
                      ...value.providers.map(item => h('option', { key: item.id, value: item.id }, item.name)))),
                  h(Field, { label: t('tokenBudget') },
                    h('div', { className: 'lv-row' },
                      h('input', { type: 'number', min: 5000, max: 2000000, step: 10000, style: { flex: '1 1 120px' }, value: settings.auditTokenBudget ?? 400000, onChange: e => setSettings(cur => ({ ...cur, auditTokenBudget: Number(e.target.value) })) }),
                      h('button', { type: 'button', disabled: busy, onClick: () => perform(() => patchSettings({ auditTokenBudget: settings.auditTokenBudget })) }, t('save'))))),
                h(Toggle, {
                  checked: settings.keepDictationLog !== false, disabled: busy, label: t('keepJournal'),
                  onChange: next => perform(() => patchSettings({ keepDictationLog: next }))
                }),
                h('div', { className: 'lv-row lv-between' },
                  h('span', { className: 'lv-muted' }, `${t('journalSegments')}: ${value.journal?.segments ?? 0}`),
                  h('button', { type: 'button', className: 'lv-ghost', disabled: busy || !(value.journal?.segments > 0), onClick: () => perform(async () => { await api.call('journal', { operation: 'clear' }); setNotice(t('journalCleared')); setRefresh(v => v + 1); }) }, t('clearJournal'))),
                h('p', { className: 'lv-help' }, t('privacyNote'))))));
      })(),

      pending.length > 0 && h('section', { className: 'lv-card' },
        h('div', { className: 'lv-card-head' },
          h('h4', { className: 'lv-card-title' }, t('reviewSection'), h('span', { className: 'lv-chip lv-chip-warn' }, pending.length)),
          h('button', { type: 'button', className: 'lv-primary', disabled: busy, onClick: () => perform(() => approveAllPending(pending)) }, t('approveAll'))),
        h('div', { className: 'lv-card-body' },
          h('div', { className: 'lv-list' },
            ...pending.map(entry => {
              const snippet = entrySnippet(entry);
              return h('div', { className: 'lv-item', key: entry.id },
                h('div', { className: 'lv-item-main' },
                  h('div', { className: 'lv-item-line' },
                    h('strong', null, entry.canonical),
                    entry.aliases.length > 0 && h('span', { className: 'lv-muted' }, `← ${entry.aliases.join(', ')}`)),
                  snippet && h('span', { className: 'lv-help' }, snippet)),
                h('div', { className: 'lv-item-actions' },
                  h('button', { type: 'button', className: 'lv-icon-btn', title: t('approve'), 'aria-label': t('approve'), disabled: busy, onClick: () => perform(() => mutateEntry(scopeOf(entry), 'review', { ids: [entry.id], status: 'confirmed' })) }, h(ControlIcon, { kind: 'check' })),
                  h('button', { type: 'button', className: 'lv-icon-btn', title: t('reject'), 'aria-label': t('reject'), disabled: busy, onClick: () => perform(() => mutateEntry(scopeOf(entry), 'review', { ids: [entry.id], status: 'rejected' })) }, h(ControlIcon, { kind: 'close' }))));
            })))),

      (() => {
        const projectTitles = new Map((value.projects ?? []).map(p => [p.id, p.title]));
        const projectScopedCount = entries.filter(e => e.status === 'confirmed' && !e.scope?.global).length;
        const presetPacks = Array.isArray(value.presetPacks) ? value.presetPacks : [];
        const isRu = t('dictionary') === 'Словарь';
        return h('section', { className: 'lv-card' },
          h('div', { className: 'lv-card-head' },
            h('div', { className: 'lv-card-head-main' },
              h('h4', { className: 'lv-card-title' }, t('dictionary'), h('span', { className: 'lv-chip' }, confirmed.length)),
              h('p', { className: 'lv-card-sub' }, t('dictionarySubtitle'))),
            h('div', { className: 'lv-row' },
              projectScopedCount > 0 && h('button', {
                type: 'button', className: 'lv-ghost', disabled: busy || !dictionary.value,
                onClick: () => perform(async () => {
                  await api.call('dictionary', { operation: 'shareAll', global: true, expectedRevision: dictionary.value.revision, requestId: api.id() });
                  setNotice(t('shareAllDone')); setRefresh(v => v + 1);
                })
              }, `${t('shareAllBtn')} (${projectScopedCount})`),
              h('select', { className: 'lv-select-compact', value: projectId, 'aria-label': t('project'), onChange: e => setProjectId(e.target.value) },
                h('option', { value: '@all' }, t('scopeAllTerms')),
                h('option', { value: '@global' }, t('scopeSharedOnly')),
                ...value.projects.map(project => h('option', { key: project.id, value: project.id }, project.title))),
              h('input', { type: 'search', value: search, placeholder: t('search'), 'aria-label': t('search'), style: { width: 165 }, onChange: e => setSearch(e.target.value) }))),
          h('div', { className: 'lv-card-body' },
            h('div', { className: 'lv-quick-add' },
              h('input', { value: canonical, maxLength: 120, placeholder: t('canonical'), 'aria-label': t('canonical'), onChange: e => setCanonical(e.target.value) }),
              h('input', { value: aliases, maxLength: 1200, placeholder: t('aliases'), 'aria-label': t('aliases'), onChange: e => setAliases(e.target.value) }),
              h('button', {
                type: 'button', className: 'lv-primary', disabled: busy || !canonical.trim() || !dictionary.value,
                onClick: () => perform(async () => {
                  const list = aliases.split(',').map(v => v.trim()).filter(Boolean);
                  await mutateEntry(scope, 'add', { candidates: [{ canonical: canonical.trim(), aliases: list, kind: list.length ? 'correction' : 'term' }] });
                  setCanonical(''); setAliases('');
                })
              }, t('addTerm'))),
            undoTarget && h('div', { className: 'lv-row lv-between lv-banner' },
              h('span', { className: 'lv-help' }, t('saved')),
              h('button', { type: 'button', disabled: busy, onClick: () => perform(() => mutateEntry(undoTarget.scope, 'undo', { journalId: undoTarget.journalId })) }, t('undo'))),
            confirmed.length > 0
              ? h('div', { className: 'lv-list' },
                ...confirmed.map(entry => {
                  const isGlobal = Boolean(entry.scope?.global);
                  const projLabel = !isGlobal ? (projectTitles.get(entry.scope?.projectId) ?? t('scopeBadgeProject')) : t('scopeBadgeShared');
                  const isEditing = editingId === entry.id;
                  const canToggleScope = !isGlobal || (!isGlobalView && projectId);
                  const target = isGlobal ? { projectId } : { global: true };
                  return h('div', { className: 'lv-item', key: entry.id },
                    isEditing
                      ? h('div', { className: 'lv-row', style: { flex: 1 } },
                        h('input', { value: editCanonical, maxLength: 120, style: { width: 150 }, onChange: e => setEditCanonical(e.target.value) }),
                        h('input', { value: editAliases, maxLength: 1200, placeholder: t('editAliasesPlaceholder'), style: { flex: 1 }, onChange: e => setEditAliases(e.target.value) }),
                        h('button', {
                          type: 'button', className: 'lv-primary', disabled: busy || !editCanonical.trim(),
                          onClick: () => perform(async () => {
                            const list = editAliases.split(',').map(v => v.trim()).filter(Boolean);
                            await mutateEntry(scopeOf(entry), 'update', { id: entry.id, canonical: editCanonical.trim(), aliases: list });
                            setEditingId(null);
                          })
                        }, t('save')),
                        h('button', { type: 'button', className: 'lv-ghost', onClick: () => setEditingId(null) }, t('cancelEdit')))
                      : h(React.Fragment, null,
                        h('div', { className: 'lv-item-main' },
                          h('div', { className: 'lv-item-line' },
                            h('strong', null, entry.canonical),
                            entry.aliases.length > 0 && h('span', { className: 'lv-muted' }, `← ${entry.aliases.join(', ')}`))),
                        h('div', { className: 'lv-item-actions' },
                          h('button', {
                            type: 'button', className: 'lv-scope-btn', 'data-shared': isGlobal ? 'true' : 'false',
                            title: isGlobal ? t('shareGlobal') : t('makeGlobal'),
                            'aria-label': isGlobal ? t('shareGlobal') : t('makeGlobal'),
                            disabled: busy || !canToggleScope,
                            onClick: () => perform(() => mutateEntry(scopeOf(entry), 'move', { ids: [entry.id], targetScope: target }))
                          }, h(ControlIcon, { kind: 'globe' }), projLabel),
                          h('button', {
                            type: 'button', className: 'lv-icon-btn', title: t('editTerm'), 'aria-label': t('editTerm'), disabled: busy,
                            onClick: () => { setEditingId(entry.id); setEditCanonical(entry.canonical); setEditAliases(entry.aliases.join(', ')); }
                          }, h(ControlIcon, { kind: 'edit' })),
                          h('button', { type: 'button', className: 'lv-icon-btn', title: t('disableTerm'), 'aria-label': t('disableTerm'), disabled: busy, onClick: () => perform(() => mutateEntry(scopeOf(entry), 'review', { ids: [entry.id], status: 'rejected' }, true)) }, h(ControlIcon, { kind: 'close' })))));
                }))
              : h('p', { className: 'lv-help' }, t('empty')),
            presetPacks.length > 0 && (() => {
              const activePacksCount = presetPacks.filter(p => (p.installedCount ?? 0) > 0).length;
              const totalInstalledPresetTerms = presetPacks.reduce((s, p) => s + (p.installedCount ?? 0), 0);
              const totalRemovablePresetTerms = presetPacks.reduce((s, p) => s + (p.removableCount ?? 0), 0);
              const selectedValid = selectedPacks.filter(id => presetPacks.some(p => p.id === id));
              const selectedRemovable = presetPacks.filter(p => selectedValid.includes(p.id)).reduce((s, p) => s + (p.removableCount ?? 0), 0);
              const togglePack = id => setSelectedPacks(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
              return h('details', { className: 'lv-details', open: presetsOpen || undefined, onToggle: e => setPresetsOpen(Boolean(e.currentTarget?.open)) },
                h('summary', null, `${t('presetsSection')} · ${t('presetsSummaryActive')} ${activePacksCount}/${presetPacks.length}${totalInstalledPresetTerms ? ` (${totalInstalledPresetTerms})` : ''}`),
                h('div', { className: 'lv-details-body' },
                  h('p', { className: 'lv-help' }, t('presetsHint')),
                  presetNotice && h('p', { role: 'status', className: 'lv-banner' }, presetNotice),
                  h('div', { className: 'lv-row lv-between' },
                    h('div', { className: 'lv-row' },
                      h('button', {
                        type: 'button', className: 'lv-primary', disabled: busy || !dictionary.value,
                        onClick: () => perform(() => applyPresets(selectedValid.length ? selectedValid : 'all', 'install'))
                      }, selectedValid.length ? `${t('installSelectedPresets')} (${selectedValid.length})` : t('installAllPresets')),
                      (selectedValid.length ? selectedRemovable > 0 : totalRemovablePresetTerms > 0) && h('button', {
                        type: 'button', disabled: busy || !dictionary.value,
                        onClick: () => perform(() => applyPresets(selectedValid.length ? selectedValid : 'all', 'remove'))
                      }, selectedValid.length ? `${t('removeSelectedPresets')} (${selectedValid.length})` : t('removeAllPresets'))),
                    selectedValid.length > 0 && h('button', { type: 'button', className: 'lv-ghost', onClick: () => setSelectedPacks([]) }, t('clearSelection'))),
                  h('div', { className: 'lv-preset-grid' },
                    ...presetPacks.map(pack => {
                      const inst = pack.installedCount ?? 0;
                      const rem = pack.removableCount ?? 0;
                      const ed = pack.editedCount ?? 0;
                      const isFull = inst >= pack.count && pack.count > 0;
                      const isPartial = inst > 0 && !isFull;
                      const isSel = selectedValid.includes(pack.id);
                      const statusChipClass = isFull ? 'lv-chip lv-chip-ok' : isPartial ? 'lv-chip lv-chip-warn' : 'lv-chip';
                      const statusText = isFull ? `${t('packInstalled')} · ${inst}/${pack.count}` : isPartial ? `${t('packPartial')} · ${inst}/${pack.count}` : `${pack.count}`;
                      return h('div', { className: 'lv-preset-card', key: pack.id, 'data-installed': inst > 0 ? 'true' : 'false', 'data-selected': isSel ? 'true' : 'false' },
                        h('div', null,
                          h('div', { className: 'lv-row lv-between' },
                            h('label', { className: 'lv-preset-check' },
                              h('input', { type: 'checkbox', checked: isSel, onChange: () => togglePack(pack.id) }),
                              h('strong', { style: { fontSize: 12.5 } }, isRu ? (pack.nameRu || pack.name) : pack.name)),
                            h('span', { className: statusChipClass }, statusText)),
                          h('p', { className: 'lv-help', style: { marginTop: 5 } }, isRu ? (pack.descriptionRu || pack.description) : pack.description),
                          ed > 0 && h('span', { className: 'lv-muted', style: { display: 'inline-block', marginTop: 4, fontSize: 11 } }, `${ed} ${t('packEdited')}`)),
                        h('div', { className: 'lv-row' },
                          !isFull && h('button', {
                            type: 'button', style: { flex: 1 }, disabled: busy || !dictionary.value,
                            onClick: () => perform(() => applyPresets([pack.id], 'install'))
                          }, t('installPack')),
                          rem > 0 && h('button', {
                            type: 'button', className: isFull ? '' : 'lv-ghost', style: isFull ? { flex: 1 } : undefined,
                            disabled: busy || !dictionary.value,
                            onClick: () => perform(() => applyPresets([pack.id], 'remove'))
                          }, t('removePack'))));
                    }))));
            })(),
            h('details', { className: 'lv-details' },
              h('summary', null, t('contextSection')),
              h('div', { className: 'lv-details-body' },
                h('p', { className: 'lv-help' }, t(isGlobalView ? 'contextGlobalHint' : 'contextProjectHint')),
                h('textarea', { className: 'lv-textarea', maxLength: 400, value: contextDraft, placeholder: t('contextPlaceholder'), 'aria-label': t('contextSection'), onChange: e => setContextDraft(e.target.value) }),
                h('div', { className: 'lv-row' },
                  h('button', { type: 'button', disabled: busy || !dictionary.value, onClick: () => perform(() => mutateEntry(scope, 'context', { context: contextDraft.trim() || null })) }, t('saveContext'))))),
            disabled.length > 0 && h('details', { className: 'lv-details' },
              h('summary', null, `${t('disabledSection')} (${disabled.length})`),
              h('div', { className: 'lv-list', style: { marginTop: 8 } },
                ...disabled.map(entry => h('div', { className: 'lv-item', key: entry.id },
                  h('span', { className: 'lv-muted' }, entry.canonical),
                  h('button', { type: 'button', className: 'lv-ghost', disabled: busy, onClick: () => perform(() => mutateEntry(scopeOf(entry), 'review', { ids: [entry.id], status: 'confirmed' })) }, t('restoreTerm'))))))));
      })());
  }

  return { Settings, settingsCss };
}

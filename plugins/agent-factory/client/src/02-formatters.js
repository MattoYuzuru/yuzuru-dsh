    // -------------------------------------------------------------------------
    // Pure Formatting, Progress, ETA, Auto-Routing Preview & Copy Helpers
    // -------------------------------------------------------------------------

    function tpl(str, vars = {}) {
      let out = String(str ?? '');
      for (const [k, v] of Object.entries(vars)) {
        out = out.replaceAll(`{${k}}`, String(v ?? ''));
      }
      return out;
    }

    function fmtUsd(val) {
      if (val === null || val === undefined || !Number.isFinite(val)) return '—';
      if (val === 0) return '$0.00';
      if (val < 0.0001) return '<$0.0001';
      return `$${val.toFixed(val < 0.1 ? 4 : 2)}`;
    }

    function fmtTokens(n) {
      if (!Number.isFinite(n) || n <= 0) return '0';
      if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
      if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
      return String(Math.round(n));
    }

    function fmtDuration(ms, lang = 'ru') {
      if (!Number.isFinite(ms) || ms <= 0) return lang === 'ru' ? '0с' : '0s';
      const totalSec = Math.round(ms / 1000);
      const secUnit = lang === 'ru' ? 'с' : 's';
      const minUnit = lang === 'ru' ? 'м' : 'm';
      const hrUnit = lang === 'ru' ? 'ч' : 'h';
      if (totalSec < 60) return `${totalSec}${secUnit}`;
      const totalMin = Math.floor(totalSec / 60);
      const remSec = totalSec % 60;
      if (totalMin < 60) {
        return remSec > 0 ? `${totalMin}${minUnit} ${remSec}${secUnit}` : `${totalMin}${minUnit}`;
      }
      const hrs = Math.floor(totalMin / 60);
      const remMin = totalMin % 60;
      return remMin > 0 ? `${hrs}${hrUnit} ${remMin}${minUnit}` : `${hrs}${hrUnit}`;
    }

    function formatBytes(bytes, lang = 'ru') {
      if (!Number.isFinite(bytes) || bytes < 0) return '—';
      if (bytes < 1024) return `${Math.round(bytes)} ${lang === 'ru' ? 'Б' : 'B'}`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} ${lang === 'ru' ? 'КБ' : 'KB'}`;
      return `${(bytes / (1024 * 1024)).toFixed(2)} ${lang === 'ru' ? 'МБ' : 'MB'}`;
    }

    function fmtCompactHm(totalMinutes, lang = 'ru') {
      const mins = Math.max(1, Math.round(totalMinutes));
      const minUnit = lang === 'ru' ? 'мин' : 'm';
      const minShort = lang === 'ru' ? 'м' : 'm';
      const hrUnit = lang === 'ru' ? 'ч' : 'h';
      if (mins < 60) return lang === 'ru' ? `${mins} ${minUnit}` : `${mins}${minUnit}`;
      const hrs = Math.floor(mins / 60);
      const rem = mins % 60;
      return rem > 0 ? `${hrs}${hrUnit} ${rem}${minShort}` : `${hrs}${hrUnit}`;
    }

    /**
     * Honest calibrated range ETA formatter.
     *  - Returns `null` when completed or no estimate applies (halted/awaiting-approval).
     *  - Returns localized "Estimating…" / "Оцениваем…" when calibrating or missing while active.
     *  - Formats clean ranges like `~12–18 мин` or `~1ч 10м – 1ч 40м` — NEVER fake `~5s` / `~15s`.
     */
    function formatEtaRange(progress, lang = 'ru', status = null) {
      const effectiveStatus = status ?? progress?.status ?? null;
      if (effectiveStatus === 'completed' || progress?.phaseLabel === 'completed') return null;
      if (['blocked', 'failed', 'stopped', 'cancelled', 'paused', 'partial', 'awaiting-approval', 'waiting-user'].includes(effectiveStatus)) {
        return null;
      }
      if (!progress || typeof progress !== 'object') {
        return ['running', 'planning'].includes(effectiveStatus)
          ? (lang === 'ru' ? 'Оцениваем…' : 'Estimating…')
          : null;
      }
      if (progress.confidence === 'none') return null;
      if (progress.confidence === 'calibrating') {
        return lang === 'ru' ? 'Оцениваем…' : 'Estimating…';
      }
      const rem = progress.estimatedRemainingMs;
      const minMs = Number.isFinite(progress.estimatedMinMs) ? progress.estimatedMinMs : null;
      const maxMs = Number.isFinite(progress.estimatedMaxMs) ? progress.estimatedMaxMs : null;

      if (rem == null && minMs == null && maxMs == null) {
        return ['running', 'planning'].includes(effectiveStatus)
          ? (lang === 'ru' ? 'Оцениваем…' : 'Estimating…')
          : null;
      }

      if (minMs !== null && maxMs !== null && maxMs > 0) {
        if (maxMs < 60_000) return lang === 'ru' ? '<1 мин' : '<1m';
        const minM = Math.max(1, Math.round(minMs / 60_000));
        const maxM = Math.max(minM, Math.round(maxMs / 60_000));
        if (minM < 60 && maxM < 60) {
          if (minM === maxM) return lang === 'ru' ? `~${minM} мин` : `~${minM}m`;
          return lang === 'ru' ? `~${minM}–${maxM} мин` : `~${minM}–${maxM}m`;
        }
        if (minM === maxM) return `~${fmtCompactHm(minM, lang)}`;
        return `~${fmtCompactHm(minM, lang)} – ${fmtCompactHm(maxM, lang)}`;
      }

      if (Number.isFinite(rem)) {
        if (rem <= 0) return null;
        if (rem < 60_000) return lang === 'ru' ? '<1 мин' : '<1m';
        return `~${fmtCompactHm(rem / 60_000, lang)}`;
      }

      return null;
    }

    function formatEta(ms, lang = 'ru') {
      if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
      if (ms === 0) return lang === 'ru' ? '0с' : '0s';
      if (ms < 10_000) return lang === 'ru' ? '<10с' : '<10s';
      return `~${fmtDuration(ms, lang)}`;
    }

    function formatResetCountdown(nextResetTime, lang = 'ru', now = Date.now()) {
      if (!nextResetTime) return '';
      const ts = typeof nextResetTime === 'number' ? nextResetTime : Date.parse(String(nextResetTime));
      if (!Number.isFinite(ts)) return '';
      const diff = ts - now;
      if (diff <= 60_000) return lang === 'ru' ? '<1м' : '<1m';
      const mins = Math.round(diff / 60_000);
      const hrUnit = lang === 'ru' ? 'ч' : 'h';
      const minUnit = lang === 'ru' ? 'м' : 'm';
      const dayUnit = lang === 'ru' ? 'д' : 'd';
      if (mins < 60) return `${mins}${minUnit}`;
      const hrs = Math.floor(mins / 60);
      const remMin = mins % 60;
      if (hrs < 48) return remMin > 0 ? `${hrs}${hrUnit} ${remMin}${minUnit}` : `${hrs}${hrUnit}`;
      const days = Math.floor(hrs / 24);
      const remHrs = hrs % 24;
      return remHrs > 0 ? `${days}${dayUnit} ${remHrs}${hrUnit}` : `${days}${dayUnit}`;
    }

    function truncate(str, max = 26) {
      const s = String(str ?? '');
      return s.length > max ? `${s.slice(0, max - 1)}…` : s;
    }

    function isNodeEffectivelyCompleted(n) {
      if (!n) return false;
      if (n.status === 'completed') return true;
      return n.status === 'skipped' && String(n.outputSummary ?? '').startsWith('Split by Orchestrator');
    }

    /** Compute live run progress, smooth 1s elapsed time, and honest backend-calibrated ETA (never fake drift collapse). */
    function computeLiveProgress(run, now = Date.now()) {
      const status = run?.status ?? 'planning';
      const nodes = Array.isArray(run?.graph?.nodes) ? run.graph.nodes : [];
      const workerNodes = nodes.filter(n => n.role !== 'orchestrator');
      const totalNodes = nodes.length > 0 ? nodes.length : (run?.progress?.totalNodes ?? 0);
      const completedNodes = nodes.length > 0
        ? nodes.filter(isNodeEffectivelyCompleted).length
        : (run?.progress?.completedNodes ?? 0);
      const totalWorkers = workerNodes.length > 0 ? workerNodes.length : (run?.progress?.totalWorkers ?? 0);
      const completedWorkers = workerNodes.length > 0
        ? workerNodes.filter(isNodeEffectivelyCompleted).length
        : (run?.progress?.completedWorkers ?? 0);
      const activeNodes = nodes.length > 0
        ? nodes.filter(n => n.status === 'running').length
        : (run?.progress?.activeNodes ?? 0);

      const startRef = status === 'planning'
        ? (run?.planProgress?.startedAt ?? run?.createdAt ?? now)
        : (run?.startedAt ?? run?.createdAt ?? now);

      if (status === 'completed') {
        const endRef = run?.endedAt ?? run?.updatedAt ?? now;
        return {
          status,
          percent: 100,
          completedNodes,
          totalNodes,
          completedWorkers,
          totalWorkers,
          activeNodes: 0,
          elapsedMs: Math.max(0, endRef - startRef),
          estimatedRemainingMs: 0,
          estimatedMinMs: 0,
          estimatedMaxMs: 0,
          confidence: 'high',
          phaseLabel: 'completed',
        };
      }

      if (status === 'planning') {
        const elapsedMs = Math.max(0, now - startRef);
        const planPct = Number.isFinite(run?.planProgress?.percent)
          ? run.planProgress.percent
          : (run?.progress?.progressPercent ?? Math.min(85, Math.max(8, Math.round((elapsedMs / 60_000) * 85))));
        return {
          status,
          percent: Math.max(0, Math.min(98, Math.round(planPct))),
          completedNodes,
          totalNodes,
          completedWorkers,
          totalWorkers,
          activeNodes: 0,
          elapsedMs,
          estimatedRemainingMs: Number.isFinite(run?.progress?.estimatedRemainingMs) ? run.progress.estimatedRemainingMs : null,
          estimatedMinMs: Number.isFinite(run?.progress?.estimatedMinMs) ? run.progress.estimatedMinMs : null,
          estimatedMaxMs: Number.isFinite(run?.progress?.estimatedMaxMs) ? run.progress.estimatedMaxMs : null,
          confidence: run?.progress?.confidence ?? 'calibrating',
          phaseLabel: run?.planProgress?.stage ?? run?.progress?.phaseLabel ?? 'planning',
        };
      }

      if (status === 'awaiting-approval') {
        return {
          status,
          percent: 0,
          completedNodes,
          totalNodes,
          completedWorkers,
          totalWorkers,
          activeNodes: 0,
          elapsedMs: 0,
          estimatedRemainingMs: null,
          estimatedMinMs: null,
          estimatedMaxMs: null,
          confidence: 'none',
          phaseLabel: 'awaiting-approval',
        };
      }

      if (['blocked', 'failed', 'stopped', 'cancelled', 'paused', 'partial', 'waiting-user'].includes(status)) {
        const endRef = run?.endedAt ?? run?.updatedAt ?? now;
        const pct = totalWorkers > 0
          ? Math.round((completedWorkers / totalWorkers) * 100)
          : (Number.isFinite(run?.progress?.progressPercent) ? run.progress.progressPercent : 0);
        return {
          status,
          percent: Math.max(0, Math.min(99, pct)),
          completedNodes,
          totalNodes,
          completedWorkers,
          totalWorkers,
          activeNodes: 0,
          elapsedMs: Math.max(0, endRef - startRef),
          estimatedRemainingMs: null,
          estimatedMinMs: null,
          estimatedMaxMs: null,
          confidence: 'none',
          phaseLabel: status,
        };
      }

      // status === 'running': tick ONLY `elapsedMs`; preserve honest backend ETA range without fake 5s countdown!
      const elapsedMs = Math.max(0, now - startRef);
      const baseEta = Number.isFinite(run?.progress?.estimatedRemainingMs) ? run.progress.estimatedRemainingMs : null;
      const estimatedMinMs = Number.isFinite(run?.progress?.estimatedMinMs) ? run.progress.estimatedMinMs : null;
      const estimatedMaxMs = Number.isFinite(run?.progress?.estimatedMaxMs) ? run.progress.estimatedMaxMs : null;
      const backendMatches = Number.isFinite(run?.progress?.progressPercent)
        && (workerNodes.length === 0 || run?.progress?.completedWorkers === completedWorkers);
      const pct = backendMatches
        ? run.progress.progressPercent
        : (totalWorkers > 0
          ? Math.min(99, Math.round(((completedWorkers + activeNodes * 0.25) / totalWorkers) * 100))
          : 0);

      return {
        status,
        percent: Math.max(0, Math.min(99, pct)),
        completedNodes,
        totalNodes,
        completedWorkers,
        totalWorkers,
        activeNodes,
        elapsedMs,
        estimatedRemainingMs: baseEta,
        estimatedMinMs,
        estimatedMaxMs,
        confidence: run?.progress?.confidence ?? (baseEta === null ? 'calibrating' : 'low'),
        phaseLabel: run?.progress?.phaseLabel ?? 'running',
      };
    }

    function shouldShowFallbackBanner(run, dismissedIds = null) {
      if (!run?.planMeta?.usedFallback) return false;
      if (['planning', 'running', 'completed'].includes(run.status)) return false;
      if (dismissedIds && typeof dismissedIds.has === 'function' && dismissedIds.has(run.id)) return false;
      return true;
    }

    function clampInspectorWidth(rawWidth, containerWidth = 1400) {
      const n = Number(rawWidth);
      const maxAllowed = Math.min(680, Math.max(300, Math.floor((Number(containerWidth) || 1400) - 320)));
      if (!Number.isFinite(n)) return Math.min(DEFAULT_INSPECTOR_WIDTH, maxAllowed);
      return Math.max(300, Math.min(maxAllowed, Math.round(n)));
    }

    function localizeBlueprint(bp, lang = 'ru') {
      if (!bp || typeof bp !== 'object') {
        return { name: '', description: '', bestFor: '', deliverables: '' };
      }
      const l = lang === 'en' ? 'en' : 'ru';
      return {
        name: bp.nameI18n?.[l] || bp.name || bp.id || '',
        description: bp.descriptionI18n?.[l] || bp.description || '',
        bestFor: bp.bestForI18n?.[l] || '',
        deliverables: bp.deliverablesI18n?.[l] || '',
      };
    }

    function normalizeCapabilitiesList(rawCaps, t) {
      if (Array.isArray(rawCaps)) {
        return rawCaps
          .filter(Boolean)
          .map((c, idx) => ({
            id: String(c.id ?? `cap-${idx}`),
            label: String(c.label ?? c.id ?? ''),
            available: Boolean(c.available),
            note: c.note ? String(c.note) : '',
          }));
      }
      if (!rawCaps || typeof rawCaps !== 'object') return [];
      const items = [
        { id: 'git', label: t('intake.cap.git'), available: Boolean(rawCaps.gitRepo), note: rawCaps.gitRoot || '' },
        { id: 'telegram', label: t('intake.cap.telegram'), available: Boolean(rawCaps.telegram), note: '' },
        { id: 'webSearch', label: t('intake.cap.webSearch'), available: Boolean(rawCaps.webSearch), note: '' },
        { id: 'shell', label: t('intake.cap.shell'), available: Boolean(rawCaps.shell), note: '' },
        { id: 'filesystem', label: t('intake.cap.filesystem'), available: Boolean(rawCaps.filesystem), note: '' },
      ];
      if (Array.isArray(rawCaps.testRunners) && rawCaps.testRunners.length > 0) {
        items.push({ id: 'tests', label: `${t('intake.cap.tests')}: ${rawCaps.testRunners.slice(0, 3).join(', ')}`, available: true, note: '' });
      }
      if (Array.isArray(rawCaps.mcpServers)) {
        for (const srv of rawCaps.mcpServers) {
          if (!srv || srv === 'telegram') continue;
          items.push({ id: `mcp-${srv}`, label: `MCP ${srv}`, available: true, note: '' });
        }
      }
      if (Number.isFinite(rawCaps.availableModelsCount) && rawCaps.availableModelsCount > 0) {
        items.push({ id: 'models', label: tpl(t('intake.cap.models'), { n: rawCaps.availableModelsCount }), available: true, note: '' });
      }
      return items;
    }

    const ARTIFACT_PATH_RE = /^(?:[\w.-]+\/)+[\w.-]+\.[a-zA-Z0-9]{1,8}$|^(?:SKILL|MEMORY|README|final-report|report|summary)\.[a-zA-Z0-9]{1,8}$/i;

    /**
     * Encode a POSIX path segment-by-segment for `dsh-resource://file/session/...` URIs,
     * preserving `/` separators and literal `:` inside segments.
     */
    function encodeDshPathSegments(pathStr) {
      return String(pathStr ?? '')
        .replace(/\\/g, '/')
        .split('/')
        .map(seg => encodeURIComponent(seg).replace(/%3A/gi, ':'))
        .join('/');
    }

    /**
     * Clean trailing commentary (` — ...`, ` – ...`, ` (...)`) and surrounding quotes/backticks
     * from a deliverable path emitted in digests, memory, or Markdown links.
     */
    function stripDeliverableCommentary(rawPath) {
      let clean = String(rawPath ?? '').trim();
      if (!clean) return '';
      clean = clean.split(/\s+[—–]\s+|\s+\(/)[0].trim();
      clean = clean.replace(/^[`'"]+|[`'"]+$/g, '').trim();
      return clean.replace(/\\/g, '/');
    }

    /**
     * Derive the run artifact root directory matching `core/workspace/artifact-browser.js`:
     * strips trailing `/artifacts` from `run.artifactsDir` so relative paths like
     * `artifacts/synthesizer/final-report.md` never duplicate `/artifacts/artifacts/`.
     */
    function deriveRunRootDir(runObj, explicitRootDir = null) {
      if (typeof explicitRootDir === 'string' && explicitRootDir.trim()) {
        const norm = explicitRootDir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
        return norm.endsWith('/artifacts') ? norm.slice(0, -'/artifacts'.length) : norm;
      }
      if (typeof runObj?.artifactsDir === 'string' && runObj.artifactsDir.trim()) {
        const norm = runObj.artifactsDir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
        return norm.endsWith('/artifacts') ? norm.slice(0, -'/artifacts'.length) : norm;
      }
      if (typeof runObj?.workspaceRoot === 'string' && runObj.workspaceRoot.trim() && runObj?.id) {
        return `${runObj.workspaceRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '')}/.dsh-factory/runs/${runObj.id}`;
      }
      return null;
    }

    /**
     * Resolve a raw deliverable link (absolute path, path with commentary, or basename)
     * against an artifact browser listing (`{ rootDir, files }`).
     */
    function resolveArtifactPathInListing(rawPath, listing) {
      const clean = stripDeliverableCommentary(rawPath);
      if (!clean) return null;
      const files = Array.isArray(listing?.files) ? listing.files : [];
      const rootDir = listing?.rootDir ? String(listing.rootDir).replace(/\\/g, '/').replace(/\/+$/, '') : '';

      let relCandidate = clean;
      if (rootDir && relCandidate.startsWith(`${rootDir}/`)) {
        relCandidate = relCandidate.slice(rootDir.length + 1);
      }
      relCandidate = relCandidate.replace(/^\/?\.dsh-factory\/runs\/[^/]+\//, '').replace(/^\/+/, '');

      if (files.length > 0) {
        const exact = files.find(f =>
          f.relPath === relCandidate
          || (f.absolutePath && String(f.absolutePath).replace(/\\/g, '/') === clean));
        if (exact) return exact.relPath;

        const suffix = files.find(f =>
          f.relPath.endsWith(`/${relCandidate}`)
          || (clean.startsWith('/') && clean.endsWith(`/${f.relPath}`)));
        if (suffix) return suffix.relPath;

        const base = relCandidate.split('/').pop();
        if (base) {
          const byBase = files.find(f => f.name === base || f.relPath.split('/').pop() === base);
          if (byBase) return byBase.relPath;
        }
      }

      return relCandidate || null;
    }

    /**
     * Build a canonical DSH `dsh-resource://file/session/...` URI for both
     * workspace-relative paths and out-of-workspace / `/tmp` absolute paths.
     */
    function buildDshResourceAddress(runObj, relPath, {
      absolutePath = null,
      rootDir = null,
      fallbackSessionId = null,
    } = {}) {
      const sid = String(runObj?.sessionId || fallbackSessionId || '').trim();
      if (!sid) return null;

      const cleanRelInput = stripDeliverableCommentary(relPath);
      const cleanAbsInput = typeof absolutePath === 'string' && absolutePath.trim()
        ? stripDeliverableCommentary(absolutePath)
        : '';
      if (!cleanRelInput && !cleanAbsInput) return null;

      const wsRoot = typeof runObj?.workspaceRoot === 'string' && runObj.workspaceRoot.trim()
        ? runObj.workspaceRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '')
        : '';
      const resolvedRoot = deriveRunRootDir(runObj, rootDir);

      let absPath = null;
      if (cleanAbsInput.startsWith('/')) {
        absPath = cleanAbsInput;
      } else if (cleanRelInput.startsWith('/')) {
        absPath = cleanRelInput;
      } else if (resolvedRoot && resolvedRoot.startsWith('/')) {
        const normRel = cleanRelInput.replace(/^\/+/, '');
        if (wsRoot && normRel.startsWith('.dsh-factory/')) {
          absPath = `${wsRoot}/${normRel}`;
        } else {
          absPath = `${resolvedRoot}/${normRel}`;
        }
      }

      if (wsRoot && absPath && absPath.startsWith(`${wsRoot}/`)) {
        const wsRel = absPath.slice(wsRoot.length + 1);
        return `dsh-resource://file/session/${encodeURIComponent(sid)}/${encodeDshPathSegments(wsRel)}`;
      }
      if (absPath && absPath.startsWith('/')) {
        // Double slash preserves the leading `/` for DSH absolute sessionFileAddress form
        return `dsh-resource://file/session/${encodeURIComponent(sid)}//${encodeDshPathSegments(absPath.slice(1))}`;
      }

      const fallbackRel = cleanRelInput.replace(/^\/+/, '');
      const wsRel = fallbackRel.startsWith('.dsh-factory/')
        ? fallbackRel
        : (runObj?.id ? `.dsh-factory/runs/${runObj.id}/${fallbackRel}` : fallbackRel);
      return `dsh-resource://file/session/${encodeURIComponent(sid)}/${encodeDshPathSegments(wsRel)}`;
    }

    /**
     * Compute tier headers strictly outside all routed nodes and outer-lane edges:
     *  - LR: top column headers (`bandHeight = 28, bandWidth = 0`, `y ∈ [-28, 0]`)
     *  - TB: left row headers (`bandHeight = 0, bandWidth = 96`, `x ∈ [-96, 0]`)
     */
    function computeTierHeaders(graph, baseLayout, routed, orientation, t) {
      const nodes = graph?.nodes ?? [];
      if ((baseLayout?.layers?.length ?? 0) < 4 || nodes.length === 0) {
        return { bandHeight: 0, bandWidth: 0, headers: [] };
      }
      const nodeById = new Map(nodes.map(n => [n.id, n]));
      const distinctTiers = new Set(nodes.map(n => n.tier).filter(Boolean));
      if (distinctTiers.size < 2) {
        return { bandHeight: 0, bandWidth: 0, headers: [] };
      }
      if (orientation === 'TB') {
        const bandWidth = 96;
        const headerH = 16;
        const headers = [];
        let lastTier = null;
        baseLayout.layers.forEach((layer, li) => {
          const counts = new Map();
          let rowY = null;
          for (const nid of layer) {
            const p = routed.positions.get(nid);
            if (p && rowY === null) rowY = p.cy;
            const tr = nodeById.get(nid)?.tier;
            if (tr) counts.set(tr, (counts.get(tr) ?? 0) + 1);
          }
          if (rowY === null || counts.size === 0) return;
          const topTier = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
          if (topTier === lastTier) return;
          lastTier = topTier;
          const key = `tier.${topTier}`;
          const rawLabel = typeof t === 'function' ? t(key) : topTier;
          const label = rawLabel && rawLabel !== key ? rawLabel : topTier;
          const estW = Math.min(bandWidth - 10, Math.max(44, label.length * 6.2 + 10));
          headers.push({
            key: `tier-row-${li}`,
            layerIndex: li,
            tier: topTier,
            x: -bandWidth / 2,
            y: rowY,
            w: estW,
            h: headerH,
            label: truncate(label, 14),
          });
        });
        return headers.length > 0 ? { bandHeight: 0, bandWidth, headers } : { bandHeight: 0, bandWidth: 0, headers: [] };
      }
      if (orientation !== 'LR') {
        return { bandHeight: 0, bandWidth: 0, headers: [] };
      }
      const bandHeight = 28;
      const labelY = -bandHeight / 2;
      const headerH = 16;
      const headers = [];
      baseLayout.layers.forEach((layer, li) => {
        const counts = new Map();
        let colX = null;
        for (const nid of layer) {
          const p = routed.positions.get(nid);
          if (p && colX === null) colX = p.cx;
          const tr = nodeById.get(nid)?.tier;
          if (tr) counts.set(tr, (counts.get(tr) ?? 0) + 1);
        }
        if (colX === null || counts.size === 0) return;
        const topTier = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
        const key = `tier.${topTier}`;
        const rawLabel = typeof t === 'function' ? t(key) : topTier;
        const label = rawLabel && rawLabel !== key ? rawLabel : topTier;
        const estW = Math.max(48, label.length * 6.8 + 12);
        headers.push({
          key: `tier-col-${li}`,
          layerIndex: li,
          tier: topTier,
          x: colX,
          y: labelY,
          w: estW,
          h: headerH,
          label,
        });
      });
      return headers.length > 0 ? { bandHeight, bandWidth: 0, headers } : { bandHeight: 0, bandWidth: 0, headers: [] };
    }

    /**
     * Map a pointer click `(clientX, clientY)` inside the padded minimap box (`preserveAspectRatio="xMidYMid meet"`)
     * accurately onto virtual graph coordinates accounting for uniform scale and letterboxing offsets.
     */
    function mapMinimapClickToGraphPoint(clientX, clientY, rect, vb, padding = 5) {
      if (!rect || rect.width <= 0 || rect.height <= 0 || !vb || vb.w <= 0 || vb.h <= 0) return null;
      const innerLeft = rect.left + padding;
      const innerTop = rect.top + padding;
      const innerW = Math.max(1, rect.width - padding * 2);
      const innerH = Math.max(1, rect.height - padding * 2);
      const scale = Math.min(innerW / vb.w, innerH / vb.h);
      const drawnW = vb.w * scale;
      const drawnH = vb.h * scale;
      const offsetX = (innerW - drawnW) / 2;
      const offsetY = (innerH - drawnH) / 2;
      const localX = Math.max(0, Math.min(drawnW, (clientX - innerLeft) - offsetX));
      const localY = Math.max(0, Math.min(drawnH, (clientY - innerTop) - offsetY));
      return {
        gx: vb.x + localX / scale,
        gy: vb.y + localY / scale,
      };
    }

    /** Compute the exact visible graph-space rectangle for the minimap viewport lens accounting for canvas aspect ratio. */
    function computeMinimapViewportRect(cam, vb, wrapRect = null) {
      const z = Math.max(0.2, cam?.zoom ?? 1);
      const px = cam?.x ?? 0;
      const py = cam?.y ?? 0;
      const cx = vb.x + vb.w / 2;
      const cy = vb.y + vb.h / 2;
      let visVbW = vb.w;
      let visVbH = vb.h;
      if (wrapRect && wrapRect.width > 0 && wrapRect.height > 0 && vb.w > 0 && vb.h > 0) {
        const svgScale = Math.min(wrapRect.width / vb.w, wrapRect.height / vb.h);
        if (svgScale > 0) {
          visVbW = wrapRect.width / svgScale;
          visVbH = wrapRect.height / svgScale;
        }
      }
      const gw = visVbW / z;
      const gh = visVbH / z;
      const gcx = cx - px / z;
      const gcy = cy - py / z;
      const x = Math.max(vb.x, Math.min(vb.x + vb.w - Math.min(vb.w, gw), gcx - gw / 2));
      const y = Math.max(vb.y, Math.min(vb.y + vb.h - Math.min(vb.h, gh), gcy - gh / 2));
      return {
        x,
        y,
        w: Math.min(vb.w, gw),
        h: Math.min(vb.h, gh),
        cx: gcx,
        cy: gcy,
      };
    }

    /**
     * Compute adaptive readable focus zoom & maxZoom for any graph size (including 20+ node graphs
     * inside narrow 360px Right Dock panes) so `Focus Active` brings node cards to ~230–270px width.
     */
    function computeReadableZoomBounds(vb, wrapRect = null, orientation = 'LR') {
      const nodeW = orientation === 'TB' ? 248 : 264;
      const targetPx = orientation === 'TB' ? 228 : 260;
      if (!vb || vb.w <= 0 || vb.h <= 0 || !wrapRect || wrapRect.width <= 0 || wrapRect.height <= 0) {
        return { readableZoom: 1.5, maxZoom: 4.5 };
      }
      const svgScale = Math.min(wrapRect.width / vb.w, wrapRect.height / vb.h);
      if (svgScale <= 0) return { readableZoom: 1.5, maxZoom: 4.5 };
      const currentCardPx = nodeW * svgScale;
      const readableZoom = Math.max(1.15, Math.min(9, targetPx / Math.max(18, currentCardPx)));
      const maxZoom = Math.max(4, Math.min(14, readableZoom * 1.6));
      return { readableZoom, maxZoom };
    }

    /** Compute new camera `{ x, y, zoom }` anchored strictly to pointer `(clientX, clientY)` during pinch/wheel zoom. */
    function applyCursorZoom(cam, nextZoomRaw, clientX, clientY, wrapRect, vb, maxZoom = 3.5) {
      const prevZoom = Math.max(0.2, cam?.zoom ?? 1);
      const upper = Math.max(3.5, Number.isFinite(maxZoom) ? maxZoom : 3.5);
      const nextZoom = Math.max(0.2, Math.min(upper, nextZoomRaw));
      if (!wrapRect || wrapRect.width <= 0 || wrapRect.height <= 0 || !vb || vb.w <= 0 || vb.h <= 0) {
        return { x: cam?.x ?? 0, y: cam?.y ?? 0, zoom: nextZoom };
      }
      const svgScale = Math.min(wrapRect.width / vb.w, wrapRect.height / vb.h);
      if (svgScale <= 0) return { x: cam?.x ?? 0, y: cam?.y ?? 0, zoom: nextZoom };
      const drawnW = vb.w * svgScale;
      const drawnH = vb.h * svgScale;
      const padLeft = (wrapRect.width - drawnW) / 2;
      const padTop = (wrapRect.height - drawnH) / 2;
      const vx = vb.x + (clientX - wrapRect.left - padLeft) / svgScale;
      const vy = vb.y + (clientY - wrapRect.top - padTop) / svgScale;
      const cx = vb.x + vb.w / 2;
      const cy = vb.y + vb.h / 2;
      const gx = cx + (vx - cx - (cam?.x ?? 0)) / prevZoom;
      const gy = cy + (vy - cy - (cam?.y ?? 0)) / prevZoom;
      return {
        x: vx - cx - (gx - cx) * nextZoom,
        y: vy - cy - (gy - cy) * nextZoom,
        zoom: nextZoom,
      };
    }

    // -------------------------------------------------------------------------
    // V5 Lightweight Zero-Dependency Syntax Highlighter, CSV/TSV & JSON Readers
    // (100% pure React createElement — no raw HTML injection!)
    // -------------------------------------------------------------------------

    const HIGHLIGHT_MAX_BYTES = 150_000;
    const HIGHLIGHT_MAX_LINES = 3_000;
    const TOKEN_GROUP_ORDER = Object.freeze(['com', 'str', 'key', 'kw', 'bool', 'type', 'num', 'fn']);

    const LANG_REGEX_SRC = Object.freeze({
      json: {
        src: '(?<key>"(?:\\\\.|[^"\\\\])*")(?=\\s*:)|(?<str>"(?:\\\\.|[^"\\\\])*")|(?<bool>\\b(?:true|false|null)\\b)|(?<num>-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b)',
        flags: 'g',
      },
      js: {
        src: '(?<com>\\/\\/.*$|\\/\\*.*?\\*\\/)|(?<str>"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`)|(?<kw>\\b(?:import|export|from|default|as|const|let|var|function|async|await|return|if|else|for|while|do|switch|case|break|continue|try|catch|finally|throw|new|class|extends|implements|interface|type|enum|typeof|instanceof|in|of|yield|void|delete|super|this|static|public|private|protected|readonly|fn|pub|struct|impl|trait|match|package|func|go|defer|val|fun|object|when|data|sealed)\\b)|(?<bool>\\b(?:true|false|null|undefined|NaN|Infinity)\\b)|(?<type>\\b(?:Promise|Array|Map|Set|Object|String|Number|Boolean|Error|RegExp|Date|Record|Partial|Pick|Omit|Required|Readonly|Uint8Array|Buffer|HTMLElement)\\b)|(?<num>\\b(?:0x[\\da-fA-F]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b)|(?<fn>\\b[a-zA-Z_$][\\w$]*(?=\\s*\\())',
        flags: 'g',
      },
      py: {
        src: '(?<com>#.*$)|(?<str>"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|[rfbuRFBU]?"(?:\\\\.|[^"\\\\])*"|[rfbuRFBU]?\'(?:\\\\.|[^\'\\\\])*\')|(?<kw>\\b(?:def|class|return|import|from|as|if|elif|else|for|while|break|continue|pass|try|except|finally|raise|with|yield|lambda|async|await|in|not|and|or|is|global|nonlocal|assert|del|match|case)\\b)|(?<bool>\\b(?:True|False|None|self|cls)\\b)|(?<type>@[a-zA-Z_][\\w.]*|\\b(?:str|int|float|bool|list|dict|set|tuple|bytes|Any|Optional|Union|List|Dict|Tuple|Callable|Sequence|Mapping|Path|dataclass)\\b)|(?<num>\\b(?:0x[\\da-fA-F]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b)|(?<fn>\\b[a-zA-Z_]\\w*(?=\\s*\\())',
        flags: 'g',
      },
      sh: {
        src: '(?<com>#.*$)|(?<str>"(?:\\\\.|[^"\\\\])*"|\'[^\']*\')|(?<type>\\$(?:\\{[^}]+\\}|[a-zA-Z_]\\w*|\\d+))|(?<key>(?<=^|\\s)--?[a-zA-Z0-9][\\w-]*)|(?<kw>\\b(?:if|then|else|elif|fi|for|do|done|while|until|case|esac|in|function|return|exit|export|local|readonly|set|unset|echo|printf|cd|ls|rm|cp|mv|mkdir|cat|grep|sed|awk|find|curl|git|npm|node|python3?|pip|uv|pytest|docker|kubectl)\\b)|(?<num>\\b\\d+\\b)',
        flags: 'g',
      },
      yaml: {
        src: '(?<com>#.*$)|(?<type>^\\s*\\[[^\\]]+\\])|(?<key>^\\s*[\\w./-]+)(?=\\s*[:=])|(?<str>"(?:\\\\.|[^"\\\\])*"|\'[^\']*\')|(?<bool>\\b(?:true|false|null|yes|no|on|off)\\b)|(?<num>-?\\b\\d+(?:\\.\\d+)?\\b)',
        flags: 'g',
      },
      sql: {
        src: '(?<com>--.*$)|(?<str>\'(?:\'\'|[^\'])*\'|"(?:\\\\.|[^"\\\\])*")|(?<kw>\\b(?:SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|ON|AS|GROUP|BY|ORDER|ASC|DESC|HAVING|LIMIT|OFFSET|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TABLE|VIEW|INDEX|WITH|UNION|ALL|DISTINCT|CASE|WHEN|THEN|ELSE|END|AND|OR|NOT|IN|IS|EXISTS|BETWEEN|LIKE|ILIKE|COUNT|SUM|AVG|MIN|MAX|COALESCE|CAST)\\b)|(?<bool>\\b(?:TRUE|FALSE|NULL)\\b)|(?<num>-?\\b\\d+(?:\\.\\d+)?\\b)',
        flags: 'gi',
      },
      css: {
        src: '(?<com>\\/\\*.*?\\*\\/)|(?<str>"(?:\\\\.|[^"\\\\])*"|\'[^\']*\')|(?<kw>@[a-zA-Z-]+)|(?<type>--[a-zA-Z0-9-]+)|(?<key>[a-z-]+)(?=\\s*:)|(?<num>#[0-9a-fA-F]{3,8}\\b|-?\\b\\d+(?:\\.\\d+)?(?:px|em|rem|%|vh|vw|ms|s|deg|fr)?\\b)',
        flags: 'g',
      },
      xml: {
        src: '(?<com><!--.*?-->)|(?<kw><\\/?[a-zA-Z][\\w:-]*|\\/?\\>)|(?<str>"(?:\\\\.|[^"\\\\])*"|\'[^\']*\')|(?<key>\\b[a-zA-Z_:][\\w:.-]*(?==))',
        flags: 'g',
      },
    });

    function normalizeCodeLang(rawLang, filename = '') {
      const l = String(rawLang ?? '').trim().toLowerCase();
      if (l === 'json' || l === 'jsonl' || l === 'ndjson') return 'json';
      if (['js', 'javascript', 'mjs', 'cjs', 'jsx', 'ts', 'typescript', 'tsx', 'go', 'rs', 'rust', 'java', 'kt', 'kotlin', 'c', 'cpp', 'cc', 'h'].includes(l)) return 'js';
      if (l === 'py' || l === 'python') return 'py';
      if (['sh', 'bash', 'zsh', 'shell'].includes(l)) return 'sh';
      if (['yaml', 'yml', 'toml', 'ini', 'env'].includes(l)) return 'yaml';
      if (l === 'sql') return 'sql';
      if (l === 'css' || l === 'scss') return 'css';
      if (['html', 'htm', 'xml', 'svg'].includes(l)) return 'xml';
      if (filename) {
        const m = /\.([a-z0-9]+)$/i.exec(String(filename).trim());
        if (m && m[1].toLowerCase() !== l) return normalizeCodeLang(m[1], '');
      }
      return 'text';
    }

    function highlightCodeLine(line, rawLang, keyPrefix = 'hl') {
      const str = String(line ?? '');
      if (!str) return [''];
      const lang = normalizeCodeLang(rawLang);
      const spec = LANG_REGEX_SRC[lang];
      if (!spec) return [str];
      const re = new RegExp(spec.src, spec.flags);
      const nodes = [];
      let lastIdx = 0;
      let match;
      let tokIdx = 0;
      while ((match = re.exec(str)) !== null) {
        if (match[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        if (match.index > lastIdx) {
          nodes.push(str.slice(lastIdx, match.index));
        }
        const groups = match.groups || {};
        let cls = null;
        for (const name of TOKEN_GROUP_ORDER) {
          if (groups[name] !== undefined) {
            cls = name;
            break;
          }
        }
        if (cls) {
          nodes.push(h('span', { key: `${keyPrefix}-${tokIdx++}`, className: `af-tok-${cls}` }, match[0]));
        } else {
          nodes.push(match[0]);
        }
        lastIdx = match.index + match[0].length;
      }
      if (lastIdx < str.length) {
        nodes.push(str.slice(lastIdx));
      }
      return nodes.length > 0 ? nodes : [str];
    }

    function renderHighlightedCode(content, rawLang, { showLineNumbers = true, keyPrefix = 'code', filename = '' } = {}) {
      const text = String(content ?? '').replace(/\r\n/g, '\n');
      const normLang = normalizeCodeLang(rawLang, filename);
      if (text.length > HIGHLIGHT_MAX_BYTES) {
        return h('pre', { className: 'af-code af-code-tall' }, h('code', null, text));
      }
      const lines = text.split('\n');
      if (lines.length > HIGHLIGHT_MAX_LINES) {
        return h('pre', { className: 'af-code af-code-tall' }, h('code', null, text));
      }
      return h('div', { className: 'af-code-viewer', 'data-lang': normLang },
        ...lines.map((line, idx) =>
          h('div', { key: `${keyPrefix}-l-${idx}`, className: 'af-code-line' },
            showLineNumbers ? h('span', { className: 'af-code-ln', 'aria-hidden': true }, String(idx + 1)) : null,
            h('span', { className: 'af-code-src' }, ...(line ? highlightCodeLine(line, normLang, `${keyPrefix}-${idx}`) : [' '])))));
    }

    /** Lightweight RFC-4180 CSV / TSV parser supporting quoted fields, embedded delimiters & newlines. */
    function parseDelimitedTable(text, delimiter = ',') {
      const src = String(text ?? '');
      if (!src.trim()) return { headers: [], rows: [], totalRows: 0, colCount: 0 };
      const allRows = [];
      let row = [];
      let field = '';
      let inQuotes = false;
      for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (inQuotes) {
          if (ch === '"') {
            if (src[i + 1] === '"') {
              field += '"';
              i += 1;
            } else {
              inQuotes = false;
            }
          } else {
            field += ch;
          }
        } else if (ch === '"' && field.length === 0) {
          inQuotes = true;
        } else if (ch === delimiter) {
          row.push(field);
          field = '';
        } else if (ch === '\r') {
          if (src[i + 1] === '\n') i += 1;
          row.push(field);
          allRows.push(row);
          row = [];
          field = '';
        } else if (ch === '\n') {
          row.push(field);
          allRows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
      if (field.length > 0 || row.length > 0) {
        row.push(field);
        allRows.push(row);
      }
      // Drop trailing completely empty line
      while (allRows.length > 0 && allRows[allRows.length - 1].every(c => c === '')) {
        allRows.pop();
      }
      if (allRows.length === 0) return { headers: [], rows: [], totalRows: 0, colCount: 0 };
      const headers = allRows[0];
      const rows = allRows.slice(1);
      let colCount = headers.length;
      for (const r of rows) {
        if (r.length > colCount) colCount = r.length;
      }
      return { headers, rows, totalRows: rows.length, colCount };
    }

    function formatJsonPreview(content, isJsonl = false) {
      const raw = String(content ?? '');
      if (!raw.trim()) return { text: raw, formatted: false };
      if (!isJsonl) {
        try {
          return { text: JSON.stringify(JSON.parse(raw), null, 2), formatted: true };
        } catch {
          return { text: raw, formatted: false };
        }
      }
      const lines = raw.replace(/\r\n/g, '\n').split('\n').filter(l => l.trim().length > 0);
      if (lines.length === 0 || lines.length > 400) return { text: raw, formatted: false };
      let anyParsed = false;
      const chunks = lines.map((line) => {
        try {
          const parsed = JSON.parse(line);
          anyParsed = true;
          return JSON.stringify(parsed, null, 2);
        } catch {
          return line;
        }
      });
      return anyParsed ? { text: chunks.join('\n\n'), formatted: true } : { text: raw, formatted: false };
    }

    function CsvTableViewer({ content, delimiter = ',', t }) {
      const [rowLimit, setRowLimit] = useState(500);
      useEffect(() => {
        setRowLimit(500);
      }, [content, delimiter]);
      const parsed = useMemo(() => parseDelimitedTable(content, delimiter), [content, delimiter]);
      if (parsed.headers.length === 0) {
        return h('pre', { className: 'af-code af-code-tall' }, h('code', null, content ?? ''));
      }
      const visibleRows = parsed.rows.slice(0, rowLimit);
      const remaining = Math.max(0, parsed.rows.length - visibleRows.length);
      return h('div', { className: 'af-col', style: { gap: 8, flex: '1 1 auto', minHeight: 0 } },
        h('div', { className: 'af-row-between' },
          h('span', { className: 'af-field-hint' }, tpl(t('artifacts.rowsInfo'), { rows: parsed.totalRows, cols: parsed.colCount })),
          remaining > 0
            ? h('button', {
                type: 'button',
                className: 'af-btn af-btn-sm af-btn-ghost',
                onClick: () => setRowLimit(prev => prev + 500),
              }, tpl(t('artifacts.showMoreRows'), { left: remaining }))
            : null),
        h('div', { className: 'af-csv-wrap' },
          h('table', { className: 'af-table' },
            h('thead', null,
              h('tr', null,
                ...Array.from({ length: parsed.colCount }, (_, ci) =>
                  h('th', { key: `h-${ci}` }, parsed.headers[ci] ?? `#${ci + 1}`)))),
            h('tbody', null,
              ...visibleRows.map((r, ri) =>
                h('tr', { key: `r-${ri}` },
                  ...Array.from({ length: parsed.colCount }, (_, ci) =>
                    h('td', { key: `c-${ri}-${ci}` }, r[ci] ?? ''))))))));
    }

    function splitMdTableRow(rowLine) {
      let s = String(rowLine ?? '').trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
      const cells = [];
      let cur = '';
      for (let i = 0; i < s.length; i++) {
        if (s[i] === '\\' && s[i + 1] === '|') {
          cur += '|';
          i += 1;
        } else if (s[i] === '|') {
          cells.push(cur.trim());
          cur = '';
        } else {
          cur += s[i];
        }
      }
      cells.push(cur.trim());
      return cells;
    }

    const MD_TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/;

    function isMdTableStart(lines, idx) {
      if (idx + 1 >= lines.length) return false;
      const head = lines[idx].trim();
      const sep = lines[idx + 1].trim();
      return head.includes('|') && sep.includes('-') && sep.includes('|') && MD_TABLE_SEP_RE.test(sep);
    }

    function parseInlineMarkdown(text, keyPrefix, onFileClick, allowBold = true) {
      const str = String(text ?? '');
      const nodes = [];
      const tokenRe = allowBold
        ? /(\*\*(?:[^*`]|`[^`]+`|\*(?!\*))+\*\*|`[^`]+`)/g
        : /(`[^`]+`)/g;
      let lastIdx = 0;
      let match;
      let partIdx = 0;

      while ((match = tokenRe.exec(str)) !== null) {
        if (match.index > lastIdx) {
          nodes.push(str.slice(lastIdx, match.index));
        }
        const tok = match[0];
        const k = `${keyPrefix}-${partIdx++}`;
        if (allowBold && tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
          const inner = tok.slice(2, -2);
          nodes.push(h('strong', { key: k }, ...parseInlineMarkdown(inner, `${k}-b`, onFileClick, false)));
        } else if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
          const inner = tok.slice(1, -1);
          if (typeof onFileClick === 'function' && ARTIFACT_PATH_RE.test(inner.trim())) {
            const cleanPath = inner.trim();
            nodes.push(h('button', {
              key: k,
              type: 'button',
              className: 'af-file-pill',
              onClick: (e) => {
                e.stopPropagation();
                onFileClick(cleanPath);
              },
            }, cleanPath));
          } else {
            nodes.push(h('code', { key: k, className: 'af-md-code' }, inner));
          }
        } else {
          nodes.push(tok);
        }
        lastIdx = match.index + tok.length;
      }

      if (lastIdx < str.length) {
        nodes.push(str.slice(lastIdx));
      }
      return nodes.length === 0 ? [str] : nodes;
    }

    /**
     * 100% XSS-safe React Markdown renderer (pure `createElement` tree — no raw HTML injection).
     * Supports headings (`#`..`####`), GFM tables, blockquotes (`>`), horizontal rules (`---`),
     * unordered & ordered lists, syntax-highlighted fenced code blocks,
     * `**bold**` (with nested inline code & clickable artifact file pills), inline `` `code` ``,
     * and clickable artifact file path pills.
     */
    function renderSafeMarkdown(markdown, { onFileClick = null } = {}) {
      const raw = String(markdown ?? '').replace(/\r\n/g, '\n');
      if (!raw.trim()) return null;

      const lines = raw.split('\n');
      const blocks = [];
      let i = 0;
      let blockIdx = 0;

      while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed) {
          i += 1;
          continue;
        }

        // Fenced code block (with lightweight syntax highlighting for known languages)
        if (trimmed.startsWith('```')) {
          const fenceLang = trimmed.slice(3).trim().split(/\s+/)[0] || '';
          const codeLines = [];
          i += 1;
          while (i < lines.length && !lines[i].trim().startsWith('```')) {
            codeLines.push(lines[i]);
            i += 1;
          }
          if (i < lines.length) i += 1;
          const codeText = codeLines.join('\n');
          const normLang = normalizeCodeLang(fenceLang);
          const curBlockIdx = blockIdx++;
          if (normLang !== 'text' && codeText.length <= 40_000 && codeLines.length <= 600) {
            const hlChildren = [];
            for (let li = 0; li < codeLines.length; li++) {
              if (li > 0) hlChildren.push('\n');
              hlChildren.push(...highlightCodeLine(codeLines[li], normLang, `md-hl-${curBlockIdx}-${li}`));
            }
            blocks.push(
              h('pre', { key: `md-pre-${curBlockIdx}`, className: 'af-md-pre', 'data-lang': normLang },
                h('code', null, ...hlChildren)),
            );
          } else {
            blocks.push(
              h('pre', { key: `md-pre-${curBlockIdx}`, className: 'af-md-pre' },
                h('code', null, codeText)),
            );
          }
          continue;
        }

        // Horizontal rule (`---`, `***`, `___`)
        if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
          blocks.push(h('hr', { key: `md-hr-${blockIdx++}`, className: 'af-md-hr' }));
          i += 1;
          continue;
        }

        // GFM Table
        if (isMdTableStart(lines, i)) {
          const curBlockIdx = blockIdx++;
          const headerCells = splitMdTableRow(lines[i]);
          i += 2; // Skip header + separator row
          const bodyRows = [];
          while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
            bodyRows.push(splitMdTableRow(lines[i]));
            i += 1;
          }
          const colCount = Math.max(headerCells.length, ...bodyRows.map(r => r.length));
          blocks.push(
            h('div', { key: `md-tbl-${curBlockIdx}`, className: 'af-table-wrap' },
              h('table', { className: 'af-table' },
                h('thead', null,
                  h('tr', null,
                    ...Array.from({ length: colCount }, (_, ci) =>
                      h('th', { key: `th-${ci}` },
                        ...parseInlineMarkdown(headerCells[ci] ?? '', `md-th-${curBlockIdx}-${ci}`, onFileClick))))),
                h('tbody', null,
                  ...bodyRows.map((r, ri) =>
                    h('tr', { key: `tr-${ri}` },
                      ...Array.from({ length: colCount }, (_, ci) =>
                        h('td', { key: `td-${ri}-${ci}` },
                          ...parseInlineMarkdown(r[ci] ?? '', `md-td-${curBlockIdx}-${ri}-${ci}`, onFileClick)))))))),
          );
          continue;
        }

        // Blockquote (`> ...`)
        if (trimmed.startsWith('>')) {
          const curBlockIdx = blockIdx++;
          const qLines = [];
          while (i < lines.length && lines[i].trim().startsWith('>')) {
            qLines.push(lines[i].trim().replace(/^>\s?/, ''));
            i += 1;
          }
          blocks.push(
            h('blockquote', { key: `md-q-${curBlockIdx}`, className: 'af-md-quote' },
              ...parseInlineMarkdown(qLines.join(' '), `q-${curBlockIdx}`, onFileClick)),
          );
          continue;
        }

        // Headings (`#`, `##`, `###`, `####`)
        const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
        if (headingMatch) {
          const level = headingMatch[1].length;
          const cls = level <= 2 ? 'af-md-h2' : 'af-md-h3';
          blocks.push(
            h('div', { key: `md-h-${blockIdx++}`, className: cls },
              ...parseInlineMarkdown(headingMatch[2].trim(), `h-${blockIdx}`, onFileClick)),
          );
          i += 1;
          continue;
        }

        // Unordered list (`- `, `* `, `• `)
        if (/^[-*•]\s+/.test(trimmed)) {
          const items = [];
          while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
            const text = lines[i].trim().replace(/^[-*•]\s+/, '');
            items.push(h('li', { key: `ul-${blockIdx}-${items.length}` }, ...parseInlineMarkdown(text, `uli-${blockIdx}-${items.length}`, onFileClick)));
            i += 1;
          }
          blocks.push(h('ul', { key: `md-ul-${blockIdx++}`, className: 'af-md-list' }, ...items));
          continue;
        }

        // Ordered list (`1. `)
        if (/^\d+[.)]\s+/.test(trimmed)) {
          const items = [];
          while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
            const text = lines[i].trim().replace(/^\d+[.)]\s+/, '');
            items.push(h('li', { key: `ol-${blockIdx}-${items.length}` }, ...parseInlineMarkdown(text, `oli-${blockIdx}-${items.length}`, onFileClick)));
            i += 1;
          }
          blocks.push(h('ol', { key: `md-ol-${blockIdx++}`, className: 'af-md-list' }, ...items));
          continue;
        }

        // Paragraph (group consecutive plain lines)
        const paraLines = [];
        while (
          i < lines.length
          && lines[i].trim()
          && !lines[i].trim().startsWith('```')
          && !lines[i].trim().startsWith('>')
          && !/^(?:---+|\*\*\*+|___+)$/.test(lines[i].trim())
          && !isMdTableStart(lines, i)
          && !/^(#{1,4})\s+/.test(lines[i].trim())
          && !/^[-*•]\s+/.test(lines[i].trim())
          && !/^\d+[.)]\s+/.test(lines[i].trim())
        ) {
          paraLines.push(lines[i].trim());
          i += 1;
        }
        blocks.push(
          h('p', { key: `md-p-${blockIdx++}`, className: 'af-md-p' },
            ...parseInlineMarkdown(paraLines.join(' '), `p-${blockIdx}`, onFileClick)),
        );
      }

      return h('div', { className: 'af-md' }, ...blocks);
    }

    function statusLabel(status, t, activeCount = 0) {
      const key = `status.${status || 'pending'}`;
      const base = t(key);
      if (status === 'running' && activeCount > 0) {
        return `${base} · ${tpl(t('status.activeCount'), { n: activeCount })}`;
      }
      return base;
    }

    function humanizeKilledBy(who, lang = 'ru') {
      const clean = String(who ?? '').trim().toLowerCase();
      if (lang !== 'ru') return who || '';
      if (clean === 'orchestrator') return 'оркестратором';
      if (clean === 'user') return 'пользователем';
      if (clean === 'timeout') return 'по таймауту';
      if (clean === 'critic') return 'критиком';
      return who || '';
    }

    function humanizeKillReason(raw, lang = 'ru') {
      const text = String(raw ?? '').trim();
      if (!text || lang !== 'ru') return text;
      const lower = text.toLowerCase();
      if (lower.includes('respawning fresh context after error')) return 'Перезапуск со свежим контекстом после ошибки';
      if (lower.includes('killed & respawned by user')) return 'Перезапущено пользователем';
      if (lower.includes('orchestrator kill & respawn fresh')) return 'Перезапуск оркестратором со свежим контекстом';
      return humanizeErrorMessage(text, lang);
    }

    function localizeEventType(type, t) {
      const key = `event.${type}`;
      const val = t(key);
      return val && val !== key ? val : type;
    }

    function humanizeErrorMessage(raw, lang = 'ru') {
      const text = String(raw ?? '').trim();
      if (!text) return lang === 'ru' ? 'Этап остановился без описания ошибки.' : 'Stage stopped without an error message.';
      const lower = text.toLowerCase();
      // External CLI / ACP exit-code / binary / invalid_request diagnostics
      const exitMatch = /exit(?:ed)?\s*(?:with\s*)?(?:code\s*)?(\d+)/i.exec(text);
      if (lower.includes('invalid_request') || lower.includes('invalid request')) {
        return lang === 'ru'
          ? 'Внешний провайдер отклонил запрос (INVALID_REQUEST). Проверьте формат сообщений/аргументов или выберите другую модель.'
          : 'External provider rejected the request (INVALID_REQUEST). Check driver/model compatibility or switch routes.';
      }
      if (lower.includes('context-overflow') || lower.includes('context_length_exceeded') || lower.includes('maximum context length') || lower.includes('prompt is too long')) {
        return lang === 'ru'
          ? 'Превышен лимит контекстного окна модели. Фабрика может продолжить с чекпоинта на модели с большим окном.'
          : 'Model context window exceeded. Continue from checkpoint on a larger-context model.';
      }
      if (lower.includes('transport-dead') || lower.includes('enoent') || lower.includes('command not found') || lower.includes('not installed') || lower.includes('econnrefused')) {
        return lang === 'ru'
          ? `Внешний CLI/транспорт недоступен (${truncate(text, 100)}). Проверьте установку бинаря или выберите другого провайдера.`
          : `External CLI/transport unavailable (${truncate(text, 100)}). Verify binary installation or switch providers.`;
      }
      if (lower.includes('quota-limit') || lower.includes('quota limit') || lower.includes('quota exceeded') || lower.includes('quota reached')) {
        return lang === 'ru'
          ? 'Достигнут лимит квоты выбранного провайдера. Смените модель или ослабьте лимит квот.'
          : 'The selected provider hit its quota limit. Switch model or raise its quota limit.';
      }
      if (lower.includes('budget') && (lower.includes('exceed') || lower.includes('limit'))) {
        return lang === 'ru'
          ? 'Превышен заданный лимит бюджета. Измените лимиты в шапке и повторите этап.'
          : 'Configured spending budget was exceeded. Update limits in the header and retry.';
      }
      if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('aborted')) {
        return lang === 'ru'
          ? 'Модель не успела ответить в отведённое время или запрос был прерван. Можно повторить или переключить модель.'
          : 'The model timed out or the request was interrupted. You can retry or switch to a faster model.';
      }
      if (lower.includes('rate limit') || lower.includes('429') || lower.includes('too many requests')) {
        return lang === 'ru'
          ? 'Провайдер временно ограничил частоту запросов (429). Повторите этап или выберите другую модель.'
          : 'Provider temporarily rate-limited requests (429). Retry or pick another model.';
      }
      if (/\b(?:401|403|unauthorized|unauthenticated|forbidden|invalid[_ -]?api[_ -]?key|not logged in|re-?login)\b/i.test(text)) {
        return lang === 'ru'
          ? 'Ошибка авторизации у провайдера. Проверьте вход/токен провайдера или выберите другую модель.'
          : 'Provider authentication error. Check provider login/credentials or switch models.';
      }
      if (lower.includes('parent') && lower.includes('not found')) {
        return lang === 'ru'
          ? 'Сессия-родитель недоступна. Повторите этап — Фабрика создаст свежую сессию автоматически.'
          : 'Parent session was unavailable. Retry the stage to spawn a fresh session cleanly.';
      }
      if (lower.includes('no valid json') || lower.includes('parse') || lower.includes('invalid json')) {
        return lang === 'ru'
          ? 'Модель вернула ответ в неожиданном формате. Повтор или смена модели обычно решает проблему.'
          : 'The model returned an unexpected output format. Retrying or switching models usually resolves this.';
      }
      if (lower.includes('conflict')) {
        return lang === 'ru'
          ? 'Возник конфликт слияния веток. Добавьте уточнение или повторите этап интеграции.'
          : 'A branch merge conflict occurred. Add guidance or retry the integration stage.';
      }
      if (exitMatch) {
        return lang === 'ru'
          ? `Внешний CLI завершился с кодом ${exitMatch[1]}: ${truncate(text, 170)}`
          : `External CLI exited with code ${exitMatch[1]}: ${truncate(text, 170)}`;
      }
      return truncate(text, 220);
    }

    function shortPlannerError(raw, lang = 'ru') {
      const text = String(raw ?? '').trim();
      if (!text) return lang === 'ru' ? 'модель планировщика не ответила' : 'planner model did not respond';
      const lower = text.toLowerCase();
      if (lower.includes('timeout') || lower.includes('timed out')) return lang === 'ru' ? 'таймаут ответа модели' : 'planner timed out';
      if (lower.includes('json') || lower.includes('parse')) return lang === 'ru' ? 'некорректный JSON плана' : 'invalid plan JSON';
      if (lower.includes('429') || lower.includes('rate')) return lang === 'ru' ? 'лимит запросов провайдера' : 'provider rate limit';
      return truncate(text, 90);
    }

    function dedupeLearnings(list) {
      if (!Array.isArray(list) || list.length === 0) return [];
      const seen = new Map();
      const order = [];
      for (const item of list) {
        const clean = String(item ?? '').trim();
        if (!clean) continue;
        const base = clean.replace(/\s+\(×(\d+)\)$/, '');
        const match = /\(×(\d+)\)$/.exec(clean);
        const count = match ? Number(match[1]) : 1;
        if (seen.has(base)) {
          seen.set(base, seen.get(base) + count);
        } else {
          seen.set(base, count);
          order.push(base);
        }
      }
      return order.map(base => {
        const c = seen.get(base);
        return c > 1 ? `${base} (×${c})` : base;
      });
    }

    /**
     * Merge incidents & interventions chronologically, collapsing both consecutive duplicates AND
     * interleaved bursts sharing (source, kind, nodeId, normalizedMessage) within a 5s window.
     */
    function collapseRunEvents(incidents = [], interventions = []) {
      const combined = [];
      for (let i = 0; i < (incidents?.length ?? 0); i++) {
        const inc = incidents[i];
        combined.push({
          id: inc.id || `inc-${inc.at ?? i}-${i}`,
          at: inc.at ?? 0,
          source: 'incident',
          kind: inc.kind || 'incident',
          nodeId: inc.nodeId ?? null,
          message: String(inc.message ?? '').trim(),
          tone: (inc.kind === 'budget-warning' || inc.kind === 'quota-reroute') ? 'warn' : 'error',
        });
      }
      for (let i = 0; i < (interventions?.length ?? 0); i++) {
        const iv = interventions[i];
        const actionLabel = String(iv.action || 'intervention').replace(/_/g, ' ');
        const msg = iv.rationale ? `${actionLabel}: ${iv.rationale}` : actionLabel;
        combined.push({
          id: iv.id || `iv-${iv.at ?? i}-${i}`,
          at: iv.at ?? 0,
          source: 'intervention',
          kind: iv.action || 'intervention',
          nodeId: iv.nodeId ?? null,
          message: msg.trim(),
          tone: 'accent',
        });
      }
      combined.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

      const BURST_WINDOW_MS = 5000;
      const collapsed = [];
      for (const item of combined) {
        const normMsg = item.message.replace(/\s+/g, ' ').trim();
        let matched = null;
        // Check consecutive match first, then scan recent burst window (handles interleaved parallel nodes!)
        for (let i = collapsed.length - 1; i >= 0; i--) {
          const cand = collapsed[i];
          const isConsecutive = i === collapsed.length - 1;
          const withinBurst = Math.abs((cand.minAt ?? cand.at) - (item.at ?? 0)) <= BURST_WINDOW_MS;
          if (!isConsecutive && !withinBurst) break;
          if (
            cand.source === item.source
            && cand.kind === item.kind
            && cand.nodeId === item.nodeId
            && cand._normMsg === normMsg
          ) {
            matched = cand;
            break;
          }
        }
        if (matched) {
          matched.count += 1;
          matched.minAt = Math.min(matched.minAt, item.at ?? matched.minAt);
        } else {
          collapsed.push({ ...item, _normMsg: normMsg, minAt: item.at ?? 0, count: 1 });
        }
      }
      return collapsed.map(({ _normMsg, minAt, ...rest }) => rest);
    }

    function snapSupportedEffort(desiredEffort, supportedIds = [], defaultEffort = null) {
      if (!Array.isArray(supportedIds) || supportedIds.length === 0) return null;
      if (!desiredEffort || desiredEffort === 'auto') {
        return defaultEffort && supportedIds.includes(defaultEffort)
          ? defaultEffort
          : supportedIds[Math.floor((supportedIds.length - 1) / 2)];
      }
      const lower = String(desiredEffort).toLowerCase();
      const exact = supportedIds.find(id => id.toLowerCase() === lower);
      if (exact) return exact;
      const idx = EFFORT_LADDER.indexOf(lower);
      if (idx >= 0) {
        for (let dist = 1; dist < EFFORT_LADDER.length; dist++) {
          const up = EFFORT_LADDER[idx + dist];
          if (up) {
            const hit = supportedIds.find(id => id.toLowerCase() === up);
            if (hit) return hit;
          }
          const down = EFFORT_LADDER[idx - dist];
          if (down) {
            const hit = supportedIds.find(id => id.toLowerCase() === down);
            if (hit) return hit;
          }
        }
      }
      return defaultEffort && supportedIds.includes(defaultEffort) ? defaultEffort : supportedIds[0];
    }

    function resolveClientQuotaLimit(model, quotaLimits) {
      if (!quotaLimits || typeof quotaLimits !== 'object') return null;
      const candidates = [
        model?.provider,
        model?.quota?.id,
        model?.quota?.cacheKey,
        ...(Array.isArray(model?.quota?.aliases) ? model.quota.aliases : []),
      ].filter(Boolean);
      for (const key of candidates) {
        if (quotaLimits[key]) return quotaLimits[key];
      }
      return null;
    }

    /** Predict which model Auto routing would pick right now for a role (aligned with backend scoring). */
    function predictAutoRoute(catalog, role = 'builder', options = {}) {
      const models = Array.isArray(catalog?.models) ? catalog.models : [];
      if (models.length === 0) return null;

      const preset = options.preset || 'balanced';
      const quotaAware = options.quotaAware !== false;
      const guard = Number.isFinite(options.quotaGuardPercent) ? options.quotaGuardPercent : 15;
      const quotaLimits = options.providerQuotaLimits ?? {};

      const roleWeights = {
        orchestrator: { reasoning: 0.40, research: 0.25, coding: 0.20, review: 0.15 },
        scout:        { speed: 0.40, research: 0.30, coding: 0.20, reasoning: 0.10 },
        architect:    { reasoning: 0.40, coding: 0.35, review: 0.25 },
        lead:         { reasoning: 0.38, coding: 0.32, review: 0.20, research: 0.10 },
        builder:      { coding: 0.48, reasoning: 0.28, review: 0.14, speed: 0.10 },
        researcher:   { research: 0.48, reasoning: 0.26, writing: 0.16, review: 0.10 },
        critic:       { review: 0.45, reasoning: 0.35, coding: 0.20 },
        reviewer:     { review: 0.46, reasoning: 0.34, coding: 0.10, research: 0.10 },
        benchmark:    { coding: 0.42, reasoning: 0.32, review: 0.16, speed: 0.10 },
        integrator:   { coding: 0.45, review: 0.30, reasoning: 0.25 },
        synthesizer:  { writing: 0.45, research: 0.30, reasoning: 0.25 },
        observer:     { review: 0.35, reasoning: 0.35, speed: 0.30 },
      }[role] ?? { coding: 0.30, research: 0.30, reasoning: 0.25, review: 0.15 };

      const scored = models
        .filter((m) => {
          const lim = resolveClientQuotaLimit(m, quotaLimits);
          return !(lim && lim.maxDeltaPercent === 0);
        })
        .map((m) => {
          const lim = resolveClientQuotaLimit(m, quotaLimits);
          const b = m.benchmarks ?? {};
          let score = 0;
          let topDim = 'overall';
          let topVal = -1;
          for (const [dim, w] of Object.entries(roleWeights)) {
            const val = Number(b[dim] ?? b.overall ?? 78);
            score += val * w;
            if (val > topVal) {
              topVal = val;
              topDim = dim;
            }
          }
          const rem = (m.quota?.status === 'ok' && typeof m.quota.remainingPercent === 'number')
            ? m.quota.remainingPercent
            : null;
          const floor = (lim && typeof lim.minRemainingPercent === 'number' && Number.isFinite(lim.minRemainingPercent))
            ? lim.minRemainingPercent
            : guard;
          const balanceCritical = m.quota?.status === 'ok' && m.quota?.kind === 'balance' && m.quota?.tone === 'critical';
          const lowQuota = quotaAware && (balanceCritical || (rem !== null && floor > 0 && rem < floor));
          const adj = lowQuota ? score - 35 : score;
          return { model: m, score: Math.round(score), adj, topDim, topVal: Math.round(topVal), remainingPercent: rem };
        })
        .sort((a, b) => b.adj - a.adj);

      const best = scored[0];
      if (!best) return null;
      const desiredEffort = PRESET_EFFORT_MAP[preset]?.[role] ?? 'medium';
      const supported = (best.model.efforts ?? []).map(e => (typeof e === 'string' ? e : e?.id)).filter(Boolean);
      const effort = snapSupportedEffort(desiredEffort, supported, best.model.defaultEffort);
      return {
        model: best.model,
        effort,
        score: best.score,
        topDim: best.topDim,
        topVal: best.topVal,
        remainingPercent: best.remainingPercent,
      };
    }

    function safeTierLabel(tier, t) {
      if (!tier) return '';
      const key = `bench.tier.${tier}`;
      const val = typeof t === 'function' ? t(key) : tier;
      return val && val !== key ? val : String(tier);
    }

    function formatModelBenchTag(model, t) {
      const b = model?.benchmarks;
      if (!b) return '';
      const dims = ['coding', 'research', 'reasoning', 'review', 'writing', 'speed']
        .map(dim => ({ dim, val: Number(b[dim]) }))
        .filter(x => Number.isFinite(x.val))
        .sort((a, b2) => b2.val - a.val);
      if (dims.length === 0) return '';
      const top = dims.slice(0, 2);
      if (top.length === 2 && top[0].val - top[1].val <= 3) {
        return `${t(`bench.${top[0].dim}`)} ${Math.round(top[0].val)} / ${t(`bench.${top[1].dim}`)} ${Math.round(top[1].val)}`;
      }
      return `${t(`bench.${top[0].dim}`)} ${Math.round(top[0].val)}`;
    }


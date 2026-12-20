    const React = require('react');
    const {
      createElement: h,
      Fragment,
      useCallback,
      useEffect,
      useMemo,
      useRef,
      useState,
      useSyncExternalStore,
    } = React;

    const PKG_NAME = '@local/dsh-agent-factory';
    const NS = 'local-agent-factory';
    const PANEL_ID = 'agent-factory-studio';
    const TAB_ID = 'agent-factory';
    const TAB_KIND = 'agent-factory';
    const POPOVER_ID = 'agent-factory-composer-popover';
    const STYLE_ID = 'agent-factory-styles';

    const API = Object.freeze({
      STATE: '/api/agent-factory/state',
      SESSION_MODE: '/api/agent-factory/session-mode',
      RUNS: '/api/agent-factory/runs',
      INTAKE: '/api/agent-factory/intake',
      ARTIFACTS: '/api/agent-factory/artifacts',
      ARTIFACT_CONTENT: '/api/agent-factory/artifact-content',
      BLUEPRINTS: '/api/agent-factory/blueprints',
      SETTINGS: '/api/agent-factory/settings',
    });

    const ALL_ROLES = Object.freeze([
      'orchestrator',
      'scout',
      'architect',
      'lead',
      'builder',
      'researcher',
      'critic',
      'reviewer',
      'benchmark',
      'integrator',
      'synthesizer',
      'observer',
    ]);

    const PRIMARY_ROLES = Object.freeze(['builder', 'critic', 'orchestrator']);
    const ADVANCED_ROLES = Object.freeze(['scout', 'architect', 'lead', 'researcher', 'reviewer', 'benchmark', 'integrator', 'synthesizer', 'observer']);

    const ROLE_META = Object.freeze({
      orchestrator: { glyph: '◈', tone: 'accent' },
      scout:        { glyph: '⌕', tone: 'info' },
      architect:    { glyph: '◫', tone: 'info' },
      lead:         { glyph: '❖', tone: 'accent' },
      builder:      { glyph: '⚙', tone: 'accent' },
      researcher:   { glyph: '◎', tone: 'info' },
      validator:    { glyph: '✓', tone: 'success' },
      critic:       { glyph: '◉', tone: 'warn' },
      reviewer:     { glyph: '⊘', tone: 'warn' },
      benchmark:    { glyph: '⊞', tone: 'info' },
      integrator:   { glyph: '⎇', tone: 'accent' },
      synthesizer:  { glyph: '✦', tone: 'accent' },
      observer:     { glyph: '◐', tone: 'info' },
      custom:       { glyph: '◆', tone: 'neutral' },
    });

    const LIVE_RUN_STATUSES = new Set(['planning', 'awaiting-approval', 'running', 'paused', 'waiting-user']);
    const INSPECTOR_WIDTH_KEY = 'dsh.af.inspectorWidth';
    const DEFAULT_INSPECTOR_WIDTH = 400;

    const STATUS_TONE = Object.freeze({
      pending: 'neutral',
      planning: 'accent',
      'awaiting-approval': 'warn',
      running: 'accent',
      paused: 'warn',
      'waiting-user': 'warn',
      completed: 'success',
      passed: 'success',
      pass: 'success',
      partial: 'warn',
      'changes-requested': 'warn',
      blocked: 'error',
      killed: 'error',
      failed: 'error',
      error: 'error',
      skipped: 'neutral',
      stopped: 'neutral',
      cancelled: 'neutral',
    });

    const VALID_DOMAINS = new Set(['coding', 'research', 'analysis', 'writing', 'hybrid']);
    const EFFORT_LADDER = Object.freeze(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

    const PRESET_EFFORT_MAP = Object.freeze({
      fast: { orchestrator: 'medium', scout: 'low', architect: 'medium', lead: 'medium', builder: 'low', researcher: 'low', critic: 'medium', reviewer: 'medium', benchmark: 'low', integrator: 'medium', synthesizer: 'low', observer: 'low' },
      balanced: { orchestrator: 'high', scout: 'low', architect: 'high', lead: 'high', builder: 'medium', researcher: 'medium', critic: 'high', reviewer: 'high', benchmark: 'medium', integrator: 'high', synthesizer: 'medium', observer: 'low' },
      max: { orchestrator: 'high', scout: 'medium', architect: 'xhigh', lead: 'high', builder: 'high', researcher: 'high', critic: 'xhigh', reviewer: 'xhigh', benchmark: 'high', integrator: 'xhigh', synthesizer: 'high', observer: 'medium' },
    });

    const PLAN_STAGES = Object.freeze([
      { id: 'inspecting_workspace', key: 'plan.stage.context', minPct: 10 },
      { id: 'loading_catalog', key: 'plan.stage.catalog', minPct: 35 },
      { id: 'synthesizing_plan', key: 'plan.stage.graph', minPct: 65 },
      { id: 'hydrating_graph', key: 'plan.stage.ready', minPct: 92 },
    ]);

    const MODEL_VALUE_SEP = ':::';


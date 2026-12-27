/**
 * Prompt integration for `@local/dsh-agent-factory`:
 *  1. Static KV-cache-safe baseline section introducing `factory_orchestrate` / `factory_inspect`.
 *  2. Per-agent dynamic armed-mode section: when the user toggles the `◈ Factory` button
 *     in the chat composer for that session, injects the active Factory Mode directive so
 *     the root agent immediately dispatches the user's plain-language task to `factory_orchestrate`
 *     with all chosen presets, blueprints, approval mode, and model/effort overrides!
 */

export const BASELINE_SECTION_NAME = 'local-agent-factory:guidance';
export const ARMED_SECTION_NAME = 'local-agent-factory:armed';

export const BASELINE_PROMPT_TEXT = [
  '## Agentic Process Factory (`factory_orchestrate`, `factory_inspect`, `factory_control`)',
  '- When the user explicitly asks to use the Agent Factory / multi-agent graph / Ralph factory (or when Factory Mode is armed in the composer), call `factory_orchestrate` with a complete objective, observable acceptance criteria, and any model/provider/effort preferences the user mentioned.',
  '- `factory_orchestrate` works for BOTH software engineering (using isolated Git worktrees + dedicated Merge/Integrator + Ralph Loop v2 + blind critics) AND non-code workflows (research, data/document audits, synthesis with Artifact Workspaces and deterministic validators).',
  '- Do NOT do the work manually inline when Factory Mode is armed — delegate the full task to `factory_orchestrate` so the user sees the live visual graph, cost dashboard, and independent quality gates.',
].join('\n');

export function buildArmedDirective(mode) {
  if (!mode?.armed) return '';
  const extras = [
    mode.ambitionMode ? `, ambitionMode="${mode.ambitionMode}"` : '',
    mode.limitMode ? `, limitMode="${mode.limitMode}"` : '',
    mode.blueprintId ? `, blueprintId="${mode.blueprintId}"` : '',
    mode.budgetUsd ? `, budgetUsd=$${mode.budgetUsd}` : '',
    mode.maxTokens ? `, maxTokens=${mode.maxTokens}` : '',
    mode.targetWorkspaceRoot ? `, cwd="${mode.targetWorkspaceRoot}"` : '',
  ].join('');
  const lines = [
    '## [ACTIVE] Agent Factory Mode Is ARMED For This Session',
    'The user enabled the **Factory** toggle in the composer for this chat.',
    `Active configuration: qualityPreset="${mode.qualityPreset}", approvalMode="${mode.approvalMode}"${extras}, useWorktrees=${mode.useWorktrees}.`,
    Object.keys(mode.roleOverrides ?? {}).length > 0
      ? `Explicit role model/effort overrides: ${JSON.stringify(mode.roleOverrides)}`
      : '',
    'Action required on the user\'s task message: IMMEDIATELY invoke `factory_orchestrate` passing the user\'s full task as `objective`, clear `criteria`, and any additional model/role preferences they mentioned in text (merged into `roleOverrides`). Do not bypass the factory by implementing the task directly in this turn.',
  ].filter(Boolean);
  return lines.join('\n');
}

export function registerFactoryPromptSections(ctx, service) {
  const disposers = [];
  let active = true;
  const getSvc = key => (typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]);
  const admitted = ({ toolStep, scope } = {}) => {
    if (!active || service.shutdown?.signal.aborted) return false;
    const toolsSvc = getSvc('tools');
    const agent = toolStep?.agent ?? scope;
    const declarations = toolStep?.declarations ?? toolsSvc?.getAll?.(scope) ?? [];
    if (declarations.some(entry => entry.name === 'factory_orchestrate')) return true;
    // Under DSH 0.3.0-rc.1 PTC root, `declarations` contains only `run_code`, while
    // `factory_orchestrate` is exposed inside PTC programs for root agents.
    if (declarations.some(entry => entry.name === 'run_code')) {
      try {
        const subagents = getSvc('subagents');
        if (agent && subagents && typeof subagents.rootOf === 'function' && subagents.rootOf(agent) !== agent) {
          return false;
        }
        if (typeof toolsSvc?.names === 'function') {
          const info = toolsSvc.names(agent ?? scope);
          if (info?.known?.has?.('factory_orchestrate')) return true;
        } else if (typeof toolsSvc?.get === 'function' && toolsSvc.get('factory_orchestrate', agent ?? scope)) {
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  };
  const sp = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : ctx?.systemPrompt;
  if (sp && typeof sp.section === 'function') {
    disposers.push(sp.section({
      name: BASELINE_SECTION_NAME,
      order: 2570,
      interpolate: false,
      text: assembly => admitted(assembly) ? BASELINE_PROMPT_TEXT : '',
    }));

    // Read the current owner at assembly time, including sessions already open
    // during a plugin reload. Both registrations belong to this plugin's fiber.
    disposers.push(sp.section({
      name: ARMED_SECTION_NAME,
      order: 2575,
      interpolate: false,
      text: assembly => {
        if (!admitted(assembly)) return '';
        const agent = assembly?.toolStep?.agent ?? assembly?.scope;
        if (!agent?.id) return '';
        try {
          if (getSvc('subagents')?.rootOf(agent) !== agent) return '';
        } catch {
          // A disposed agent no longer has a root.
          return '';
        }
        // Only an explicit, already-normalized in-memory mode can be armed.
        return buildArmedDirective(service.getSessionMode(agent.id, { includeDefaults: false }));
      },
    }));
  }

  return () => {
    active = false;
    for (const d of disposers.splice(0).reverse()) {
      try { d?.(); } catch {}
    }
  };
}

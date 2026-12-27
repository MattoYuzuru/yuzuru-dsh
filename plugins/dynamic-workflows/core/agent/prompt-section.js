/**
 * Conditional, KV-cache-safe system prompt section for `@local/dsh-workflows`.
 *
 * - Order `2590` (collision-free across DOTS and all 5 modes).
 * - Baseline guidance strictly `<= 120` tokens.
 * - Admits both native (`toolStep.declarations`) and PTC (`run_code` + `tools.names(agent).known`).
 */

import { getOptionalService } from '../shared/cordis-utils.js'
import { isRestrictedPreset, isRootAgent } from './tools.js'

export const PROMPT_SECTION_NAME = 'local-workflows:guidance'
export const PROMPT_SECTION_ORDER = 2590

export const BASELINE_PROMPT_TEXT = [
  '## Dynamic Workflows (`run_workflow`)',
  '- For repeatable multi-agent Python pipelines, batch file sweeps, or budgeted fan-out (`parallel`/`pipeline`/`with_budget`), call `run_workflow` with `Description` and `Script` (or saved `ScriptPath` from `.agents/workflows/`).',
  '- Top-level `await`, `agent(prompt, schema, role, type_name, workspace, model)`, `phase()`, `log()`, `tokens_used()`, `trajectory()`, and `call_tool()` are pre-injected.',
].join('\n')

export function buildArmedDirective(mode) {
  if (!mode?.armed) return ''
  const taskLine = mode.task
    ? `Task requested via /run-workflow: ${JSON.stringify(mode.task)}`
    : 'The user armed Dynamic Workflow mode for this turn.'
  return [
    '### [ACTIVE] `/run-workflow` Mode Armed',
    taskLine,
    'Write a clean Python 3 workflow script using the pre-injected DSL (`phase`, `log`, `agent`, `parallel`, `pipeline`, `with_budget`) and immediately invoke `run_workflow`.',
  ].join('\n')
}

export function isWorkflowAdmitted(ctx, { toolStep, scope } = {}) {
  const toolsSvc = getOptionalService(ctx, 'tools')
  const agent = toolStep?.agent ?? scope
  if (agent && (!isRootAgent(ctx, agent) || isRestrictedPreset(ctx, agent))) {
    return false
  }
  const declarations = toolStep?.declarations ?? toolsSvc?.getAll?.(scope) ?? []
  if (declarations.some(entry => entry.name === 'run_workflow')) return true
  if (declarations.some(entry => entry.name === 'run_code')) {
    try {
      if (typeof toolsSvc?.names === 'function') {
        const info = toolsSvc.names(agent ?? scope)
        if (info?.known?.has?.('run_workflow')) return true
      } else if (typeof toolsSvc?.get === 'function' && toolsSvc.get('run_workflow', agent ?? scope)) {
        return true
      }
    } catch {
      return false
    }
  }
  return false
}

export function registerPromptSection(ctx, service) {
  const sp = getOptionalService(ctx, 'systemPrompt')
  if (!sp || typeof sp.section !== 'function') return () => {}
  return sp.section({
    name: PROMPT_SECTION_NAME,
    order: PROMPT_SECTION_ORDER,
    interpolate: false,
    text: (assembly = {}) => {
      if (!isWorkflowAdmitted(ctx, assembly)) return ''
      const agent = assembly?.toolStep?.agent ?? assembly?.scope
      const armed = agent?.id ? service.getSessionMode(agent.id) : null
      if (!armed?.armed) return BASELINE_PROMPT_TEXT
      return `${BASELINE_PROMPT_TEXT}\n\n${buildArmedDirective(armed)}`
    },
  })
}

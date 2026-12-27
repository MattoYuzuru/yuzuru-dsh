/**
 * Conditional, KV-cache-friendly system prompt section for `@local/dsh-teamwork`.
 *
 * - Order: `2600` (collision-free per SPEC §3.1)
 * - Baseline budget: <= 120 tokens
 * - Supports BOTH native `toolStep.declarations` AND PTC `run_code` + `tools.names(agent).known`
 */

import { getOptionalService } from '../shared/cordis-utils.js'

export const PROMPT_SECTION_NAME = 'local-teamwork:guidance'
export const PROMPT_SECTION_ORDER = 2600

export const PROMPT_SECTION_TEXT = [
  '## Teamwork (`teamwork` / `/teamwork`)',
  '- Use `teamwork` ONLY for large multi-milestone projects (Hrs–Days) needing a Phase 1 scoping interview, dedicated project directory, and 4 independent verification gates (Critic, Challenger, Auditor, Success Auditor).',
  '- Lighter fixes belong in `boost_run` or `invoke_subagent`; collaborative peer boards belong in `swarm`.',
].join('\n')

function isTeamworkAdmitted(ctx, { toolStep, scope, agent } = {}) {
  const targetAgent = agent ?? scope
  const declarations = toolStep?.declarations
  if (Array.isArray(declarations)) {
    if (declarations.some(d => d?.name === 'teamwork')) return true
    if (declarations.some(d => d?.name === 'run_code')) {
      const tools = getOptionalService(ctx, 'tools')
      if (targetAgent && typeof tools?.names === 'function') {
        try {
          const info = tools.names(targetAgent)
          if (info?.known?.has?.('teamwork') || info?.restrictable?.has?.('teamwork')) return true
        } catch {}
      }
      const fallbackEntries = tools?.getAll?.(targetAgent) ?? []
      if (fallbackEntries.some(e => e?.name === 'teamwork')) return true
    }
    return false
  }
  const tools = getOptionalService(ctx, 'tools')
  const entries = tools?.getAll?.(targetAgent) ?? []
  return entries.some(entry => entry?.name === 'teamwork')
}

export function registerPromptSection(ctx) {
  const sp = getOptionalService(ctx, 'systemPrompt')
  if (!sp || typeof sp.section !== 'function') return () => {}
  return sp.section({
    name: PROMPT_SECTION_NAME,
    order: PROMPT_SECTION_ORDER,
    interpolate: false,
    text: (assemblyCtx = {}) => {
      return isTeamworkAdmitted(ctx, assemblyCtx) ? PROMPT_SECTION_TEXT : ''
    },
  })
}

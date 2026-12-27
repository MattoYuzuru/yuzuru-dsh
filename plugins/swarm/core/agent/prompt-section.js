/**
 * Conditional, KV-cache-friendly system prompt section for `@local/dsh-swarm`.
 *
 * - Order `2595` (disjoint from DOTS `2560` and all sibling modes `2580..2600`).
 * - Supports BOTH native `toolStep.declarations` AND PTC (`run_code` + `tools.names(agent).known`).
 * - Stays <= 120 tokens at baseline ("Start Light" guard).
 */

import { getOptionalService } from '../shared/cordis-utils.js'
import { SWARM_ALL_TOOL_NAMES } from './tools.js'

export const PROMPT_SECTION_NAME = 'local-swarm:guidance'
export const PROMPT_SECTION_ORDER = 2595

export const COORDINATOR_PROMPT_TEXT = [
  '## Swarm (`swarm`, `post_message`, `read_board`, `swarm_wait`)',
  '- Use Swarm for multi-agent parallel/cross-functional work over a durable `#seq` board; idle `waiting` workers cost 0 tokens.',
  '- Coordinator splits work via `swarm({ action: "add", ... })`, coordinates via `post_message` (`@name`/`@group`/`@all`/`@#channel`), awaits replies via `swarm_wait` (0 tokens), and hot-switches `waiting` workers via `swarm({ action: "model" })`.',
].join('\n')

export const WORKER_PROMPT_TEXT = [
  '## Swarm Worker (`post_message`, `read_board`, `swarm_wait`)',
  '- Coordinate exclusively via the Swarm board (`post_message`, `read_board`, `swarm_wait`); cite `#seq` and end your turn or call `swarm_wait` to park at 0 tokens.',
].join('\n')

function collectAdmittedToolNames(ctx, { toolStep, scope, agent } = {}) {
  const targetScope = scope ?? agent
  const declared = toolStep?.declarations ?? getOptionalService(ctx, 'tools')?.getAll?.(targetScope) ?? []
  const declaredNames = new Set(declared.map(entry => entry?.name).filter(Boolean))

  // Native admission
  if (SWARM_ALL_TOOL_NAMES.some(n => declaredNames.has(n))) {
    return declaredNames
  }

  // PTC admission: `run_code` declared + `tools.names(agent).known`
  if (declaredNames.has('run_code')) {
    const toolsSvc = getOptionalService(ctx, 'tools')
    if (toolsSvc && typeof toolsSvc.names === 'function' && targetScope) {
      try {
        const known = toolsSvc.names(targetScope)?.known
        if (known && typeof known.has === 'function') {
          const admitted = new Set()
          for (const n of SWARM_ALL_TOOL_NAMES) {
            if (known.has(n)) admitted.add(n)
          }
          return admitted
        }
      } catch {}
    }
    // Fallback if `tools.names` is unavailable on a mock runtime
    try {
      const regAll = SWARM_ALL_TOOL_NAMES.filter(n => toolsSvc?.getRegistration?.(n, targetScope))
      if (regAll.length > 0) return new Set(regAll)
    } catch {}
  }

  return new Set()
}

export function registerPromptSection(ctx) {
  const sp = getOptionalService(ctx, 'systemPrompt')
  if (!sp || typeof sp.section !== 'function') return () => {}

  return sp.section({
    name: PROMPT_SECTION_NAME,
    order: PROMPT_SECTION_ORDER,
    interpolate: false,
    text: (assembleCtx = {}) => {
      const admitted = collectAdmittedToolNames(ctx, assembleCtx)
      if (admitted.size === 0) return ''
      if (admitted.has('swarm')) return COORDINATOR_PROMPT_TEXT
      if (admitted.has('post_message')) return WORKER_PROMPT_TEXT
      return ''
    },
  })
}

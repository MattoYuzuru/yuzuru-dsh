/**
 * Conditional, KV-cache-friendly system prompt section for `@local/dsh-daily-tasks`.
 *
 * - Contains NO dynamic dates or timestamps so prompt prefix caching stays intact.
 * - Gates output on `assemblyCtx.toolStep.declarations` so subagents and restricted presets that
 *   do not admit `daily_tasks_*` pay 0 tokens.
 */

import { getOptionalService } from '../shared/cordis-utils.js'

export const PROMPT_SECTION_NAME = 'local-daily-tasks:guidance'
export const PROMPT_SECTION_ORDER = 2550

function buildPromptText({ hasList, hasUpdate, hasExport }) {
  const names = []
  if (hasList) names.push('`daily_tasks_list`')
  if (hasUpdate) names.push('`daily_tasks_update`')
  if (hasExport) names.push('`daily_tasks_export`')
  if (names.length === 0) return ''

  const actions = []
  if (hasList) actions.push('`daily_tasks_list` reads/searches days')
  if (hasUpdate) actions.push('`daily_tasks_update` mutates (`move`/`copy` need `targetDate`; `edit` clears startTime/workspace with "", durationMin with 0)')
  if (hasExport) actions.push('`daily_tasks_export` copies/exports')

  return [
    '## Daily Plan (`daily_tasks_*`)',
    '- Persistent user tasks live in `daily_tasks_*` (never use `todo_write` for user tasks).',
    `- ${actions.join('; ')}.`,
  ].join('\n')
}

export const PROMPT_SECTION_TEXT = buildPromptText({
  hasList: true,
  hasUpdate: true,
  hasExport: true,
})

/**
 * Register the conditional system prompt section if `ctx.systemPrompt` is available.
 * @param {object} ctx
 * @returns {() => void} disposer
 */
export function registerPromptSection(ctx) {
  const sp = getOptionalService(ctx, 'systemPrompt')
  if (!sp || typeof sp.section !== 'function') return () => {}
  return sp.section({
    name: PROMPT_SECTION_NAME,
    order: PROMPT_SECTION_ORDER,
    interpolate: false,
    text: ({ toolStep, scope } = {}) => {
      const entries = toolStep?.declarations ?? getOptionalService(ctx, 'tools')?.getAll?.(scope) ?? []
      const has = name => entries.some(entry => entry.name === name)
      return buildPromptText({
        hasList: has('daily_tasks_list'),
        hasUpdate: has('daily_tasks_update'),
        hasExport: has('daily_tasks_export'),
      })
    },
  })
}

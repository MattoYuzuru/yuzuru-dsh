/**
 * Human-facing `/run-workflow` slash command registered on `ctx.commands`.
 */

import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { getOptionalService } from '../shared/cordis-utils.js'

const HELP_TEXT = [
  'Dynamic Workflows commands (`/run-workflow`):',
  '  /run-workflow list                  — list saved .py workflows in .agents/workflows/ and ~/.dsh/workflows/',
  '  /run-workflow status                — show active and recent workflow runs',
  '  /run-workflow stop [runId]          — stop the active workflow run',
  '  /run-workflow <path/to/script.py>   — execute a saved or workspace Python workflow script',
  '  /run-workflow <task description>    — arm workflow mode so the agent builds & runs a Python workflow',
].join('\n')

function parseArgsTokens(tokens) {
  const args = {}
  for (const tok of tokens) {
    const eq = tok.indexOf('=')
    if (tok.startsWith('--') && eq > 2) {
      const key = tok.slice(2, eq)
      const rawVal = tok.slice(eq + 1)
      if (rawVal === 'true') args[key] = true
      else if (rawVal === 'false') args[key] = false
      else if (/^-?\d+(?:\.\d+)?$/.test(rawVal)) args[key] = Number(rawVal)
      else args[key] = rawVal
    }
  }
  return args
}

function looksLikeScriptTarget(token, service, cwd) {
  if (!token) return false
  if (token.endsWith('.py') || token.includes('/') || token.includes('\\')) return true
  const saved = service.listSavedWorkflows(cwd)
  if (saved.some(w => w.id === token)) return true
  const candidate = isAbsolute(token) ? token : resolve(cwd, token)
  return existsSync(candidate) && candidate.endsWith('.py')
}

export async function executeRunWorkflowCommand(ctx, service, invocation = {}) {
  const raw = String(invocation.rawInput ?? '').trim()
  const sessionId = invocation.agent?.id ?? null
  const cwd = service.resolveDefaultCwd(invocation.agent ?? null)

  if (!raw || raw.toLowerCase() === 'help' || raw === '?') {
    return { kind: 'success', text: HELP_TEXT }
  }

  const parts = raw.split(/\s+/).filter(Boolean)
  const cmd = parts[0].toLowerCase()

  if (cmd === 'list') {
    const items = service.listSavedWorkflows(cwd)
    if (items.length === 0) {
      return {
        kind: 'success',
        text: 'No saved workflows found in `.agents/workflows/` or `~/.dsh/workflows/`.',
      }
    }
    const lines = [`Saved Dynamic Workflows (${items.length}):`]
    for (const w of items) {
      const desc = w.description ? ` — ${w.description}` : ''
      lines.push(`- \`${w.id}\` [${w.scope}] (${w.relativePath})${desc}`)
    }
    return { kind: 'success', text: lines.join('\n') }
  }

  if (cmd === 'status') {
    const runs = service.listRuns({ sessionId, limit: 10 })
    if (runs.length === 0) {
      return { kind: 'success', text: 'No Dynamic Workflow runs recorded yet.' }
    }
    const lines = [`Dynamic Workflow runs (${runs.length}):`]
    for (const r of runs) {
      const phase = r.currentPhase ? ` | phase: ${r.currentPhase}` : ''
      const tok = r.tokens?.totalTokens ? ` | ${r.tokens.totalTokens} tok` : ''
      lines.push(`- \`${r.id}\` [${r.status}] ${r.title}${phase}${tok} (${r.agents?.length ?? 0} agents)`)
    }
    return { kind: 'success', text: lines.join('\n') }
  }

  if (cmd === 'stop') {
    const targetId = parts[1] || service.getActiveRunForSession(sessionId)?.id || service.listRuns({ limit: 10 }).find(r => r.status === 'running')?.id
    if (!targetId) {
      return { kind: 'success', text: 'No active workflow run to stop.' }
    }
    const stopped = await service.stopRun(targetId, 'Stopped via /run-workflow stop')
    return { kind: 'success', text: `Stopped workflow \`${stopped.id}\` (status: ${stopped.status}).` }
  }

  if (looksLikeScriptTarget(parts[0], service, cwd)) {
    const scriptPath = parts[0]
    const args = parseArgsTokens(parts.slice(1))
    const run = await service.runWorkflow({
      scriptPath,
      description: `Run workflow ${scriptPath}`,
      args,
      cwd,
      parent: invocation.agent ?? null,
      sessionId,
    }, invocation.signal)

    const lines = [`Workflow \`${run.id}\` finished with status **${run.status}**.`]
    if (run.phases?.length) lines.push(`Phases: ${run.phases.map(p => p.name).join(' -> ')}`)
    if (run.logs?.length) {
      lines.push('Logs:')
      for (const l of run.logs.slice(-20)) lines.push(`  ${l.text}`)
    }
    if (run.error) lines.push(`Error: ${run.error}`)
    return { kind: run.status === 'completed' ? 'success' : 'error', text: lines.join('\n') }
  }

  if (sessionId) {
    service.setSessionMode(sessionId, { armed: true, task: raw })
  }
  return {
    kind: 'success',
    text: `Dynamic Workflow mode armed for task: "${raw}". Send your message (or let the agent run \`run_workflow\`) to generate and execute the Python workflow.`,
  }
}

export function registerSlashCommands(ctx, service) {
  const commands = getOptionalService(ctx, 'commands')
  if (!commands || typeof commands.register !== 'function') return () => {}

  try {
    return commands.register({
      definitionId: '@local/dsh-workflows:run-workflow',
      name: 'run-workflow',
      description: 'Run a saved Python workflow, inspect status, stop a run, or arm workflow generation',
      input: { hint: '[list | status | stop | path/to/script.py | task]' },
      async handler(invocation) {
        try {
          return await executeRunWorkflowCommand(ctx, service, invocation)
        } catch (error) {
          return { kind: 'error', text: error?.message || String(error) }
        }
      },
    })
  } catch {
    return () => {}
  }
}

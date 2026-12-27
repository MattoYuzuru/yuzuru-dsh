/**
 * Slash command `/swarm` registered on `ctx.commands`.
 *
 * Supports:
 *  - `/swarm <task>`   — initialize/title swarm for current session and post kickoff
 *  - `/swarm board`    — display numbered `#seq` board posts
 *  - `/swarm status`   — display live member table & channels
 *  - `/swarm stop`     — stop swarm, abort workers, clean up worktrees
 *  - `/swarm help`     — show command summary
 */

import { getOptionalService } from '../shared/cordis-utils.js'

const HELP_TEXT = [
  'Swarm commands (/swarm):',
  '  /swarm <task>   — start or initialize a Swarm session for this chat',
  '  /swarm board    — show live #seq board posts and open Swarm board',
  '  /swarm status   — show Swarm members, models, and channels',
  '  /swarm stop     — stop Swarm, abort active workers, and clean worktrees',
].join('\n')

function formatBoardSummary(board) {
  if (!board || !board.swarmId) {
    return 'No active Swarm in this session. Use `/swarm <task>` to start one.'
  }
  const lines = [`Swarm "${board.title}" (${board.swarmId}) [${board.status}] — #${board.latestSeq} posts`]
  lines.push('Members:')
  for (const m of board.members ?? []) {
    const modelStr = m.modelSelection ? `${m.modelSelection.provider}/${m.modelSelection.model}` : 'inherit'
    lines.push(`  @${m.name} (${m.role}) [${m.status}] ${modelStr}`)
  }
  if ((board.posts ?? []).length > 0) {
    lines.push('Recent posts:')
    for (const p of board.posts.slice(-15)) {
      const ch = p.channel && p.channel !== 'general' ? ` [#${p.channel}]` : ''
      lines.push(`  #${p.seq}${ch} @${p.author}: ${p.text}`)
    }
  } else {
    lines.push('Board is empty.')
  }
  return lines.join('\n')
}

export async function executeSwarmCommand(service, invocation = {}) {
  const raw = String(invocation.rawInput ?? '').trim()
  const agent = invocation.agent ?? null
  const sessionId = agent?.id ?? agent?.session?.id ?? null

  if (!raw || raw.toLowerCase() === 'status') {
    const board = service.readBoard({ agent, sessionId, limit: 20 })
    return { kind: 'success', text: formatBoardSummary(board) }
  }

  const lower = raw.toLowerCase()
  if (lower === 'help' || lower === '?') {
    return { kind: 'success', text: HELP_TEXT }
  }

  if (lower === 'board') {
    const board = service.readBoard({ agent, sessionId, limit: 30 })
    service._emit?.('ui.openSwarm', { sessionId, swarmId: board.swarmId, tab: 'board' })
    return { kind: 'success', text: formatBoardSummary(board) }
  }

  if (lower === 'stop') {
    const res = await service.killMember({ target: 'all', agent, sessionId })
    if (!res.swarmId) {
      return { kind: 'success', text: 'No active Swarm to stop.' }
    }
    return {
      kind: 'success',
      text: `Stopped Swarm ${res.swarmId} (cleaned ${res.killed.length} worker(s) and ephemeral worktrees).`,
    }
  }

  // `/swarm <task>`
  const swarm = await service.createSwarm({
    rootSessionId: sessionId,
    title: raw.slice(0, 80),
    objective: raw,
    agent,
  })
  const postRes = await service.postMessage({
    swarmId: swarm.id,
    author: swarm.coordinatorName,
    text: `Swarm started: ${raw}`,
    agent,
    sessionId,
  })
  service._emit?.('ui.openSwarm', { sessionId, swarmId: swarm.id, tab: 'board' })
  return {
    kind: 'success',
    text: `Swarm "${swarm.title}" (${swarm.id}) ready (#${postRes.post.seq}). Use \`swarm({ action: "add", name, brief })\` to add workers or open the Swarm sidebar panel.`,
  }
}

export function registerSlashCommands(ctx, service) {
  const commands = getOptionalService(ctx, 'commands')
  if (!commands || typeof commands.register !== 'function') return () => {}

  try {
    return commands.register({
      definitionId: '@local/dsh-swarm:swarm',
      name: 'swarm',
      description: 'Start, inspect, or stop an asynchronous Swarm team on a shared message board',
      input: { hint: '[<task> | board | status | stop | help]' },
      async handler(invocation) {
        try {
          return await executeSwarmCommand(service, invocation)
        } catch (error) {
          return { kind: 'error', text: error?.message || String(error) }
        }
      },
    })
  } catch {
    return () => {}
  }
}

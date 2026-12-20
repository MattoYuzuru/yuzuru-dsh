import { getService } from './policy.js'

const BUILTIN_GOAL = '@deepseek-ai/dsh-command-goal'
const ALIAS_ID = '@local/dsh-agent-hub/go'

/** Optional objective-only alias logged and dispatched as one normal DSH command. */
export function mountGoalAlias(ctx) {
  const commands = getService(ctx, 'commands')
  if (typeof commands?.register !== 'function' || typeof commands.find !== 'function') return
  try {
    commands.register({
      definitionId: ALIAS_ID,
      name: 'go',
      description: 'Set a goal for a long-running task',
      input: { hint: '<objective>', attachments: true },
      handler(invocation) {
        const objective = invocation.rawInput.trim()
        if (!objective) return { kind: 'error', text: 'Usage: /go <objective>' }
        if (/^(?:pause|resume|clear)$|^edit(?:\s|$)/iu.test(objective)) {
          return { kind: 'error', text: 'Use /goal for goal controls. Usage: /go <objective>' }
        }
        invocation.signal.throwIfAborted()
        const goal = commands.find(invocation.agent, 'goal')
        if (goal?.definitionId !== BUILTIN_GOAL) {
          return { kind: 'error', text: 'The built-in /goal command is unavailable for this session.' }
        }
        return goal.handler(invocation)
      },
    })
  } catch (error) {
    if (!/^command "go" is already registered\b/.test(error?.message ?? '')) throw error
    ctx.logger?.warn?.('agent-hub: /go is already registered')
  }
}

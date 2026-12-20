/**
 * Turn a harness request into Agent Client Protocol prompt blocks.
 *
 * The Antigravity session keeps its own conversation, so a turn forwards only
 * the newest human message. When the remote session starts mid-conversation
 * (new session, resumed log, model switch, working-directory change) it first
 * receives a bounded transcript of the earlier turns.
 *
 * Image bytes are read through the injected `readImage` function, so everything
 * else here stays pure and testable.
 */

/** Earlier messages a transcript carries, and the per-message text bound. */
export const TRANSCRIPT_MAX_MESSAGES = 12
export const TRANSCRIPT_MAX_CHARS = 2000
const ARGS_SUMMARY_CHARS = 240

/** Human prompts only: context notices carry other producer kinds. */
export function humanMessages(messages) {
  return messages.filter(message => message.role === 'user' && message.source?.kind === 'user')
}

/** Text of a message's text blocks, joined with blank lines. */
export function messageText(message) {
  return (message?.content ?? [])
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('\n\n')
}

/**
 * The working directory a request announced, when the live session is not reachable.
 * @returns {string | undefined} absolute path from the latest "Current working directory" notice.
 */
export function workingDirectoryFrom(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    for (const block of messages[index].content ?? []) {
      if (block?.type !== 'text') continue
      const match = /Current working directory: ("(?:[^"\\]|\\.)*")\./.exec(block.text)
      if (match !== null) {
        try {
          return JSON.parse(match[1])
        } catch {
          continue
        }
      }
    }
  }
  return undefined
}

/**
 * Bounded transcript of the turns before `latestId`.
 * @returns {string} empty when there is nothing earlier worth forwarding.
 */
export function transcript(messages, latestId) {
  const lines = []
  for (const message of messages) {
    if (message.id === latestId) break
    if (message.role === 'user' && message.source?.kind === 'user') {
      lines.push(`User: ${clip(messageText(message))}`)
    } else if (message.role === 'assistant') {
      lines.push(`Assistant: ${clip(messageText(message))}`)
    }
  }
  const kept = lines.filter(line => !line.endsWith(': ')).slice(-TRANSCRIPT_MAX_MESSAGES)
  if (kept.length === 0) return ''
  return [
    '[Context from DeepSeek Harness] This conversation started before the Antigravity session was connected.',
    `The earlier ${kept.length} messages follow, oldest first; the newest user message comes after this block.\n`,
    ...kept,
  ].join('\n')
}

/**
 * Prompt blocks for one human message: text as-is, images as base64 image blocks.
 * @param {object} message - the user message to forward.
 * @param {(ref: object) => Promise<{ data: Uint8Array } | undefined>} readImage - verified image reader.
 * @returns {Promise<object[]>} ACP content blocks.
 */
export async function promptBlocks(message, readImage) {
  const blocks = []
  for (const block of message.content ?? []) {
    if (block?.type === 'text') {
      if (block.text.trim() !== '') blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block?.type !== 'image') continue
    const placeholder = { type: 'text', text: `[image${block.attachment?.name !== undefined ? ` ${block.attachment.name}` : ''} could not be forwarded]` }
    if (block.offloaded === true || typeof readImage !== 'function') {
      blocks.push(placeholder)
      continue
    }
    try {
      const stored = await readImage(block.attachment)
      if (stored === undefined) {
        blocks.push(placeholder)
        continue
      }
      blocks.push({
        type: 'image',
        data: Buffer.from(stored.data).toString('base64'),
        mimeType: stored.ref?.mediaType ?? block.attachment.mediaType ?? 'image/png',
      })
    } catch {
      blocks.push(placeholder)
    }
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '(empty message)' })
  return blocks
}

/**
 * Follow-up text when the harness requests another step for a message the
 * remote session already answered: the context notices queued since then.
 */
export function followUpText(messages, answeredId) {
  const notices = []
  let seen = false
  for (const message of messages) {
    if (!seen) {
      seen = message.id === answeredId
      continue
    }
    if (message.role === 'user' && message.source?.kind !== 'user') {
      const text = messageText(message).trim()
      if (text !== '') notices.push(clip(text))
    }
  }
  if (notices.length === 0) return '[Follow-up from DeepSeek Harness] Continue the task if anything remains; otherwise reply briefly.'
  return `[Follow-up from DeepSeek Harness] New context since your last answer:\n\n${notices.join('\n\n')}`
}

/**
 * Flatten a one-shot auxiliary request (compaction and similar purposes) into
 * one text prompt, since the remote agent is not a bare completion model.
 */
export function oneShotText(options) {
  const parts = []
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    parts.push(`[System instructions]\n${options.system}`)
  }
  for (const message of options.messages ?? []) {
    const text = messageText(message).trim()
    if (text === '') continue
    const role = message.role === 'assistant' ? 'Assistant' : message.role === 'system' ? 'System' : 'User'
    parts.push(`${role}:\n${clip(text, 20_000)}`)
  }
  parts.push('[Instruction] Complete the task above with a plain text answer; do not use tools or modify files.')
  return parts.join('\n\n')
}

/** One-line summary of a tool call's arguments, for permission prompts and the trace. */
export function summarizeArgs(args) {
  if (args === undefined || args === null) return ''
  let text
  if (typeof args === 'string') text = args
  else {
    try {
      text = JSON.stringify(args)
    } catch {
      text = String(args)
    }
  }
  return clip(text, ARGS_SUMMARY_CHARS)
}

function clip(text, limit = TRANSCRIPT_MAX_CHARS) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}… [truncated]`
}

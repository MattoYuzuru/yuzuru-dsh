/**
 * Message projection helpers for turning Harness `GenerateOptions` messages into
 * external agent prompts, transcripts, multimodal image blocks, and wire messages.
 *
 * Pure JS with zero host imports.
 */

import { getService } from './policy.js'

const CWD_RE = /Current working directory:\s*"((?:[^"\\\r\n]|\\.)*)"/g

export const TURN_INPUT_KINDS = new Set([
  'user',
  'agent-message',
  'team-message',
  'subagent-settled',
  'user-question-reply',
  'retry',
  'schedule',
  'session-auto-resume',
  'skill-invocation',
  'goal',
])

export const AMBIENT_KINDS = new Set([
  'runtime-context',
  'time-context',
  'working-directory',
  'agent-instructions',
  'plan-mode',
  'todo-reminder',
  'repeat-tool-reminder',
  'tool-registry',
  'ptc-mode',
  'skill-catalog',
  'model-selection',
  'user-approval',
  'tool-jobs',
  'timeline-priority',
  'latest-reminder',
  'action-cards',
  'compact-checkpoint',
  'tool-goal',
  'cua-activity',
  'cua-held-inputs',
  'cua-inputs-released',
  'dsh-session-title-llm',
  'session-reference',
  'plugin-reference',
])

function hasNonEmptyContent(content) {
  if (typeof content === 'string') return content.trim().length > 0
  return Array.isArray(content) && content.length > 0
}

/**
 * Determine whether a message is a turn-driving user input (human prompt, agent/team relay,
 * subagent settlement, retry, scheduled trigger, etc.) rather than an ambient context injection.
 */
export function isTurnInputMessage(msg) {
  if (msg?.role !== 'user') return false
  if (!hasNonEmptyContent(msg.content)) return false
  const kind = msg.source?.kind
  if (kind !== undefined) {
    if (TURN_INPUT_KINDS.has(kind)) return true
    if (AMBIENT_KINDS.has(kind)) return false
    const form = msg.source?.form
    return form === 'relay' || form === 'notice'
  }
  const text = plainText(msg.content).trimStart()
  if (text.startsWith('<system-reminder>') || text.startsWith('Time sampled while preparing turn')) return false
  return true
}

/** Extract turn-driving user messages (excluding ambient/system-reminder injections). */
export function humanMessages(messages) {
  if (!Array.isArray(messages)) return []
  return messages.filter(isTurnInputMessage)
}

/** Flatten all text blocks of a message into plain text. */
export function plainText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** Fold the named DSH system-prompt section across amendments and rebuilds. */
export function systemSection(messages, name) {
  for (const message of (messages ?? []).toReversed()) {
    if (message.role !== 'system' || message.source?.kind !== 'system-prompt') continue
    const section = message.source.sections?.find(entry => entry.name === name)
    if (section) return section.state === 'active' ? plainText([message.content[section.contentIndex]]).trim() : undefined
    if (message.source.reset || message.source.complete) return undefined
  }
}

export function intelligentUiGuidance(ctx) {
  const chatUi = getService(ctx, 'chatUi')
  if (!chatUi || typeof chatUi.getGuidance !== 'function') return undefined
  const raw = chatUi.getGuidance({ surface: 'external' })
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed !== '' ? trimmed : undefined
}

/**
 * Intelligent UI guidance is on by default for every external route, including routes
 * added later; `intelligentUi: false` opts a single route out. It is only forwarded while
 * the optional `ctx.chatUi` service is mounted, so disabling `chat-ui` stops it everywhere.
 * `openai-compat` routes already receive the DSH system prompt natively.
 */
export function intelligentUiEnabled(config) {
  return Boolean(config) && config.driver !== 'openai-compat' && config.intelligentUi !== false
}

/** Current guidance text for a route from optional `ctx.chatUi`, or undefined when disabled/unavailable. */
export function routeUiGuidance(config, ctx) {
  return intelligentUiEnabled(config) ? intelligentUiGuidance(ctx) : undefined
}

/** Extract the latest working directory from DSH's session system-reminder messages if `ctx.workingDirectory` isn't available. */
export function workingDirectoryFrom(messages) {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'user' && msg?.role !== 'system') continue
    const text = plainText(msg.content)
    if (!text.includes('Current working directory:')) continue
    let latest
    for (const match of text.matchAll(CWD_RE)) {
      const rawInner = match[1]
      if (!rawInner) continue
      try {
        const parsed = JSON.parse(`"${rawInner}"`)
        if (typeof parsed === 'string' && parsed.trim() !== '') latest = parsed
      } catch {
        if (rawInner.trim() !== '') latest = rawInner
      }
    }
    if (latest !== undefined) return latest
  }
  return undefined
}

/** Convert raw bytes or an already-base64 string to a base64 string without double-encoding. */
export function toBase64Data(data) {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('base64')
  if (data instanceof Uint8Array || ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('base64')
  }
  return ''
}

/**
 * Load one DSH image content block (`part.type === 'image'`) into `{ mediaType, base64, hostPath, name }`.
 * Handles:
 *  - Offloaded images (`part.offloaded === true`) -> `{ offloaded: true, name }`
 *  - Durable DSH attachments (`part.attachment`) via `ctx.attachments.readImage(ref, signal)`
 *    (supporting `{ ref, data }` and `{ mediaType, data }`) + optional `imageHostPath(ref)`
 *  - Inline base64 or Buffer image payloads (`part.data`)
 */
export async function loadImageAttachment(ctx, part, signal) {
  if (!part || part.type !== 'image') return null
  const name = part.attachment?.name ?? part.name ?? 'image'
  if (part.offloaded === true) {
    return { offloaded: true, name }
  }

  if (part.attachment) {
    const attachments = getService(ctx, 'attachments')
    let hostPath
    if (attachments && typeof attachments.imageHostPath === 'function') {
      try {
        const resolved = attachments.imageHostPath(part.attachment)
        if (typeof resolved === 'string' && resolved.trim() !== '') hostPath = resolved
      } catch {
        hostPath = undefined
      }
    }
    if (attachments && typeof attachments.readImage === 'function') {
      try {
        const loaded = await attachments.readImage(part.attachment, signal)
        if (loaded?.data !== undefined && loaded?.data !== null) {
          const base64 = toBase64Data(loaded.data)
          if (base64) {
            return {
              mediaType: loaded.mediaType ?? loaded.ref?.mediaType ?? part.attachment.mediaType ?? 'image/png',
              base64,
              hostPath,
              name,
            }
          }
        }
      } catch {
        return hostPath
          ? { mediaType: part.attachment.mediaType ?? 'image/png', base64: '', hostPath, name }
          : null
      }
    }
    if (hostPath) {
      return { mediaType: part.attachment.mediaType ?? 'image/png', base64: '', hostPath, name }
    }
    return null
  }

  if (part.data !== undefined && part.data !== null) {
    const base64 = toBase64Data(part.data)
    if (base64) {
      return {
        mediaType: part.mediaType ?? part.mimeType ?? 'image/png',
        base64,
        hostPath: undefined,
        name,
      }
    }
  }
  return null
}

/** Convert one Harness user message into ACP prompt blocks (text + optional base64 images). */
export async function promptBlocks(message, readImage) {
  const blocks = []
  for (const part of message?.content ?? []) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
      blocks.push({ type: 'text', text: part.text })
    } else if (part?.type === 'image') {
      if (part.offloaded === true) {
        blocks.push({ type: 'text', text: `[image omitted: ${part.attachment?.name ?? 'image'}]` })
        continue
      }
      if (part.attachment && typeof readImage === 'function') {
        try {
          const loaded = await readImage(part.attachment)
          if (loaded?.data !== undefined && loaded?.data !== null) {
            const base64 = toBase64Data(loaded.data)
            if (base64) {
              blocks.push({
                type: 'image',
                mimeType: loaded.mediaType ?? loaded.ref?.mediaType ?? part.attachment.mediaType ?? 'image/png',
                data: base64,
              })
              continue
            }
          }
        } catch {
          // Fall through to text placeholder.
        }
        blocks.push({ type: 'text', text: `[attached image: ${part.attachment.name ?? 'image'}]` })
      } else if (part.data !== undefined && part.data !== null) {
        const base64 = toBase64Data(part.data)
        if (base64) {
          blocks.push({
            type: 'image',
            mimeType: part.mediaType ?? part.mimeType ?? 'image/png',
            data: base64,
          })
        }
      }
    }
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
  return blocks
}

/** Build a compact transcript of prior turns when resuming into a fresh external agent process. */
export function transcript(messages, beforeMessageId) {
  if (!Array.isArray(messages)) return ''
  const before = beforeMessageId === undefined ? -1 : messages.findIndex(msg => msg?.id === beforeMessageId)
  const prior = before < 0 ? messages : messages.slice(0, before)
  const checkpoint = prior.findLastIndex(msg => msg?.role === 'user' && msg.source?.kind === 'compact-checkpoint')
  const lines = checkpoint < 0 ? [] : [`Conversation checkpoint:\n${plainText(prior[checkpoint].content).trim().slice(0, 12_000)}`]
  const recent = []
  for (const msg of prior.slice(checkpoint + 1).slice(-24)) {
    if (msg?.role === 'user') {
      if (!isTurnInputMessage(msg)) continue
      const text = plainText(msg.content).trim()
      if (!text) continue
      recent.push(`User:\n${text.slice(0, 4_000)}`)
    } else if (msg?.role === 'assistant') {
      const text = plainText(msg.content).trim()
      if (text) recent.push(`Assistant:\n${text.slice(0, 4_000)}`)
    }
  }
  lines.push(recent.join('\n\n').slice(-16_000))
  if (!lines.some(Boolean)) return ''
  return `Previous conversation context (reconstructed after reconnect):\n\n${lines.filter(Boolean).join('\n\n')}`
}

/** A replacement thread or stateless route lacks the original task. Restore it
 * once as context, keeping images separate for the route's normal encoder. */
export function continuationContext(message) {
  const content = message.content
  return {
    text: `Original request (context only; do not repeat completed actions):\n${plainText(content)}`,
    images: { content: Array.isArray(content) ? content.filter(block => block?.type === 'image') : [] },
  }
}

/** Summarize post-message tool results or follow-up injections when DSH re-enters the same user turn. */
export function followUpText(messages, afterMessageId) {
  if (!Array.isArray(messages)) return 'Continue.'
  const afterIdx = afterMessageId !== undefined
    ? messages.findIndex(msg => msg?.id === afterMessageId)
    : -1
  // A retained input can span several steps, or disappear during compaction. Only
  // current tool results and recognized inputs may become external prompt text.
  const lastReply = messages.findLastIndex(msg => msg?.role === 'assistant')
  const parts = []
  for (let i = Math.max(afterIdx, lastReply) + 1; i < messages.length; i++) {
    const msg = messages[i]
    if (msg?.role !== 'tool' && !isTurnInputMessage(msg)) continue
    const text = plainText(msg.content).trim()
    if (text) parts.push(`[${msg.role}]: ${text}`)
  }
  return parts.length > 0 ? parts.join('\n\n') : 'Continue.'
}

/** Collapse an auxiliary one-shot request (like session title generation or compaction) into one text prompt. */
export function oneShotText(options) {
  const chunks = []
  const sys = options?.system ?? options?.systemPrompt
  if (typeof sys === 'string' && sys.trim() !== '') {
    chunks.push(sys.trim())
  }
  for (const msg of options?.messages ?? []) {
    const text = plainText(msg?.content).trim()
    if (!text) continue
    chunks.push(`${msg.role ?? 'user'}: ${text}`)
  }
  return chunks.join('\n\n')
}

/** Compact one-line summary of tool arguments for reasoning traces. */
export function summarizeArgs(args, maxLen = 140) {
  if (args === undefined || args === null) return ''
  let text
  if (typeof args === 'string') text = args
  else {
    try { text = JSON.stringify(args) } catch { text = String(args) }
  }
  text = text.replace(/\s+/g, ' ').trim()
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text
}

/**
 * Extract plain prompt text from a `ResolvedSubagentStartRequest.prompt` (`ContentBlock[]`).
 */
export function subagentPromptText(prompt) {
  if (typeof prompt === 'string') return prompt
  if (!Array.isArray(prompt)) return ''
  return prompt
    .map((block) => {
      if (block?.type === 'text' && typeof block.text === 'string') return block.text
      if (block?.type === 'file' && block.attachment?.name) return `[file: ${block.attachment.name}]`
      if (block?.type === 'image' && block.attachment?.name) return `[image: ${block.attachment.name}]`
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

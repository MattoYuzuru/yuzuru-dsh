/**
 * Chronological block sequencer for DeepSeek Harness `LlmAdapter.stream()`.
 *
 * Ensures reasoning and text blocks never overlap: switching between
 * `reasoning`, `text`, and `tool-call` blocks immediately emits `block-end` for
 * the previous block before emitting `block-start` for the next block with a
 * strictly monotonic sequential index.
 *
 * Also supports concurrent interleaved `tool-call` slots (as emitted by
 * OpenAI-compatible SSE streams when a model requests parallel tool calls)
 * as well as atomic tool calls (Gemini `functionCall`), closing open tool-call
 * blocks in ascending block-index order before returning to `reasoning`/`text`
 * or on `closeAll()`.
 */

export class StreamBlockWriter {
  /**
   * @param {(chunk: object) => void} emitChunk
   */
  constructor(emitChunk) {
    this.emitChunk = emitChunk
    this.blocks = []
    this.active = null
    /** Map<slotKey, block> for concurrent parallel streaming tool calls. */
    this.openToolCalls = new Map()
    this.hasText = false
    this.hasReasoning = false
    this.hasToolCalls = false
    this.lastWasTrace = false
  }

  /**
   * Append a delta to the currently open block of `kind`, closing any open
   * tool-call blocks or active block of another kind first so blocks stay
   * strictly chronological.
   *
   * @param {'reasoning' | 'text'} kind
   * @param {string} text
   */
  delta(kind, text) {
    if (typeof text !== 'string' || text === '') return
    // Avoid opening a brand-new reasoning block for pure whitespace chunks.
    if (kind === 'reasoning' && this.active?.kind !== 'reasoning' && text.trim() === '') return

    if (this.openToolCalls.size > 0) {
      this.closeToolCalls()
    }
    if (this.active !== null && this.active.kind !== kind) {
      this.closeActive()
    }
    if (this.active === null) {
      const block = { kind, index: this.blocks.length, text: '', closed: false }
      this.blocks.push(block)
      this.active = block
      this.lastWasTrace = false
      if (kind === 'text') this.hasText = true
      else if (kind === 'reasoning') this.hasReasoning = true
      this.emitChunk({ type: 'block-start', index: block.index, blockType: kind })
    }
    this.active.text += text
    this.emitChunk({
      type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
      index: this.active.index,
      text,
    })
  }

  /**
   * Stream free-form model thinking prose. If this immediately follows a tool
   * or plan trace line in the same reasoning block, insert a blank line so the
   * next reasoning step is visually distinct.
   *
   * @param {string} text
   */
  thought(text) {
    if (typeof text !== 'string' || text === '') return
    if (this.active?.kind !== 'reasoning' && text.trim() === '') return

    let payload = text
    if (this.active?.kind === 'reasoning' && this.lastWasTrace) {
      if (!this.active.text.endsWith('\n')) payload = `\n\n${payload}`
      else if (!this.active.text.endsWith('\n\n') && !payload.startsWith('\n')) payload = `\n${payload}`
    }
    this.delta('reasoning', payload)
    this.lastWasTrace = false
  }

  /**
   * Stream a structured trace line (`▶ tool`, `✔ tool`, `✘ tool`, `[plan]`,
   * `[permission]`) inside the reasoning stream with clean line breaks so it
   * never glues onto the end of a thought sentence.
   *
   * @param {string} line
   */
  traceLine(line) {
    if (typeof line !== 'string' || line.trim() === '') return
    const normalized = line.endsWith('\n') ? line : `${line}\n`
    let prefix = ''
    if (this.active?.kind === 'reasoning' && this.active.text.length > 0) {
      if (!this.active.text.endsWith('\n')) {
        prefix = this.lastWasTrace ? '\n' : '\n\n'
      } else if (!this.lastWasTrace && !this.active.text.endsWith('\n\n')) {
        prefix = '\n'
      }
    }
    this.delta('reasoning', `${prefix}${normalized}`)
    this.lastWasTrace = true
  }

  /** Stream assistant answer text. */
  text(text) {
    this.delta('text', text)
  }

  /**
   * Stream a delta for an OpenAI-style parallel `tool-call` slot.
   * Closes any active `reasoning`/`text` block first, while keeping multiple
   * concurrent tool-call slots open simultaneously until `closeToolCalls()` /
   * `closeAll()` or the next `reasoning`/`text` block.
   */
  toolCallDelta(slotKey, { id, name, argumentsDelta = '', thoughtSignature } = {}) {
    if (this.active !== null) {
      this.closeActive()
    }
    let block = this.openToolCalls.get(slotKey)
    if (!block) {
      block = {
        kind: 'tool-call',
        index: this.blocks.length,
        id: id || `call_${this.blocks.length}`,
        name: '',
        arguments: '',
        ...(typeof thoughtSignature === 'string' && thoughtSignature !== '' ? { thoughtSignature } : {}),
        closed: false,
      }
      this.blocks.push(block)
      this.openToolCalls.set(slotKey, block)
      this.hasToolCalls = true
      this.emitChunk({ type: 'block-start', index: block.index, blockType: 'tool-call' })
    }
    if (id) block.id = id
    if (name) block.name += name
    if (typeof thoughtSignature === 'string' && thoughtSignature !== '') {
      block.thoughtSignature = thoughtSignature
    }
    if (argumentsDelta) block.arguments += argumentsDelta
    this.emitChunk({
      type: 'tool-call-delta',
      index: block.index,
      id: block.id,
      ...(name ? { name } : {}),
      argumentsDelta,
    })
    return block
  }

  /**
   * Emit a complete atomic `tool-call` block (e.g. Gemini `functionCall`)
   * with strictly monotonic indexing after closing any active block.
   */
  emitToolCall({ id, name, argumentsJson = '{}', thoughtSignature }) {
    if (this.active !== null) {
      this.closeActive()
    }
    if (this.openToolCalls.size > 0) {
      this.closeToolCalls()
    }
    const block = {
      kind: 'tool-call',
      index: this.blocks.length,
      id: id || `call_${this.blocks.length}`,
      name: name || '',
      arguments: argumentsJson || '{}',
      ...(typeof thoughtSignature === 'string' && thoughtSignature !== '' ? { thoughtSignature } : {}),
      closed: true,
    }
    this.blocks.push(block)
    this.hasToolCalls = true
    this.emitChunk({ type: 'block-start', index: block.index, blockType: 'tool-call' })
    this.emitChunk({
      type: 'tool-call-delta',
      index: block.index,
      id: block.id,
      name: block.name,
      argumentsDelta: block.arguments,
    })
    this.emitChunk({
      type: 'block-end',
      index: block.index,
      block: finalizeBlock(block),
    })
    return block
  }

  /** Close the currently open `reasoning` or `text` block, if any. */
  closeActive() {
    if (this.active === null || this.active.closed) {
      this.active = null
      return
    }
    const block = this.active
    block.closed = true
    this.active = null
    this.lastWasTrace = false
    this.emitChunk({
      type: 'block-end',
      index: block.index,
      block: finalizeBlock(block),
    })
  }

  /** Close all concurrently open `tool-call` slots in ascending index order. */
  closeToolCalls() {
    if (this.openToolCalls.size === 0) return
    const pending = [...this.openToolCalls.values()].sort((a, b) => a.index - b.index)
    this.openToolCalls.clear()
    for (const block of pending) {
      if (block.closed) continue
      block.closed = true
      this.emitChunk({
        type: 'block-end',
        index: block.index,
        block: finalizeBlock(block),
      })
    }
  }

  /** Close any remaining open blocks in order before emitting terminal `usage`/`finish`. */
  closeAll() {
    this.closeActive()
    this.closeToolCalls()
    for (const block of this.blocks) {
      if (block.closed) continue
      block.closed = true
      this.emitChunk({
        type: 'block-end',
        index: block.index,
        block: finalizeBlock(block),
      })
    }
  }
}

function finalizeBlock(block) {
  if (block.kind === 'tool-call') {
    const out = {
      type: 'tool-call',
      id: block.id,
      name: block.name,
      arguments: block.arguments || '{}',
    }
    if (typeof block.thoughtSignature === 'string' && block.thoughtSignature !== '') {
      out.thoughtSignature = block.thoughtSignature
    }
    return out
  }
  return { type: block.kind, text: block.text }
}

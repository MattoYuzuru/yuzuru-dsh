/**
 * Agnostic generic CLI driver (`cli-exec`) for Agent Hub.
 *
 * Lets the user integrate ANY local CLI agent or script (e.g. `gemini -p`, `opencode run`,
 * `aider`, custom wrappers) without writing code:
 *  - Passes prompt via stdin (`promptMode: 'stdin'`) or CLI argument (`promptMode: 'arg'` with optional `promptFlag`).
 *  - Reads plain text (`outputMode: 'text'`) or JSONL (`outputMode: 'jsonl'`, extracting text/reasoning deltas
 *    in BOTH orchestrator and subagent roles, flushing trailing partial lines on EOF).
 *  - Full timeout/signal/env support in `probe()`, `EPIPE`-safe stdin writes, and non-zero exit error reporting.
 */

import { randomUUID } from 'node:crypto'
import { buildStaticCatalog, toModelInfo, toResolvedModelInfo } from './catalog.js'
import { StreamBlockWriter } from './stream-blocks.js'
import {
  bindAbortListener,
  combineSignals,
  extractDisposedSessionId,
  getService,
  limitSubagentDiagnostic,
  resolveSessionCwd,
} from './policy.js'
import { continuationContext, followUpText, humanMessages, oneShotText, plainText, routeUiGuidance, subagentPromptText, transcript, workingDirectoryFrom } from './prompt.js'

const STDERR_TAIL_BYTES = 16 * 1024
const PROBE_TIMEOUT_MS = 10_000
const MAX_SESSION_TURNS = 200

/** Parse one trimmed JSONL line into `{ reasoning?, text? }`, falling back to raw text. */
function parseCliJsonlLine(line) {
  if (!line) return {}
  try {
    const obj = JSON.parse(line)
    if (obj && typeof obj === 'object') {
      const out = {}
      if (typeof obj.reasoning === 'string') out.reasoning = obj.reasoning
      if (typeof obj.text === 'string') out.text = obj.text
      else if (typeof obj.delta === 'string') out.text = obj.delta
      else if (typeof obj.content === 'string') out.text = obj.content
      return out
    }
  } catch {
    // Non-JSON line falls through to literal text.
  }
  return { text: `${line}\n` }
}

export class CliExecDriver {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.catalog = buildStaticCatalog(config)
    this.activeHandles = new Set()
    this.activeStreams = new Set()
    this.activeSubagents = new Set()
    this.sessionTurns = new Map()
    this.disposeAbort = new AbortController()
    this.disposed = false
    this.offAgentDisposed = undefined
    this.bindAgentDisposed()
  }

  bindAgentDisposed() {
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (typeof this.ctx?.on === 'function') {
      const off = this.ctx.on('agent/disposed', event => this.onAgentDisposed(event))
      if (typeof off === 'function') this.offAgentDisposed = off
    }
  }

  onAgentDisposed(event) {
    if (this.disposed) return
    const sessionId = extractDisposedSessionId(event)
    if (!sessionId) return
    this.sessionTurns.delete(sessionId)
  }

  rebindContext(ctx, config) {
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    this.ctx = ctx
    this.config = config
    this.bindAgentDisposed()
  }

  getSessionTurn(sessionId) {
    if (!sessionId || !this.sessionTurns.has(sessionId)) return undefined
    const val = this.sessionTurns.get(sessionId)
    this.sessionTurns.delete(sessionId)
    this.sessionTurns.set(sessionId, val)
    return val
  }

  setSessionTurn(sessionId, state) {
    if (!sessionId || !state) return
    if (this.sessionTurns.has(sessionId)) {
      this.sessionTurns.delete(sessionId)
    } else if (this.sessionTurns.size >= MAX_SESSION_TURNS) {
      const oldest = this.sessionTurns.keys().next().value
      if (oldest !== undefined) this.sessionTurns.delete(oldest)
    }
    this.sessionTurns.set(sessionId, state)
  }

  hasActiveWork() {
    return this.activeStreams.size > 0 || this.activeSubagents.size > 0
  }

  hasLiveSessions() {
    return this.activeHandles.size > 0
  }

  async listModels() {
    return this.catalog.models.map(toModelInfo)
  }

  async resolveModel(modelId) {
    const entry = this.catalog.byId.get(modelId)
    return toResolvedModelInfo(this.config.id, entry, modelId)
  }

  async probe(signal) {
    const started = Date.now()
    if (!this.config.command) {
      return { ok: false, status: 'invalid-config', message: 'No command configured', latencyMs: 0 }
    }
    const statusArgs = this.config.statusArgs.length > 0 ? this.config.statusArgs : ['--version']
    const reqSignal = combineSignals(signal, this.disposeAbort.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS))
    let handle
    let detach = () => {}
    try {
      if (reqSignal?.aborted) {
        return { ok: false, status: 'error', message: 'Probe cancelled or timed out', latencyMs: Date.now() - started }
      }
      const env = await this.resolveChildEnv()
      if (reqSignal?.aborted) {
        return { ok: false, status: 'error', message: 'Probe cancelled or timed out', latencyMs: Date.now() - started }
      }
      handle = await this.ctx.subprocess.spawn({
        argv: [this.config.command, ...statusArgs],
        cwd: process.cwd(),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
        graceMs: this.config.graceMs,
      })
      this.activeHandles.add(handle)
      detach = bindAbortListener(reqSignal, () => {
        try { handle?.terminate?.() } catch {}
      })
      const [out, outcome] = await Promise.all([
        collectStream(handle.stdout),
        handle.done,
      ])
      if (reqSignal?.aborted) {
        return { ok: false, status: 'error', message: 'Probe cancelled or timed out', latencyMs: Date.now() - started }
      }
      const stderr = readCollectedStderr(handle, outcome)
      if (outcome?.exitCode === 0) {
        return {
          ok: true,
          status: 'connected',
          message: out.trim().slice(0, 160) || `CLI "${this.config.command}" ready`,
          models: this.catalog.models.map(m => m.id),
          latencyMs: Date.now() - started,
        }
      }
      return {
        ok: false,
        status: 'error',
        message: (stderr || out || `exit code ${outcome?.exitCode}`).trim().slice(0, 200),
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      const missing = error?.code === 'SUBPROCESS_SPAWN_NOT_FOUND' || error?.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
      return {
        ok: false,
        status: missing ? 'cli-missing' : 'error',
        message: missing ? `CLI "${this.config.command}" not found` : String(error?.message ?? error),
        latencyMs: Date.now() - started,
      }
    } finally {
      detach()
      if (handle) this.activeHandles.delete(handle)
    }
  }

  async resolveChildEnv() {
    const env = { ...this.config.env }
    const creds = getService(this.ctx, 'credentials')
    if (this.config.apiKeyEnv && creds) {
      const hit = await creds.resolve(this.config.apiKeyEnv).catch(() => undefined)
      if (hit?.value) env[this.config.apiKeyEnv] = hit.value
    }
    return env
  }

  async *stream(options, delegationPreamble = '') {
    let settleDone
    const donePromise = new Promise((resolve) => { settleDone = resolve })
    const tracker = { done: donePromise }
    this.activeStreams.add(tracker)

    let handle
    let handleDone = false
    let detachAbort = () => {}
    try {
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: cancelled` } } }
        return
      }

      let promptText
      let commitTurn
      const isOneShot = options.purpose !== undefined
      const cwd = isOneShot
        ? (workingDirectoryFrom(options.messages) ?? process.cwd())
        : resolveSessionCwd(this.ctx, options.sessionId, options.messages)

      if (isOneShot) {
        promptText = oneShotText(options)
      } else {
        const humans = humanMessages(options.messages)
        const latest = humans[humans.length - 1]
        if (!latest) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: `${this.config.id}: no user message` } } }
          return
        }
        const turnState = options.sessionId ? this.getSessionTurn(options.sessionId) : undefined
        const isSameMessageReentry = latest.id !== undefined && turnState?.lastUserMessageId === latest.id

        if (isSameMessageReentry) {
          promptText = `${continuationContext(latest).text}\n\n${followUpText(options.messages, latest.id)}`
        } else {
          const parts = []
          if (humans.length > 1) {
            const earlier = transcript(options.messages, latest.id)
            if (earlier) parts.push(earlier)
          }
          if (delegationPreamble) parts.push(delegationPreamble)
          // Stateless CLI process per turn: forward Intelligent UI guidance every turn.
          const uiGuidance = routeUiGuidance(this.config, options.messages)
          if (uiGuidance) parts.push(uiGuidance)
          parts.push(plainText(latest.content))
          promptText = parts.filter(Boolean).join('\n\n')
        }
        if (options.sessionId && latest.id !== undefined) {
          commitTurn = () => {
            this.setSessionTurn(options.sessionId, { lastUserMessageId: latest.id })
          }
        }
      }

      const argv = [this.config.command, ...this.config.args]
      if (this.config.promptMode === 'arg') {
        if (this.config.promptFlag) argv.push(this.config.promptFlag)
        argv.push(promptText)
      }

      try {
        const env = await this.resolveChildEnv()
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: cancelled` } } }
          return
        }
        handle = await this.ctx.subprocess.spawn({
          argv,
          cwd,
          ...(Object.keys(env).length > 0 ? { env } : {}),
          stdio: {
            stdin: this.config.promptMode === 'stdin' ? 'pipe' : 'ignore',
            stdout: 'pipe',
            stderr: { maxBytes: STDERR_TAIL_BYTES },
          },
          graceMs: this.config.graceMs,
        })
      } catch (error) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_CONFIG', message: `${this.config.id}: ${error?.message ?? error}` } } }
        return
      }

      handle.stdin?.on?.('error', () => {})
      this.activeHandles.add(handle)
      detachAbort = bindAbortListener(options.signal, () => {
        try { handle.terminate?.() } catch {}
      })

      if (this.config.promptMode === 'stdin' && handle.stdin) {
        try {
          handle.stdin.write(promptText)
          handle.stdin.end()
        } catch {}
      }

      const queue = []
      let waiter
      const push = item => { if (waiter) { const w = waiter; waiter = undefined; w.resolve(item) } else queue.push(item) }
      const next = () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = { resolve: r } })

      const writer = new StreamBlockWriter(chunk => push({ type: 'chunk', chunk }))
      const emitLine = (line) => {
        const parsed = parseCliJsonlLine(line)
        if (parsed.reasoning) writer.delta('reasoning', parsed.reasoning)
        if (parsed.text) writer.delta('text', parsed.text)
      }

      const decoder = new TextDecoder()
      let lineBuf = ''
      handle.stdout.on('data', (chunk) => {
        const str = decoder.decode(chunk, { stream: true })
        if (this.config.outputMode === 'jsonl') {
          lineBuf += str
          let idx
          while ((idx = lineBuf.indexOf('\n')) >= 0) {
            const line = lineBuf.slice(0, idx).trim()
            lineBuf = lineBuf.slice(idx + 1)
            if (line) emitLine(line)
          }
        } else {
          writer.delta('text', str)
        }
      })
      handle.stdout.on('end', () => {
        const flushed = decoder.decode()
        if (this.config.outputMode === 'jsonl') {
          const tail = `${lineBuf}${flushed}`.trim()
          lineBuf = ''
          if (tail) emitLine(tail)
        } else if (flushed) {
          writer.delta('text', flushed)
        }
        push({ type: 'eof' })
      })
      handle.stdout.on('error', () => push({ type: 'eof' }))

      while (true) {
        const item = await next()
        if (item.type === 'eof') break
        yield item.chunk
      }

      const outcome = await handle.done
      handleDone = true
      writer.closeAll()
      while (queue.length > 0) {
        const item = queue.shift()
        if (item.type === 'chunk') yield item.chunk
      }

      const nonZeroExit = (outcome?.exitCode !== 0 && outcome?.exitCode !== null && outcome?.exitCode !== undefined) || Boolean(outcome?.signal)
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: cancelled` } } }
      } else if (nonZeroExit) {
        const stderr = readCollectedStderr(handle, outcome).trim()
        const exitDesc = outcome?.signal ? `exited with signal ${outcome.signal}` : `exited with code ${outcome?.exitCode}`
        const detail = stderr ? `${exitDesc}: ${stderr}` : exitDesc
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'TRANSPORT', message: `${this.config.id}: ${detail}` } },
        }
      } else {
        commitTurn?.()
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    } finally {
      detachAbort()
      if (handle) {
        if (!handleDone) {
          try { handle.terminate?.() } catch {}
        }
        this.activeHandles.delete(handle)
      }
      this.activeStreams.delete(tracker)
      settleDone()
    }
  }

  async runSubagent(request) {
    const runId = `hub-cli-${this.config.id}-${randomUUID()}`
    if (request.signal?.aborted) {
      return {
        id: runId,
        result: Promise.resolve({ output: [], stopReason: 'aborted' }),
        async dispose() {},
      }
    }

    const cwd = request.cwd || process.cwd()
    const promptText = subagentPromptText(request.prompt)
    const runAc = new AbortController()

    let cancelled = false
    let settled = false
    let activeHandle = null

    const triggerCancel = () => {
      cancelled = true
      if (!runAc.signal.aborted) runAc.abort(new Error('subagent cancelled'))
      if (activeHandle) {
        try { activeHandle.terminate?.() } catch {}
      }
    }
    const detachSignal = bindAbortListener(request.signal, triggerCancel)

    let disposalPromise
    const entry = {
      id: runId,
      result: undefined,
      dispose: () => {
        if (disposalPromise !== undefined) return disposalPromise
        detachSignal()
        if (!settled) triggerCancel()
        disposalPromise = (async () => {
          if (activeHandle) {
            try { activeHandle.terminate?.() } catch {}
            await activeHandle.waitForExit?.(AbortSignal.timeout(5_000)).catch(() => false)
          }
        })()
        return disposalPromise
      },
    }
    this.activeSubagents.add(entry)

    const resultPromise = (async () => {
      try {
        if (cancelled || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }
        const argv = [this.config.command, ...this.config.args]
        if (this.config.promptMode === 'arg') {
          if (this.config.promptFlag) argv.push(this.config.promptFlag)
          argv.push(promptText)
        }

        const env = await this.resolveChildEnv()
        if (cancelled || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }

        const handle = await this.ctx.subprocess.spawn({
          argv,
          cwd,
          ...(Object.keys(env).length > 0 ? { env } : {}),
          stdio: {
            stdin: this.config.promptMode === 'stdin' ? 'pipe' : 'ignore',
            stdout: 'pipe',
            stderr: { maxBytes: STDERR_TAIL_BYTES },
          },
          graceMs: this.config.graceMs,
        })
        handle.stdin?.on?.('error', () => {})
        activeHandle = handle
        this.activeHandles.add(handle)

        if (cancelled || runAc.signal.aborted) {
          try { handle.terminate?.() } catch {}
          await handle.waitForExit?.(AbortSignal.timeout(3_000)).catch(() => false)
          return { output: [], stopReason: 'aborted' }
        }

        if (this.config.promptMode === 'stdin' && handle.stdin) {
          try {
            handle.stdin.write(promptText)
            handle.stdin.end()
          } catch {}
        }

        const rawOut = await collectStream(handle.stdout)
        const outcome = await handle.done
        let finalText
        if (this.config.outputMode === 'jsonl') {
          const textParts = []
          const lines = rawOut.split('\n')
          for (const rawLine of lines) {
            const trimmed = rawLine.trim()
            if (!trimmed) continue
            const parsed = parseCliJsonlLine(trimmed)
            if (parsed.text) textParts.push(parsed.text)
          }
          finalText = textParts.join('').trim()
        } else {
          finalText = rawOut.trim()
        }
        const output = finalText ? [{ type: 'text', text: finalText }] : []
        if (cancelled || request.signal?.aborted || runAc.signal.aborted) {
          return { output, stopReason: 'aborted' }
        }
        const nonZeroExit = (outcome?.exitCode !== 0 && outcome?.exitCode !== null && outcome?.exitCode !== undefined) || Boolean(outcome?.signal)
        if (nonZeroExit) {
          const stderr = readCollectedStderr(handle, outcome)
          const exitDesc = outcome?.signal ? `signal ${outcome.signal}` : `exit code ${outcome?.exitCode}`
          return {
            output,
            stopReason: 'error',
            diagnostic: limitSubagentDiagnostic((stderr || exitDesc).trim()),
          }
        }
        return { output, stopReason: 'completed' }
      } catch (error) {
        if (cancelled || request.signal?.aborted || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }
        return {
          output: [],
          stopReason: 'error',
          diagnostic: limitSubagentDiagnostic(String(error?.message ?? error)),
        }
      } finally {
        settled = true
        detachSignal()
        if (activeHandle) {
          this.activeHandles.delete(activeHandle)
          activeHandle = null
        }
        this.activeSubagents.delete(entry)
      }
    })()

    entry.result = resultPromise
    return {
      id: runId,
      result: resultPromise,
      dispose: entry.dispose,
    }
  }

  async drainAndDispose({ reason = 'reload', drainTimeoutMs = 30_000 } = {}) {
    this.disposed = true
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))

    const waits = [
      ...[...this.activeStreams].map(s => s.done),
      ...[...this.activeSubagents].map(s => s.result).filter(Boolean),
    ]
    if (waits.length > 0 && drainTimeoutMs > 0) {
      let timer
      try {
        await Promise.race([
          Promise.allSettled(waits),
          new Promise((resolve) => {
            timer = setTimeout(resolve, drainTimeoutMs)
            timer.unref?.()
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    await this.dispose({ reason })
  }

  async dispose({ reason = 'dispose' } = {}) {
    this.disposed = true
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))
    const handles = [...this.activeHandles]
    this.activeHandles.clear()
    for (const h of handles) {
      try { h.terminate?.() } catch {}
    }
    const subs = [...this.activeSubagents]
    this.activeSubagents.clear()
    await Promise.allSettled(subs.map(s => s.dispose()))
    this.sessionTurns.clear()
  }
}

function readCollectedStderr(handle, outcome) {
  return handle?.collected?.stderr?.readFrom?.(0)?.text || outcome?.stderr || ''
}

function collectStream(stream) {
  return new Promise((resolve) => {
    let out = ''
    const dec = new TextDecoder()
    stream.on('data', c => { out += dec.decode(c, { stream: true }) })
    stream.on('end', () => { out += dec.decode(); resolve(out) })
    stream.on('error', () => resolve(out))
  })
}

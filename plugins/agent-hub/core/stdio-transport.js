/**
 * Unified bounded stdio subprocess transport & lifecycle helpers for `@local/dsh-agent-hub`.
 *
 * Shared across `protocol-acp.js`, `driver-claude-code.js`, and `driver-cli-exec.js`
 * to guarantee:
 *  - Bounded stdout line buffering (`MAX_STDOUT_BYTES = 16 MiB`)
 *  - Post-exit grace drain (`EXIT_DRAIN_MS = 150 ms`) so descendant pipe holders never hang
 *  - Awaited clean termination (`closeSubprocessHandle`)
 */

export const MAX_STDOUT_BYTES = 16 * 1024 * 1024
export const EXIT_DRAIN_MS = 150

export function readCollectedStderr(handle, outcome) {
  return handle?.collected?.stderr?.readFrom?.(0)?.text || outcome?.stderr || ''
}

export async function closeSubprocessHandle(handle, timeoutMs = 5_000) {
  if (!handle) return false
  try { handle.stdin?.end?.() } catch {}
  try { handle.terminate?.() } catch {}
  if (typeof handle.waitForExit === 'function') {
    const signal = Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
    return handle.waitForExit(signal).catch(() => false)
  }
  return true
}

export function writeStdinAndEnd(handle, payload) {
  if (!handle?.stdin) return
  try {
    handle.stdin.write(payload)
    handle.stdin.end()
  } catch {}
}

/**
 * Collect all UTF-8 text from a readable stream up to `maxBytes`, racing against
 * `handle.done` + `EXIT_DRAIN_MS` if provided so held-open pipes settle promptly.
 */
export function collectBoundedStream(stream, { maxBytes = MAX_STDOUT_BYTES, handle, drainMs = EXIT_DRAIN_MS } = {}) {
  return new Promise((resolve) => {
    if (!stream) {
      resolve('')
      return
    }
    let out = ''
    let totalBytes = 0
    let settled = false
    const dec = new TextDecoder()

    const cleanup = () => {
      stream.off?.('data', onData)
      stream.off?.('end', onEnd)
      stream.off?.('close', onEnd)
      stream.off?.('error', onEnd)
    }

    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      out += dec.decode()
      resolve(out)
    }

    const onData = (chunk) => {
      if (settled) return
      const chunkBytes = typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : (chunk?.byteLength ?? 0)
      if (totalBytes + chunkBytes > maxBytes) {
        settled = true
        cleanup()
        try { stream.destroy?.() } catch {}
        try { handle?.terminate?.() } catch {}
        resolve(out)
        return
      }
      totalBytes += chunkBytes
      out += typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true })
    }

    const onEnd = () => finish()

    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('close', onEnd)
    stream.on('error', onEnd)

    if (handle?.done && typeof handle.done.then === 'function') {
      void handle.done.then(() => {
        if (settled) return
        const timer = setTimeout(() => {
          if (settled) return
          try { stream.destroy?.() } catch {}
          finish()
        }, drainMs)
        timer.unref?.()
      }, () => {
        finish()
      })
    }
  })
}

/**
 * Pump a subprocess handle's `stdout` in `'lines'` or `'text'` mode with:
 *  - `maxBytes` line-buffer overflow protection
 *  - `EXIT_DRAIN_MS` grace drain after `handle.done` resolves
 *  - Synchronous `stop()` cleanup for abort/dispose
 */
export function pumpBoundedStdio(handle, options = {}) {
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : MAX_STDOUT_BYTES
  const drainMs = Number.isFinite(options.drainMs) && options.drainMs >= 0
    ? options.drainMs
    : EXIT_DRAIN_MS
  const mode = options.mode === 'text' ? 'text' : 'lines'
  const trimLines = options.trimLines !== false

  const decoder = new TextDecoder()
  let buffer = ''
  let stopped = false
  let draining = false
  let overflowError = null
  let resolveStdout
  const stdoutDone = new Promise((resolve) => { resolveStdout = resolve })

  const finishStdout = () => {
    resolveStdout?.()
  }

  const detachListeners = () => {
    handle.stdout?.off?.('data', onData)
    handle.stdout?.off?.('end', finishStdout)
    handle.stdout?.off?.('close', finishStdout)
    handle.stdout?.off?.('error', finishStdout)
  }

  const stop = ({ destroyStdout = false } = {}) => {
    if (stopped) return
    stopped = true
    buffer = ''
    detachListeners()
    finishStdout()
    if (destroyStdout) {
      try { handle.stdout?.destroy?.() } catch {}
    }
  }

  const flushTail = () => {
    if (stopped) return
    const tail = decoder.decode()
    if (mode === 'lines') {
      const finalLine = trimLines ? `${buffer}${tail}`.trim() : `${buffer}${tail}`
      buffer = ''
      if (finalLine) options.onLine?.(finalLine)
    } else {
      if (tail) options.onText?.(tail)
    }
  }

  const onData = (chunk) => {
    if (stopped) return
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    if (mode === 'text') {
      if (text) options.onText?.(text)
      return
    }
    buffer += text
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const rawLine = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      const line = trimLines ? rawLine.trim() : rawLine
      if (line) options.onLine?.(line)
      if (stopped) return
    }
    if (Buffer.byteLength(buffer, 'utf8') > maxBytes) {
      overflowError = new Error(`line buffer exceeded ${maxBytes} byte limit without newline`)
      stop({ destroyStdout: true })
      options.onOverflow?.(overflowError)
      try { handle.stdin?.end?.() } catch {}
      try { handle.terminate?.() } catch {}
    }
  }

  if (handle.stdout) {
    handle.stdout.on('data', onData)
    handle.stdout.on('end', finishStdout)
    handle.stdout.on('close', finishStdout)
    handle.stdout.on('error', finishStdout)
  } else {
    finishStdout()
  }

  const done = Promise.resolve(handle.done).then(
    async (outcome) => {
      if (!stopped) {
        draining = true
        let timer
        await Promise.race([
          stdoutDone,
          new Promise((resolve) => {
            timer = setTimeout(resolve, drainMs)
            timer.unref?.()
          }),
        ])
        clearTimeout(timer)
        flushTail()
        if (draining) {
          detachListeners()
          try { handle.stdout?.destroy?.() } catch {}
        }
      }
      if (!overflowError) {
        options.onExit?.(outcome, undefined)
      }
      return { outcome, overflowError }
    },
    (error) => {
      if (!stopped) {
        detachListeners()
        finishStdout()
      }
      if (!overflowError) {
        options.onExit?.(undefined, error)
      }
      return { outcome: undefined, causeError: error, overflowError }
    },
  )

  return {
    done,
    stop,
    isDraining: () => draining,
  }
}

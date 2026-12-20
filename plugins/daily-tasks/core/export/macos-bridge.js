/**
 * Host OS clipboard bridge supporting macOS dual-MIME (`public.html` + `public.utf8-plain-text`)
 * via JXA (`osascript -l JavaScript`) with safe `pbcopy` / Linux fallbacks.
 *
 * Uses strict `argv` + stdin JSON transport with zero shell interpolation.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { ExportError } from '../domain/errors.js'

const JXA_DUAL_MIME_SCRIPT = [
  'ObjC.import("Foundation");',
  'ObjC.import("AppKit");',
  'const stdin = $.NSFileHandle.fileHandleWithStandardInput;',
  'const rawData = stdin.readDataToEndOfFile;',
  'const jsonStr = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(rawData, $.NSUTF8StringEncoding));',
  'const payload = JSON.parse(jsonStr);',
  'const pb = $.NSPasteboard.generalPasteboard;',
  'pb.clearContents;',
  'const item = $.NSPasteboardItem.alloc.init;',
  'if (typeof payload.html === "string" && payload.html.length > 0) {',
  '  const htmlData = $.NSString.stringWithString(payload.html).dataUsingEncoding($.NSUTF8StringEncoding);',
  '  item.setDataForType(htmlData, $.NSPasteboardTypeHTML);',
  '}',
  'const textData = $.NSString.stringWithString(String(payload.plain || "")).dataUsingEncoding($.NSUTF8StringEncoding);',
  'item.setDataForType(textData, $.NSPasteboardTypeString);',
  'pb.writeObjects($.NSArray.arrayWithObject(item));',
].join('\n')

const META_CHARSET_RE = /<meta\s+charset=/i
const SIGKILL_GRACE_MS = 1500

function ensureUtf8Meta(html) {
  if (typeof html !== 'string' || html.length === 0) return null
  return META_CHARSET_RE.test(html) ? html : `<meta charset="utf-8">\n${html}`
}

export function runNodeCommand(command, args, stdinText, signal, timeoutMs = 8000, sigkillGraceMs = SIGKILL_GRACE_MS) {
  if (signal?.aborted) {
    return Promise.reject(new Error(`${command} aborted`))
  }

  return new Promise((resolve, reject) => {
    const child = nodeSpawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8', LC_ALL: process.env.LC_ALL || 'en_US.UTF-8' },
    })

    // Drain stdout continuously so verbose child tools can never deadlock on a full pipe buffer.
    child.stdout?.resume()
    // Prevent unhandled EPIPE if the subprocess exits before stdin finishes flushing.
    child.stdin?.on('error', () => {})

    let stderr = ''
    let settled = false
    let killTimer = null

    const scheduleSigkill = () => {
      if (killTimer) return
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
      }, sigkillGraceMs)
      killTimer.unref?.()
    }

    const clearAllTimers = () => {
      clearTimeout(timer)
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      try { child.kill('SIGTERM') } catch {}
      scheduleSigkill()
      reject(new Error(`${command} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()

    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill('SIGTERM') } catch {}
      scheduleSigkill()
      reject(new Error(`${command} aborted`))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', (err) => {
      clearAllTimers()
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('close', (code) => {
      clearAllTimers()
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (code === 0) resolve({ code: 0 })
      else reject(new Error(`${command} exited with code ${code}: ${stderr.trim()}`))
    })
    child.stdin?.end(stdinText, 'utf8')
  })
}

export class HostClipboardBridge {
  /**
   * @param {{ platform?: string, runner?: (command: string, args: string[], stdinText: string, signal?: AbortSignal) => Promise<{ code: number }> }} [options]
   */
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform
    this.runner = options.runner ?? runNodeCommand
  }

  /**
   * Write plain text (and optional UTF-8 HTML for dual-MIME) to the system clipboard.
   * @param {{ plain: string, html?: string | null }} payload
   * @param {AbortSignal} [signal]
   */
  async copy(payload, signal) {
    if (signal?.aborted) {
      throw new ExportError('Clipboard copy aborted', { aborted: true }, 499)
    }
    const plain = String(payload?.plain ?? '')
    const html = ensureUtf8Meta(payload?.html ?? null)

    if (this.platform === 'darwin') {
      if (html) {
        try {
          await this.runner(
            '/usr/bin/osascript',
            ['-l', 'JavaScript', '-e', JXA_DUAL_MIME_SCRIPT],
            JSON.stringify({ plain, html }),
            signal,
          )
          return { copied: true, mode: 'dual-mime', backend: 'macos-nspasteboard' }
        } catch (error) {
          if (signal?.aborted) {
            throw new ExportError(`Clipboard copy aborted: ${error.message}`, { backend: 'macos', aborted: true }, 499)
          }
          // Graceful fallback to pbcopy plain text if AppKit pasteboard bridge is unavailable.
        }
      }
      try {
        await this.runner('/usr/bin/pbcopy', [], plain, signal)
        return { copied: true, mode: 'plain', backend: 'macos-pbcopy' }
      } catch (error) {
        throw new ExportError(`Failed to write macOS clipboard: ${error.message}`, { backend: 'macos' }, 500)
      }
    }

    if (this.platform === 'linux') {
      const candidates = [
        ['wl-copy', []],
        ['xclip', ['-selection', 'clipboard']],
        ['xsel', ['--clipboard', '--input']],
      ]
      for (const [cmd, args] of candidates) {
        try {
          await this.runner(cmd, args, plain, signal)
          return { copied: true, mode: 'plain', backend: cmd }
        } catch (error) {
          if (signal?.aborted) {
            throw new ExportError(`Clipboard copy aborted: ${error.message}`, { backend: 'linux', aborted: true }, 499)
          }
          // Try next clipboard utility.
        }
      }
      throw new ExportError('No supported Linux clipboard utility found (wl-copy, xclip, xsel)', { backend: 'linux' }, 500)
    }

    if (this.platform === 'win32') {
      try {
        await this.runner('clip', [], plain, signal)
        return { copied: true, mode: 'plain', backend: 'win32-clip' }
      } catch (error) {
        throw new ExportError(`Failed to write Windows clipboard: ${error.message}`, { backend: 'win32' }, 500)
      }
    }

    throw new ExportError(`Clipboard copy is not supported on platform "${this.platform}"`, { platform: this.platform }, 501)
  }
}

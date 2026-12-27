import { showDiagram } from './diagram-view.js'
import { repairMermaidSource } from './heal/coerce.js'

// Validate and sanitize Mermaid diagram text before touching the isolated iframe.
export function validateDiagram(input) {
  if (typeof input !== 'string' || input.length > 12000 || input.split(/\r?\n/).length > 180)
    throw Error('Сократите схему до 180 строк и 12 000 знаков.')
  const source = input.trim().replace(/^(?:%%(?!\{)[^\n]*\n\s*)+/, '')
  if (!/^(?:graph|flowchart|sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|classDiagram|mindmap|timeline)\b/i.test(source))
    throw Error('Неизвестный вид диаграммы.')
  if (/%%\s*\{|(?:^|\n)\s*---\s*(?:\n|$)|<\/?[a-z!][^>]*>|(?:^|[;\n])\s*(?:click|href|classDef|linkStyle|style|callback|links?)\s+|(?:https?|javascript|file|vbscript):|data:(?:[\w.+-]+\/[\w.+-]+|;|,)|url\s*\(|@\{|@import|::icon\(/i.test(source))
    throw Error('Доступны только схемы без ссылок, HTML и директив.')
  if (/^gantt\b/i.test(source) && /(?:^|[;\n])\s*(?:tickInterval|excludes|includes)\b/i.test(source))
    throw Error('Для диаграммы Ганта используйте автоматическую шкалу и календарные дни.')
  const statements = source.split(/[;\n]/).filter(s => s.trim() && !s.trim().startsWith('%%'))
  if (statements.length > 160 || (source.match(/\bsubgraph\b/gi) || []).length > 18 ||
     (source.match(/&/g) || []).length > 16 || (source.match(/\S+/g) || []).length > 1100)
    throw Error('Разбейте схему на несколько небольших частей.')
  if ((source.match(/--|==|\.->|~~~|\+\+|\[|\{|\(/g) || []).length > 500) throw Error('Слишком сложная схема.')
  return source
}

let cachedMermaidPromise = null
async function loadMermaidSource(signal) {
  if (typeof globalThis.__MERMAID_SOURCE__ === 'string' && globalThis.__MERMAID_SOURCE__.length > 0) {
    return globalThis.__MERMAID_SOURCE__
  }
  if (!cachedMermaidPromise) {
    cachedMermaidPromise = fetch('/api/chat-ui/vendor/mermaid.js', { cache: 'force-cache' })
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.text()
      })
      .then(text => {
        if (!text || /<\/script/i.test(text)) throw new Error('Unsafe vendor script')
        return text
      })
      .catch(err => {
        cachedMermaidPromise = null
        throw err
      })
  }
  if (!signal) return cachedMermaidPromise
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    cachedMermaidPromise.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v) },
      e => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

function buildFrameHtml(vendorSource) {
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><body><script>' + vendorSource + '<' + '/script>'
}

function summarizeDiagramLines(code) {
  const lines = String(code ?? '').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('%%')).slice(0, 24)
  return lines
}

let running = 0
const queue = new Set()
function startNext() {
  while (running < 2 && queue.size) {
    const next = queue.values().next().value
    queue.delete(next)
    running++
    next()
  }
}

function renderDiagram(root, code, dark, signal, complete) {
  let cancel
  let cancelled = false
  const run = async () => {
    let vendorSource
    try {
      vendorSource = await loadMermaidSource(signal)
    } catch {
      --running
      queueMicrotask(startNext)
      if (!cancelled) complete(null, null)
      return
    }
    if (cancelled || signal?.aborted) {
      --running
      queueMicrotask(startNext)
      return
    }
    const frame = root.ownerDocument.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.setAttribute('aria-hidden', 'true')
    frame.setAttribute('title', 'Изолированный рендер')
    frame.style.cssText = 'position:fixed;inset:auto auto 0 -5000px;width:1200px;height:720px;visibility:hidden;pointer-events:none;border:0'
    const channel = new MessageChannel()
    let done = false
    let primary
    const finish = (vertical, wasCancelled = false) => {
      if (done) return
      done = true
      clearTimeout(timer)
      channel.port1.close()
      frame.remove()
      --running
      queueMicrotask(startNext)
      if (!wasCancelled) complete(primary, vertical)
    }
    const timer = setTimeout(() => finish(), 12000)
    cancel = () => {
      cancelled = true
      finish(null, true)
    }
    channel.port1.onmessage = ({ data }) => {
      if (data.original) primary = data
      if (!data.pending) finish(data.vertical)
    }
    frame.onload = () => {
      if (!done && frame.contentWindow) frame.contentWindow.postMessage({ code, dark }, '*', [channel.port2])
    }
    frame.srcdoc = buildFrameHtml(vendorSource)
    root.append(frame)
  }
  queue.add(run)
  startNext()
  return () => {
    cancelled = true
    queue.delete(run)
    cancel?.()
  }
}

export function mountDiagram(root, input, ctx) {
  const code = validateDiagram(input)
  const doc = root.ownerDocument
  const status = doc.createElement('div')
  status.textContent = 'Строим схему…'
  status.setAttribute('role', 'status')
  status.setAttribute('aria-busy', 'true')
  status.style.cssText = 'padding:20px;font-size:14px;opacity:.8'
  root.append(status)

  let cancel, dispose, observer, dead = false
  function renderGracefulFallback() {
    const wrap = doc.createElement('div')
    wrap.style.cssText = 'padding:14px 16px;font-size:13px;line-height:1.5'
    const msg = doc.createElement('p')
    msg.style.cssText = 'margin:0 0 8px;font-weight:600'
    msg.textContent = 'Схему не удалось построить'
    wrap.append(msg)
    const lines = summarizeDiagramLines(code)
    if (lines.length) {
      const list = doc.createElement('ul')
      list.style.cssText = 'margin:0;padding-left:18px;opacity:.85'
      for (const l of lines) {
        const li = doc.createElement('li')
        li.textContent = l.slice(0, 120)
        list.append(li)
      }
      wrap.append(list)
    }
    root.replaceChildren(wrap)
    ctx.ready?.('Схему не удалось построить — показан список элементов')
  }

  function enqueue(sourceCode = code, attempt = 1) {
    if (dead || cancel) return
    cancel = renderDiagram(root, sourceCode, ctx.dark, ctx.signal, (primary, vertical) => {
      if (dead || ctx.signal?.aborted) return
      if (!primary?.original?.svg || primary.original.svg.length > 3500000) {
        if (attempt === 1) {
          const repaired = repairMermaidSource(sourceCode)
          if (repaired && repaired !== sourceCode) {
            cancel = undefined
            enqueue(repaired, 2)
            return
          }
        }
        renderGracefulFallback()
        return
      }
      dispose = showDiagram(root, ctx, primary, vertical?.svg?.length <= 3500000 ? vertical : null)
    })
  }
  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver(items => {
      if (items.some(i => i.isIntersecting)) {
        observer.disconnect()
        enqueue()
      }
    }, { rootMargin: '500px' })
    observer.observe(root)
  } else enqueue()

  return () => {
    dead = true
    observer?.disconnect()
    cancel?.()
    dispose?.()
  }
}

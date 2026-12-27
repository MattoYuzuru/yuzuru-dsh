import React from 'react'
import { connectWidget } from './remote.js'
import { fenceScope, fallbackScope } from './state.js'
import { mount, languages } from './render.js'
import { heal } from './heal/index.js'
import { CANONICAL_LANGS, EXCLUDED_SLOT_LANGS, normalizeLangAlias } from './heal/detect.js'
import { recordTelemetry, summarizeTelemetry } from './heal/telemetry.js'
import { guidance } from '../prompt.js'

const SLOT = 'conversation.chat.markdown.fence'
export const inject = ['slots']

// Shared singleton MutationObserver across all mounted fences:
// toggling dark theme updates CSS attributes in-place without full unmount/re-fetch.
const themeSubscribers = new Set()
let sharedThemeObserver = null

function isDarkTheme() {
  if (typeof document === 'undefined' || !document.body) return false
  return document.body.hasAttribute('data-ds-dark-theme')
    || document.body.getAttribute('data-theme') === 'dark'
    || document.documentElement?.getAttribute('data-theme') === 'dark'
}

function subscribeTheme(fn) {
  themeSubscribers.add(fn)
  if (!sharedThemeObserver && typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
    sharedThemeObserver = new MutationObserver(() => {
      const dark = isDarkTheme()
      for (const listener of themeSubscribers) {
        try { listener(dark) } catch {}
      }
    })
    sharedThemeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-ds-dark-theme', 'data-theme'],
    })
  }
  return () => {
    themeSubscribers.delete(fn)
    if (themeSubscribers.size === 0 && sharedThemeObserver) {
      sharedThemeObserver.disconnect()
      sharedThemeObserver = null
    }
  }
}

export function apply(ctx) {
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: '@local/dsh-chat-ui',
  }, Settings))

  for (const key of languages) {
    ctx.slots.inject(SLOT, () => ctx.slots.register({
      name: SLOT,
      key,
      id: `@local/dsh-chat-ui/${key}`,
      inject: sessionId => ({ iuSession: sessionId }),
    }, Fence))
  }

  ctx.slots.inject(SLOT, () => ctx.slots.register({
    name: SLOT,
    key: 'json',
    id: '@local/dsh-chat-ui/json-fallback',
    inject: sessionId => ({ iuSession: sessionId }),
  }, Fence))

  ctx.slots.inject(SLOT, () => ctx.slots.register({
    name: SLOT,
    id: '@local/dsh-chat-ui/any',
    order: 1000,
    inject: sessionId => ({ iuSession: sessionId }),
  }, WildcardFence))
}

function WildcardFence(props) {
  const normalized = normalizeLangAlias(props.lang)
  if (CANONICAL_LANGS.has(normalized)) {
    if (props.lang === normalized) return props.children
    return React.createElement(Fence, props)
  }
  if (props.streaming || normalized === 'json' || EXCLUDED_SLOT_LANGS.has(normalized)) return props.children
  return React.createElement(Fence, props)
}

function isExcludedFromHostCount(el) {
  if (!el || typeof el.closest !== 'function') return false
  if (el.closest('blockquote')) return true
  const li = el.closest('li')
  if (!li) return false
  if (li.parentElement?.closest?.('li')) return true
  const list = li.parentElement
  if (list && list.tagName === 'OL') {
    const startAttr = Number.parseInt(list.getAttribute?.('start') ?? '1', 10)
    const start = Number.isFinite(startAttr) ? startAttr : 1
    let pos = 1
    let sib = li.previousElementSibling
    while (sib) {
      if (sib.tagName === 'LI') pos++
      sib = sib.previousElementSibling
    }
    if (start + pos - 1 >= 10) return true
  }
  return false
}

function Fence({ lang, code, meta = '', streaming, children, iuSession, inputActions }) {
  const normalizedLang = normalizeLangAlias(lang)
  const isCanonical = CANONICAL_LANGS.has(normalizedLang)
  const healed = React.useMemo(
    () => (streaming ? null : heal(lang, code, meta, { streaming })),
    [lang, code, meta, streaming],
  )

  if (streaming) {
    return React.createElement('span', {
      'data-iu-fence': lang,
      'aria-busy': true,
      style: { opacity: 0.7, fontSize: 13 },
    }, 'Готовлю визуализацию…')
  }

  if (!healed || healed.status === 'unrelated') {
    return children
  }

  const trimmedLen = String(code ?? '').trim().replace(/\r\n/g, '\n').length
  const hasMetaBlock = typeof meta === 'string' && /^\s*[\[{]/.test(meta)
  const isOversize = trimmedLen > 65536
  const hostCountsIt = isCanonical && !isOversize && trimmedLen > 0
  const canHydrate = hostCountsIt && !hasMetaBlock && !healed.kindSwitched && (healed.lang === 'dsh-ui' || healed.lang === 'a2ui')

  const wrapperAttrs = hostCountsIt && !hasMetaBlock
    ? { 'data-iu-fence': healed.lang }
    : hostCountsIt
      ? { 'data-iu-heal': healed.lang, 'data-iu-host-counted': '1' }
      : (healed.lang === 'dsh-ui' || healed.lang === 'a2ui')
        ? { 'data-iu-heal': healed.lang, 'data-iu-fallback': healed.lang }
        : { 'data-iu-heal': healed.lang }

  return React.createElement(MountedHealFence, {
    wrapperAttrs,
    healed,
    rawCode: code,
    canHydrate,
    iuSession,
    inputActions,
  })
}

function MountedHealFence({ wrapperAttrs, healed, rawCode, canHydrate, iuSession, inputActions }) {
  const ref = React.useRef(null)
  const [rehydrateTick, setRehydrateTick] = React.useState(0)

  const syncDomAttrs = React.useCallback((el) => {
    if (!el) return
    const excluded = isExcludedFromHostCount(el)
    if (excluded && (el.hasAttribute('data-iu-fence') || el.hasAttribute('data-iu-host-counted'))) {
      el.removeAttribute('data-iu-fence')
      el.removeAttribute('data-iu-host-counted')
      el.setAttribute('data-iu-heal', healed.lang)
      if (healed.lang === 'dsh-ui' || healed.lang === 'a2ui') {
        el.setAttribute('data-iu-fallback', healed.lang)
      }
    }
  }, [healed.lang])

  React.useEffect(() => {
    const el = ref.current
    if (!el) return
    syncDomAttrs(el)

    const controller = new AbortController()
    const signal = controller.signal
    const interactive = healed.lang === 'dsh-ui' || healed.lang === 'a2ui'
    const domExcluded = isExcludedFromHostCount(el)
    const effectiveCanHydrate = canHydrate && !domExcluded
    const key = effectiveCanHydrate
      ? fenceScope(el, iuSession)
      : (interactive ? fallbackScope(el, iuSession) : null)

    let store
    try { store = window.localStorage } catch {}
    if (healed.status !== 'unrelated') {
      recordTelemetry({
        scope: key ?? iuSession ?? 'anon',
        digest: `${healed.lang}:${rawCode?.length ?? 0}:${healed.status}`,
        kind: healed.kind,
        status: healed.status,
        codes: healed.repairs,
      }, store)
    }

    const reply = key && inputActions && ((text) => {
      const span = inputActions.captureInsertion()
      return inputActions.insertText((span.end ? '\n' : '') + 'По данным виджета: ' + text + '\n', { ...span, start: span.end })
    })

    let stop = null
    let unsubTheme = null
    let flowObserver = null

    if (effectiveCanHydrate && typeof MutationObserver === 'function') {
      const flowNode = el.closest?.('[data-chat-flow-key][data-chat-node-key]')
      if (flowNode) {
        let lastKey = key
        flowObserver = new MutationObserver(() => {
          if (signal.aborted) return
          const nextKey = fenceScope(el, iuSession)
          if (nextKey !== lastKey) {
            lastKey = nextKey
            setRehydrateTick(t => t + 1)
          }
        })
        flowObserver.observe(flowNode, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-iu-fence', 'data-iu-host-counted', 'aria-busy'],
        })
      }
    }

    const hydrateAndMount = async () => {
      let remote = {}
      if (effectiveCanHydrate && key && interactive) {
        el.dataset.iuStatus = 'loading'
        try {
          remote = await connectWidget(key, healed.lang, rawCode, fetch, { signal })
        } catch (err) {
          if (signal.aborted) return
          if (err?.hostOffline) {
            remote = { unavailable: true, unavailableMessage: 'Host недоступен. Изменения останутся только на экране.' }
          } else {
            remote = {}
          }
        }
      }
      if (signal.aborted) return

      const dark = isDarkTheme()
      stop = mount(el, healed.lang, rawCode, {
        dark,
        signal,
        preparsed: healed,
        key: effectiveCanHydrate ? null : key,
        reply: remote.draft ? reply : undefined,
        ...remote,
      })

      unsubTheme = subscribeTheme((nextDark) => {
        if (!signal.aborted) stop?.setDark?.(nextDark)
      })
    }

    void hydrateAndMount()

    return () => {
      controller.abort()
      flowObserver?.disconnect()
      unsubTheme?.()
      stop?.()
    }
  }, [healed, rawCode, canHydrate, iuSession, inputActions, rehydrateTick, syncDomAttrs])

  return React.createElement('div', {
    ref: (node) => {
      ref.current = node
      if (node) syncDomAttrs(node)
    },
    ...wrapperAttrs,
  })
}

function Settings() {
  const h = React.createElement
  const [status, setStatus] = React.useState('')
  const telemetry = React.useMemo(() => {
    try { return summarizeTelemetry(window.localStorage) } catch { return { summaryText: '' } }
  }, [])

  const button = (label, fn) => h('button', {
    type: 'button',
    style: { padding: '9px 14px', border: '1px solid var(--dsw-alias-border-l2,#aaa)', borderRadius: 12, cursor: 'pointer', color: 'inherit', background: 'transparent' },
    onClick: async () => {
      setStatus('')
      try { setStatus(await fn()) } catch (e) { setStatus(e.message) }
    },
  }, label)

  return h('section', { style: { maxWidth: 720, padding: 20, lineHeight: 1.55, overflowWrap: 'anywhere' } },
    h('h2', null, 'Intelligent UI'),
    h('p', null, 'Попросите собрать визуальный конспект презентации, нарисовать схему, сравнить числа на графике или показать калькулятор ипотеки. Подсказки подключаются автоматически в чате и передаются внешним маршрутам Agent Hub через сервис ctx.chatUi.'),
    telemetry.summaryText && h('p', { style: { fontSize: 13, opacity: 0.85 } }, telemetry.summaryText),
    h('details', null, h('summary', { style: { cursor: 'pointer' } }, 'Текст инструкции'), h('pre', { style: { whiteSpace: 'pre-wrap', maxHeight: 280, overflow: 'auto' } }, guidance)),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginBlock: 16 } },
      telemetry.summaryText && button('Скопировать сводку', async () => {
        await navigator.clipboard.writeText(telemetry.summaryText)
        return 'Сводка скопирована'
      }),
      button('Скопировать инструкцию', async () => {
        await navigator.clipboard.writeText(guidance)
        return 'Скопировано'
      }),
    ),
    h('div', { role: 'status' }, status),
  )
}

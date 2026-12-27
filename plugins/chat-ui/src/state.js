const PREFIX = 'dsh.intelligent-ui.v1.'
const TTL = 30 * 24 * 3600000

// Local namespacing only, never an authorization boundary. Do not retain prompts as keys.
export function storageKey(scope, lang, source) {
  if (!scope) return null
  let a = 2166136261, b = 0x5bd1e995
  const value = JSON.stringify([scope, lang, source])
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 16777619)
    b = Math.imul(b ^ value.charCodeAt(i), 0x27d4eb2d)
  }
  return PREFIX + (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36)
}

export function parseData(raw) {
  if (typeof raw !== 'string' || raw.length > 262144) throw Error('Превышен лимит 262 144 знаков.')
  let obj
  try { obj = JSON.parse(raw) } catch { throw Error('Проверьте синтаксис JSON.') }
  let nodes = 0
  function visit(o, d) {
    if (++nodes > 10000 || d > 40 || (typeof o === 'number' && !Number.isFinite(o))) throw Error('Недопустимая глубина, объём или число.')
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) {
      if (['__proto__', 'prototype', 'constructor'].includes(k)) throw Error('Недопустимый ключ.')
      visit(v, d + 1)
    }
  }
  visit(obj, 0)
  return obj
}

export function snapshot(key, store, now = Date.now) {
  let previous = null, state = {}
  if (key && store) try {
    previous = store.getItem(key)
    if (previous) {
      const record = parseData(previous)
      if (record?.until > now() && record.data && typeof record.data === 'object') state = record.data
      else { store.removeItem(key); previous = null }
    }
  } catch { state = {} }
  function change(data) {
    if (!key || !store) throw Error('Локальное сохранение здесь недоступно.')
    if (store.getItem(key) !== previous) throw Error('Состояние изменилось в другом окне. Обновите страницу.')
    const next = data === null ? null : JSON.stringify({ until: now() + TTL, data })
    if (next === null) store.removeItem(key)
    else { parseData(next); store.setItem(key, next) }
    previous = next
    return true
  }
  return { state, save: change, clear: () => change(null) }
}

export function prune(store) {
  if (!store) return
  try {
    const rows = []
    for (let i = store.length - 1; i >= 0; i--) {
      const k = store.key(i)
      if (!k?.startsWith(PREFIX)) continue
      let expires
      try { expires = parseData(store.getItem(k))?.until } catch {}
      if (!(expires > Date.now())) store.removeItem(k)
      else rows.push([expires, k])
    }
    for (const [, key] of rows.sort((a, b) => b[0] - a[0]).slice(200)) store.removeItem(key)
  } catch {}
}

// This identity is only used for local view preferences. Never grant permissions
// based on DOM ancestry. Without a stable assistant flow, render statelessly.
// Counts all fences visible to host.blocks() ([data-iu-fence] and [data-iu-host-counted])
// while excluding [data-iu-heal] (json-fallback, non-canonical, etc.).
export function fenceScope(element, session) {
  const isReasoning = el => el.closest('[data-variant="think"]')
  if (isReasoning(element)) return null
  const node = element.closest('[data-chat-flow-key][data-chat-node-key]')
  if (!session || node?.dataset.chatFlowKind !== 'assistant-step' || node.dataset.chatGroupPart === 'reasoning') return null
  const all = [...node.querySelectorAll('[data-iu-fence], [data-iu-host-counted]')]
    .filter(e => !isReasoning(e) && e.getAttribute?.('aria-busy') !== 'true')
  const index = all.indexOf(element)
  return index < 0 ? null : JSON.stringify([session, node.dataset.chatFlowKey, index, all.length])
}

// Separate localStorage scope for ```json / healed fallback blocks so they
// never shift [data-iu-fence] indices expected by host.js for dsh-ui/a2ui.
export function fallbackScope(element, session) {
  const isReasoning = el => el.closest('[data-variant="think"]')
  if (isReasoning(element)) return null
  const node = element.closest('[data-chat-flow-key][data-chat-node-key]')
  if (!session || node?.dataset.chatFlowKind !== 'assistant-step' || node.dataset.chatGroupPart === 'reasoning') return null
  const all = [...node.querySelectorAll('[data-iu-fallback], [data-iu-heal]')].filter(e => !isReasoning(e))
  const index = all.indexOf(element)
  return index < 0 ? null : JSON.stringify(['json-fallback', session, node.dataset.chatFlowKey, index, all.length])
}

// Only the fingerprint and the address cross the transport during hydration.
// The Host re-derives both from a committed assistant event.
export async function connectWidget(key, lang, code, request = fetch, { signal } = {}) {
  const scope = JSON.parse(key)
  const bytes = new TextEncoder().encode(code.trim().replace(/\r\n/g, '\n'))
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('')

  async function send(payload) {
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(new DOMException('Timed out', 'TimeoutError')), 10000)
    timer.unref?.()
    const reqSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal
    let response
    try {
      const reqPromise = Promise.resolve(request('/api/intelligent-ui', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-intelligent-ui': '1' },
        cache: 'no-store',
        signal: reqSignal,
        body: JSON.stringify({ scope, lang, digest, ...payload }),
      }))
      if (reqSignal.aborted) {
        reqPromise.catch(() => {})
        throw (reqSignal.reason instanceof Error ? reqSignal.reason : new DOMException('Aborted', 'AbortError'))
      }
      response = await new Promise((resolve, reject) => {
        const onAbort = () => {
          reqPromise.catch(() => {})
          reject(reqSignal.reason instanceof Error ? reqSignal.reason : new DOMException('Aborted', 'AbortError'))
        }
        reqSignal.addEventListener('abort', onAbort, { once: true })
        reqPromise.then(
          (res) => { reqSignal.removeEventListener('abort', onAbort); resolve(res) },
          (err) => { reqSignal.removeEventListener('abort', onAbort); reject(err) },
        )
      })
    } catch (err) {
      if (signal?.aborted) {
        throw (err?.name === 'AbortError'
          ? err
          : (signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')))
      }
      const offline = new Error('Host недоступен.')
      offline.hostOffline = true
      throw offline
    } finally {
      clearTimeout(timer)
    }
    if (response.status >= 500) {
      const offline = new Error(`Host вернул ошибку ${response.status}.`)
      offline.hostOffline = true
      throw offline
    }
    if (!response.ok) {
      const errBody = await response.json().catch(() => null)
      const msg = errBody?.error || 'Host не подтвердил действие. Обновите страницу для сверки.'
      const rejected = new Error(msg)
      rejected.hostRejected = true
      throw rejected
    }
    return (await response.json()).value
  }

  const loaded = await send({ action: 'load' })
  let revision = loaded.revision
  let busy = false
  const draft = { state: loaded.data, save: change, clear: () => change(null), get busy() { return busy } }
  async function change(data) {
    if (busy) throw Error('Дождитесь сохранения.')
    busy = true
    try {
      const snapshot = structuredClone(data)
      const result = await send({ action: 'save', revision, data })
      if (result.conflict) throw Error('Другое окно изменило данные. Обновите страницу, чтобы загрузить новую версию.')
      revision = result.revision
      draft.state = snapshot ?? {}
      return true
    } finally {
      busy = false
    }
  }
  return { draft }
}

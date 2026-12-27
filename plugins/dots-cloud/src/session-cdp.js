/**
 * Fixed, operator-scoped client for the dedicated cloud Chrome. One fresh target per
 * request. No tab enumeration, credential/storage access, or agent-provided JS.
 */
import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { connectWebSocket } from './ws.js'

const failure = (code = 'SESSION_UNAVAILABLE') => Object.assign(new Error('Cloud browser unavailable'), { code })
const deny = () => { throw failure('BROWSER_DENIED') }

async function debuggerEndpoint(port, signal) {
  const response = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/json/version', agent: false, signal }, resolve)
      .once('error', reject)
  })
  let raw = ''
  try {
    if (response.statusCode !== 200) deny()
    for await (const chunk of response) {
      if (raw.length + chunk.length > 8192) deny()
      raw += chunk.toString('utf8')
    }
    const value = JSON.parse(raw).webSocketDebuggerUrl
    const base = 'ws://127.0.0.1:' + port + '/devtools/browser/'
    if (typeof value !== 'string' || !value.startsWith(base) || !/^[a-zA-Z0-9-]{1,128}$/.test(value.slice(base.length))) deny()
    return value
  } finally { response.destroy() }
}

// The Linux launcher never opts out of process isolation or individual sandbox layers.
// Reject such switches on the browser itself, even when its profile and DNS pin match.
const weakerIsolation = /^--(?:no-zygote-sandbox|disable-[a-z0-9-]+-sandbox|single-process)(?:=|$)/

function verifyProcess(args, { directory, port }, addresses, hostname) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || weakerIsolation.test(arg)
      || /^--(?:no-sandbox|disable-web-security|ignore-certificate-errors|remote-allow-origins|proxy-server|load-extension|profile-directory)/.test(arg))) deny()
  const exact = (name, choices) => {
    const matches = args.filter(v => v === name || v.startsWith(name + '='))
    if (matches.length !== 1 || !choices.includes(matches[0])) deny()
  }
  for (const required of ['--enable-automation','--no-proxy-server','--disable-quic','--disable-extensions',
    '--disable-sync','--disable-background-networking']) exact(required, [required])
  exact('--user-data-dir', ['--user-data-dir=' + directory])
  exact('--headless', ['--headless=new'])
  exact('--remote-debugging-address', ['--remote-debugging-address=127.0.0.1'])
  exact('--remote-debugging-port', ['--remote-debugging-port=' + port])
  exact('--host-resolver-rules', addresses.filter(addr => addr.family === 4)
    .map(addr => '--host-resolver-rules=MAP ' + hostname + ' ' + addr.address + ', MAP * ~NOTFOUND'))
}

// Executed only in a fresh isolated world, bound to the initial main frame.
function inspectSignedInPage(url, marker, probe, control) {
  if (location.href !== url || window !== window.top) return { denied: true }
  if (!document.body || document.readyState === 'loading') return { pending: true }
  if (document.querySelector('input[type=password],input[autocomplete=one-time-code],input[autocomplete^="cc-"],[id*="captcha" i],iframe[src*="challenge" i]')) {
    return { signedOut: true }
  }
  const visible = el => !el.closest('input,textarea,select,script,style,noscript,template,[contenteditable],[hidden],[inert],[aria-hidden=true]')
    && el.getClientRects().length && el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let matched = false
  let text = ''
  for (let node, i = 0; i < 20000 && (node = walker.nextNode()); i++) {
    const parent = node.parentElement
    if (!parent || !visible(parent)) continue
    const value = node.nodeValue.replace(/\s+/g, ' ').trim()
    if (value === marker) { matched = true; continue }
    if (/(?:password|passcode|verification code|one.time code|verify you are human|captcha|private key|api key|recovery phrase|backup code|парол|капч|код подтверждения|одноразовый код|резервны[ей] код|секретный ключ)/i.test(value)) {
      return { signedOut: true }
    }
    if (!probe && value && text.length < 16384 && !/(?:cookie|secret|token|authorization|signature|session.?id|bearer|токен|секрет)/i.test(value)) {
      text += (text ? '\n' : '') + value.slice(0, 16384)
    }
  }
  if (!matched) return { pending: true }
  if (!control) return { verified: true, text }
  const matches = []
  for (const element of document.querySelectorAll('button[type=button],input[type=text],input[type=search]')) {
    if (element.form || element.closest('form') || element.matches(':disabled,[aria-disabled=true]') || element.readOnly
      || element.hasAttribute('formaction') || element.hasAttribute('popovertarget')
      || element.closest('[inert],[hidden],[aria-hidden=true],[contenteditable]')
      || !element.getClientRects().length || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
    const button = element instanceof HTMLButtonElement
    if (button !== (control.action === 'click') || !button && !(element instanceof HTMLInputElement)) continue
    const label = (element.getAttribute('aria-label') || (button ? element.innerText : element.placeholder) || '').trim()
    const meta = [element.id, element.name, element.title, element.autocomplete, element.placeholder, element.innerText,
      element.getAttribute('aria-label')].join(' ')
    if (label !== control.label || /password|passcode|email|phone|otp|card|user.?name|secret|token|login|confirm|consent|allow|agree|payment|submit|send|delete|парол|оплат|подтверд|отправ|удал|войти/i.test(meta)) continue
    matches.push(element)
  }
  if (matches.length !== 1) return { denied: true }
  const el = matches[0]
  if (control.action === 'click') el.click()
  else {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, control.filter)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
  return { acted: true }
}

const policy = [
  'sandbox allow-scripts allow-same-origin', "default-src 'none'", "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'", "worker-src 'none'", "form-action 'none'", "frame-src 'none'", "base-uri 'none'",
]

export async function readDedicatedPage({ target, policy: profile, addresses, probe, control, signal, check }) {
  const endpoint = await debuggerEndpoint(profile.port, signal)
  const ws = await connectWebSocket(endpoint, { timeoutMs: 3000, maxPayloadBytes: 512 * 1024, signal })
  let seq = 0
  let sessionId, targetId, stopped, loaded = false, navigated = false, secured = false, requests = 0
  const pending = new Map()
  const halt = error => {
    stopped ||= error
    for (const waiter of pending.values()) waiter.reject(stopped)
    pending.clear()
  }
  // The target may already exist in Chrome even if its ID has not arrived.
  // Wait briefly for that one reply on cancel, so finally can close its tab.
  let creating = false, creationGrace
  const abort = () => {
    if (creating && ws.isOpen) {
      stopped ||= failure()
      creationGrace ??= setTimeout(() => halt(stopped), 500)
    } else halt(failure())
  }
  signal.addEventListener('abort', abort, { once: true })
  ws.once('close', abort)
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      if (stopped || !ws.isOpen) throw stopped || failure()
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.sendJson({ id, method, params, sessionId })
    })
  }
  const page = (method, params) => send(method, params, sessionId)
  async function onEvent(event) {
    if (!sessionId || event.sessionId !== sessionId || stopped) return
    if (event.method === 'Page.loadEventFired' && secured) loaded = true
    if (event.method === 'Page.javascriptDialogOpening' || event.method === 'Fetch.authRequired') throw failure('AUTH_REQUIRED')
    if (event.method !== 'Fetch.requestPaused') return
    if (++requests > 128) deny()
    const { requestId, request, resourceType, responseStatusCode, responseHeaders, responseErrorReason } = event.params
    const block = () => page('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
    const parsed = URL.parse(request.url)
    const document = resourceType === 'Document'
    if (request.method !== 'GET' || parsed?.origin !== target.origin || parsed.username || parsed.password || parsed.hash) {
      if (document) deny()
      return block()
    }
    if (!document) {
      if (!secured || !['Script','Stylesheet','XHR','Fetch'].includes(resourceType)) return block()
      return page('Fetch.continueRequest', { requestId })
    }
    if (request.url !== target.href || responseErrorReason) deny()
    if (!responseStatusCode) {
      if (navigated) deny()
      navigated = true
      return page('Fetch.continueRequest', { requestId, interceptResponse: true })
    }
    if (!navigated || secured) deny()
    if ([301,302,303,307,308,401,403].includes(responseStatusCode)) throw failure('AUTH_REQUIRED')
    const get = name => responseHeaders?.find(h => h.name.toLowerCase() === name)?.value
    if (responseStatusCode !== 200 || !/^text\/html\b/i.test(get('content-type')) || /attachment/i.test(get('content-disposition'))) deny()
    const headers = responseHeaders.filter(h => !/^(?:refresh|link|report-to|reporting-endpoints|nel|alt-svc)$/i.test(h.name))
    headers.push({ name: 'Content-Security-Policy', value: [...policy, 'connect-src ' + target.origin].join('; ') })
    secured = true
    await page('Fetch.continueResponse', { requestId, responseCode: 200, responseHeaders: headers })
  }
  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw)
      const waiter = pending.get(msg.id)
      if (waiter) {
        pending.delete(msg.id)
        if (msg.error) waiter.reject(failure())
        else waiter.resolve(msg.result)
      } else if (msg.method) onEvent(msg).catch(halt)
    } catch { abort() }
  })
  try {
    const command = await send('Browser.getBrowserCommandLine')
    verifyProcess(command.arguments, profile, addresses, target.hostname)
    check()
    creating = true
    try {
      const created = await send('Target.createTarget', { url: 'about:blank', background: true })
      targetId = created.targetId
    } finally {
      creating = false
      clearTimeout(creationGrace)
    }
    signal.throwIfAborted()
    if (!targetId) deny()
    sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId
    if (!sessionId) deny()
    await page('Page.enable')
    await page('Network.setBypassServiceWorker', { bypass: true })
    await page('Network.setCacheDisabled', { cacheDisabled: true })
    await page('Fetch.enable', { handleAuthRequests: true, patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
    check()
    const nav = await page('Page.navigate', { url: target.href })
    if (!nav.frameId || nav.errorText || nav.isDownload) deny()
    let acted = false
    for (let attempt = 0; attempt < 100; attempt++) {
      if (stopped) throw stopped
      if (!loaded || attempt > 0) await delay(100, null, { signal })
      if (!secured || !loaded) continue
      const { frameTree } = await page('Page.getFrameTree')
      const frame = frameTree?.frame
      if (frame?.id !== nav.frameId || frame.url !== target.href || frame.securityOrigin !== target.origin) deny()
      const { executionContextId } = await page('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'dots-cloud' })
      if (!Number.isInteger(executionContextId) || executionContextId <= 0) deny()
      if (control && !acted) check()
      const reply = await page('Runtime.callFunctionOn', {
        executionContextId, returnByValue: true, functionDeclaration: inspectSignedInPage.toString(),
        arguments: [target.href, profile.accountMarker, probe, acted ? null : control].map(value => ({ value })),
      })
      const data = reply.result?.value
      if (reply.exceptionDetails || !data || data.denied || stopped) deny()
      if (data.pending) continue
      if (control && !acted && data.acted === true) {
        acted = true
        await delay(350, null, { signal })
        continue
      }
      if (data.verified !== true) throw failure('AUTH_REQUIRED')
      return { authenticated: true, acted, origin: target.origin, ...(probe ? {} : { text: data.text }) }
    }
    throw failure('AUTH_REQUIRED')
  } finally {
    signal.removeEventListener('abort', abort)
    if (targetId && ws.isOpen) {
      // The abort path also closes our own target. A shared Chrome is never terminated.
      const id = ++seq
      const closed = new Promise(resolve => pending.set(id, { resolve, reject: resolve }))
      try {
        ws.sendJson({ id, method: 'Target.closeTarget', params: { targetId } })
        await Promise.race([closed, delay(500, undefined, { ref: false })])
      } catch {}
    }
    ws.terminate()
  }
}

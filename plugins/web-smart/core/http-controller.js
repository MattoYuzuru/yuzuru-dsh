/**
 * Authenticated Host HTTP controller over `ctx.connection.fetch.register`
 * for `@local/dsh-web-smart`.
 *
 * Uses exact `/api/web-smart*` paths and only `GET` / `POST` methods,
 * matching DeepSeek Harness `ConnectionFetchRoute` conventions strictly.
 */

import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_CONFIG, sanitizeConfigObject } from './config.js'
import { SmartWebError, getOptionalService } from './errors.js'
import { mergeTelemetrySnapshots } from './telemetry.js'

export const API_ROUTES = Object.freeze({
  STATUS: '/api/web-smart',
  CONFIG: '/api/web-smart/config',
  CACHE_CLEAR: '/api/web-smart/cache/clear',
  COOLDOWN_CLEAR: '/api/web-smart/cooldown/clear',
  TEST: '/api/web-smart/test',
})

const NO_STORE_HEADERS = { 'cache-control': 'no-store' }

function jsonOk(payload, status = 200) {
  return Response.json({ ok: true, ...payload }, { status, headers: NO_STORE_HEADERS })
}

function statusCodeForError(error) {
  if (Number.isInteger(error?.status)) return error.status
  const code = String(error?.code ?? '')
  if (code === 'WEB_INVALID_REQUEST' || code === 'WEB_INVALID_URL' || code === 'WEB_BLOCKED_URL' || code === 'WEB_REDIRECT_BLOCKED') return 400
  if (code === 'WEB_NOT_AUTHENTICATED') return 401
  if (code === 'WEB_ABORTED') return 408
  if (code === 'WEB_FETCH_TOO_LARGE') return 413
  if (code === 'WEB_UNSUPPORTED_CONTENT_TYPE') return 415
  if (code === 'WEB_QUOTA_EXCEEDED' || code === 'WEB_RATE_LIMITED') return 429
  if (code === 'WEB_PROVIDER_ERROR') return 502
  if (code === 'WEB_PROVIDER_UNAVAILABLE') return 503
  if (code === 'WEB_TIMEOUT' || code === 'WEB_FETCH_TIMEOUT') return 504
  return error instanceof SmartWebError ? 400 : 500
}

function jsonError(error) {
  if (error instanceof SmartWebError) {
    const status = statusCodeForError(error)
    return Response.json(
      { ok: false, error: { code: error.code ?? 'WEB_PROVIDER_ERROR', message: error.message } },
      { status, headers: NO_STORE_HEADERS },
    )
  }
  const status = statusCodeForError(error)
  return Response.json(
    {
      ok: false,
      error: {
        code: error?.code ?? 'web_smart/internal',
        message: error instanceof Error ? error.message : String(error),
      },
    },
    { status, headers: NO_STORE_HEADERS },
  )
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateConfigPatchShape(patch) {
  for (const section of ['search', 'fetch', 'extract', 'cache', 'mcp']) {
    if (patch[section] !== undefined && !isPlainObject(patch[section])) {
      throw new SmartWebError(`config.${section} must be a JSON object`, 'WEB_INVALID_REQUEST')
    }
  }
  if (
    isPlainObject(patch.search) &&
    patch.search.googleGrounding !== undefined &&
    !isPlainObject(patch.search.googleGrounding)
  ) {
    throw new SmartWebError('config.search.googleGrounding must be a JSON object', 'WEB_INVALID_REQUEST')
  }
}

async function readJsonBody(request) {
  const maxBytes = 64 * 1024
  const declared = request.headers?.get?.('content-length')
  if (typeof declared === 'string' && Number.isFinite(Number(declared)) && Number(declared) > maxBytes) {
    await request.body?.cancel?.().catch(() => {})
    throw new SmartWebError('Request body is too large', 'WEB_INVALID_REQUEST')
  }
  let raw = ''
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader()
    const decoder = new TextDecoder()
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new SmartWebError('Request body is too large', 'WEB_INVALID_REQUEST')
        }
        raw += decoder.decode(value, { stream: true })
      }
      raw += decoder.decode()
    } finally {
      await reader.cancel().catch(() => {})
    }
  } else {
    raw = await request.text()
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw new SmartWebError('Request body is too large', 'WEB_INVALID_REQUEST')
    }
  }
  if (!raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SmartWebError('Request body must be a JSON object', 'WEB_INVALID_REQUEST')
    }
    return parsed
  } catch (error) {
    if (error instanceof SmartWebError) throw error
    throw new SmartWebError('Request body must be valid JSON', 'WEB_INVALID_REQUEST')
  }
}

function projectProviderItem(item) {
  if (typeof item === 'string') return item
  if (item && typeof item === 'object' && typeof item.id === 'string') {
    return {
      id: item.id,
      ...(typeof item.title === 'string' ? { title: item.title } : {}),
      ...(item.description !== undefined ? { description: item.description } : {}),
    }
  }
  return null
}

function readProvidersList(webService) {
  if (!webService) return { search: [], fetch: [] }
  try {
    const listed = webService.listProviders?.()
    if (listed && typeof listed === 'object') {
      return {
        search: Array.isArray(listed.search) ? listed.search.map(projectProviderItem).filter(Boolean) : [],
        fetch: Array.isArray(listed.fetch) ? listed.fetch.map(projectProviderItem).filter(Boolean) : [],
      }
    }
  } catch {}
  return { search: [], fetch: [] }
}

function resolveActiveSelection(webService, searchProvider, fetchProvider) {
  const fallbackSearch = searchProvider?.id ?? 'smart-search'
  const fallbackFetch = fetchProvider?.id ?? 'smart-fetch'
  if (!webService) {
    return { search: fallbackSearch, fetch: fallbackFetch }
  }
  try {
    if (typeof webService.getActiveSelection === 'function') {
      const sel = webService.getActiveSelection()
      if (sel && typeof sel === 'object') {
        return {
          search: sel.search ?? fallbackSearch,
          fetch: sel.fetch ?? fallbackFetch,
        }
      }
    }

    let searchSel
    if (typeof webService.selectSearchProvider === 'function') {
      try {
        searchSel = webService.selectSearchProvider()?.id
      } catch {
        searchSel = webService.config?.searchProvider?.get?.() ?? webService.searchProviderEnv ?? null
      }
    } else if (typeof webService.getSelectedSearchProvider === 'function') {
      searchSel = webService.getSelectedSearchProvider()
    } else {
      searchSel = webService.activeSearchProvider ?? webService.config?.searchProvider?.get?.() ?? webService.searchProviderEnv ?? fallbackSearch
    }

    let fetchSel
    if (typeof webService.selectFetchProvider === 'function') {
      try {
        fetchSel = webService.selectFetchProvider()?.id
      } catch {
        fetchSel = webService.config?.fetchProvider?.get?.() ?? webService.fetchProviderEnv ?? null
      }
    } else if (typeof webService.getSelectedFetchProvider === 'function') {
      fetchSel = webService.getSelectedFetchProvider()
    } else {
      fetchSel = webService.activeFetchProvider ?? webService.config?.fetchProvider?.get?.() ?? webService.fetchProviderEnv ?? fallbackFetch
    }

    return {
      search: searchSel === undefined ? fallbackSearch : searchSel,
      fetch: fetchSel === undefined ? fallbackFetch : fetchSel,
    }
  } catch {
    return { search: fallbackSearch, fetch: fallbackFetch }
  }
}

export class WebSmartHttpController {
  /**
   * @param {{
   *   getConfig: () => object,
   *   onConfigUpdate?: (patch: object) => Promise<object> | object,
   *   telemetry: import('./telemetry.js').TelemetryStore,
   *   geminiClient: import('./gemini-client.js').GeminiWebClient,
   *   cache: import('./cache.js').SmartWebCache,
   *   searchProvider: import('./search-provider.js').SmartSearchProvider,
   *   fetchProvider: import('./fetch-provider.js').SmartFetchProvider,
   *   extractService: import('./extract-service.js').WebExtractService,
   *   webService?: object,
   * }} deps
   */
  constructor(deps = {}) {
    this.getConfig = deps.getConfig ?? (() => ({}))
    this.onConfigUpdate = deps.onConfigUpdate ?? (async patch => ({ ...this.getConfig(), ...patch }))
    this.isWritable = deps.isWritable ?? (() => false)
    this.getLiveStatusPayload = deps.getLiveStatusPayload ?? (() => this.buildStatusPayload())
    this.telemetry = deps.telemetry
    this.geminiClient = deps.geminiClient
    this.cache = deps.cache
    this.searchProvider = deps.searchProvider
    this.fetchProvider = deps.fetchProvider
    this.extractService = deps.extractService
    this.webService = deps.webService
    this._mcpTelStatKey = null
    this._mcpTelCache = null
  }

  _readMcpTelemetryBestEffort(persistDir) {
    if (typeof persistDir !== 'string' || !persistDir.trim()) return null
    try {
      const entries = fs.readdirSync(persistDir)
      const shardNames = entries
        .filter((name) => /^mcp-telemetry\.([^.]+)\.json$/.test(name))
        .sort()

      if (shardNames.length > 0) {
        const keyParts = []
        const statsAndNames = []
        for (const name of shardNames) {
          const fullPath = path.join(persistDir, name)
          try {
            const st = fs.statSync(fullPath)
            keyParts.push(`${name}:${st.ino}:${st.mtimeMs}:${st.size}`)
            statsAndNames.push(fullPath)
          } catch {
            // Shard vanished mid-scan.
          }
        }
        const key = keyParts.join('|')
        if (key && key === this._mcpTelStatKey) {
          return this._mcpTelCache
        }
        const shards = []
        for (const fullPath of statsAndNames) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'))
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              shards.push(parsed)
            }
          } catch {
            // Ignore partially written or vanished shard.
          }
        }
        const merged = mergeTelemetrySnapshots(shards)
        if (merged) {
          this._mcpTelStatKey = key
          this._mcpTelCache = merged
          return merged
        }
      }

      const filePath = path.join(persistDir, 'mcp-telemetry.json')
      const st = fs.statSync(filePath)
      const key = `single:${st.ino}:${st.mtimeMs}:${st.size}`
      if (key === this._mcpTelStatKey) {
        return this._mcpTelCache
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this._mcpTelStatKey = key
        this._mcpTelCache = parsed
        return parsed
      }
      return null
    } catch {
      this._mcpTelStatKey = null
      this._mcpTelCache = null
      return null
    }
  }

  /**
   * Register all exact Fetch routes on `ctx.connection.fetch`.
   * @param {object} ctx
   * @returns {() => Promise<void>}
   */
  register(ctx) {
    // Only a context that already holds `connection` reaches this method (an injected
    // child context, or a plain test double). On a Cordis context use strict `get()`:
    // reading `ctx.connection` outside the fiber's inject list throws.
    const conn = getOptionalService(ctx, 'connection')
    const fetchRegistry = conn?.fetch
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return async () => {}
    }

    const routes = [
      {
        path: API_ROUTES.STATUS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: req => this.handleStatus(req),
      },
      {
        path: API_ROUTES.CONFIG,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: req => this.handleConfig(req),
      },
      {
        path: API_ROUTES.CACHE_CLEAR,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: req => this.handleCacheClear(req),
      },
      {
        path: API_ROUTES.COOLDOWN_CLEAR,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: req => this.handleCooldownClear(req),
      },
      {
        path: API_ROUTES.TEST,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: req => this.handleTest(req),
      },
    ]

    const disposers = routes.map(route => fetchRegistry.register(route))
    return () => {
      const pending = []
      for (const dispose of disposers) {
        try {
          const ret = dispose?.()
          if (ret && typeof ret.then === 'function') pending.push(ret)
        } catch {}
      }
      return pending.length > 0 ? Promise.allSettled(pending).then(() => {}) : undefined
    }
  }

  buildStatusPayload() {
    const config = this.getConfig()
    const telemetry = typeof this.telemetry?.snapshot === 'function' ? this.telemetry.snapshot() : {}
    const quota = typeof this.geminiClient?.getQuotaStatus === 'function' ? this.geminiClient.getQuotaStatus() : {}
    const cache = typeof this.cache?.stats === 'function' ? this.cache.stats() : {}
    const providers = readProvidersList(this.webService)
    const activeSelection = resolveActiveSelection(this.webService, this.searchProvider, this.fetchProvider)
    const mcpTelemetry = this._readMcpTelemetryBestEffort(config?.cache?.persistDir)
    return {
      config,
      writable: Boolean(this.isWritable()),
      telemetry,
      quota,
      cache,
      providers,
      activeSelection,
      ...(mcpTelemetry ? { mcpTelemetry } : {}),
    }
  }

  async handleStatus() {
    try {
      return jsonOk(this.buildStatusPayload())
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleConfig(request) {
    try {
      if (request.method === 'GET') {
        return jsonOk({ config: this.getConfig() })
      }
      const body = await readJsonBody(request)
      if (Object.prototype.hasOwnProperty.call(body, 'config') && !isPlainObject(body.config)) {
        throw new SmartWebError('Request body `config` must be a JSON object', 'WEB_INVALID_REQUEST')
      }
      const rawPatch = isPlainObject(body.config) ? body.config : body
      // Defense-in-depth: disallow mutating filesystem paths over HTTP config patches.
      const patch = sanitizeConfigObject(rawPatch)
      validateConfigPatchShape(patch)
      if (patch.cache && typeof patch.cache === 'object' && !Array.isArray(patch.cache)) {
        const { persistDir: _ignoredPersistDir, ...safeCache } = patch.cache
        patch.cache = safeCache
      }
      if (patch.search && typeof patch.search === 'object' && !Array.isArray(patch.search)) {
        const safeSearch = { ...patch.search }
        if (
          safeSearch.googleGrounding &&
          typeof safeSearch.googleGrounding === 'object' &&
          !Array.isArray(safeSearch.googleGrounding)
        ) {
          const { configDir: _ignoredConfigDir, ...safeGrounding } = safeSearch.googleGrounding
          safeSearch.googleGrounding = safeGrounding
        }
        patch.search = safeSearch
      }
      if (patch.fetch && typeof patch.fetch === 'object' && !Array.isArray(patch.fetch)) {
        const {
          allowLocalhost: _ignoredAllowLocalhost,
          allowProxyDnsDefer: _ignoredAllowProxyDnsDefer,
          ...safeFetch
        } = patch.fetch
        const currentUserAgent = this.getConfig()?.fetch?.userAgent ?? DEFAULT_CONFIG.fetch.userAgent
        if (safeFetch.userAgent === currentUserAgent || safeFetch.userAgent === DEFAULT_CONFIG.fetch.userAgent) {
          delete safeFetch.userAgent
        }
        patch.fetch = safeFetch
      }
      await this.onConfigUpdate(patch)
      return jsonOk(this.getLiveStatusPayload())
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleCacheClear() {
    try {
      const cleared = typeof this.cache?.clearAsync === 'function'
        ? await this.cache.clearAsync()
        : (typeof this.cache?.clear === 'function' ? await this.cache.clear() : 0)
      const cache = typeof this.cache?.stats === 'function' ? this.cache.stats() : {}
      return jsonOk({ cleared: cleared ?? true, cache })
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleCooldownClear(request) {
    try {
      const body = await readJsonBody(request)
      const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : 'all'
      const scope = rawScope === 'search' || rawScope === 'extract' ? rawScope : 'all'
      if (typeof this.geminiClient?.clearCooldown === 'function') {
        await this.geminiClient.clearCooldown(scope)
      }
      return jsonOk(this.getLiveStatusPayload())
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleTest(request) {
    try {
      const body = await readJsonBody(request)
      const kind = String(body.kind ?? '').trim().toLowerCase()
      const started = Date.now()

      if (kind === 'search') {
        const query = typeof body.query === 'string' ? body.query.trim() : ''
        if (!query) {
          throw new SmartWebError('Provide a non-empty `query` for search test.', 'WEB_INVALID_REQUEST')
        }
        const maxResults = Number.isInteger(body.maxResults ?? body.limit)
          ? Math.max(1, Math.min(20, body.maxResults ?? body.limit))
          : 5
        let result
        let provider
        let cacheHit
        if (typeof this.searchProvider.searchWithMeta === 'function') {
          const meta = await this.searchProvider.searchWithMeta({ query, maxResults }, request.signal)
          result = meta.result
          provider = meta.provider ?? this.searchProvider?.id ?? 'smart-search'
          cacheHit = Boolean(meta.cacheHit)
        } else {
          result = await this.searchProvider.search({ query, maxResults }, request.signal)
          provider = result?.provider ?? this.searchProvider?.id ?? 'smart-search'
          cacheHit = Boolean(result?.cacheHit)
        }
        const latencyMs = Date.now() - started
        const sources = Array.isArray(result?.sources)
          ? result.sources
          : (Array.isArray(result?.results) ? result.results : [])
        const lines = []
        if (typeof result?.content === 'string' && result.content.trim()) {
          lines.push(result.content.trim().slice(0, 600), '')
        }
        sources.slice(0, 5).forEach((item, idx) => {
          lines.push(`${idx + 1}. ${item.title || item.url}`)
          lines.push(`   ${item.url}`)
          if (item.snippet) lines.push(`   ${item.snippet.slice(0, 180)}`)
        })
        return jsonOk({
          kind: 'search',
          latencyMs,
          provider,
          cacheHit,
          count: sources.length,
          preview: lines.join('\n').trim() || '(no results)',
          result,
        })
      }

      if (kind === 'fetch') {
        const url = typeof body.url === 'string' ? body.url.trim() : ''
        if (!url) {
          throw new SmartWebError('Provide a non-empty `url` for fetch test.', 'WEB_INVALID_REQUEST')
        }
        const meta = typeof this.fetchProvider.fetchWithMeta === 'function'
          ? await this.fetchProvider.fetchWithMeta({ url }, request.signal)
          : { result: await this.fetchProvider.fetch({ url }, request.signal) }
        const latencyMs = Date.now() - started
        const res = meta.result ?? meta
        const content = typeof res?.body?.content === 'string'
          ? res.body.content
          : (typeof res?.content === 'string' ? res.content : '')
        const rawChars = Number(meta.rawChars ?? content.length)
        const chars = content.length
        return jsonOk({
          kind: 'fetch',
          latencyMs,
          provider: meta.provider ?? this.fetchProvider?.id ?? 'smart-fetch',
          cacheHit: Boolean(meta.cacheHit),
          statusCode: res?.statusCode ?? 200,
          chars,
          rawChars,
          savedChars: Math.max(0, rawChars - chars),
          snapshotPath: meta.snapshotPath ?? null,
          preview: content.slice(0, 1200),
          result: res,
        })
      }

      if (kind === 'extract') {
        const url = typeof body.url === 'string' ? body.url.trim() : ''
        const focus = typeof body.focus === 'string' ? body.focus.trim() : ''
        if (!url || !focus) {
          throw new SmartWebError('Provide both `url` and `focus` for extract test.', 'WEB_INVALID_REQUEST')
        }
        const mode = ['auto', 'local', 'llm'].includes(body.mode) ? body.mode : 'auto'
        const maxChars = Number.isInteger(body.maxChars) ? body.maxChars : 8000
        const result = await this.extractService.extract({ url, focus, mode, maxChars }, request.signal)
        const latencyMs = Date.now() - started
        const content = typeof result?.content === 'string' ? result.content : ''
        const rawChars = Number(result?.originalChars ?? result?.rawChars ?? content.length)
        const chars = Number(result?.extractedChars ?? content.length)
        return jsonOk({
          kind: 'extract',
          latencyMs,
          provider: result?.modeUsed ?? result?.mode ?? mode,
          cacheHit: Boolean(result?.cacheHit),
          statusCode: result?.statusCode ?? 200,
          chars,
          rawChars,
          savedChars: Math.max(0, Number.isFinite(result?.savedChars) ? result.savedChars : rawChars - chars),
          snapshotPath: result?.snapshotPath ?? null,
          preview: content.slice(0, 1200),
          result,
        })
      }

      throw new SmartWebError(`Unsupported test kind "${kind}" (expected "search", "fetch", or "extract").`, 'WEB_INVALID_REQUEST')
    } catch (error) {
      return jsonError(error)
    }
  }
}

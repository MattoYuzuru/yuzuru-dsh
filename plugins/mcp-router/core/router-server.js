/**
 * Core Universal Progressive Meta-MCP Gateway server (`@local/dsh-mcp-router`).
 *
 * Exposes 3 STATIC meta-tools (`catalog`, `search_tools`, `call`) plus
 * transparent MCP resource forwarding (`resources/list`, `resources/read`),
 * concise static server directory in `initialize.result.instructions`,
 * verbatim multimodal `CallToolResult` passthrough, and an authenticated
 * loopback HTTP control server (`GET /health`, `POST /prewarm`).
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import readline from 'node:readline'
import { SchemaCache } from './schema-cache.js'
import { evaluateCall, isServerAllowedByPolicy, normalizePolicy } from './scope-policy.js'
import { ToolSearchIndex } from './search-index.js'
import { UpstreamPool } from './upstream-pool.js'
import { formatValidationErrorResult, validateArguments } from './validator.js'

let pkgVersion = '0.1.0'
try {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  if (typeof pkg?.version === 'string' && pkg.version.trim()) {
    pkgVersion = pkg.version.trim()
  }
} catch {}

export const MCP_PROTOCOL_VERSION = '2025-06-18'
export const MCP_SERVER_INFO = Object.freeze({
  name: 'dsh-mcp-router',
  version: pkgVersion,
})

/**
 * Exact DSH `dsh-token-meter` formula for tool header estimation:
 * `Math.ceil(JSON.stringify(tools).length / 4) + 4`
 */
export function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0
  return Math.ceil(JSON.stringify(tools).length / 4) + 4
}

/**
 * 3 STATIC meta-tools — NEVER mutated mid-session (100% KV-cache prefix stability!).
 */
export const ROUTER_TOOLS = Object.freeze([
  {
    name: 'catalog',
    description:
      'List configured MCP servers or compact grouped tools for one server. Pass refresh=true to sync schemas from live upstreams.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Optional server name to list grouped tools.' },
        category: { type: 'string', description: 'Optional category or tag filter.' },
        refresh: { type: 'boolean', description: 'Refresh live schemas from upstream(s).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_tools',
    description:
      'Search MCP tools (RU/EN) by intent or name. Returns parameter schemas and lazy server instructions.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (RU or EN).' },
        server: { type: 'string', description: 'Optional server filter.' },
        limit: { type: 'integer', description: 'Max results (1-15, default 6).' },
        schema_detail: {
          type: 'string',
          enum: ['compact', 'full'],
          description: 'Schema detail level (default compact).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'call',
    description:
      'Validate arguments locally and invoke an upstream MCP tool, returning its native result (including images) verbatim.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Target MCP server name.' },
        tool: { type: 'string', description: 'Upstream tool name.' },
        arguments: { type: 'object', description: 'Tool arguments object.' },
      },
      required: ['server', 'tool'],
      additionalProperties: false,
    },
  },
])

const ALLOWED_KEYS = {
  catalog: new Set(['server', 'category', 'refresh']),
  search_tools: new Set(['query', 'server', 'limit', 'schema_detail']),
  call: new Set(['server', 'tool', 'arguments']),
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: '2.0', id: id ?? null, error }
}

function buildStaticDirectoryInstructions(config, cache) {
  const enabled = Object.values(config.servers ?? {})
    .filter((s) => !s.disabled)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  if (enabled.length === 0) {
    return 'MCP Router active (no upstream servers configured). Use catalog(), search_tools(query), and call(server, tool, arguments).'
  }

  const lines = [
    'MCP Router (progressive tool gateway). Call search_tools(query, server?) for parameter schemas, catalog(server?) to browse, and call(server, tool, arguments) to run:',
  ]
  for (const srv of enabled) {
    const snap = cache.getServer(srv.name)
    const countLabel = snap ? `${snap.tools.length}` : 'lazy'
    const desc = srv.description ? `: ${srv.description.slice(0, 72)}` : ''
    lines.push(`- ${srv.name} (${countLabel})${desc}`)
  }
  return lines.join('\n')
}

function encodeRouterResourceUri(serverName, upstreamUri) {
  return `mcp-router://${encodeURIComponent(serverName)}/${encodeURIComponent(upstreamUri)}`
}

function decodeRouterResourceUri(uri) {
  const prefix = 'mcp-router://'
  if (typeof uri !== 'string' || !uri.startsWith(prefix)) return null
  const rest = uri.slice(prefix.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0) return null
  try {
    return {
      server: decodeURIComponent(rest.slice(0, slashIdx)),
      uri: decodeURIComponent(rest.slice(slashIdx + 1)),
    }
  } catch {
    return null
  }
}

function timingSafeBearerMatch(headerValue, expectedToken) {
  if (typeof headerValue !== 'string' || !expectedToken) return false
  const prefix = 'Bearer '
  if (!headerValue.startsWith(prefix)) return false
  const provided = headerValue.slice(prefix.length).trim()
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function normalizeUpstreamCallResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      content: [{ type: 'text', text: raw === undefined ? '' : JSON.stringify(raw) }],
    }
  }
  const result = {
    content: Array.isArray(raw.content)
      ? raw.content
      : [{ type: 'text', text: JSON.stringify(raw) }],
  }
  if (raw.structuredContent !== undefined) {
    result.structuredContent = raw.structuredContent
  }
  if (raw.isError !== undefined) {
    result.isError = Boolean(raw.isError)
  }
  return result
}

/**
 * Create the core MCP router engine (cache + search index + upstream pool + JSON-RPC handler).
 */
export function createRouterEngine(initialConfig, options = {}) {
  let config = initialConfig
  let scopePolicy = options.scopePolicy ? normalizePolicy(options.scopePolicy) : null
  const logger = options.logger ?? ((msg) => process.stderr.write(msg))
  const searchWarmTimeoutMs =
    Number.isFinite(options.searchWarmTimeoutMs) && options.searchWarmTimeoutMs > 0
      ? Math.trunc(options.searchWarmTimeoutMs)
      : 4000
  const cache = options.cache ?? new SchemaCache({ cachePath: config.cachePath })
  if (!options.skipCacheLoad) {
    cache.loadSync()
  }

  const pool =
    options.pool ??
    new UpstreamPool(config, {
      fetchImpl: options.fetchImpl,
      logger,
      reaperIntervalMs: options.reaperIntervalMs,
    })

  const index = new ToolSearchIndex()
  const rebuildIndex = () => index.rebuild(config.servers, cache.servers)
  rebuildIndex()

  // Snapshot instructions once at boot (or on live reload) so initialize returns a static directory.
  let staticInstructions = buildStaticDirectoryInstructions(config, cache)

  const ensureServerCached = async (serverName, { forceRefresh = false, signal } = {}) => {
    const cfg = pool.getServerConfig(serverName)
    if (!cfg || cfg.disabled) return null
    if (!forceRefresh && cache.hasServer(serverName)) {
      return cache.getServer(serverName)
    }
    const snapshot = await pool.inspectServer(serverName, { signal })
    cache.setServer(serverName, snapshot)
    rebuildIndex()
    void cache.save().catch((err) => {
      logger(`[mcp-router] cache save error: ${err?.message ?? err}\n`)
    })
    return cache.getServer(serverName)
  }

  const warmServersOnDemand = async (serverNames, signal) => {
    const targets = [...new Set(serverNames)].filter((name) => {
      const cfg = pool.getServerConfig(name)
      return Boolean(cfg && !cfg.disabled && !cache.hasServer(name))
    })
    if (targets.length === 0) return
    const queue = [...targets]
    const concurrency = Math.min(4, queue.length)
    let updated = false

    const worker = async () => {
      while (queue.length > 0) {
        if (signal?.aborted) break
        const name = queue.shift()
        if (!name) break
        const cfg = pool.getServerConfig(name)
        const timeoutMs = Math.min(cfg?.connectTimeoutMs ?? 15_000, searchWarmTimeoutMs)
        const timeoutAc = new AbortController()
        const timer = setTimeout(() => timeoutAc.abort(new Error('search warm timeout')), timeoutMs)
        timer.unref?.()
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutAc.signal]) : timeoutAc.signal
        try {
          const snapshot = await pool.inspectServer(name, { signal: combinedSignal })
          cache.setServer(name, snapshot)
          updated = true
        } catch (err) {
          logger(`[mcp-router] lazy inspect during search failed for ${name}: ${err?.message ?? err}\n`)
        } finally {
          clearTimeout(timer)
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, worker))
    if (updated) {
      rebuildIndex()
      void cache.save().catch((err) => {
        logger(`[mcp-router] cache save error: ${err?.message ?? err}\n`)
      })
    }
  }

  const findServerNameExact = (rawName) => {
    const target = String(rawName ?? '').trim()
    if (!target) return null
    if (Object.hasOwn(config.servers ?? {}, target)) return target
    const lower = target.toLowerCase()
    for (const key of Object.keys(config.servers ?? {})) {
      if (key.toLowerCase() === lower) return key
    }
    return null
  }

  async function executeTool(toolName, args, signal, execOptions = {}) {
    const activePolicy = execOptions?.policy ? normalizePolicy(execOptions.policy) : scopePolicy
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Error: tool arguments must be a JSON object.' }],
      }
    }
    const allowed = ALLOWED_KEYS[toolName]
    if (allowed) {
      const unknown = Object.keys(args).filter((k) => !allowed.has(k))
      if (unknown.length > 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Error: unsupported argument(s): ${unknown.join(', ')}.` }],
        }
      }
    }

    if (toolName === 'catalog') {
      const requestedServer = typeof args.server === 'string' && args.server.trim() ? args.server.trim() : null
      const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined
      const refresh = args.refresh === true
      let refreshReport = null

      if (requestedServer) {
        const resolved = findServerNameExact(requestedServer)
        if (activePolicy && !isServerAllowedByPolicy(resolved ?? requestedServer, activePolicy)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `MCP server "${resolved ?? requestedServer}" is not permitted by this agent's scope policy.`,
              },
            ],
          }
        }
      }

      if (refresh) {
        const resolved = requestedServer ? findServerNameExact(requestedServer) : null
        if (requestedServer && !resolved) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown MCP server "${requestedServer}".` }],
          }
        }
        const targetServers = resolved
          ? [resolved]
          : pool
              .listEnabledServerNames()
              .filter((srv) => !activePolicy || isServerAllowedByPolicy(srv, activePolicy))
        refreshReport =
          targetServers.length > 0
            ? await cache.refreshFromPool(pool, { servers: targetServers, signal })
            : {}
        rebuildIndex()
      } else if (requestedServer) {
        const resolved = findServerNameExact(requestedServer)
        if (resolved && !cache.hasServer(resolved)) {
          try {
            await ensureServerCached(resolved, { signal })
          } catch (err) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Failed to inspect MCP server "${resolved}": ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
            }
          }
        }
      }

      const states = pool.getServerStates(new Set(cache.servers.keys()))
      let catalog = index.buildCatalog(
        {
          ...(requestedServer ? { server: findServerNameExact(requestedServer) ?? requestedServer } : {}),
          ...(category ? { category } : {}),
        },
        states,
      )
      if (activePolicy) {
        if (Array.isArray(catalog.servers)) {
          const allowedServers = catalog.servers.filter((s) => isServerAllowedByPolicy(s?.server, activePolicy))
          catalog = {
            ...catalog,
            serverCount: allowedServers.length,
            totalCachedTools: allowedServers.reduce((acc, s) => acc + (Number(s?.toolCount) || 0), 0),
            servers: allowedServers,
          }
        } else if (catalog.found === true && catalog.groups) {
          const filteredGroups = {}
          let count = 0
          for (const [verb, items] of Object.entries(catalog.groups)) {
            if (!Array.isArray(items)) continue
            const kept = items.filter(
              (item) =>
                evaluateCall(
                  { server: catalog.server, tool: item?.tool, description: item?.summary, args: {} },
                  activePolicy,
                  { discovery: true },
                ).decision !== 'deny',
            )
            if (kept.length > 0) {
              filteredGroups[verb] = kept
              count += kept.length
            }
          }
          catalog = { ...catalog, toolCount: count, groups: filteredGroups }
        }
      }
      if (refreshReport) {
        catalog.refresh = refreshReport
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(catalog) }],
      }
    }

    if (toolName === 'search_tools') {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!query) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Error: `query` must be a non-empty string.' }],
        }
      }
      const requestedServer = typeof args.server === 'string' && args.server.trim() ? args.server.trim() : null
      const resolvedServer = requestedServer ? findServerNameExact(requestedServer) : null
      if (requestedServer && activePolicy && !isServerAllowedByPolicy(resolvedServer ?? requestedServer, activePolicy)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `MCP server "${resolvedServer ?? requestedServer}" is not permitted by this agent's scope policy.`,
            },
          ],
        }
      }

      const serversToWarm = resolvedServer
        ? [resolvedServer]
        : pool
            .listEnabledServerNames()
            .filter((srv) => !activePolicy || isServerAllowedByPolicy(srv, activePolicy))
      await warmServersOnDemand(serversToWarm, signal)

      let result = index.search({
        query,
        server: resolvedServer ?? requestedServer ?? undefined,
        limit: args.limit,
        schema_detail: args.schema_detail === 'full' ? 'full' : 'compact',
        ...(activePolicy ? { allowServers: activePolicy.allowServers, denyServers: activePolicy.denyServers } : {}),
      })
      if (activePolicy && Array.isArray(result.results)) {
        const filtered = result.results.filter(
          (entry) =>
            evaluateCall(
              {
                server: entry.server,
                tool: entry.tool,
                description: entry.description,
                inputSchema: entry.inputSchema,
                args: {},
              },
              activePolicy,
              { discovery: true },
            ).decision !== 'deny',
        )
        if (filtered.length !== result.results.length) {
          result = {
            ...result,
            returned: filtered.length,
            results: filtered,
          }
        }
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      }
    }

    if (toolName === 'call') {
      const rawServer = typeof args.server === 'string' ? args.server.trim() : ''
      const rawTool = typeof args.tool === 'string' ? args.tool.trim() : ''
      if (!rawServer || !rawTool) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Error: `server` and `tool` must be non-empty strings.' }],
        }
      }
      if (args.arguments !== undefined && (args.arguments === null || typeof args.arguments !== 'object' || Array.isArray(args.arguments))) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Error: `arguments` must be a JSON object when provided.' }],
        }
      }
      const callArgs = args.arguments ?? {}

      const serverName = findServerNameExact(rawServer)
      if (!serverName) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  error: 'UNKNOWN_SERVER',
                  server: rawServer,
                  availableServers: Object.keys(config.servers ?? {}).sort(),
                },
                null,
                2,
              ),
            },
          ],
        }
      }

      if (activePolicy) {
        const verdict = evaluateCall({ server: serverName, tool: rawTool, args: callArgs }, activePolicy)
        if (verdict.decision === 'deny') {
          return {
            isError: true,
            content: [{ type: 'text', text: verdict.reason || `MCP call ${serverName}:${rawTool} denied by scope policy.` }],
          }
        }
      }

      const serverCfg = pool.getServerConfig(serverName)
      if (serverCfg?.disabled) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Error: MCP server "${serverName}" is disabled.` }],
        }
      }

      // Ensure cached tool schema for local validation (single inspectServer per call)
      let cachedTool = cache.getTool(serverName, rawTool)
      let inspectedJustNow = false
      if (!cachedTool && !cache.hasServer(serverName)) {
        try {
          await ensureServerCached(serverName, { signal })
          cachedTool = cache.getTool(serverName, rawTool)
          inspectedJustNow = true
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Error connecting to MCP server "${serverName}": ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
          }
        }
      }
      if (!cachedTool && !inspectedJustNow) {
        // Refresh once in case upstream added new tools since last cache snapshot
        try {
          await ensureServerCached(serverName, { forceRefresh: true, signal })
          cachedTool = cache.getTool(serverName, rawTool)
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Error connecting to MCP server "${serverName}": ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
          }
        }
      }

      if (!cachedTool) {
        const suggestions = index
          .search({ query: rawTool, server: serverName, limit: 5 })
          .results.map((r) => r.tool)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  error: 'UNKNOWN_TOOL',
                  server: serverName,
                  tool: rawTool,
                  message: `Tool "${rawTool}" was not found on MCP server "${serverName}".`,
                  suggestions,
                },
                null,
                2,
              ),
            },
          ],
        }
      }

      // Local schema validation with 1-turn self-correction payload
      const validation = validateArguments(callArgs, cachedTool.inputSchema)
      if (!validation.valid) {
        return formatValidationErrorResult({
          server: serverName,
          tool: rawTool,
          schema: cachedTool.inputSchema,
          errors: validation.errors,
        })
      }

      // Proxy call lazily and return upstream CallToolResult VERBATIM
      const upstreamResult = await pool.callTool(serverName, rawTool, callArgs, { signal })
      return normalizeUpstreamCallResult(upstreamResult)
    }

    return null
  }

  function listAggregatedResources() {
    const out = []
    for (const [serverName, snap] of cache.servers.entries()) {
      const cfg = pool.getServerConfig(serverName)
      if (cfg?.disabled) continue
      for (const res of snap.resources ?? []) {
        out.push({
          uri: encodeRouterResourceUri(serverName, res.uri),
          name: res.name ? `[${serverName}] ${res.name}` : `[${serverName}] ${res.uri}`,
          ...(res.description ? { description: res.description } : {}),
          ...(res.mimeType ? { mimeType: res.mimeType } : {}),
        })
      }
    }
    return out
  }

  async function readRoutedResource(rawUri, signal) {
    const decoded = decodeRouterResourceUri(rawUri)
    if (decoded) {
      return await pool.readResource(decoded.server, decoded.uri, { signal })
    }
    // Fallback: look up raw URI in cached server resources
    for (const [serverName, snap] of cache.servers.entries()) {
      if ((snap.resources ?? []).some((r) => r.uri === rawUri)) {
        return await pool.readResource(serverName, rawUri, { signal })
      }
    }
    throw new Error(`Resource not found: ${rawUri}`)
  }

  async function handleMessage(msg, signal) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return rpcError(null, -32600, 'Invalid Request')
    }
    const { id, method, params } = msg
    const isNotification = id === undefined || id === null

    if (typeof method !== 'string' || !method) {
      return isNotification ? null : rpcError(id, -32600, 'Invalid Request: missing method')
    }

    if (method.startsWith('notifications/')) {
      return null
    }

    if (method === 'initialize') {
      const clientVersion =
        typeof params?.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : MCP_PROTOCOL_VERSION
      return rpcResult(id, {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: MCP_SERVER_INFO,
        instructions: staticInstructions,
      })
    }

    if (method === 'ping') {
      return rpcResult(id, {})
    }

    if (method === 'tools/list') {
      return rpcResult(id, { tools: ROUTER_TOOLS })
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : ''
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      const known = ROUTER_TOOLS.some((t) => t.name === toolName)
      if (!known) {
        return rpcError(id, -32602, `Unknown tool: ${toolName}`)
      }
      try {
        const result = await executeTool(toolName, toolArgs, signal)
        return rpcResult(id, result)
      } catch (error) {
        return rpcResult(id, {
          content: [
            {
              type: 'text',
              text: `Error executing ${toolName}: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        })
      }
    }

    if (method === 'resources/list') {
      return rpcResult(id, { resources: listAggregatedResources() })
    }

    if (method === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri.trim() : ''
      if (!uri) return rpcError(id, -32602, 'resources/read requires a non-empty uri')
      try {
        const result = await readRoutedResource(uri, signal)
        return rpcResult(id, result)
      } catch (error) {
        return rpcError(id, -32603, error instanceof Error ? error.message : String(error))
      }
    }

    return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`)
  }

  async function reloadConfig(nextConfig) {
    config = nextConfig
    await pool.updateConfig(nextConfig)
    rebuildIndex()
    staticInstructions = buildStaticDirectoryInstructions(config, cache)
    return config
  }

  return {
    get config() {
      return config
    },
    get staticInstructions() {
      return staticInstructions
    },
    cache,
    pool,
    index,
    rebuildIndex,
    reloadConfig,
    setScopePolicy(nextPolicy) {
      scopePolicy = nextPolicy ? normalizePolicy(nextPolicy) : null
      return scopePolicy
    },
    getScopePolicy() {
      return scopePolicy
    },
    handleMessage,
    executeTool,
    async dispose() {
      await pool.dispose()
    },
  }
}

/**
 * Start the authenticated loopback HTTP control server on `127.0.0.1` for
 * `GET /health` and `POST /prewarm { servers }`.
 * Writes `~/.dsh/cache/mcp-router/control.json` atomically with `0o600`.
 */
export async function startControlServer(engine, options = {}) {
  const host = '127.0.0.1'
  const port = Number.isFinite(options.port) ? Math.max(0, Math.trunc(options.port)) : engine.config.controlServer?.port ?? 0
  const controlPath = options.controlPath ?? engine.config.controlPath
  const token = crypto.randomBytes(32).toString('hex')
  const startedAt = Date.now()

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization
    if (!timingSafeBearerMatch(auth, token)) {
      res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
      return
    }

    const urlObj = new URL(req.url || '/', `http://${host}`)

    if (req.method === 'GET' && urlObj.pathname === '/health') {
      const payload = {
        ok: true,
        pid: process.pid,
        version: MCP_SERVER_INFO.version,
        uptimeMs: Date.now() - startedAt,
        cachedTools: engine.cache.totalToolCount(),
        servers: engine.pool.getHealthDetails(),
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
      return
    }

    if (req.method === 'POST' && urlObj.pathname === '/prewarm') {
      const chunks = []
      let totalBytes = 0
      const MAX_BODY = 16 * 1024
      let tooLarge = false

      req.on('data', (chunk) => {
        if (tooLarge) return
        totalBytes += chunk.length
        if (totalBytes > MAX_BODY) {
          tooLarge = true
          chunks.length = 0
          if (!res.writableEnded) {
            res.writeHead(413, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              connection: 'close',
            })
            res.end(JSON.stringify({ ok: false, error: 'Payload too large' }))
          }
          req.pause()
          return
        }
        chunks.push(chunk)
      })

      req.on('end', () => {
        if (tooLarge) return
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }))
          return
        }
        const activePolicy = engine.getScopePolicy?.() ?? null
        const requested = Array.isArray(body?.servers)
          ? body.servers.map((s) => String(s ?? '').trim()).filter(Boolean)
          : []
        const queued = []
        const ignored = []
        for (const name of [...new Set(requested)]) {
          const cfg = engine.pool.getServerConfig(name)
          const allowed = !activePolicy || isServerAllowedByPolicy(name, activePolicy)
          if (cfg && !cfg.disabled && allowed) queued.push(name)
          else ignored.push(name)
        }
        if (queued.length > 0) {
          void engine.pool.prewarm(queued).catch(() => {})
        }
        res.writeHead(202, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, queued, ignored }))
      })
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }))
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref?.()

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const url = `http://${host}:${actualPort}`

  if (controlPath) {
    const dir = path.dirname(controlPath)
    fs.mkdirSync(dir, { recursive: true })
    const tmpPath = path.join(dir, `.tmp-control-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`)
    const meta = JSON.stringify(
      {
        pid: process.pid,
        url,
        token,
        startedAt: new Date(startedAt).toISOString(),
        version: MCP_SERVER_INFO.version,
      },
      null,
      2,
    )
    try {
      fs.writeFileSync(tmpPath, meta, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmpPath, controlPath)
    } catch {
      try {
        fs.unlinkSync(tmpPath)
      } catch {}
    }
  }

  return {
    url,
    port: actualPort,
    token,
    controlPath,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()))
      if (controlPath) {
        try {
          const current = JSON.parse(fs.readFileSync(controlPath, 'utf8'))
          if (current?.pid === process.pid && current?.token === token) {
            fs.unlinkSync(controlPath)
          }
        } catch {}
      }
    },
  }
}

/**
 * Start a newline-delimited JSON-RPC 2.0 MCP server on stdio streams.
 * Strictly emits ONLY JSON-RPC frames to `stdout`; all diagnostics go to `stderr`.
 */
export function startStdioRouterServer(
  engine,
  { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {},
) {
  const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity })
  const pending = new Set()
  /** @type {Map<string | number, AbortController>} */
  const activeControllers = new Map()
  let closed = false

  const writeLine = (payload) => {
    if (closed || payload === null || payload === undefined) return
    try {
      stdout.write(`${JSON.stringify(payload)}\n`)
    } catch (error) {
      stderr?.write?.(`[dsh-mcp-router] stdout write error: ${error?.message ?? error}\n`)
    }
  }

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return

    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      const errTask = Promise.resolve()
        .then(() => writeLine(rpcError(null, -32700, 'Parse error')))
        .finally(() => {
          pending.delete(errTask)
        })
      pending.add(errTask)
      return
    }

    if (msg && typeof msg === 'object' && msg.method === 'notifications/cancelled') {
      const reqId = msg.params?.requestId
      if (reqId !== undefined && reqId !== null) {
        const controller = activeControllers.get(reqId)
        if (controller) {
          controller.abort(
            new Error(typeof msg.params?.reason === 'string' ? msg.params.reason : 'Cancelled by client'),
          )
        }
      }
      return
    }

    const hasRequestId = msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null
    const controller = hasRequestId ? new AbortController() : null
    if (controller) {
      activeControllers.set(msg.id, controller)
    }

    const task = Promise.resolve()
      .then(() => engine.handleMessage(msg, controller?.signal))
      .then((response) => {
        if (controller?.signal.aborted) return
        if (response !== null && response !== undefined) {
          writeLine(response)
        }
      })
      .catch((error) => {
        if (controller?.signal.aborted) return
        if (hasRequestId) {
          writeLine(rpcError(msg.id, -32603, error instanceof Error ? error.message : String(error)))
        } else {
          stderr?.write?.(
            `[dsh-mcp-router] unhandled notification error: ${error instanceof Error ? error.message : String(error)}\n`,
          )
        }
      })
      .finally(() => {
        if (controller && activeControllers.get(msg.id) === controller) {
          activeControllers.delete(msg.id)
        }
        pending.delete(task)
      })

    pending.add(task)
  })

  const done = new Promise((resolve) => {
    rl.once('close', async () => {
      for (const controller of activeControllers.values()) {
        try {
          controller.abort(new Error('MCP router closing'))
        } catch {}
      }
      activeControllers.clear()
      await Promise.allSettled([...pending])
      closed = true
      resolve()
    })
  })

  return {
    done,
    async close() {
      if (closed) return
      rl.close()
      await done
    },
  }
}

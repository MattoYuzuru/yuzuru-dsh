/**
 * Pure policy engine, deterministic read/write risk classifier, and Turn-1
 * bilingual MCP pre-warm intent detector for `@local/dsh-mcp-scope`.
 *
 * Zero external dependencies — shared between `index.js` (Cordis plugin) and tests.
 */

const VALID_MODES = new Set(['read-only', 'ask-writes', 'read-write'])

// Explicitly destructive / high-risk external-mutating tool patterns
const DESTRUCTIVE_TOOL_PATTERNS = [
  /^invest_(?:create|cancel|replace|deposit|transfer|delete|close)_/i,
  /^(?:delete|remove|drop|destroy|purge|wipe|ban|kick|block|uninstall|cleanup)(?:_|$)/i,
  /^kubectl_(?:delete|apply|create|patch|scale|rollout)$/i,
  /^(?:uninstall|install|upgrade)_helm_chart$/i,
  /^merge_pull_request$/i,
  /^push_files$/i,
  /^node_management$/i,
  /^exec_(?:in_pod|command)$/i,
  /^browser_run_code_unsafe$/i,
]

// Clearly mutating / side-effecting tool patterns
const WRITE_TOOL_PATTERNS = [
  /^invest_(?:edit|open|create|cancel|replace|deposit|transfer|delete|close)_/i,
  /^(?:send|reply|forward|create|update|edit|set|add|write|post|put|patch|save|pin|unpin|mute|unmute|unban|unblock|archive|unarchive|promote|demote|invite|join|leave|subscribe|vote|toggle|mark|clear|import|upgrade|enable|disable|reorder|assign|fork|start|stop|restart|manage|use|click|fill|type|press|drag|drop|upload|install|uninstall|port_forward|evaluate_script|browser_click|browser_type|browser_fill_form|browser_evaluate|browser_file_upload|browser_drag|browser_drop|browser_press_key|browser_select_option|video_mark_status|video_ingest|video_channel_add|video_cancel_job|weave_run_|weave_cancel_|weave_upload_|weave_build_|save_file_version)(?:_|$)/i,
  /(?:^|_)(?:write|create|update|delete|remove|send|merge|push|apply|patch|cancel|replace|deposit|transfer|ban|block|mute|pin|unpin|edit|set|save|clear|mark|toggle|enable|disable|install|uninstall|start|stop|restart|exec|upload|import|fork|assign|promote|demote|invite|leave|join|subscribe|vote|reorder|click|fill|type|drag|drop)(?:_|$)/i,
]

// Clearly read-only tool patterns
const READ_ONLY_TOOL_PATTERNS = [
  /^(?:get|list|search|find|read|fetch|describe|explain|inspect|check|probe|preview|view|export|show|resolve|whoami|ping|status|health|catalog|query|open_photo|transcribe_voice|take_screenshot|take_snapshot|container_logs|container_stats|template_info|ui_get|issue_read|pull_request_read)(?:_|$)/i,
  /^(?:invest|ktalk|video|kubectl|browser)_(?:get|list|search|find|describe|logs|context|snapshot|take_screenshot|console_messages|network_requests|network_request|probe|doctor|channel_list|channel_check|auth_status|preview_)(?:_|$)/i,
  /^browser_(?:snapshot|take_screenshot|console_messages|network_requests|network_request|tabs|pdf_save|wait_for)$/i,
  /^(?:list|get)_[a-z0-9_]+$/i,
]

// Polymorphic tools (e.g. SiYuan `block`, `document`, `database`, `file`) whose risk depends on `args.action` / `args.op`
const POLYMORPHIC_TOOLS = new Set(['block', 'document', 'database', 'file', 'notebook', 'bazaar', 'template', 'dailynote', 'sql'])
const READ_ACTIONS = new Set(['get', 'list', 'read', 'search', 'query', 'info', 'ls', 'tree', 'stat', 'inspect', 'export', 'select', 'exists'])
const WRITE_ACTIONS = new Set(['create', 'insert', 'append', 'prepend', 'update', 'edit', 'set', 'delete', 'remove', 'move', 'rename', 'write', 'put', 'patch', 'fold', 'unfold', 'transfer'])

/**
 * Compile a simple `*` / `?` glob pattern into a case-insensitive RegExp.
 */
export function matchGlob(pattern, value) {
  const pat = String(pattern ?? '').trim()
  if (!pat) return false
  const escaped = pat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i').test(String(value ?? ''))
}

/**
 * Deterministic risk classifier for an upstream MCP tool invocation.
 *
 * Fail-closed: tools that don't clearly match a known read-only pattern are
 * classified as mutating (`risk: 'write'`), preventing novel write tools from
 * bypassing `read-only` or `ask-writes` policies.
 *
 * @param {string} server
 * @param {string} tool
 * @param {Record<string, unknown>} [args]
 * @returns {{ risk: 'read' | 'write' | 'destructive', mutating: boolean, reason: string }}
 */
export function classifyToolRisk(server, tool, args = {}) {
  const srv = String(server ?? '').trim().toLowerCase()
  const name = String(tool ?? '').trim()
  const lower = name.toLowerCase()

  if (!name) {
    return { risk: 'write', mutating: true, reason: 'missing tool name (fail-closed)' }
  }

  // Handle polymorphic tools (e.g., SiYuan `block`, `document`, `database`, `sql`)
  if (POLYMORPHIC_TOOLS.has(lower)) {
    const action = String(args?.action ?? args?.op ?? args?.operation ?? args?.method ?? '').trim().toLowerCase()
    if (lower === 'sql') {
      const stmt = String(args?.stmt ?? args?.sql ?? args?.query ?? '').trim().toLowerCase()
      if (stmt && /^\s*select\b/.test(stmt) && !/\b(?:insert|update|delete|drop|alter|create|replace|attach|pragma)\b/.test(stmt)) {
        return { risk: 'read', mutating: false, reason: 'read-only SELECT SQL query' }
      }
      return { risk: 'write', mutating: true, reason: 'non-SELECT or unverified SQL statement' }
    }
    if (action && READ_ACTIONS.has(action)) {
      return { risk: 'read', mutating: false, reason: `polymorphic tool "${name}" with read action "${action}"` }
    }
    if (action && WRITE_ACTIONS.has(action)) {
      const isDestructive = action === 'delete' || action === 'remove'
      return {
        risk: isDestructive ? 'destructive' : 'write',
        mutating: true,
        reason: `polymorphic tool "${name}" with mutating action "${action}"`,
      }
    }
    return { risk: 'write', mutating: true, reason: `polymorphic tool "${name}" without explicit read action (fail-closed)` }
  }

  for (const re of DESTRUCTIVE_TOOL_PATTERNS) {
    if (re.test(lower)) {
      return { risk: 'destructive', mutating: true, reason: `destructive/external-mutating tool (${srv}:${name})` }
    }
  }

  // Check read-only before broad write regex so `get_edit_history` / `list_deleted` aren't misclassified,
  // EXCEPT when the tool itself starts with an explicit write verb.
  const startsWithWrite = /^(?:send|create|delete|remove|update|edit|set|add|write|post|put|patch|save|pin|unpin|ban|unban|block|unblock|mute|unmute|merge|push|fork|cancel|replace|deposit|transfer|install|uninstall|upgrade|start|stop|restart|exec|apply|scale|rollout|use)_/i.test(lower)
  if (!startsWithWrite) {
    for (const re of READ_ONLY_TOOL_PATTERNS) {
      if (re.test(lower)) {
        return { risk: 'read', mutating: false, reason: `read-only tool (${srv}:${name})` }
      }
    }
  }

  for (const re of WRITE_TOOL_PATTERNS) {
    if (re.test(lower)) {
      return { risk: 'write', mutating: true, reason: `mutating tool (${srv}:${name})` }
    }
  }

  // Fail-closed for unknown tools
  return { risk: 'write', mutating: true, reason: `unclassified tool "${srv}:${name}" treated as mutating (fail-closed)` }
}

/**
 * Normalize a raw agent/session MCP policy object.
 */
export function normalizePolicy(raw = {}) {
  if (!raw || typeof raw !== 'object') {
    return {
      allowServers: null,
      denyServers: [],
      mode: 'read-write',
      denyToolPatterns: [],
      allowToolPatterns: [],
    }
  }
  const mode = VALID_MODES.has(raw.mode) ? raw.mode : 'read-write'
  const allowServers = Array.isArray(raw.allowServers)
    ? [...new Set(raw.allowServers.map((s) => String(s ?? '').trim().toLowerCase()).filter(Boolean))]
    : null
  const denyServers = Array.isArray(raw.denyServers)
    ? [...new Set(raw.denyServers.map((s) => String(s ?? '').trim().toLowerCase()).filter(Boolean))]
    : []
  const denyToolPatterns = Array.isArray(raw.denyToolPatterns)
    ? raw.denyToolPatterns.map((p) => String(p ?? '').trim()).filter(Boolean)
    : []
  const allowToolPatterns = Array.isArray(raw.allowToolPatterns)
    ? raw.allowToolPatterns.map((p) => String(p ?? '').trim()).filter(Boolean)
    : []

  return { allowServers, denyServers, mode, denyToolPatterns, allowToolPatterns }
}

/**
 * Evaluate whether an MCP call `{ server, tool, args }` is allowed, denied, or
 * requires interactive approval under `policy`.
 *
 * @param {{ server?: string, tool?: string, args?: Record<string, unknown> }} call
 * @param {object} rawPolicy
 * @returns {{ decision: 'allow' | 'deny' | 'ask', code?: string, reason?: string, risk: ReturnType<typeof classifyToolRisk> }}
 */
export function evaluateCall(call = {}, rawPolicy = {}) {
  const policy = normalizePolicy(rawPolicy)
  const server = String(call?.server ?? '').trim().toLowerCase()
  const tool = String(call?.tool ?? '').trim()
  const args = call?.args && typeof call.args === 'object' ? call.args : {}
  const risk = classifyToolRisk(server, tool, args)

  if (!server || !tool) {
    return {
      decision: 'deny',
      code: 'MCP_SCOPE_INVALID_ARGS',
      reason: 'MCP call requires both non-empty "server" and "tool" fields.',
      risk,
    }
  }

  if (policy.denyServers.includes(server)) {
    return {
      decision: 'deny',
      code: 'MCP_SCOPE_SERVER_DENIED',
      reason: `MCP server "${server}" is denied by this agent's scope policy.`,
      risk,
    }
  }

  if (policy.allowServers !== null && !policy.allowServers.includes(server)) {
    const allowedText = policy.allowServers.length > 0 ? policy.allowServers.join(', ') : '(none)'
    return {
      decision: 'deny',
      code: 'MCP_SCOPE_SERVER_NOT_ALLOWED',
      reason: `MCP server "${server}" is outside this agent's allowed servers: ${allowedText}.`,
      risk,
    }
  }

  const qualified = `${server}:${tool}`
  for (const pat of policy.denyToolPatterns) {
    if (matchGlob(pat, tool) || matchGlob(pat, qualified)) {
      return {
        decision: 'deny',
        code: 'MCP_SCOPE_TOOL_DENIED',
        reason: `MCP tool "${qualified}" is blocked by deny pattern "${pat}".`,
        risk,
      }
    }
  }

  // Explicit allowToolPatterns may override read-only/ask-writes mode restrictions (never denyServers/denyToolPatterns)
  const explicitlyAllowed = policy.allowToolPatterns.some(
    (pat) => matchGlob(pat, tool) || matchGlob(pat, qualified),
  )
  if (explicitlyAllowed) {
    return { decision: 'allow', risk }
  }

  if (policy.mode === 'read-only' && risk.mutating) {
    return {
      decision: 'deny',
      code: 'MCP_SCOPE_READ_ONLY',
      reason: `MCP tool "${qualified}" is blocked because this agent is in read-only mode (${risk.reason}).`,
      risk,
    }
  }

  if (policy.mode === 'ask-writes' && risk.mutating) {
    return {
      decision: 'ask',
      code: 'MCP_SCOPE_APPROVAL_REQUIRED',
      reason: `Allow mutating MCP call ${qualified}? (${risk.reason})`,
      risk,
    }
  }

  return { decision: 'allow', risk }
}

/**
 * Evaluate whether a server may be inspected via `catalog` or `search_tools`.
 */
export function isServerAllowedByPolicy(server, rawPolicy = {}) {
  const policy = normalizePolicy(rawPolicy)
  const srv = String(server ?? '').trim().toLowerCase()
  if (!srv) return false
  if (policy.denyServers.includes(srv)) return false
  if (policy.allowServers !== null && !policy.allowServers.includes(srv)) return false
  return true
}

/**
 * Deterministic <1ms bilingual RU/EN intent matcher for Turn-1 background pre-warming.
 * NEVER mutates tools or prompts — used purely to trigger async `POST /prewarm`.
 */
const PREWARM_INTENT_RULES = Object.freeze([
  [/https?:\/\/(?:www\.)?figma\.com\/|\b(?:figma|figjam)\b|фигм[ауеы]/i, ['figma']],
  [/https?:\/\/(?:[\w-]+\.)?unidraw\.io\/|\b(?:unidraw|bpmn|whiteboard)\b|юнидро|унидро|блок-схем|диаграмм[ауые]|вайтборд/i, ['unidraw']],
  [/https?:\/\/t\.me\/|\b(?:telegram|telethon|tg)\b|телеграм|телеге|телегу|\bтг\b/i, ['telegram']],
  [/\b(?:tinvest|t-invest|tinkoff|broker\s+account|portfolio)\b|тинькофф|тинвест|портфел[ьяюе]|облигац|дивиденд/i, ['tinvest-prod']],
  [/\b(?:siyuan|notebook)\b|сиюан[ьяюе]|баз[ауеы]\s+знаний|заметк[иау]/i, ['siyuan']],
  [/https?:\/\/github\.com\/|\b(?:github|pull\s+request|gh\s+pr)\b|гитхаб|пулреквест/i, ['github']],
  [/\b(?:chrome|devtools|cdp|playwright|browser)\b|браузер|хром|вкладк[ауие]|скриншот/i, ['chrome-devtools', 'playwright']],
  [/https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\/|\b(?:youtube|video[\s_-]*evidence)\b|ютуб|видео[\s-]*доказ|транскрипт\s+видео/i, ['video-evidence']],
  [/\b(?:ktalk|kontur\s*talk)\b|контур[\s-]*толк|толк[еа]?\b|созвон|запис[ьи]\s+встреч/i, ['ktalk']],
  [/\b(?:kubernetes|kubectl|k8s|helm)\b|кубер|кластер|поды\b/i, ['kubernetes']],
  [/\b(?:docker|container)\b|докер|контейнер/i, ['docker']],
  [/\b(?:context7|library\s+docs|sdk\s+docs)\b|документац[ию]\s+библиотек/i, ['context7']],
])

/**
 * Detect relevant MCP servers from a user message in <1ms (pure regex, zero I/O).
 *
 * @param {string} text
 * @param {object} [policy]
 * @returns {string[]}
 */
export function detectPrewarmServers(text, policy = null) {
  const raw = String(text ?? '')
  if (!raw.trim()) return []
  const matched = new Set()
  for (const [re, servers] of PREWARM_INTENT_RULES) {
    if (re.test(raw)) {
      for (const srv of servers) {
        if (!policy || isServerAllowedByPolicy(srv, policy)) {
          matched.add(srv)
        }
      }
    }
  }
  return [...matched]
}

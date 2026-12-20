/**
 * Hybrid BM25 + bilingual RU/EN synonym + fuzzy/prefix search engine and
 * grouped catalog builder for `@local/dsh-mcp-router`.
 *
 * Zero external dependencies. Rebuilds in <5ms for 600+ tools.
 */

import { compactTool } from './schema-compactor.js'

const BM25_K1 = 1.5
const BM25_B = 0.75

/**
 * Bilingual RU/EN domain & verb synonym rules.
 * Each rule maps stem/exact prefixes -> target expansion terms (server names,
 * canonical EN tool terms, and domain vocabulary).
 */
export const BILINGUAL_SYNONYMS = Object.freeze([
  // Telegram
  { prefixes: ['телеграм', 'телега', 'телеге', 'телегу', 'тг', 'tg', 'telethon'], expand: ['telegram', 'chat', 'message', 'channel'] },
  { prefixes: ['сообщен', 'переписк', 'чаты', 'чат', 'каналы', 'канал', 'папк'], expand: ['telegram', 'message', 'messages', 'chat', 'channel', 'history', 'folder'] },
  // T-Invest / Tinkoff
  { prefixes: ['тинькофф', 'тиньк', 'тинвест', 'tinkoff', 't-invest', 'tinvest'], expand: ['tinvest', 'tinvest-prod', 'tinvest-sandbox', 'invest', 'portfolio', 'broker'] },
  { prefixes: ['портфел', 'портфол', 'брокер', 'счет', 'счёт', 'позиц'], expand: ['tinvest', 'portfolio', 'positions', 'account', 'broker', 'invest'] },
  { prefixes: ['акци', 'бумаг', 'тикер', 'котировк', 'бирж'], expand: ['tinvest', 'share', 'shares', 'stock', 'instrument', 'invest', 'orderbook'] },
  { prefixes: ['облигац', 'купон', 'бонд'], expand: ['tinvest', 'bond', 'bonds', 'accrued', 'invest'] },
  { prefixes: ['дивиденд', 'свеч', 'ордер', 'заявк', 'стоплосс', 'фьючерс', 'опцион', 'etf'], expand: ['tinvest', 'dividend', 'candles', 'order', 'stoporder', 'future', 'option', 'etf', 'invest'] },
  // Figma
  { prefixes: ['фигм', 'макет', 'дизайн', 'фрейм', 'компонент', 'шейдер', 'figjam', 'figma'], expand: ['figma', 'design', 'context', 'screenshot', 'component', 'variable', 'shader'] },
  // Unidraw
  { prefixes: ['юнидро', 'унидро', 'unidraw', 'вайтборд', 'whiteboard'], expand: ['unidraw', 'board', 'diagram', 'bpmn', 'elements'] },
  { prefixes: ['диаграмм', 'блок-схем', 'блокcхем', 'схем', 'доск', 'bpmn', 'flowchart'], expand: ['unidraw', 'diagram', 'board', 'bpmn', 'elements', 'flowchart'] },
  // KTalk
  { prefixes: ['толк', 'контур', 'ktalk'], expand: ['ktalk', 'meeting', 'recording', 'transcript', 'room', 'calendar'] },
  { prefixes: ['созвон', 'встреч', 'запис', 'митинг', 'звонк', 'звонок', 'переговор'], expand: ['ktalk', 'meeting', 'recording', 'transcript', 'calendar', 'participants'] },
  // SiYuan
  { prefixes: ['сиюан', 'siyuan', 'заметк', 'блокнот', 'знаний', 'база', 'базе', 'базу', 'документ'], expand: ['siyuan', 'note', 'notebook', 'document', 'block', 'sql', 'search', 'database'] },
  // GitHub
  { prefixes: ['гитхаб', 'гит', 'github'], expand: ['github', 'repository', 'pull', 'request', 'issue', 'commit', 'branch'] },
  { prefixes: ['репо', 'репозитор', 'пулреквест', 'пулл', 'коммит', 'ветк', 'релиз', 'ишью', 'пр', 'pr'], expand: ['github', 'repository', 'pull', 'request', 'issue', 'commit', 'branch', 'release'] },
  // Browser (Chrome DevTools & Playwright)
  { prefixes: ['браузер', 'хром', 'хромиум', 'browser', 'chrome', 'cdp', 'devtools', 'playwright'], expand: ['chrome-devtools', 'playwright', 'browser', 'page', 'tab', 'navigate', 'screenshot', 'snapshot'] },
  { prefixes: ['страниц', 'вкладк', 'скрин', 'скриншот', 'клик', 'навигац', 'консол', 'сеть', 'сайт'], expand: ['chrome-devtools', 'playwright', 'page', 'tab', 'screenshot', 'snapshot', 'click', 'navigate', 'console', 'network'] },
  // Video Evidence / YouTube
  { prefixes: ['ютуб', 'youtube', 'видео', 'ролик', 'кадр', 'субтитр', 'таймлайн'], expand: ['video-evidence', 'video', 'youtube', 'transcript', 'frame', 'timeline', 'overview'] },
  { prefixes: ['транскрип', 'расшифровк', 'стенограмм'], expand: ['video-evidence', 'ktalk', 'transcript', 'summary'] },
  // Kubernetes
  { prefixes: ['кубер', 'k8s', 'kubectl', 'kubernetes', 'хелм', 'helm'], expand: ['kubernetes', 'kubectl', 'pod', 'cluster', 'helm', 'rollout', 'logs'] },
  { prefixes: ['под', 'поды', 'подов', 'кластер', 'деплой', 'нод'], expand: ['kubernetes', 'kubectl', 'pod', 'cluster', 'rollout', 'node', 'logs'] },
  // Docker
  { prefixes: ['докер', 'docker', 'контейнер', 'образ', 'имидж'], expand: ['docker', 'container', 'image', 'logs', 'stats'] },
  // Context7 / Docs
  { prefixes: ['доки', 'документац', 'библиотек', 'сдк', 'context7', 'docs', 'sdk', 'library'], expand: ['context7', 'library', 'docs', 'resolve', 'query'] },
  // Common RU action verbs -> EN MCP verbs
  { prefixes: ['отправ', 'напис', 'послат', 'отослат'], expand: ['send', 'post', 'reply', 'create', 'write'] },
  { prefixes: ['найт', 'поиск', 'искат', 'найд'], expand: ['search', 'find', 'query', 'list', 'resolve'] },
  { prefixes: ['получ', 'показ', 'прочит', 'посмотр', 'список', 'вывест'], expand: ['get', 'list', 'read', 'view', 'inspect', 'export'] },
  { prefixes: ['создат', 'добав', 'сделат', 'сгенер'], expand: ['create', 'add', 'generate', 'new', 'open'] },
  { prefixes: ['обнов', 'измен', 'редакт', 'помен'], expand: ['update', 'edit', 'patch', 'replace', 'set'] },
  { prefixes: ['удал', 'убрат', 'очист', 'отмен'], expand: ['delete', 'remove', 'cancel', 'clear', 'stop'] },
  { prefixes: ['лог', 'логи', 'журнал'], expand: ['logs', 'console', 'history', 'events'] },
])

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your', 'tool', 'mcp',
  'для', 'или', 'как', 'что', 'это', 'про', 'через', 'мне', 'нужно', 'надо', 'сделай', 'покажи',
])

/**
 * Tokenize Latin + Cyrillic identifiers, splitting `camelCase`, `snake_case`, and `kebab-case`.
 */
export function tokenize(text) {
  const raw = String(text ?? '')
  if (!raw) return []
  // Split camelCase boundaries before lowercasing
  const separated = raw
    .replace(/([a-z\p{Ll}])([A-Z\p{Lu}])/gu, '$1 $2')
    .replace(/([A-Z\p{Lu}]+)([A-Z\p{Lu}][a-z\p{Ll}])/gu, '$1 $2')
    .toLowerCase()

  const matches = separated.match(/[\p{L}\p{N}]+/gu)
  if (!matches) return []
  return matches.filter((t) => t.length > 0)
}

/**
 * Expand query tokens with bilingual RU/EN domain synonyms.
 * Returns `{ literal: string[], expanded: string[] }`.
 */
export function expandQueryTokens(query) {
  const rawTokens = tokenize(query)
  const literal = rawTokens.filter((t) => !STOP_WORDS.has(t))
  const effectiveLiteral = literal.length > 0 ? literal : rawTokens
  const expandedSet = new Set()

  for (const token of effectiveLiteral) {
    for (const rule of BILINGUAL_SYNONYMS) {
      const matched = rule.prefixes.some((prefix) => {
        if (prefix.length <= 2) return token === prefix
        return token === prefix || token.startsWith(prefix) || (token.length >= 4 && prefix.startsWith(token))
      })
      if (matched) {
        for (const target of rule.expand) {
          for (const sub of tokenize(target)) {
            if (!effectiveLiteral.includes(sub)) {
              expandedSet.add(sub)
            }
          }
        }
      }
    }
  }

  return {
    literal: [...new Set(effectiveLiteral)],
    expanded: [...expandedSet],
  }
}

/**
 * Bounded Levenshtein edit distance with early exit once distance exceeds `maxDist`.
 */
function boundedLevenshtein(a, b, maxDist) {
  if (a === b) return 0
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > maxDist) return maxDist + 1
  if (la === 0) return lb
  if (lb === 0) return la

  let prev = new Array(lb + 1)
  let curr = new Array(lb + 1)
  for (let j = 0; j <= lb; j++) prev[j] = j

  for (let i = 1; i <= la; i++) {
    curr[0] = i
    let rowMin = i
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      curr[j] = v
      if (v < rowMin) rowMin = v
    }
    if (rowMin > maxDist) return maxDist + 1
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[lb]
}

function classifyCatalogVerb(toolName) {
  const lower = String(toolName ?? '').toLowerCase()
  if (/(?:^|_)(?:delete|remove|drop|ban|unban|block|kill|uninstall|cancel|clear|unpin)(?:_|$)/.test(lower)) {
    return 'delete'
  }
  if (/(?:^|_)(?:screenshot|photo|video|frame|voice|audio|sticker|gif|image|media|contact_sheet|shader|export_video)(?:_|$)/.test(lower)) {
    return 'media'
  }
  if (/(?:^|_)(?:admin|promote|demote|permission|access|privacy|auth|login|policy|slow_mode|config|node_management|install|upgrade|rollout|scale|cleanup)(?:_|$)/.test(lower)) {
    return 'admin'
  }
  if (/(?:^|_)(?:send|create|write|update|edit|set|add|post|reply|forward|merge|push|fork|click|fill|type|press|drag|drop|upload|pin|vote|mute|unmute|archive|join|leave|invite|subscribe|start|stop|restart|apply|patch|exec|run|use|save|import|mark|toggle|enable|disable|reorder|open|close|deposit|transfer|replace)(?:_|$)/.test(lower)) {
    return 'write'
  }
  if (/(?:^|_)(?:get|list|search|find|read|fetch|describe|explain|inspect|check|probe|preview|view|export|show|status|health|whoami|ping|catalog|resolve|snapshot|logs|stats|timeline|overview|transcript|history|info)(?:_|$)/.test(lower)) {
    return 'read'
  }
  return 'other'
}

function summarizeShort(text, maxChars = 56) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  // Take first sentence if short enough
  const firstSentence = clean.split(/(?<=[.!?])\s+/)[0] || clean
  const chosen = firstSentence.length <= maxChars ? firstSentence : clean
  if (chosen.length <= maxChars) return chosen
  return `${chosen.slice(0, maxChars - 1).trimEnd()}…`
}

export class ToolSearchIndex {
  constructor() {
    /** @type {Array<object>} */
    this.docs = []
    /** @type {Map<string, number>} */
    this.df = new Map()
    /** @type {Map<string, object>} */
    this.serverMeta = new Map()
    this.avgDocLen = 1
  }

  /**
   * Rebuild the in-memory BM25 index from configured server metadata + cached snapshots.
   *
   * @param {Record<string, object>} serverConfigs
   * @param {Map<string, object> | Record<string, object>} cachedServers
   */
  rebuild(serverConfigs = {}, cachedServers = {}) {
    this.docs = []
    this.df = new Map()
    this.serverMeta = new Map()

    const cacheMap =
      cachedServers instanceof Map
        ? cachedServers
        : new Map(Object.entries(cachedServers ?? {}))

    const allServerNames = new Set([
      ...Object.keys(serverConfigs ?? {}),
      ...cacheMap.keys(),
    ])

    let totalWeightedLen = 0

    for (const serverName of [...allServerNames].sort()) {
      const cfg = serverConfigs?.[serverName] ?? { name: serverName, description: '', tags: [], category: 'general', disabled: false }
      const snap = cacheMap.get(serverName) ?? null
      this.serverMeta.set(serverName, {
        name: serverName,
        description: cfg.description || '',
        tags: Array.isArray(cfg.tags) ? cfg.tags : [],
        category: cfg.category || 'general',
        disabled: Boolean(cfg.disabled),
        transport: cfg.transport || 'stdio',
        instructions: snap?.instructions || '',
        toolCount: snap?.tools?.length ?? 0,
        fetchedAt: snap?.fetchedAt ?? null,
      })

      if (cfg.disabled || !snap || !Array.isArray(snap.tools)) continue

      const serverTokens = [
        ...tokenize(serverName),
        ...tokenize(cfg.category || ''),
        ...(Array.isArray(cfg.tags) ? cfg.tags.flatMap((t) => tokenize(t)) : []),
        ...tokenize(cfg.description || ''),
      ]

      for (const tool of snap.tools) {
        if (!tool || typeof tool.name !== 'string') continue
        const toolNameLower = tool.name.toLowerCase()
        const nameTokens = tokenize(tool.name)
        const descTokens = tokenize(tool.description || '')
        const propNames = Object.keys(tool.inputSchema?.properties ?? {})
        const paramTokens = propNames.flatMap((p) => tokenize(p))

        /** @type {Map<string, number>} */
        const tf = new Map()
        const addTokens = (tokens, weight) => {
          for (const tok of tokens) {
            if (!tok || STOP_WORDS.has(tok)) continue
            tf.set(tok, (tf.get(tok) ?? 0) + weight)
          }
        }

        addTokens(nameTokens, 3.5)
        addTokens(serverTokens, 2.5)
        addTokens(paramTokens, 1.2)
        addTokens(descTokens, 1.0)

        let docLen = 0
        for (const [term, w] of tf.entries()) {
          docLen += w
          this.df.set(term, (this.df.get(term) ?? 0) + 1)
        }
        totalWeightedLen += docLen

        this.docs.push({
          id: `${serverName}:${tool.name}`,
          server: serverName,
          serverLower: serverName.toLowerCase(),
          toolName: tool.name,
          toolNameLower,
          category: cfg.category || 'general',
          tags: Array.isArray(cfg.tags) ? cfg.tags : [],
          tool,
          tf,
          terms: [...tf.keys()],
          keyTerms: [...new Set([...nameTokens, ...tokenize(serverName)])],
          docLen: Math.max(1, docLen),
        })
      }
    }

    this.avgDocLen = this.docs.length > 0 ? totalWeightedLen / this.docs.length : 1
    return {
      docCount: this.docs.length,
      serverCount: this.serverMeta.size,
      termCount: this.df.size,
    }
  }

  _idf(term) {
    const N = this.docs.length || 1
    const df = this.df.get(term) ?? 0
    return Math.log(1 + (N - df + 0.5) / (df + 0.5))
  }

  /**
   * Search indexed tools using hybrid BM25 + RU/EN synonyms + prefix/fuzzy boost.
   *
   * @param {{
   *   query: string,
   *   server?: string,
   *   limit?: number,
   *   schema_detail?: 'compact' | 'full',
   *   allowServers?: string[] | null,
   *   denyServers?: string[] | null,
   * }} options
   */
  search(options = {}) {
    const query = String(options.query ?? '').trim()
    const serverFilter = typeof options.server === 'string' && options.server.trim()
      ? options.server.trim().toLowerCase()
      : null
    const limit = Math.max(1, Math.min(15, Number.isFinite(Number(options.limit)) ? Math.trunc(Number(options.limit)) : 6))
    const detail = options.schema_detail === 'full' ? 'full' : 'compact'

    const allowSet = Array.isArray(options.allowServers) ? new Set(options.allowServers.map((s) => s.toLowerCase())) : null
    const denySet = Array.isArray(options.denyServers) ? new Set(options.denyServers.map((s) => s.toLowerCase())) : null

    const queryLower = query.toLowerCase()
    const { literal, expanded } = expandQueryTokens(query)

    const scored = []
    for (const doc of this.docs) {
      if (serverFilter && doc.serverLower !== serverFilter && !doc.serverLower.startsWith(serverFilter)) {
        continue
      }
      if (allowSet && !allowSet.has(doc.serverLower)) continue
      if (denySet && denySet.has(doc.serverLower)) continue

      let score = 0

      // Direct exact matches get a massive boost
      if (queryLower) {
        if (doc.id.toLowerCase() === queryLower || doc.toolNameLower === queryLower) {
          score += 50
        } else if (doc.toolNameLower.includes(queryLower)) {
          score += 18
        } else if (doc.serverLower === queryLower) {
          score += 14
        }
      }

      // Score literal query tokens (weight 1.0) + expanded synonym tokens (weight 0.72)
      const scoreTokenSet = (tokens, queryWeight) => {
        for (const qt of tokens) {
          const exactTf = doc.tf.get(qt)
          if (exactTf !== undefined) {
            const idf = this._idf(qt)
            const tfNorm =
              (exactTf * (BM25_K1 + 1)) /
              (exactTf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLen / this.avgDocLen)))
            score += idf * tfNorm * queryWeight
            continue
          }

          // Prefix match (crucial for RU inflections and partial tool names)
          if (qt.length >= 3) {
            let bestPrefixScore = 0
            for (const term of doc.terms) {
              if (term.startsWith(qt) || (term.length >= 4 && qt.startsWith(term))) {
                const tfVal = doc.tf.get(term) ?? 1
                const idf = this._idf(term)
                const cand = idf * Math.min(2.0, tfVal) * 0.65 * queryWeight
                if (cand > bestPrefixScore) bestPrefixScore = cand
              }
            }
            if (bestPrefixScore > 0) {
              score += bestPrefixScore
              continue
            }
          }

          // Bounded fuzzy match on key identifiers (tool name & server name) for typos
          if (queryWeight >= 0.9 && qt.length >= 4) {
            const maxDist = qt.length >= 7 ? 2 : 1
            let bestFuzzy = 0
            for (const kt of doc.keyTerms) {
              const dist = boundedLevenshtein(qt, kt, maxDist)
              if (dist <= maxDist) {
                const factor = dist === 1 ? 0.55 : 0.35
                const cand = this._idf(kt) * 2.0 * factor
                if (cand > bestFuzzy) bestFuzzy = cand
              }
            }
            score += bestFuzzy
          }
        }
      }

      scoreTokenSet(literal, 1.0)
      scoreTokenSet(expanded, 0.72)

      // Bonus if server matches an explicit server filter and query is empty (browse top tools)
      if (!queryLower && serverFilter) {
        score = 1
      }

      if (score > 0) {
        scored.push({ doc, score })
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (a.doc.server !== b.doc.server) return a.doc.server < b.doc.server ? -1 : 1
      return a.doc.toolName < b.doc.toolName ? -1 : 1
    })

    const top = scored.slice(0, limit)
    const matchedServerInstructions = {}
    const results = top.map(({ doc, score }) => {
      const meta = this.serverMeta.get(doc.server)
      if (meta?.instructions && !Object.hasOwn(matchedServerInstructions, doc.server)) {
        matchedServerInstructions[doc.server] = meta.instructions
      }
      const formatted = compactTool(doc.tool, { detail })
      return {
        server: doc.server,
        tool: formatted.name,
        score: Number(score.toFixed(3)),
        description: formatted.description,
        inputSchema: formatted.inputSchema,
      }
    })

    // Also include instructions for explicit `server` filter even if 0 matches or cached
    if (serverFilter) {
      for (const [srvName, meta] of this.serverMeta.entries()) {
        if (srvName.toLowerCase() === serverFilter && meta.instructions && !Object.hasOwn(matchedServerInstructions, srvName)) {
          matchedServerInstructions[srvName] = meta.instructions
        }
      }
    }

    return {
      query,
      totalMatches: scored.length,
      returned: results.length,
      detail,
      results,
      ...(Object.keys(matchedServerInstructions).length > 0
        ? { serverInstructions: matchedServerInstructions }
        : {}),
    }
  }

  /**
   * Build the compact catalog view (either overview of all servers or grouped
   * tool list for a specific server).
   */
  buildCatalog(options = {}, liveStates = {}) {
    const serverFilter = typeof options.server === 'string' && options.server.trim()
      ? options.server.trim()
      : null
    const categoryFilter = typeof options.category === 'string' && options.category.trim()
      ? options.category.trim().toLowerCase()
      : null

    if (serverFilter) {
      const exactKey = [...this.serverMeta.keys()].find(
        (k) => k.toLowerCase() === serverFilter.toLowerCase(),
      )
      if (!exactKey) {
        return {
          found: false,
          server: serverFilter,
          availableServers: [...this.serverMeta.keys()].sort(),
        }
      }
      const meta = this.serverMeta.get(exactKey)
      const groups = {}
      const serverDocs = this.docs.filter((d) => d.server === exactKey)
      for (const doc of serverDocs) {
        const verb = classifyCatalogVerb(doc.toolName)
        if (!groups[verb]) groups[verb] = []
        groups[verb].push({
          tool: doc.toolName,
          summary: summarizeShort(doc.tool.description, 56),
        })
      }
      for (const g of Object.values(groups)) {
        g.sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0))
      }
      return {
        found: true,
        server: exactKey,
        state: liveStates[exactKey] ?? (meta.disabled ? 'disabled' : meta.toolCount > 0 ? 'cached' : 'cold'),
        transport: meta.transport,
        category: meta.category,
        description: meta.description,
        tags: meta.tags,
        toolCount: serverDocs.length,
        groups,
        ...(meta.instructions ? { instructions: meta.instructions } : {}),
      }
    }

    const servers = []
    for (const name of [...this.serverMeta.keys()].sort()) {
      const meta = this.serverMeta.get(name)
      if (categoryFilter && meta.category !== categoryFilter && !meta.tags.includes(categoryFilter)) {
        continue
      }
      servers.push({
        server: name,
        state: liveStates[name] ?? (meta.disabled ? 'disabled' : meta.toolCount > 0 ? 'cached' : 'cold'),
        transport: meta.transport,
        category: meta.category,
        toolCount: meta.toolCount,
        description: meta.description,
        ...(meta.tags.length > 0 ? { tags: meta.tags } : {}),
      })
    }

    return {
      serverCount: servers.length,
      totalCachedTools: servers.reduce((acc, s) => acc + s.toolCount, 0),
      ...(categoryFilter ? { category: categoryFilter } : {}),
      servers,
    }
  }
}

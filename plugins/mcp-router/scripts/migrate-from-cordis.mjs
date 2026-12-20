#!/usr/bin/env node
/**
 * Safe migration generator from DSH `cordis.patch.yml` -> `~/.dsh/mcp-router.json`
 * plus a clean preview patch replacing N `dsh-mcp-client` entries with 1
 * `mcp-router` client (`serverName: mcp`, `toolLoading: eager`), mounting
 * `@local/dsh-mcp-router` scope guard, and adding `openai/gpt-6.3-astra` `compat` flags.
 *
 * SAFETY: NEVER mutates `cordis.patch.yml` unless `--write-cordis` is explicitly passed!
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CACHE_PATH, DEFAULT_CONFIG_JSON_PATH, DEFAULT_CONTROL_PATH, DEFAULT_IDLE_TTL_MS, expandHome, parseSimpleYaml } from '../core/config.js'

const DEFAULT_CORDIS_PATH = path.join(homedir(), '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')
const ROUTER_BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'mcp-router.js')

const SERVER_METADATA = Object.freeze({
  telegram: {
    category: 'messaging',
    description: 'Telegram chats, messages, folders, search, media, drafts, and polls.',
    tags: ['telegram', 'tg', 'messaging', 'chat', 'телеграм', 'тг'],
  },
  unidraw: {
    category: 'design',
    description: 'UniDraw whiteboards, BPMN diagrams, elements, templates, and access.',
    tags: ['unidraw', 'diagram', 'bpmn', 'whiteboard', 'юнидро', 'диаграмма', 'доска'],
  },
  figma: {
    category: 'design',
    description: 'Figma design context, screenshots, variables, Code Connect, shaders, and Weave.',
    tags: ['figma', 'design', 'ui', 'figjam', 'фигма', 'макет', 'дизайн'],
  },
  'tinvest-prod': {
    category: 'finance',
    description: 'T-Invest production brokerage accounts, portfolio, candles, dividends, and orders.',
    tags: ['tinvest', 'broker', 'portfolio', 'stocks', 'bonds', 'тинькофф', 'портфель', 'акции', 'облигации'],
  },
  'tinvest-sandbox': {
    category: 'finance',
    description: 'T-Invest sandbox brokerage accounts, test orders, and market data.',
    tags: ['tinvest', 'sandbox', 'broker', 'portfolio', 'тинькофф'],
  },
  siyuan: {
    category: 'knowledge',
    description: 'SiYuan local knowledge base: notebooks, blocks, documents, databases, and SQL.',
    tags: ['siyuan', 'notes', 'knowledge', 'sql', 'заметки', 'база', 'сиюань'],
  },
  github: {
    category: 'dev',
    description: 'GitHub repositories, issues, pull requests, commits, branches, and releases.',
    tags: ['github', 'git', 'repo', 'pr', 'issue', 'гитхаб', 'репо'],
  },
  'chrome-devtools': {
    category: 'browser',
    description: 'Agent Chrome DevTools: pages, DOM snapshots, screenshots, network, console, perf.',
    tags: ['chrome', 'devtools', 'browser', 'screenshot', 'браузер', 'страница', 'скрин', 'вкладка'],
  },
  playwright: {
    category: 'browser',
    description: 'Playwright browser automation with vision/PDF export and coordinate input.',
    tags: ['playwright', 'browser', 'automation', 'pdf', 'браузер', 'страница', 'скрин'],
  },
  kubernetes: {
    category: 'infra',
    description: 'Kubernetes cluster management: kubectl, pods, logs, rollout, scale, and Helm.',
    tags: ['kubernetes', 'k8s', 'kubectl', 'helm', 'кубер', 'под', 'кластер'],
  },
  docker: {
    category: 'infra',
    description: 'Docker containers, images, logs, stats, and lifecycle management.',
    tags: ['docker', 'container', 'image', 'докер', 'контейнер'],
  },
  ktalk: {
    category: 'meetings',
    description: 'Kontur Talk meetings, recordings, transcripts, summaries, and calendar.',
    tags: ['ktalk', 'meeting', 'recording', 'transcript', 'толк', 'созвон', 'встреча', 'запись'],
  },
  'video-evidence': {
    category: 'media',
    description: 'YouTube & local video ingestion, transcripts, timelines, frames, and links.',
    tags: ['youtube', 'video', 'transcript', 'frames', 'ютуб', 'видео', 'транскрипт'],
  },
  context7: {
    category: 'dev',
    description: 'Up-to-date library and SDK documentation lookup via Context7.',
    tags: ['context7', 'docs', 'library', 'sdk', 'доки', 'библиотека'],
  },
  agenttransfer: {
    category: 'dev',
    description: 'AgentTransfer cross-agent transfer bridge.',
    tags: ['agenttransfer'],
  },
})

/**
 * Extract safe declarative `headersCommand` from a `!!js` execFileSync scalar
 * (such as SiYuan's `~/.local/bin/siyuan-mcp-headers`) without eval!
 */
export function extractHeadersCommandFromJsTag(headersValue) {
  if (!headersValue || typeof headersValue !== 'object') return null
  if (headersValue.__yamlTag !== '!!js' || typeof headersValue.source !== 'string') return null
  const src = headersValue.source

  // Match execFileSync('<path>', ...) or execFileSync("<path>", [...], ...)
  const execMatch = /execFileSync\s*\(\s*['"]([^'"]+)['"](?:\s*,\s*(\[[^\]]*\]))?(?:\s*,\s*\{([^}]*)\})?/.exec(src)
  if (!execMatch) return null
  const cmd = execMatch[1].trim()
  if (!cmd || cmd.includes('\0')) return null

  const argv = [cmd]
  if (execMatch[2]) {
    const argMatches = [...execMatch[2].matchAll(/['"]([^'"]*)['"]/g)]
    for (const m of argMatches) argv.push(m[1])
  }
  let timeoutMs = 5000
  if (execMatch[3]) {
    const tMatch = /timeout\s*:\s*(\d+)/.exec(execMatch[3])
    if (tMatch) timeoutMs = Number(tMatch[1])
  }
  return { headersCommand: argv, headersCommandTimeoutMs: timeoutMs }
}

/**
 * Parse all `@deepseek-ai/dsh-mcp-client` entries from a `cordis.patch.yml` text.
 */
export function parseCordisMcpEntries(yamlText) {
  const parsed = parseSimpleYaml(yamlText)
  if (!Array.isArray(parsed)) return []

  const entries = []
  const visitEntry = (item) => {
    if (!item || typeof item !== 'object') return
    if (Array.isArray(item.insert)) {
      for (const child of item.insert) visitEntry(child)
      return
    }
    if (item.name === '@deepseek-ai/dsh-mcp-client') {
      entries.push(item)
    }
  }

  for (const top of parsed) visitEntry(top)
  return entries
}

/**
 * Convert parsed `cordis.patch.yml` MCP client entries into a canonical
 * `~/.dsh/mcp-router.json` configuration object.
 */
export function buildRouterConfigFromCordis(yamlText, options = {}) {
  const includeDisabled = options.includeDisabled !== false
  const entries = parseCordisMcpEntries(yamlText)
  const servers = {}
  const skipped = []

  for (const entry of entries) {
    const cfg = entry.config && typeof entry.config === 'object' ? entry.config : {}
    const serverName = String(cfg.serverName ?? '').trim()
    if (!serverName) continue
    // Skip if already pointing to the router itself
    if (serverName === 'mcp' || entry.id === 'mcp-router') {
      skipped.push(serverName)
      continue
    }

    const disabled = Boolean(entry.disabled)
    if (disabled && !includeDisabled) {
      skipped.push(serverName)
      continue
    }

    const meta = SERVER_METADATA[serverName] ?? {
      category: 'general',
      description: `Upstream MCP server "${serverName}".`,
      tags: [serverName],
    }

    const transport = cfg.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
    const serverDef = {
      transport,
      description: meta.description,
      category: meta.category,
      tags: meta.tags,
      idleTtlMs: DEFAULT_IDLE_TTL_MS,
      ...(disabled ? { disabled: true } : {}),
    }

    if (transport === 'stdio') {
      serverDef.command = String(cfg.command ?? '')
      serverDef.args = Array.isArray(cfg.args) ? cfg.args.map((a) => String(a)) : []
      if (typeof cfg.cwd === 'string' && cfg.cwd.trim()) serverDef.cwd = cfg.cwd.trim()
      if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env) && Object.keys(cfg.env).length > 0) {
        serverDef.env = Object.fromEntries(
          Object.entries(cfg.env).map(([k, v]) => [k, String(v)]),
        )
      }
    } else {
      serverDef.url = String(cfg.url ?? '')
      const extracted = extractHeadersCommandFromJsTag(cfg.headers)
      if (extracted) {
        serverDef.headersCommand = extracted.headersCommand
        serverDef.headersCommandTimeoutMs = extracted.headersCommandTimeoutMs
      } else if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) && !cfg.headers.__yamlTag) {
        serverDef.headers = Object.fromEntries(
          Object.entries(cfg.headers).map(([k, v]) => [k, String(v)]),
        )
      }
    }

    servers[serverName] = serverDef
  }

  return {
    routerConfig: {
      version: 1,
      cachePath: options.cachePath ?? DEFAULT_CACHE_PATH,
      controlPath: options.controlPath ?? DEFAULT_CONTROL_PATH,
      idleTtlMs: DEFAULT_IDLE_TTL_MS,
      controlServer: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
      },
      servers,
    },
    migratedCount: Object.keys(servers).length,
    enabledCount: Object.values(servers).filter((s) => !s.disabled).length,
    skipped,
  }
}

/**
 * Build a clean preview patch for `cordis.patch.yml`:
 *  1. Replaces individual `dsh-mcp-client` insert blocks with ONE `mcp-router`
 *     entry (`serverName: mcp`, `toolLoading: eager`).
 *  2. Adds `compat` flags to `openai` -> `gpt-6.3-astra` if absent.
 */
export function buildMigratedCordisPatch(yamlText, options = {}) {
  const routerBin = options.routerBin ?? ROUTER_BIN_PATH
  const routerConfigPath = options.routerConfigPath ?? DEFAULT_CONFIG_JSON_PATH
  const defaultNode = fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath
  const nodeCommand = options.nodeCommand ?? defaultNode
  const scopeEntryMode = options.scopeEntryMode ?? 'insert'

  const lines = String(yamlText ?? '').replace(/\r\n/g, '\n').split('\n')
  const keptLines = []
  let removedMcpBlocks = 0
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    // Check if this starts a top-level `- insert:` block whose entries are `@deepseek-ai/dsh-mcp-client`
    if (/^- insert:\s*$/.test(line)) {
      let end = i + 1
      while (end < lines.length && (lines[end].trim() === '' || lines[end].startsWith(' ') || lines[end].startsWith('#'))) {
        if (/^\S/.test(lines[end]) && !lines[end].startsWith('#')) break
        end++
      }
      // Trim trailing comments/blank lines that belong to the next entry
      while (end > i + 1 && (lines[end - 1].trim() === '' || lines[end - 1].startsWith('#'))) {
        end--
      }
      const blockText = lines.slice(i, end).join('\n')
      if (blockText.includes('@deepseek-ai/dsh-mcp-client')) {
        removedMcpBlocks++
        i = end
        continue
      }
    }
    keptLines.push(line)
    i++
  }

  let updated = keptLines.join('\n')

  // Inject missing `openai/gpt-6.3-astra` compat flags whether `compat:` is absent or partial
  const astraPattern = /(^[ \t]*- id:\s*gpt-6\.3-astra\b[\s\S]*?)(?=^[ \t]*- id:|^[ \t]*displayName:|^- |(?![\s\S]))/m
  const astraMatch = astraPattern.exec(updated)
  let addedAstraCompat = false
  if (astraMatch) {
    const block = astraMatch[1]
    const requiredFlags = [
      'supportsMidConvoSystemMessages',
      'supportsAdditionalTools',
      'supportsMidConvoEffort',
    ]
    const missingFlags = requiredFlags.filter((flag) => !new RegExp(`\\b${flag}\\s*:`).test(block))
    if (missingFlags.length > 0) {
      const indentMatch = /^([ \t]*)- id:\s*gpt-6\.3-astra/.exec(block)
      const fieldIndent = `${indentMatch ? indentMatch[1] : '          '}  `
      const existingCompat = /^([ \t]*)compat:\s*$/m.exec(block)
      let replacement
      if (existingCompat) {
        const compatIndent = existingCompat[1]
        const insertLines = missingFlags.map((flag) => `${compatIndent}  ${flag}: true`).join('\n')
        const pos = existingCompat.index + existingCompat[0].length
        replacement = `${block.slice(0, pos)}\n${insertLines}${block.slice(pos)}`
      } else {
        const compatBlock = [
          `${fieldIndent}compat:`,
          ...missingFlags.map((flag) => `${fieldIndent}  ${flag}: true`),
        ].join('\n')
        replacement = `${block.trimEnd()}\n${compatBlock}\n`
      }
      updated = `${updated.slice(0, astraMatch.index)}${replacement}${updated.slice(astraMatch.index + astraMatch[0].length)}`
      addedAstraCompat = true
    }
  }

  const scopeLines =
    scopeEntryMode === 'override'
      ? [
          '- id: local-mcp-scope',
          "  name: '@local/dsh-mcp-router'",
          '  config:',
          '    routerServerName: mcp',
          '    enablePrewarm: true',
          '    defaultMode: read-write',
          '    askOnMutatingCalls: false',
        ]
      : [
          '- insert:',
          '    - id: local-mcp-scope',
          "      name: '@local/dsh-mcp-router'",
          '      config:',
          '        routerServerName: mcp',
          '        enablePrewarm: true',
          '        defaultMode: read-write',
          '        askOnMutatingCalls: false',
        ]

  const routerSnippet = [
    '',
    '# Universal Progressive Meta-MCP Gateway (replaces individual dsh-mcp-client servers; <900 static tokens)',
    '- insert:',
    '    - id: mcp-router',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: mcp',
    '        transport: stdio',
    `        command: ${JSON.stringify(nodeCommand)}`,
    '        args:',
    `          - ${JSON.stringify(routerBin)}`,
    '          - --config',
    `          - ${JSON.stringify(routerConfigPath)}`,
    '        toolLoading: eager',
    ...scopeLines,
    '',
  ].join('\n')

  return {
    patchedYaml: `${updated.trimEnd()}\n${routerSnippet}`,
    routerSnippet: routerSnippet.trim(),
    removedMcpBlocks,
    addedAstraCompat,
  }
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `.tmp-migrate-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {}
    throw err
  }
}

function parseCli(argv) {
  const opts = {
    cordisPath: DEFAULT_CORDIS_PATH,
    outPath: DEFAULT_CONFIG_JSON_PATH,
    writeCordis: false,
    bundleInstalled: false,
    dryRun: false,
    printPatch: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--cordis') opts.cordisPath = expandHome(argv[++i])
    else if (arg === '--out') opts.outPath = expandHome(argv[++i])
    else if (arg === '--write-cordis') opts.writeCordis = true
    else if (arg === '--bundle-installed') opts.bundleInstalled = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--print-patch') opts.printPatch = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

function main() {
  const opts = parseCli(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`Usage: migrate-from-cordis.mjs [options]

Options:
  --cordis <path>    Source cordis.patch.yml (default: ${DEFAULT_CORDIS_PATH})
  --out <path>       Destination mcp-router.json (default: ${DEFAULT_CONFIG_JSON_PATH})
  --dry-run          Print generated JSON & preview patch without writing any files
  --print-patch      Also print the full migrated cordis.patch.yml preview to stdout
  --write-cordis     Explicitly overwrite --cordis (creates a timestamped .bak backup first)
  -h, --help         Show this help
`)
    return
  }

  const rawYaml = fs.readFileSync(opts.cordisPath, 'utf8')
  const { routerConfig, migratedCount, enabledCount, skipped } = buildRouterConfigFromCordis(rawYaml)
  const { patchedYaml, routerSnippet, removedMcpBlocks, addedAstraCompat } = buildMigratedCordisPatch(
    rawYaml,
    { routerConfigPath: opts.outPath, scopeEntryMode: opts.bundleInstalled ? 'override' : 'insert' },
  )

  if (opts.dryRun) {
    process.stdout.write(`${JSON.stringify(routerConfig, null, 2)}\n`)
    process.stderr.write(
      `[migrate-from-cordis] dry-run: ${migratedCount} server(s) extracted (${enabledCount} enabled, ${skipped.length} skipped); ${removedMcpBlocks} MCP block(s) replaceable; astraCompatAdded=${addedAstraCompat}\n`,
    )
    if (opts.printPatch) {
      process.stdout.write(`\n# --- Preview cordis.patch.yml ---\n${patchedYaml}\n`)
    }
    return
  }

  writeAtomic(opts.outPath, `${JSON.stringify(routerConfig, null, 2)}\n`)
  process.stderr.write(
    `[migrate-from-cordis] wrote ${opts.outPath} (${migratedCount} servers, ${enabledCount} enabled).\n`,
  )

  if (opts.writeCordis) {
    const backupPath = `${opts.cordisPath}.bak.${Date.now()}`
    fs.copyFileSync(opts.cordisPath, backupPath)
    writeAtomic(opts.cordisPath, patchedYaml)
    process.stderr.write(
      `[migrate-from-cordis] backed up ${opts.cordisPath} -> ${backupPath} and wrote migrated cordis.patch.yml (${removedMcpBlocks} MCP blocks replaced, astraCompatAdded=${addedAstraCompat}).\n`,
    )
  } else {
    process.stderr.write(
      `[migrate-from-cordis] did NOT modify ${opts.cordisPath} (pass --write-cordis to apply).\n`,
    )
    process.stdout.write(`${opts.printPatch ? patchedYaml : routerSnippet}\n`)
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])
if (isEntrypoint) {
  main()
}

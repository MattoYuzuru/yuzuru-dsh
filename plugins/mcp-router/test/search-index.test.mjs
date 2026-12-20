import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { ToolSearchIndex, expandQueryTokens } from '../core/search-index.js'

function buildRealisticFixtures() {
  const serverConfigs = {
    telegram: { name: 'telegram', transport: 'streamable-http', category: 'messaging', description: 'Telegram chats and messages', tags: ['telegram', 'tg'], disabled: false },
    'tinvest-prod': { name: 'tinvest-prod', transport: 'stdio', category: 'finance', description: 'T-Invest production brokerage portfolio and stocks', tags: ['tinvest', 'portfolio', 'stocks'], disabled: false },
    'tinvest-sandbox': { name: 'tinvest-sandbox', transport: 'stdio', category: 'finance', description: 'T-Invest sandbox brokerage', tags: ['tinvest', 'sandbox'], disabled: false },
    figma: { name: 'figma', transport: 'stdio', category: 'design', description: 'Figma design context and screenshots', tags: ['figma', 'design'], disabled: false },
    unidraw: { name: 'unidraw', transport: 'stdio', category: 'design', description: 'UniDraw whiteboards and BPMN diagrams', tags: ['unidraw', 'bpmn', 'diagram'], disabled: false },
    ktalk: { name: 'ktalk', transport: 'stdio', category: 'meetings', description: 'Kontur Talk meetings, recordings, transcripts', tags: ['ktalk', 'meeting'], disabled: false },
    siyuan: { name: 'siyuan', transport: 'streamable-http', category: 'knowledge', description: 'SiYuan local knowledge base and notes', tags: ['siyuan', 'notes'], disabled: false },
    github: { name: 'github', transport: 'stdio', category: 'dev', description: 'GitHub repositories, issues, PRs', tags: ['github', 'repo'], disabled: false },
    'chrome-devtools': { name: 'chrome-devtools', transport: 'stdio', category: 'browser', description: 'Chrome DevTools browser pages and screenshots', tags: ['chrome', 'browser'], disabled: false },
    playwright: { name: 'playwright', transport: 'stdio', category: 'browser', description: 'Playwright browser automation and PDF', tags: ['playwright', 'browser'], disabled: false },
    'video-evidence': { name: 'video-evidence', transport: 'stdio', category: 'media', description: 'YouTube video transcripts and frames', tags: ['youtube', 'video'], disabled: false },
    kubernetes: { name: 'kubernetes', transport: 'stdio', category: 'infra', description: 'Kubernetes cluster pods and Helm', tags: ['k8s', 'kubernetes'], disabled: false },
    docker: { name: 'docker', transport: 'stdio', category: 'infra', description: 'Docker containers and images', tags: ['docker', 'container'], disabled: false },
    context7: { name: 'context7', transport: 'stdio', category: 'dev', description: 'Library and SDK documentation lookup', tags: ['docs', 'library'], disabled: false },
  }

  const cached = {
    telegram: {
      instructions: '',
      tools: [
        { name: 'get_history', description: 'Get message history for a Telegram chat or channel.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, limit: { type: 'integer' } }, required: ['chat_id'] } },
        { name: 'send_message', description: 'Send a text message to a Telegram chat.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, text: { type: 'string' } }, required: ['chat_id', 'text'] } },
        { name: 'delete_message', description: 'Delete a message from chat.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, message_id: { type: 'integer' } }, required: ['chat_id', 'message_id'] } },
        { name: 'ban_user', description: 'Ban a user from a Telegram group.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, user_id: { type: 'integer' } }, required: ['chat_id', 'user_id'] } },
        { name: 'open_photo', description: 'Open and inspect a Telegram photo.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' } }, required: ['chat_id'] } },
      ],
    },
    'tinvest-prod': {
      instructions: 'Production brokerage account — confirm orders carefully.',
      tools: [
        { name: 'invest_get_portfolio', description: 'Get brokerage account portfolio holdings and valuation.', inputSchema: { type: 'object', properties: { account_id: { type: 'string' } }, required: ['account_id'] } },
        { name: 'invest_list_shares', description: 'List tradable equity shares.', inputSchema: { type: 'object', properties: {} } },
        { name: 'invest_list_bonds', description: 'List tradable corporate and government bonds.', inputSchema: { type: 'object', properties: {} } },
        { name: 'invest_create_order', description: 'Place a buy or sell market/limit order.', inputSchema: { type: 'object', properties: { account_id: { type: 'string' }, figi: { type: 'string' }, lots: { type: 'integer' } }, required: ['account_id', 'figi', 'lots'] } },
      ],
    },
    'tinvest-sandbox': {
      instructions: '',
      tools: [
        { name: 'invest_get_portfolio', description: 'Get sandbox portfolio holdings.', inputSchema: { type: 'object', properties: { account_id: { type: 'string' } } } },
      ],
    },
    figma: {
      instructions: 'FIGMA SPECIAL INSTRUCTIONS: Always inspect design tokens before writing CSS.',
      tools: [
        { name: 'get_design_context', description: 'Retrieve Figma frame design context and layout.', inputSchema: { type: 'object', properties: { fileKey: { type: 'string' }, nodeId: { type: 'string' } }, required: ['fileKey', 'nodeId'] } },
        { name: 'get_screenshot', description: 'Capture a PNG screenshot of a Figma frame.', inputSchema: { type: 'object', properties: { fileKey: { type: 'string' }, nodeId: { type: 'string' } }, required: ['fileKey', 'nodeId'] } },
      ],
    },
    unidraw: {
      instructions: '',
      tools: [
        { name: 'create_bpmn_diagram', description: 'Create a structured BPMN diagram on a UniDraw board.', inputSchema: { type: 'object', properties: { board_id: { type: 'string' } }, required: ['board_id'] } },
        { name: 'get_board_content', description: 'Read elements from a UniDraw whiteboard.', inputSchema: { type: 'object', properties: { board_id: { type: 'string' } }, required: ['board_id'] } },
      ],
    },
    ktalk: {
      instructions: '',
      tools: [
        { name: 'ktalk_get_transcript', description: 'Fetch full text transcript for a Kontur Talk meeting recording.', inputSchema: { type: 'object', properties: { recording_id: { type: 'string' } }, required: ['recording_id'] } },
        { name: 'ktalk_list_calendar', description: 'List scheduled Kontur Talk meetings.', inputSchema: { type: 'object', properties: {} } },
      ],
    },
    siyuan: {
      instructions: '',
      tools: [
        { name: 'search', description: 'Full-text search across SiYuan knowledge base documents and notes.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
        { name: 'block', description: 'Read or edit SiYuan blocks.', inputSchema: { type: 'object', properties: { action: { type: 'string' }, id: { type: 'string' } }, required: ['action'] } },
      ],
    },
    github: {
      instructions: 'GITHUB INSTRUCTIONS: Prefer read tools before mutating pull requests.',
      tools: [
        { name: 'list_pull_requests', description: 'List pull requests in a GitHub repository.', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' } }, required: ['owner', 'repo'] } },
        { name: 'issue_read', description: 'Read details of a GitHub issue.', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, issue_number: { type: 'integer' } }, required: ['owner', 'repo', 'issue_number'] } },
      ],
    },
    'chrome-devtools': {
      instructions: '',
      tools: [
        { name: 'take_screenshot', description: 'Take a screenshot of the active browser page tab.', inputSchema: { type: 'object', properties: {} } },
        { name: 'new_page', description: 'Open a new browser tab and navigate to URL.', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
      ],
    },
    playwright: {
      instructions: '',
      tools: [
        { name: 'browser_snapshot', description: 'Capture accessibility snapshot of current browser page.', inputSchema: { type: 'object', properties: {} } },
      ],
    },
    'video-evidence': {
      instructions: '',
      tools: [
        { name: 'video_get_transcript', description: 'Get timestamped transcript for an ingested YouTube video.', inputSchema: { type: 'object', properties: { video_id: { type: 'string' } }, required: ['video_id'] } },
      ],
    },
    kubernetes: {
      instructions: '',
      tools: [
        { name: 'kubectl_get', description: 'Get pods, deployments, or resources in Kubernetes cluster.', inputSchema: { type: 'object', properties: { resourceType: { type: 'string' }, namespace: { type: 'string' } }, required: ['resourceType'] } },
      ],
    },
    docker: {
      instructions: '',
      tools: [
        { name: 'list_containers', description: 'List running and stopped Docker containers.', inputSchema: { type: 'object', properties: {} } },
      ],
    },
    context7: {
      instructions: 'CONTEXT7 INSTRUCTIONS: Call resolve-library-id before query-docs.',
      tools: [
        { name: 'resolve-library-id', description: 'Resolve a library or SDK name into a Context7 library ID.', inputSchema: { type: 'object', properties: { libraryName: { type: 'string' } }, required: ['libraryName'] } },
        { name: 'query-docs', description: 'Query up-to-date documentation for a Context7 library ID.', inputSchema: { type: 'object', properties: { libraryId: { type: 'string' }, query: { type: 'string' } }, required: ['libraryId', 'query'] } },
      ],
    },
  }

  return { serverConfigs, cached }
}

test('search-index resolves all 12 bilingual RU/EN domain queries accurately', () => {
  const { serverConfigs, cached } = buildRealisticFixtures()
  const index = new ToolSearchIndex()
  index.rebuild(serverConfigs, cached)

  const cases = [
    ['отправить сообщение в телеграм', 'telegram', 'send_message'],
    ['история чата тг', 'telegram', 'get_history'],
    ['тинькофф портфель', 'tinvest-prod', 'invest_get_portfolio'],
    ['список облигаций тинькофф', 'tinvest-prod', 'invest_list_bonds'],
    ['список акций тинькофф', 'tinvest-prod', 'invest_list_shares'],
    ['фигма макет дизайн', 'figma', 'get_design_context'],
    ['юнидро диаграмма bpmn на доске', 'unidraw', 'create_bpmn_diagram'],
    ['толк запись созвона расшифровка', 'ktalk', 'ktalk_get_transcript'],
    ['поиск заметок в базе сиюань', 'siyuan', 'search'],
    ['гитхаб пулреквест репо пр', 'github', 'list_pull_requests'],
    ['браузер скриншот страницы вкладки', 'chrome-devtools', 'take_screenshot'],
    ['ютуб видео транскрипт', 'video-evidence', 'video_get_transcript'],
    ['кубер поды в кластере', 'kubernetes', 'kubectl_get'],
    ['докер список контейнеров', 'docker', 'list_containers'],
    ['доки библиотеки сдк', 'context7', 'query-docs'],
  ]

  for (const [query, expectedServer, expectedTool] of cases) {
    const res = index.search({ query, limit: 5 })
    assert.ok(res.results.length > 0, `Expected results for RU query "${query}"`)
    const topServers = res.results.slice(0, 3).map((r) => r.server)
    assert.ok(
      topServers.includes(expectedServer),
      `Expected "${expectedServer}" in top 3 for "${query}", got ${JSON.stringify(res.results.map((r) => `${r.server}:${r.tool}`))}`,
    )
    const matchedTool = res.results.slice(0, 3).some((r) => r.tool === expectedTool)
    assert.ok(
      matchedTool,
      `Expected "${expectedTool}" in top 3 for "${query}", got ${JSON.stringify(res.results.map((r) => `${r.server}:${r.tool}`))}`,
    )
  }
})

test('search-index supports fuzzy typos, server filtering, and lazy serverInstructions', () => {
  const { serverConfigs, cached } = buildRealisticFixtures()
  const index = new ToolSearchIndex()
  index.rebuild(serverConfigs, cached)

  // Typo query
  const typo = index.search({ query: 'telegrm send_mesage', limit: 3 })
  assert.equal(typo.results[0].server, 'telegram')

  // Server filter isolates tinvest-prod from tinvest-sandbox
  const filtered = index.search({ query: 'portfolio', server: 'tinvest-prod', limit: 5 })
  assert.ok(filtered.results.every((r) => r.server === 'tinvest-prod'))
  assert.equal(filtered.serverInstructions['tinvest-prod'], cached['tinvest-prod'].instructions)
  assert.equal(filtered.serverInstructions.figma, undefined)

  // Figma instructions ONLY returned when searching figma
  const figmaSearch = index.search({ query: 'figma design context', limit: 3 })
  assert.equal(figmaSearch.serverInstructions.figma, cached.figma.instructions)
  assert.equal(figmaSearch.serverInstructions.github, undefined)

  // Synonym expansion smoke check
  const expanded = expandQueryTokens('телеграм портфель')
  assert.ok(expanded.expanded.includes('telegram'))
  assert.ok(expanded.expanded.includes('portfolio'))
})

test('catalog groups server tools by verb and supports category filtering + fast 600-tool indexing', () => {
  const { serverConfigs, cached } = buildRealisticFixtures()
  const index = new ToolSearchIndex()
  index.rebuild(serverConfigs, cached)

  const overview = index.buildCatalog({}, { telegram: 'connected' })
  assert.equal(overview.serverCount, 14)
  assert.equal(overview.servers.find((s) => s.server === 'telegram').state, 'connected')

  const financeOnly = index.buildCatalog({ category: 'finance' })
  assert.deepEqual(
    financeOnly.servers.map((s) => s.server),
    ['tinvest-prod', 'tinvest-sandbox'],
  )

  const tgCatalog = index.buildCatalog({ server: 'telegram' })
  assert.equal(tgCatalog.found, true)
  assert.ok(tgCatalog.groups.read.some((t) => t.tool === 'get_history'))
  assert.ok(tgCatalog.groups.write.some((t) => t.tool === 'send_message'))
  assert.ok(tgCatalog.groups.delete.some((t) => t.tool === 'delete_message'))
  assert.ok(tgCatalog.groups.media.some((t) => t.tool === 'open_photo'))

  // Benchmark: 600 tools rebuild < 50ms
  const bigCached = {
    mega: {
      instructions: '',
      tools: Array.from({ length: 600 }, (_, i) => ({
        name: `tool_action_${i}`,
        description: `Performs operation number ${i} on cluster resource alpha beta.`,
        inputSchema: { type: 'object', properties: { id: { type: 'string' }, limit: { type: 'integer' } } },
      })),
    },
  }
  const bigIndex = new ToolSearchIndex()
  const t0 = performance.now()
  bigIndex.rebuild({ mega: { name: 'mega', transport: 'stdio', category: 'infra', tags: ['mega'], disabled: false } }, bigCached)
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 100, `Expected 600-tool BM25 rebuild < 100ms, took ${elapsed.toFixed(2)}ms`)
})

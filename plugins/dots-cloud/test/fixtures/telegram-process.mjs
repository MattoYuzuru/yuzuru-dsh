// Real standalone server lifecycle, with both remote transports replaced by a
// single loopback HTTP peer. Only the test supervisor can supply a configuration.
import { setTimeout as sleep } from 'node:timers/promises'
import { createDotsCloudServer } from '../../src/server.js'
import { VaultBroker } from '../../src/vault.js'

let app, now, scheduled = 0
async function start({ token, key, dbPath, port, ownerId }) {
  const config = {
    telegramRemote: { enabled: true, ownerId, routeIds: ['flash'], web: true,
      tasks: { enabled: true, timeZone: 'Europe/Moscow', projects: { enabled: true, maxUsd: 0.05, read: true } } },
    llm: { allowCashFallback: true, dailyCashBudgetUsd: 0.25, routes: [{
      id: 'flash', tier: 'cash', vaultKey: 'deepseek_api_key', model: 'deepseek-flash', telegramOnly: true,
      protocol: 'openai', baseUrl: 'https://api.deepseek.com', maxTokens: 4096,
      costPer1kIn: 0.0003, costPer1kOut: 0.0012,
    }] },
  }
  const vault = new VaultBroker()
  vault.setSecret('telegram_bot_token', token)
  vault.setSecret('deepseek_api_key', key)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('test port')
  const forward = (method, init) => fetch('http://127.0.0.1:' + port + '/' + method, {
    method: 'POST', redirect: 'error', body: init.body, signal: init.signal,
  })
  const fetchImpl = (url, init) => {
    if (!url.startsWith('https://api.telegram.org/bot' + token + '/')) throw new Error('test transport')
    return forward(url.split('/').at(-1), init)
  }
  app = createDotsCloudServer({ config, vault, dbPath, nowFn: () => now,
    telegramRemoteOverrides: { fetchImpl, claimDelayMs: 1 } })
  // Let the supervisor release a busy foreground turn only once the project
  // is definitely in the real shared API queue.
  const complete = app.llmClient.completeRemote.bind(app.llmClient)
  app.llmClient.completeRemote = request => {
    if (request.project) scheduled++
    return complete(request)
  }
  app.llmClient.fetchFn = (url, init) => {
    if (url !== 'https://api.deepseek.com/chat/completions') throw new Error('test model')
    return forward('model', init)
  }
  await app.listen({ host: '127.0.0.1', port: 0 })
  app.runner.start({ schedulerIntervalMs: 10_000, telegramPollIntervalMs: 5000 })
}

process.on('message', async request => {
  try {
    now = request.now
    if (request.op === 'start') await start(request)
    for (let i = 0; i < 250 && app.telegramRemote?.status().lastPollAt !== now; i++) await sleep(12)
    if (app.telegramRemote?.status().lastPollAt !== now) throw new Error('poll')
    if (request.op === 'advance') await app.telegramRemote.tasks.tick()
    const rows = app.store.db.prepare("SELECT count(*) n FROM kv_state WHERE key LIKE 'telegram_history:%'").get().n
    process.send({ id: request.id, spent: app.llmClient.spentCashTodayUsd, rows, scheduled, running: app.telegramRemote.status().running })
  } catch { process.send({ id: request.id, failed: true }) }
})
process.on('SIGTERM', async () => {
  await app?.close({ timeoutMs: 1500 })
  process.exit(0)
})

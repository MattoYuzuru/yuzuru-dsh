// An explicit owner command only. Never started by the daemon or Telegram.
import { createServer } from 'node:http'
import { randomInt } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { loadRuntimeConfig } from '../config.js'
import { beginSignIn, signOut } from './client.js'
import { checkedProfile, failure, openRecords } from './records.js'

const headers = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; form-action 'self' https://auth.openai.com; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
}
const page = text => '<!doctype html><html lang="ru"><meta charset="utf-8"><title>Dots Cloud</title>' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><h1>Dots Cloud</h1>' + text + '</html>'
const usage = 'https://chatgpt.com/settings/usage'

export async function serveLogin({ records, alias, ownerId, port, prompt, ready, jose, fetchFn }) {
  const local = 'http://127.0.0.1:' + port
  const auth = beginSignIn({ records, alias, ownerId, port, jose, fetchFn })
  const finished = Promise.withResolvers()
  let started = false, consumed = false
  const server = createServer(async (req, res) => {
    const reply = (code, text) => res.writeHead(code, headers).end(page(text))
    try {
      if (req.headers.host !== new URL(local).host || !req.url?.startsWith('/') || req.url.length > 8192) {
        return reply(400, 'Запрос отклонён.')
      }
      const url = new URL(req.url, local)
      if (url.origin !== local) return reply(400, 'Запрос отклонён.')
      if (req.method === 'GET' && req.url === '/') {
        return reply(200, '<p>Профиль ' + alias + '. Персональный сервер сохранит отдельный доступ к вашему плану ChatGPT.</p>' +
          '<p>Приложение может расходовать квоту и разрешённые кредиты. <a href="' + usage + '">Управление лимитами</a></p>' +
          '<form method="post" action="/start"><button>Continue with ChatGPT</button></form>')
      }
      if (!started && req.method === 'POST' && req.url === '/start' && req.headers.origin === local) {
        started = true
        res.writeHead(303, { ...headers, location: auth.authorizeUrl })
        res.end()
        return
      }
      if (started && !consumed && req.method === 'GET' && url.pathname === '/auth/callback') {
        consumed = true
        const result = await auth.finish(url.searchParams, async () => {
          const code = String(randomInt(100000, 1000000))
          reply(200, '<p>Введите код в терминале запуска Dots Cloud. Не пересылайте его в чат.</p><h2>' + code + '</h2>' +
            '<p>После подтверждения закройте вкладку.</p>')
          return await prompt() === code
        })
        finished.resolve(result)
        return
      }
      return reply(404, 'Запрос недоступен.')
    } catch {
      if (!res.headersSent) reply(400, 'Вход не завершён. Закройте вкладку.')
      finished.reject(failure())
    }
  })
  server.on('error', () => finished.reject(failure()))
  const deadline = setTimeout(() => finished.reject(failure()), 180_000)
  try {
    server.listen(port, '127.0.0.1', () => ready(local + '/'))
    return await finished.promise
  } finally {
    clearTimeout(deadline)
    server.close()
    server.closeAllConnections()
  }
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw failure()
  const [action, profile, port] = process.argv.slice(2)
  const { telegramRemote: remote } = loadRuntimeConfig()
  const plan = remote?.chatgptPlan
  if (!['login', 'logout', 'list'].includes(action) || !plan?.directory) throw failure()
  const alias = checkedProfile(profile || plan.profile)
  const records = openRecords(plan.directory, action === 'login')
  try {
    if (action === 'list') {
      for (const id of records.list()) {
        const row = records.read(id)
        console.log(id, id === plan.profile ? '· выбран' : '', row.credentials ? '· подключён' : '· отключён')
      }
      console.log('Лимиты ChatGPT · ' + usage)
      return
    }
    if (action === 'logout') {
      const confirmed = await signOut(records, alias)
      console.log(confirmed ? 'Выход выполнен.' : 'Локальный доступ удалён. Проверьте отзыв разрешения в ChatGPT.')
      return
    }
    if (!remote.enabled || plan.enabled !== true) throw failure()
    const jose = await import('jose')
    const cli = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const result = await serveLogin({
        records, alias, ownerId: remote.ownerId, port: Number(port || 14885), jose,
        ready: url => console.log('Откройте в своём браузере ' + url),
        prompt: () => cli.question('Введите код из окна входа Dots Cloud > '),
      })
      console.log('Подключён профиль ' + alias + '. Доступные ID моделей по каталогу ChatGPT')
      for (const model of result.models) console.log(model)
    } finally { cli.close() }
  } finally { records.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Управление ChatGPT не завершено. Проверьте настройки, права, доступность jose и разрешения аккаунта.')
    process.exitCode = 1
  })
}

import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseData } from './src/state.js'
import { CANONICAL_LANGS, normalizeLangAlias } from './src/heal/detect.js'

const ROOT_DIR = dirname(fileURLToPath(import.meta.url))
const VENDOR_DIR = join(ROOT_DIR, 'assets', 'vendor')
const hash = value => createHash('sha256').update(value).digest('hex')
const lifetime = 30 * 24 * 3600000
const check = (ok, message = 'Недоступно для этого сообщения.') => {
  if (!ok) throw Error(message)
}

const vendorCache = new Map()
async function loadVendorAsset(name) {
  if (vendorCache.has(name)) return vendorCache.get(name)
  const filePath = join(VENDOR_DIR, name)
  const body = await readFile(filePath, 'utf8')
  vendorCache.set(name, body)
  return body
}

// Account only for completed, top-level Markdown fences matching core's language token
// extraction (`/^[\w-]+/` -> lowercase -> normalized alias). Fail closed on ambiguous
// Markdown (e.g. nested list/quote syntax) rather than trust a DOM key or model ID.
export function blocks(text) {
  const result = []
  let open, body, indent = 0
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!open) {
      const match = /^( {0,3})(`{3,}|~{3,})\s*([^\n]*)/.exec(line)
      if (match) {
        open = match
        indent = match[1].length
        body = []
      }
    } else if (line.trim().length >= open[2].length && [...line.trim()].every(x => x === open[2][0])) {
      const lang = normalizeLangAlias(open[3])
      const code = body.join('\n').trim()
      if (CANONICAL_LANGS.has(lang) && code && code.length <= 65536) {
        result.push({ lang, code })
      }
      open = undefined
      indent = 0
    } else {
      let stripped = line
      if (indent > 0) {
        let remove = 0
        while (remove < indent && stripped[remove] === ' ') remove++
        if (remove > 0) stripped = stripped.slice(remove)
      }
      body.push(stripped)
    }
  }
  return result
}

function hasUnfencedHtmlComment(text) {
  let open
  let fencedHasComment = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!open) {
      const match = /^( {0,3})(`{3,}|~{3,})\s*([^\n]*)/.exec(line)
      if (match) {
        open = match
        fencedHasComment = false
      } else if (line.includes('<!--')) {
        return true
      }
    } else if (line.trim().length >= open[2].length && [...line.trim()].every(x => x === open[2][0])) {
      open = undefined
      fencedHasComment = false
    } else if (line.includes('<!--')) {
      fencedHasComment = true
    }
  }
  return Boolean(open && fencedHasComment)
}

async function resolve(ctx, scope, lang, digest) {
  check(Array.isArray(scope) && scope.length === 4, 'Некорректная область блока.')
  const [id, key, index, count] = scope
  check(typeof id === 'string' && /^[a-zA-Z0-9._-]{1,160}$/.test(id) && typeof key === 'string', 'Недопустимый идентификатор сессии.')
  check(Number.isSafeInteger(index) && index >= 0 && index < 256, 'Недопустимый индекс блока.')
  const match = /^\d+:assistant-step(\d+):(\d+)$/.exec(key)
  check(match, 'Неверный ключ шага ассистента.')
  const live = ctx.sessions.get(id)
  const { session, events, inheritedEventCount } = live
    ? { session: live.header, events: await live.readEvents(), inheritedEventCount: live.inheritedEventCount }
    : await ctx.sessionQuery.readSession(id)
  check(session.id === id && !session.origin?.includes('subagent'), 'Сохранение отключено для фонового сабагента.')
  const message = events.findLast(e => e.type === 'assistant/message' && e.surfaceOp === 'append'
    && e.data.turn === Number(match[1]) && e.data.step === Number(match[2]))
  check(message && !message.data.interrupted, 'Сообщение не завершено или не подтверждено.')
  check(!message.data.message.content.some(b => b.type === 'text' && hasUnfencedHtmlComment(b.text)), 'Блок с комментариями HTML не сохраняется.')
  const items = message.data.message.content.filter(b => b.type === 'text').flatMap(b => blocks(b.text))
  check(items.length === count, 'Несовпадение числа визуальных блоков.')
  const item = items[index]
  const normalizedLang = normalizeLangAlias(lang)
  check(item && normalizedLang === item.lang && hash(item.code) === digest, 'Контрольная сумма блока не совпадает.')
  const owner = hash(JSON.stringify([id, session.createdAt]))
  return {
    owner,
    address: hash(JSON.stringify([owner, message.seq, index, normalizedLang, digest, 1])),
    inherited: message.seq < inheritedEventCount,
    code: item.code,
  }
}

// One queue per profile. All windows see the same version. A cleared draft keeps
// a revision tombstone to reject late writes from a previously empty view.
export function service(ctx, table, now = Date.now) {
  let tail = Promise.resolve()
  const enqueue = operation => {
    const next = tail.then(operation)
    tail = next.catch(() => {})
    return next
  }
  const sweep = () => enqueue(async () => {
    const persistence = ctx.sessionPersistence
    const sessions = persistence && new Set((await ctx.sessionQuery.listSessions()).map(({ header: h }) => hash(JSON.stringify([h.id, h.createdAt]))))
    const stale = [...table.entries()].filter(([, v]) => v.expires <= now() || (sessions && ctx.sessionPersistence === persistence && !sessions.has(v.owner)))
    if (stale.length) await table.deleteMany(stale.map(([key]) => key))
  })
  async function handle({ scope, lang, digest, action, revision, data }, signal) {
    const { owner, address } = await resolve(ctx, scope, lang, digest)
    return enqueue(async () => {
      signal?.throwIfAborted()
      const record = table.get(address)
      const current = record?.expires > now() ? record : null
      const put = async payload => {
        check(record || table.size < 2000, 'Превышен лимит сохранённых черновиков.')
        await table.put(address, { owner, expires: now() + lifetime, ...payload })
      }
      const normalizedLang = normalizeLangAlias(lang)
      check(['dsh-ui', 'a2ui'].includes(normalizedLang), 'Сохранение поддерживается только для интерактивных блоков.')
      if (action === 'load') return { data: current?.data ?? {}, revision: current?.revision ?? null }
      check(action === 'save' && (data === null || (data && typeof data === 'object' && !Array.isArray(data))), 'Некорректные данные для сохранения.')
      if (revision !== (current?.revision ?? null)) return { conflict: true }
      const next = randomUUID()
      await put({ data, revision: next })
      return { revision: next }
    })
  }
  return { handle, sweep, drain: () => tail }
}

export async function register(ctx) {
  let draftsSchema
  try {
    const { z } = await import('zod')
    draftsSchema = z.object({ owner: z.string(), expires: z.number(), revision: z.string().optional(), data: z.unknown().optional() })
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' && err?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw err
    const validate = (val) => {
      if (!val || typeof val !== 'object' || Array.isArray(val)) throw new TypeError('Expected draft object')
      if (typeof val.owner !== 'string' || !Number.isFinite(val.expires)) throw new TypeError('Invalid draft fields')
      if (val.revision !== undefined && typeof val.revision !== 'string') throw new TypeError('Invalid revision')
      return val
    }
    draftsSchema = {
      parse: validate,
      safeParse: (val) => {
        try { return { success: true, data: validate(val) } } catch (error) { return { success: false, error } }
      },
    }
  }
  const domain = await ctx.storageDomain.open({
    name: 'local_intelligent_ui',
    version: 1,
    tables: {
      drafts: { valueSchema: draftsSchema },
    },
  })
  let persistence
  ctx.inject(['sessionPersistence'], child => {
    const current = child.sessionPersistence
    persistence = current
    child.effect(() => () => { if (current === persistence) persistence = undefined }, 'intelligent-ui: persistence')
  })
  const api = service({ sessions: ctx.sessions, sessionQuery: ctx.sessionQuery, get sessionPersistence() { return persistence } }, domain.table('drafts'))
  const stops = []
  let timer
  let closed = false
  ctx.effect(() => async () => {
    closed = true
    clearInterval(timer)
    for (const s of stops) {
      try { await s?.() } catch {}
    }
    await api.drain()
    await domain.close()
  }, 'intelligent-ui: dispose')
  const sweep = () => api.sweep().catch(() => {}) // unavailable corpus must not cause deletion
  timer = setInterval(sweep, 3600000)
  timer.unref?.()

  stops.push(ctx.connection.fetch.register({
    path: '/api/intelligent-ui',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(req) {
      const headers = { 'cache-control': 'no-store' }
      try {
        check(!closed && req.headers.get('content-type') === 'application/json' && req.headers.get('x-intelligent-ui') === '1', 'Недопустимый запрос.')
        check(['same-origin', 'none', null].includes(req.headers.get('sec-fetch-site')), 'Запрос отклонён политикой источника.')
        const body = parseData(await req.text())
        const value = await api.handle(body, req.signal)
        return Response.json({ value }, { headers })
      } catch (err) {
        return Response.json({ error: err?.message || 'Недоступно для этого сообщения.' }, { status: 400, headers })
      }
    },
  }))

  for (const vendorFile of ['mermaid.js', 'echarts.js']) {
    stops.push(ctx.connection.fetch.register({
      path: `/api/chat-ui/vendor/${vendorFile}`,
      methods: ['GET'],
      async fetch() {
        try {
          const body = await loadVendorAsset(vendorFile)
          return new Response(body, {
            status: 200,
            headers: {
              'content-type': 'application/javascript; charset=utf-8',
              'cache-control': 'public, max-age=86400',
            },
          })
        } catch {
          return new Response('// vendor asset unavailable\n', {
            status: 404,
            headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' },
          })
        }
      },
    }))
  }
}

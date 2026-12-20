import { createHash, randomUUID } from 'node:crypto'
import { parseData } from './src/state.js'
import { createCinemaConnector } from './cinema/host.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const lifetime = 30 * 24 * 3600000
const check = ok => { if (!ok) throw Error('unavailable') }

// Account only for completed, top-level Markdown fences. Fail closed on ambiguous
// Markdown (e.g. nested list/quote syntax) rather than trust a DOM key or model ID.
export function blocks(text) {
  const result = []
  let open, body
  for (const line of text.split(/\r?\n/)) {
    if (!open) {
      const match = /^ {0,3}(`{3,}|~{3,})\s*([^\s]*)/.exec(line)
      if (match) { open = match; body = [] }
    } else if (line.trim().length >= open[1].length && [...line.trim()].every(x => x === open[1][0])) {
      const lang = open[2].toLowerCase()
      const code = body.join('\n').trim()
      if (['mermaid','dsh-chart','dsh-ui','dsh-visual','a2ui'].includes(lang) && code && code.length <= 65536)
        result.push({lang,code})
      open = undefined
    } else body.push(line)
  }
  return result
}

async function resolve(ctx, scope, lang, digest) {
  check(Array.isArray(scope) && scope.length === 4)
  const [id, key, index, count] = scope
  check(typeof id === 'string' && /^[a-zA-Z0-9._-]{1,160}$/.test(id) && typeof key==='string')
  check(Number.isSafeInteger(index) && index >= 0 && index < 256)
  const match = /^14:assistant-step(\d+):(\d+)$/.exec(key)
  check(match)
  const live = ctx.sessions.get(id)
  const {session, events, inheritedEventCount} = live
    ? {session:live.header, events:await live.readEvents(), inheritedEventCount:live.inheritedEventCount}
    : await ctx.sessionQuery.readSession(id)
  check(session.id === id && !session.origin?.includes('subagent'))
  const message = events.findLast(e=>e.type==='assistant/message' && e.surfaceOp==='append'
    && e.data.turn === Number(match[1]) && e.data.step === Number(match[2]))
  check(message && !message.data.interrupted)
  check(!message.data.message.content.some(b=>b.type==='text' && b.text.includes('<!--')))
  const items = message.data.message.content.filter(b=>b.type==='text').flatMap(b=>blocks(b.text))
  check(items.length===count)
  const item=items[index]
  check(item && lang === item.lang && hash(item.code) === digest)
  const owner = hash(JSON.stringify([id,session.createdAt]))
  return {owner, address:hash(JSON.stringify([owner,message.seq,index,lang,digest,1])),
    inherited:message.seq < inheritedEventCount, code:item.code}
}

// One queue per profile. All windows see the same version. A cleared draft keeps
// a revision tombstone to reject late writes from a previously empty view.
export function service(ctx, table, now=Date.now) {
  let tail = Promise.resolve()
  const enqueue = operation => {
    const next = tail.then(operation)
    tail = next.catch(()=>{})
    return next
  }
  const sweep = () => enqueue(async()=>{
    const persistence=ctx.sessionPersistence
    const sessions = persistence && new Set((await ctx.sessionQuery.listSessions()).map(({header:h})=>hash(JSON.stringify([h.id,h.createdAt]))))
    const stale = [...table.entries()].filter(([,v])=>v.expires<=now() || (sessions && ctx.sessionPersistence===persistence && !sessions.has(v.owner)))
    if(stale.length) await table.deleteMany(stale.map(([key])=>key))
  })
  async function handle({scope,lang,digest,action,revision,data,method,args},signal){
    const {owner,address,inherited,code} = await resolve(ctx,scope,lang,digest)
    return enqueue(async()=>{
      signal?.throwIfAborted()
      const record = table.get(address)
      const current = record?.expires>now()?record:null
      const put = async payload=>{
        check(record || table.size < 2000)
        await table.put(address,{owner,expires:now()+lifetime,...payload})
      }
      if(action === 'cinema'){
        const spec = lang==='dsh-ui' && parseData(code)
        check(!inherited && spec?.template==='cinema' && spec.v===1 && Object.keys(spec).length===2)
        check(['catalog','select','check','reserve','checkout','status'].includes(method))
        const cinema = createCinemaConnector({
          load:()=>structuredClone(current?.cinema??null),
          save:cinema=>put({cinema:structuredClone(cinema)}), now,
        })
        return await cinema(method,args)
      }
      check(['dsh-ui','a2ui'].includes(lang))
      if(action==='load')return {data:current?.data??{},revision:current?.revision??null}
      check(action==='save' && !current?.cinema && (data===null || data && typeof data==='object' && !Array.isArray(data)))
      if(revision!==(current?.revision??null))return {conflict:true}
      const next=randomUUID()
      await put({data,revision:next})
      return {revision:next}
    })
  }
  return {handle,sweep,drain:()=>tail}
}

export async function register(ctx){
  const {z}=await import('zod')
  const domain=await ctx.storageDomain.open({name:'local_intelligent_ui',version:1,tables:{
    drafts:{valueSchema:z.object({owner:z.string(),expires:z.number(),revision:z.string().optional(),data:z.unknown().optional(),cinema:z.unknown().optional()})}
  }})
  let persistence
  ctx.inject(['sessionPersistence'], child=>{
    const current=child.sessionPersistence
    persistence=current
    child.effect(()=>()=>{if(current===persistence)persistence=undefined},'intelligent-ui: persistence')
  })
  const api=service({sessions:ctx.sessions,sessionQuery:ctx.sessionQuery,get sessionPersistence(){return persistence}},domain.table('drafts'))
  let stop,timer,closed=false
  ctx.effect(()=>async()=>{closed=true;clearInterval(timer);await stop?.();await api.drain();await domain.close()},'intelligent-ui: dispose')
  const sweep=()=>api.sweep().catch(()=>{}) // unavailable corpus must not cause deletion
  timer=setInterval(sweep,3600000)
  timer.unref?.()
  stop=ctx.connection.fetch.register({
    path:'/api/intelligent-ui',methods:['POST'],requestBody:'buffered',
    async fetch(req){
      const headers={'cache-control':'no-store'}
      try{
        check(!closed && req.headers.get('content-type')==='application/json' && req.headers.get('x-intelligent-ui')==='1')
        check(['same-origin','none',null].includes(req.headers.get('sec-fetch-site')))
        const body=parseData(await req.text())
        const value=await api.handle(body,req.signal)
        return Response.json({value},{headers})
      }catch{
        return Response.json({error:'Недоступно для этого сообщения.'},{status:400,headers})
      }
    }
  })
}

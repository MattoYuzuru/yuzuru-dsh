import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {service, blocks} from '../host.js'
import {connectWidget} from '../src/remote.js'
const scope = (index=0,session='s')=>JSON.stringify([session,'14:assistant-step1:2',index,3])
const form = '{"v":1,"template":"mortgage","priceRub":8000000,"downRub":2000000,"annualPct":12,"years":20}'
const film = '{"v":1,"template":"cinema"}'
const text = [form,form,film].map(s=>'```dsh-ui\n'+s+'\n```').join('\n\n')
function fixture(){
  const rows=new Map(),session={id:'s',createdAt:100}
  let clock=1000
  const log={session,inheritedEventCount:0,events:[{type:'assistant/message',surfaceOp:'append',seq:4,data:{turn:1,step:2,message:{content:[{type:'text',text}]}}}]}
  const ctx={sessionPersistence:{},sessions:new Map(),sessionQuery:{readSession:()=>log,listSessions:()=>session.deleted?[]:[{header:session}]}}
  const table={get:k=>rows.get(k),put:(k,v)=>rows.set(k,v),entries:()=>rows.entries(),deleteMany:keys=>keys.forEach(k=>rows.delete(k)),get size(){return rows.size}}
  const restart=()=>service(ctx,table,()=>clock)
  let api=restart()
  const request=async(_,opts)=>Response.json({value:await api.handle(JSON.parse(opts.body))})
  const open=(i=0,code=form,id='s')=>connectWidget(scope(i,id),'dsh-ui',code,request)
  return {open,log,rows,session,ctx,restart(){api=restart()},sweep:()=>api.sweep(),expire:()=>clock+=31*86400000}
}
test('committed identity, two windows, acknowledged snapshot on theme remount, restart, duplicate blocks, deletion',async()=>{
  const f=fixture(),a=(await f.open()).draft,b=(await f.open()).draft
  const pending=a.save({value:42})
  assert.equal(a.busy,true)
  await assert.rejects(a.save({value:43}))
  await pending
  assert.deepEqual(a.state,{value:42})
  await assert.rejects(b.save({value:0}),/Другое окно/)
  assert.deepEqual((await f.open(1)).draft.state,{})
  f.restart()
  assert.deepEqual((await f.open()).draft.state,{value:42})
  await a.clear()
  assert.deepEqual(a.state,{})
  await assert.rejects(b.save({value:1}),/Другое окно/)
  f.session.deleted=true
  await f.sweep()
  assert.equal(f.rows.size,0)
})
test('concurrent writes compare at commit, identity, fork isolation, stale records',async()=>{
  const f=fixture(),a=(await f.open()).draft,b=(await f.open()).draft
  const results=await Promise.allSettled([a.save({n:1}),b.save({n:2})])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  await assert.rejects(f.open(1,form,'other'))
  await assert.rejects(f.open(1,form.replace('12','13')))
  await assert.rejects(f.open(9))
  f.log.inheritedEventCount=5
  f.session.id='fork'
  assert.deepEqual((await f.open(0,form,'fork')).draft.state,{})
  await assert.rejects((await f.open(2,film,'fork')).cinema('catalog'))
  f.session.id='s'
  f.expire()
  assert.deepEqual((await f.open()).draft.state,{})
  await f.sweep()
  assert.equal(f.rows.size,0)
})
test('cinema Host only accepts the dedicated block and survives restart',async()=>{
  const f=fixture()
  await assert.rejects((await f.open(0,film)).cinema('catalog'))
  const {cinema}=await f.open(2,film)
  const {screenings,revision}=await cinema('catalog')
  const result=await cinema('select',{screeningId:screenings[0].id,revision,startsAt:screenings[0].startsAt})
  if(result.problem==='invalid')return assert.fail('keep the dated showtime contract aligned')
  f.restart()
  assert.ok(result.flow.snapshot.id)
  assert.equal((await cinema('catalog')).flow.snapshot.id,result.flow.snapshot.id)
})
test('live session rejects interrupted and ambiguous quoted duplicates, keeps data during persistence outage',async()=>{
  const f=fixture()
  f.ctx.sessions.set('s',{header:f.session,inheritedEventCount:0,readEvents:()=>f.log.events})
  await (await f.open()).draft.save({ok:true})
  f.ctx.sessionPersistence=null
  f.session.deleted=true
  await f.sweep()
  assert.equal(f.rows.size,1)
  const data=f.log.events[0].data
  data.interrupted=true
  await assert.rejects(f.open())
  data.interrupted=false
  data.message.content[0].text=text.replace(/^(.*)\n(.*)\n(.*)/,'> $1\n> $2\n> $3')
  await assert.rejects(f.open())
})

test('dsh-visual fences keep interactive block indices aligned and reject host draft writes',async()=>{
  const visual=JSON.stringify({v:1,blocks:[{type:'text',text:'Visual fixture'}]})
  const mixed=[form,'```dsh-visual\n'+visual+'\n```',form]
    .map((block,index)=>index===1?block:'```dsh-ui\n'+block+'\n```').join('\n\n')
  assert.deepEqual(blocks(mixed).map(block=>block.lang),['dsh-ui','dsh-visual','dsh-ui'])
  const session={id:'s',createdAt:100}
  const log={session,inheritedEventCount:0,events:[{type:'assistant/message',surfaceOp:'append',seq:4,
    data:{turn:1,step:2,message:{content:[{type:'text',text:mixed}]}}}]}
  const ctx={sessionPersistence:{},sessions:new Map(),sessionQuery:{
    readSession:()=>log,listSessions:()=>[{header:session}],
  }}
  const rows=new Map()
  const table={get:key=>rows.get(key),put:(key,value)=>rows.set(key,value),
    entries:()=>rows.entries(),deleteMany:keys=>keys.forEach(key=>rows.delete(key)),get size(){return rows.size}}
  const api=service(ctx,table,()=>1000)
  const digest=value=>createHash('sha256').update(value).digest('hex')
  const ref=index=>[session.id,'14:assistant-step1:2',index,3]
  assert.deepEqual(await api.handle({scope:ref(0),lang:'dsh-ui',digest:digest(form),action:'load'}),{data:{},revision:null})
  assert.deepEqual(await api.handle({scope:ref(2),lang:'dsh-ui',digest:digest(form),action:'load'}),{data:{},revision:null})
  await assert.rejects(api.handle({scope:ref(1),lang:'dsh-visual',digest:digest(visual),action:'save',revision:null,data:{}}))
})

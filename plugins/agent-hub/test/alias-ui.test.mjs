import {test} from 'node:test'
import assert from 'node:assert/strict'
import {AgentHubRuntime} from '../index.js'
test('Hub delegation editor can opt in/out of /go independently of provider settings and legacy guidance',async()=>{
  const changes=[]
  const ctx={fiber:{entry:{}},configEditor:{async edit(entry,update){changes.push(update())}}}
  const hub=new AgentHubRuntime(ctx,{providers:[],delegation:{enabled:false,instructions:'Preserve me'}},{cacheDir:null})
  const save=async values=>hub.handleApiRequest(new Request('http://localhost/api/agent-hub',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'update-delegation',...values})}))
  const initial=await (await save({goalAlias:true})).json()
  assert.equal(initial.goalAlias,true)
  assert.equal(initial.delegation.instructions,'Preserve me')
  assert.equal(initial.delegation.enabled,false)
  assert.equal(changes.at(-1).goalAlias,true)
  assert.equal((await (await save({delegation:{instructions:'New'}})).json()).goalAlias,true)
  assert.equal((await save({goalAlias:'yes'})).ok,false)
  assert.equal((await (await save({goalAlias:false})).json()).goalAlias,false)
  assert.equal(changes.at(-1).goalAlias,undefined)
  assert.equal(changes.at(-1).delegation.instructions,'New')
})
test('a runtime without configEditor must not claim to change a command registration',async()=>{
  for(const goalAlias of [true,false]){
    const hub=new AgentHubRuntime({}, {providers:[],goalAlias}, {cacheDir:null})
    const response=await hub.handleApiRequest(new Request('http://localhost/api/agent-hub',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'update-delegation',goalAlias:!goalAlias})}))
    assert.equal(response.ok,false)
    assert.equal(Boolean(hub.config.goalAlias),goalAlias)
  }
})

test('saving /go from an open settings form preserves new guidance and vice versa', async () => {
  const {readFileSync} = await import('node:fs')
  const {runInNewContext} = await import('node:vm')
  const ctx={fiber:{entry:{}},configEditor:{async edit(_entry, update){ update() }}}
  const hub=new AgentHubRuntime(ctx,{providers:[], delegation:{instructions:'Initial'}},{cacheDir:null})
  const request = (path, init) => hub.handleApiRequest(new Request('http://localhost'+path, init))
  const outside = async delta => {
    const res = await request('/api/agent-hub',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({action:'update-delegation',...delta})})
    assert.equal(res.ok, true)
  }
  let def, store, Component, index
  const hooks = []
  const sent = []
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window:{__ModuleLoader__:{load(d){ def=d }}},
    fetch(path,init) {
      if (init.method === 'POST') sent.push(JSON.parse(init.body))
      return request(path,init)
    },
  })
  def.factory(()=>({
    createElement(type, props, ...children){return {type,props,children}},
    useState(initial){
      const key=index++
      if(!(key in hooks)) hooks[key]=typeof initial==='function'?initial():initial
      return [hooks[key],value=>{hooks[key]=typeof value==='function'?value(hooks[key]):value}]
    },
    useEffect(){},
  })).apply({
    effect(fn){fn()},locale:{register(){},bind:()=>x=>x},
    slots:{inject(_name,fn){fn()},register(opts,c){
      if(opts.name==='plugins.bundle.config'){Component=c;store=opts.inject().store}
    }},
  })
  await store.load()
  function form(){
    index=0
    hooks[0]=store.getSnapshot()
    const elements=[]
    function walk(node){
      if(!node || typeof node!=='object')return
      if(Array.isArray(node))return node.forEach(walk)
      elements.push(node)
      node.children?.forEach(walk)
    }
    walk(Component({store,t:x=>x}))
    return {
      alias:elements.find(e=>e.type==='label' && e.children.includes('goalAlias')).children[0].props,
      text:elements.find(e=>e.type==='textarea').props,
      save:elements.find(e=>e.type==='button' && e.children.includes('saveDelegation'))?.props,
    }
  }
  const save = async () => {
    const button=form().save
    assert.equal(button.disabled,false)
    button.onClick()
    for(let i=0;i<50 && store.getSnapshot().busy;i++) await new Promise(resolve=>setImmediate(resolve))
    assert.equal(store.getSnapshot().error,null)
  }
  form().alias.onChange({target:{checked:true}})
  await outside({delegation:{instructions:'New guidance'}})
  await save()
  assert.deepEqual(sent[0],{action:'update-delegation',delegation:{},goalAlias:true})
  assert.equal(hub.config.goalAlias,true)
  assert.equal(hub.config.delegation.instructions,'New guidance')
  form().text.onChange({target:{value:'My updated guidance'}})
  await outside({goalAlias:false})
  await store.load(true)
  assert.equal(form().alias.checked,false)
  assert.equal(form().text.value,'My updated guidance')
  await save()
  assert.deepEqual(sent[1],{action:'update-delegation',delegation:{instructions:'My updated guidance'}})
  assert.equal(Boolean(hub.config.goalAlias),false)
  assert.equal(hub.config.delegation.instructions,'My updated guidance')
})

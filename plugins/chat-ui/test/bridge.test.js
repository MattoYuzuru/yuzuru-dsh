import test from 'node:test'
import assert from 'node:assert/strict'
import {planHubChange,changeHub} from '../src/bridge.js'
import {guidance} from '../prompt.js'
import {guidance as guidanceV02} from '../prompt-0-2.js'
import {guidance as guidanceV030} from '../prompt-0-3-0.js'

const good=instructions=>({writable:true,delegation:{enabled:true,shareWithExternalOrchestrators:true,instructions}})
test('Hub bridge edits preserve surrounding whitespace and reject user changes',()=>{
  for(const old of ['','First\n  ',' More information']){
    const {after}=planHubChange(good(old),true)
    assert.ok(after.includes(guidance))
    assert.equal(planHubChange(good(after),true),null)
    assert.equal(planHubChange(good(after),false).after,old)
    assert.throws(()=>planHubChange(good(after+'edited'),false))
  }
  assert.throws(()=>planHubChange({writable:false},true))
  assert.throws(()=>planHubChange({writable:true,delegation:{instructions:'',enabled:false}},true))
})
test('Hub bridge reconciles a lost update response without retry',async()=>{
  let state=good('note'),writes=0
  await changeHub(true,async(url,options)=>{
    if(options.method==='POST'){
      writes++
      const payload=JSON.parse(options.body)
      assert.deepEqual(Object.keys(payload.delegation),['instructions'])
      assert.equal(payload.action,'update-delegation')
      state=good(payload.delegation.instructions)
      throw Error('reloaded')
    }
    return Response.json(state)
  })
  assert.equal(writes,1)
  assert.ok(state.delegation.instructions.includes(guidance))
})
test('changes between reads prevent applying stale edits',async()=>{
  let i=0
  await assert.rejects(changeHub(true,async()=>Response.json(good(String(++i)))),/изменились/)
  assert.equal(i,2)
})
import {guidance as previous} from '../prompt-legacy.js'
test('upgrade only an intact 0.1 suffix, idempotently and reversibly',()=>{
  const prefix='Custom  \n'
  const {after}=planHubChange(good(prefix+'\n\n'+previous+'\n[/Intelligent UI · DSH]'),true)
  assert.equal(after,prefix+'\n\n'+guidance)
  assert.equal(planHubChange(good(after),true),null)
  assert.equal(planHubChange(good(after),false).after,prefix)
})
test('upgrade and remove both intact 0.2.x suffix forms without touching surrounding policy',()=>{
  const prefix='Custom  \n'
  const old=prefix+'\n\n'+guidanceV02
  const {after}=planHubChange(good(old),true)
  assert.equal(after,prefix+'\n\n'+guidance)
  assert.equal(planHubChange(good(after),true),null)
  assert.equal(planHubChange(good(old),false).after,prefix)
  assert.equal(planHubChange(good(guidanceV02),false).after,'')
  assert.throws(()=>planHubChange(good(old+'edited'),false),/вручную/)
  assert.throws(()=>planHubChange(good(old+'edited'),true),/вручную/)
})
test('upgrade and remove intact 0.3.0 suffix cleanly',()=>{
  const prefix='Policy text'
  const old=prefix+'\n\n'+guidanceV030
  const {after}=planHubChange(good(old),true)
  assert.equal(after,prefix+'\n\n'+guidance)
  assert.equal(planHubChange(good(after),true),null)
  assert.equal(planHubChange(good(old),false).after,prefix)
  assert.equal(planHubChange(good(guidanceV030),false).after,'')
})

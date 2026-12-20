import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../core/schema.js'
import { serializeConfigForPatch } from '../index.js'
import { mergeCatalog, NativeCatalogs } from '../core/native-catalog.js'

test('automatic Codex stays portable through saves while explicit wrappers stay pinned',()=>{
  const cfg = normalizeConfig({providers:[{id:'codex',presetId:'codex',command:'codex'},{id:'other',presetId:'codex',command:'/custom/codex'}],catalogs:{openai:['gpt-6.2-sol']}})
  const saved = serializeConfigForPatch(cfg)
  assert.equal(saved.providers[0].command,'')
  assert.equal(saved.providers[1].command,'/custom/codex')
  assert.deepEqual(normalizeConfig(saved),cfg)
})
test('newest model per family, manual pins, overrides, protected default and fallback',()=>{
  const raw = ['gpt-6.2-astra','gpt-6.3-astra','gpt-6.3-astra-healthcare','gpt-6.1-sol','gpt-6.2-sol','gpt-6.1-terra','gpt-6-luna','gpt-4o','gpt-realtime','gpt-6.3-astra-2026-12-11']
  const first = mergeCatalog('openai',{},raw)
  assert.deepEqual(first.models.map(m=>m.id),['gpt-6.3-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6-luna'])
  assert.equal(first.api,'openai-responses')
  assert.equal(first.models[0].name,'GPT-6.3 Astra')
  assert.equal(first.models[0].contextWindow,1050000)
  assert.deepEqual(mergeCatalog('openai',first,raw),first)
  const more = [...raw,'gpt-6.10-astra']
  const next = mergeCatalog('openai',first,more,['gpt-4o'],'gpt-6.3-astra')
  assert.equal(next.models[0].id,'gpt-6.10-astra')
  assert.equal(next.models.length,6)
  assert.deepEqual(mergeCatalog('openai',next,more).models.length,4)
  assert.equal(mergeCatalog('openai',first,[]),null)
  assert.equal(mergeCatalog('openai',{modelOverrides:{'gpt-6-sol':{name:'My Sol'}}},raw).models.at(-1).name,'My Sol')
})
test('Qwen excludes media and redundant dates while preserving settings, Kimi accepts a new family',()=>{
  const profile = {models:[{id:'qwen4-max',contextWindow:45678}],defaultInput:['text']}
  const ids = ['qwen4-max','qwen-image-3.0-pro','wan3.0-video','happywan','decision-model','qwen-audio-3.0-tts-plus','glm-5.4','deepseek-v4-pro','deepseek-v4-pro-0813']
  const next = mergeCatalog('qwen-token-plan-individual',profile,ids)
  assert.deepEqual(next.models,[profile.models[0],{id:'glm-5.4'},{id:'deepseek-v4-pro'}])
  assert.deepEqual(mergeCatalog('qwen-token-plan-individual',next,ids.reverse()),next)
  assert.equal(mergeCatalog('kimi-coding',{},['k4']).models[0].id,'k4')
})
test('host coalesces, does not churn config, rejects redirects and ignores failed responses',async t=>{
  const entry={options:{name:'@deepseek-ai/dsh-llm-pi-ai',config:{providers:{openai:{apiKeyEnv:'OPENAI_API_KEY'},untouched:{models:[{id:'x'}]}}}}}
  let writes=0, calls=0, events=0
  const ctx={configEditor:{entries:()=>[entry],edit:async(e,f)=>{writes++;e.options.config=f(structuredClone(e.options.config))}},credentials:{resolve:async()=>({value:'mock'})},emit(){events++}}
  const sync=new NativeCatalogs({ctx,config:{catalogs:{openai:[]}}})
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    calls++
    assert.equal(url,'https://api.openai.com/v1/models')
    assert.equal(opts.redirect,'error')
    if(calls===3) return new Response(null,{status:429})
    return Response.json({data:[{id:'gpt-6.3-astra'}]})
  })
  await Promise.all([sync.refresh('openai'),sync.refresh('openai')])
  await sync.refreshAll()
  await sync.refreshAll()
  assert.deepEqual([writes,calls,events],[1,3,1])
  assert.equal(sync.status.get('openai').error,'HTTP 429')
  assert.equal(entry.options.config.providers.untouched.models[0].id,'x')
  entry.options.config.providers.openai.baseURL='https://invalid.example'
  await sync.refreshAll()
  assert.equal(calls,3)
})

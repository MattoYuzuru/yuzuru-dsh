import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicLookup, restrictResearch } from '../core/execution/native-research.js';
import { createFeature as createPerformance } from '../core/features/performance.js';
import { BotRunner } from '../core/execution/bot-runner.js';
import { validateBotManifest } from '../core/domain/schemas.js';
import { ModelRouter } from '../core/execution/model-router.js';

function localContext() {
  const handlers = new Map(), guards = new Set();
  return {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event,new Set());
      handlers.get(event).add(fn);
      return () => handlers.get(event).delete(fn);
    },
    emit(event, ...args) { for(const fn of handlers.get(event) || []) fn(...args); },
    count(event) { return handlers.get(event)?.size ?? 0; },
    tools: {
      guard(fn){ guards.add(fn); return () => guards.delete(fn); },
      getAll: () => [{name:'web_search'}, {name:'web_fetch'}],
      checkGuards(exec) {
        for(const guard of guards){ const refusal=guard(exec); if(refusal)return refusal; }
      },
    },
  };
}

function fixture() {
  const ctx=localContext(),child = localContext();
  const agent = { id:'child', ctx:child };
  const registry = ctx.agentPresets = {
    resolve: async id=>({id}),
    inspectCompositions: (c) => {
      assert.equal(c,child);
      return [{id:'proactive-web-research',leakedServices:[],modules:[
        {moduleName:'@deepseek-ai/dsh-tool-registry-native',useHostBase:true},
        {moduleName:'@deepseek-ai/dsh-tool-web',useHostBase:true},
      ]}];
    }
  };
  const ctrl = new AbortController(), state={blocked:false}, seen=[];
  const opts={ctx, childId:agent.id, signal:ctrl.signal, disabled:()=>state.blocked,
    record:(...args)=>seen.push(args),authorize:(_name,args)=>!args.private};
  const attach=()=>ctx.emit('agent/created',{agent});
  const exec=(name='web_search',args={})=>({name,agent,arguments:args});
  const accept=x=>child.tools.checkGuards(x);
  const event=(x,res)=>child.emit('tools/result',x,res);
  return {ctx,child,agent,registry,ctrl,opts,attach,exec,accept,event,seen,state};
}

const ok = {isError:false,meta:{truncated:false,sources:[{url:'https://example.com/'}]}};
const read = {isError:false,meta:{truncated:true,statusCode:200,url:'https://example.org/'}};
test('public research eligibility excludes accounts, consequential actions and personal sources',()=>{
  for(const text of ['Проверь в интернете официальное название RFC 9110.',
    'Проверь в интернете по официальному сайту IETF, когда опубликован RFC 9110. Не меняй никаких файлов.',
    'Проверь в интернете. Ответь названием и одной прямой ссылкой на публичный сайт.',
    'Прочитай на сайте производителя описание.', 'Check the official name online.',
    'Открой в интернете https://www.iana.org/domains/reserved через web_fetch.']) assert.ok(isPublicLookup(text),text);
  for(const text of ['Открой в браузере https://example.com','Найди в интернете адрес и отправь его',
    'Сверь на сайте данные из личного кабинета','Проверь официальный сайт в моём браузере','Сверь на сайте данные о моих билетах',
    'Read https://example.com and update the file','Открой https://example.com/?key=q',
    'Найди на сайте данные через bot_browser','Проверь в интернете, что я писал в Telegram',
    'Read https://example.com using my login','Проверь личную почту','Проверь в интернете и запиши в чат',
    'Найди комментарии в проекте на сайте','Найди в интернете '+('x'.repeat(722))])assert.equal(isPublicLookup(text),false,text);
});

test('missing policy services, disabled search and broken presets never dispatch a full worker',async()=>{
  for(const change of [
    f=>delete f.ctx.on, f=>delete f.ctx.tools.guard, f=>delete f.ctx.tools.checkGuards, f=>delete f.registry.resolve,
    f=>delete f.registry.inspectCompositions, f=>f.registry.resolve=()=>({id:'other'}),
    f=>f.registry.resolve=id=>({id,broken:{}}), f=>f.state.blocked=true,
  ]){
    const f=fixture(); change(f);
    await assert.rejects(restrictResearch(f.opts),/enforcement_unavailable/);
    assert.equal(f.ctx.count('agent/created'),0);
  }
});
test('a different composition, leaked services or an extra tool block agent creation',async()=>{
  for(const change of [
    f=>f.registry.inspectCompositions=()=>[], f=>delete f.child.tools.guard, f=>delete f.child.on,
    f=>f.child.tools.getAll=()=>[{name:'read'}], f=>f.child.tools.guard=()=>undefined,
    f=>f.registry.inspectCompositions=()=>[{id:'other'}],
    f=>{const [r]=f.registry.inspectCompositions(f.child);r.leakedServices.push('other');f.registry.inspectCompositions=()=>[r];},
    f=>{const [r]=f.registry.inspectCompositions(f.child);r.modules[0].useHostBase=false;f.registry.inspectCompositions=()=>[r];},
    f=>{const [r]=f.registry.inspectCompositions(f.child);r.modules.push({moduleName:'other'});f.registry.inspectCompositions=()=>[r];},
  ]){
    const f=fixture(),scope=await restrictResearch(f.opts);change(f);
    assert.throws(f.attach,/enforcement_unavailable/);
    assert.equal(scope.verified(),false);
    scope.close();
    assert.equal(f.ctx.count('agent/created'),0);
  }
});
test('web results are correlated to a single registered invocation and success survives no revocation',async()=>{
  const f=fixture(),scope=await restrictResearch(f.opts);
  f.ctx.emit('agent/created',{agent:{id:'sibling'}});
  f.attach();
  assert.throws(f.attach,/enforcement_unavailable/);
  const ask=f.exec();
  for(const invalid of [f.exec('mcp__mcp__call'),f.exec('write'),f.exec('run_code'),f.exec('read'),
    f.exec('web_search',{private:true}), f.exec('web_fetch',{private:true}),f.exec('web_other'),
    {...ask,agent:{id:'sibling'}}])assert.equal(f.accept(invalid)?.reason,'research_web_only');
  f.event(ask,ok);
  assert.equal(scope.verified(),false);
  assert.equal(f.accept(ask),undefined);
  assert.equal(f.accept(ask),undefined);
  f.event({...ask},ok);
  assert.equal(scope.verified(),false);
  f.event(ask,ok);f.event(ask,ok);
  assert.equal(scope.verified(),true);
  assert.equal(f.seen.length,1);
  assert.equal(f.seen[0][0],'web_search');
  f.state.blocked=true;
  assert.equal(scope.verified(),false);
  assert.ok(f.accept(f.exec('web_fetch')));
  f.state.blocked=false;f.ctrl.abort();
  assert.equal(scope.verified(),false);
  assert.ok(f.accept(f.exec('web_search')));
  scope.close();assert.ok(f.accept(ask));
});
test('no links, tool errors and non-success HTTP statuses never count as a verified result',async()=>{
  const f=fixture(),scope=await restrictResearch(f.opts);
  f.child.tools.getAll=()=>[];
  f.attach();
  const invalid=[
    ['web_fetch',ok], ['web_search',read], ['web_search',{...ok,isError:true}],['web_search',{}],
    ['web_search',{isError:false,meta:{sources:[],truncated:true}}],
    ['web_search',{isError:false,meta:{sources:[{url:'about:blank'}],truncated:false}}],
    ['web_search',{isError:false,meta:{sources:[{url:'https://test:marker@example.com'}],truncated:false}}],
    ...[301,403,404,429,500,'200'].map(v=>['web_fetch',{...read,meta:{...read.meta,statusCode:v}}])
  ];
  for(const [name,value] of invalid){
    const e=f.exec(name);
    assert.equal(f.accept(e),undefined);f.event(e,value);
    assert.equal(scope.verified(),false);
  }
  assert.equal(f.seen.length,invalid.length);assert.ok(f.seen.every(r=>!r[2]));
  const e=f.exec('web_fetch');f.accept(e);f.event(e,read);
  assert.equal(scope.verified(),true);
  assert.equal(f.seen.at(-1)[0],'web_fetch');assert.equal(f.seen.at(-1)[2],true);
  scope.close();
});

test('isolated DSH research retains usage, requires a completed child and accounts for denied or absent sources',async()=>{
  for (const kind of ['read','skip','empty','aborted','no-scope','dry-run']) {
    const f=fixture();
    const services={features:{performance:createPerformance({})}};
    const route={provider:'deepseek-official',model:'deepseek-flash'};
    const bot=validateBotManifest({id:'dot',name:'Test',status:'active'});
    bot.modelRouting.pinnedRoute=route;bot.capabilities.browser.mode='local_agent_chrome';
    let n=0;
    f.ctx.subagents={startActivation:({childId,agentPreset})=>{
      n++;
      assert.equal(agentPreset,'proactive-web-research');assert.ok(childId);
      f.agent.id=childId;f.attach();
      if(kind!=='skip'){
        const e=f.exec('web_fetch',{url:'https://example.org/'});
        f.ctx.emit('tools/pre-execute',e,()=>{});
        assert.equal(f.ctx.tools.checkGuards(e),undefined);assert.equal(f.accept(e),undefined);
        f.event(e,kind==='empty'?{isError:true}:read);
      }
      return { childId,result: Promise.resolve({stopReason:kind==='aborted'?'stopped':'completed',
        output:[{type:'text',text:'Declared complete'}],usage:{inputTokens:40,outputTokens:20}}) };
    }};
    if(kind==='no-scope')delete f.registry.inspectCompositions;
    const runner=new BotRunner({ctx:f.ctx,servicesRef:services,modelRouter:new ModelRouter()});
    const invoke=()=>runner.invokeIsolatedWorker({bot,route,parent:{id:'parent'},runId:'demo',
      purpose:'lane',webRequired:true,readOnly:true,dryRun:kind==='dry-run',prompt:'Проверь в интернете'});
    if(['no-scope','dry-run'].includes(kind)) {
      await assert.rejects(invoke(),/enforcement_unavailable/);assert.equal(n,0);
    }else if(kind==='aborted')await assert.rejects(invoke(),/did not complete/);
    else{
      const out=await invoke();
      assert.equal(out.webRequested,kind!=='skip');assert.equal(out.webVerified,kind==='read');
      assert.equal(out.tokensIn,40);assert.equal(out.tokensOut,20);
      assert.equal(out.toolCallCount,kind==='skip'?0:1);
      const snap=services.features.performance.snapshot();
      assert.equal(snap.timings.webFetch.count,Number(kind==='read'));
      assert.equal(snap.timings.webFetch.failed,Number(kind==='empty'));
      assert.ok(!JSON.stringify(snap).includes('example.org'));
    }
    assert.equal(f.ctx.count('agent/created'),0);assert.equal(f.ctx.count('tools/pre-execute'),0);
  }
});
test('late sources after reset and arbitrary telemetry dimensions are ignored',()=>{
  const p=createPerformance({}), first=p.begin('worker');
  first.source('web_fetch',7,true); first.source('web_search',10,false);
  first.source('other',10,false);
  assert.equal(p.snapshot().timings.webFetch.count,1);assert.equal(p.snapshot().timings.webSearch.failed,1);
  p.reset();first.source('web_search',100,true);first.end({ok:true});
  assert.equal(p.snapshot().timings.webSearch.count,0);
  const second=p.begin('lane');second.end({ok:true,usageIncomplete:true,usage:{inputTokens:1,outputTokens:1}});
  assert.equal(p.snapshot().byRole[0].incomplete,1);
});

test('optional runtime context is trimmed only inside the admitted child',async()=>{
  const f=fixture();
  let childCalls=0,rootCalls=0;
  f.child.systemPrompt={suppressRuntimeContext(){ childCalls++; }};
  f.ctx.systemPrompt={suppressRuntimeContext(){ rootCalls++; }};
  const scope=await restrictResearch(f.opts);
  f.ctx.emit('agent/created',{agent:{id:'another',ctx:f.child}});
  assert.equal(childCalls,0);
  f.attach();assert.equal(childCalls,1);assert.equal(rootCalls,0);
  scope.close();
});

test('exclusive owner lookup applies to admission and receipts, not only to a prompt', async () => {
  for (const [request, expected] of [
    ['Открой в интернете https://example.org/ через web_fetch. Не используй другие инструменты.', 'web_fetch'],
    ['Проверь в интернете через web_search. Не используй другие инструменты!', 'web_search'],
    ['Проверь в интернете только через web_search.', 'web_search'],
    ['Open https://example.org/ using web_fetch. Do not use any other tools.', 'web_fetch'],
    ['Find the official title online. Use only web_search.', 'web_search'],
    ['Look up public data online via web_search. No other tools.', 'web_search'],
  ]) {
    const f=fixture(),scope=await restrictResearch({...f.opts, ownerRequest:request});
    f.attach();
    const wrong=f.exec(expected==='web_fetch'?'web_search':'web_fetch');
    assert.equal(f.accept(wrong)?.reason, 'research_web_only');
    f.event(wrong,expected==='web_fetch'?ok:read);
    assert.equal(scope.verified(),false);
    assert.equal(f.seen.length,0);
    const permitted=f.exec(expected, {url:'https://example.org/'});
    assert.equal(f.accept(permitted), undefined);
    f.event(permitted,expected==='web_fetch'?read:ok);
    assert.equal(scope.verified(),true);
    assert.equal(f.seen.length,1);
    scope.close();
  }
  for(const request of ['Search online using web_search and then read the result.', 'Используй только web_search и web_fetch.']){
    const f=fixture(),scope=await restrictResearch({...f.opts,ownerRequest:request});f.attach();
    for(const name of ['web_search','web_fetch'])assert.equal(f.accept(f.exec(name)),undefined);
    scope.close();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { factorySkill,registerPlanner } from '../core/agent/planner.js';
test('skill is packaged, provider is discoverable only while live and requests review',async()=>{
  let listener,request;
  const shutdown=new AbortController();
  const off=registerPlanner({on(name,fn){assert.equal(name,'workflow/resolve-planner');listener=fn;return ()=>{listener=null}}},{
    shutdown, startOrchestratedRun(input){request=input;return {id:'af-real'}},getRun(){return {status:'planning',private:'excluded'}}
  });
  const provider=listener();
  assert.equal(listener('other'),undefined);
  assert.equal(provider.skill,factorySkill.name);
  assert.match(factorySkill.content,/factory_inspect/);
  assert.deepEqual(await provider.plan({objective:'verify',criteria:['test'],approvalMode:'auto'}),{runId:'af-real'});
  assert.equal(request.approvalMode,'review');
  assert.equal(request.awaitCompletion,false);
  assert.deepEqual(provider.inspect('af-real'),{status:'planning'});
  shutdown.abort();
  assert.equal(listener(),undefined);
  await assert.rejects(provider.plan({objective:'verify'}),/stopped/);
  off();
  assert.equal(listener,null);
});

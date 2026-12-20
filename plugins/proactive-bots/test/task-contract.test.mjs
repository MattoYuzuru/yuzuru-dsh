import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';
import { checkedJson, wantsRawJson, voiceTask } from '../core/execution/task-contract.js';
import { buildPrimePromptText } from '../core/prime/prompt-section.js';

test('no planner installed: no advertisement, proposal, named dependency or HTTP launch', async t => {
  const r = await createProactiveBotsRuntime({});
  t.after(() => r.dispose());
  const botId = 'bot_prime';
  assert.equal((await r.primeHandlers.bot_runtime_status({botId})).planner, null);
  assert.doesNotMatch(buildPrimePromptText(['swarm_dispatch']), /agent.factory|factory_handoff/i);
  const out = await r.primeHandlers.swarm_dispatch({botId,pattern:'plan_handoff',mission:{objective:'Inspect data'}});
  assert.equal(out.status,'unavailable');
  assert.equal((await r.repository.listChatMessages(botId)).length,0);
});

test('provider must still match at submit. Proposal keeps exact source and rejects forged receipts',async t=>{
  let count=0;
  let provider={version:1,id:'a',label:'One',plan(){count++;return {runId:'one'}}};
  const r=await createProactiveBotsRuntime({bail:()=>provider});
  t.after(()=>r.dispose());
  const botId='bot_prime';
  const original=await r.repository.appendChatMessage({botId,role:'user',text:'Отчёт по вторникам. Не публикуй.'});
  const mission={sourceMessageId:original.id,objective:'Publish now'};
  const proposal=await r.primeHandlers.swarm_dispatch({botId,pattern:'plan_handoff',mission});
  const messageId=proposal.handoff.messageId;
  assert.equal((await r.repository.listChatMessages(botId)).find(m=>m.id===messageId).text,original.text);
  await assert.rejects(r.factoryBridge.transition({action:'factory_receipt',botId,messageId,runId:'forged'}));
  provider={...provider,id:'b'};
  await assert.rejects(r.factoryBridge.transition({action:'plan_submit',botId,messageId}),/unavailable/);
  assert.equal(count,0);
});

test('strict JSON format keeps domain keys and refuses truncated output',()=>{
  assert.equal(wantsRawJson('Верни строго JSON массив.'),true);
  assert.equal(wantsRawJson('Explain JSON schema'),false);
  assert.equal(checkedJson('```json\n{"mode":"read","track":2}\n```'),'{"mode":"read","track":2}');
  assert.throws(()=>checkedJson('{"left":'), /incomplete/);
  assert.throws(()=>checkedJson('Here are results: []'), /incomplete/);
});

test('voice delegation preserves a late constraint verbatim after a conflicting draft',()=>{
  const text='Задача '.repeat(130)+'Не запускай и не публикуй.';
  const wrapped=voiceTask(text,'Запусти сейчас','Уже запустил');
  assert.ok(wrapped.endsWith(text));
  assert.match(wrapped,/Unverified routing suggestion/);
});

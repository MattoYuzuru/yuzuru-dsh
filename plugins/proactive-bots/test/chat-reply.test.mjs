import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';

const botId = 'bot_prime';
const trigger = (r, body) => r.http.handleBots(new Request('http://dsh.internal/api/proactive-bots/bots', {
  method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride: 'Что здесь важно?', ...body }),
}));

for (const async of [false, true]) {
  test('Reply survives HTTP, storage and actual fast model input, async=' + async, async () => {
    const seen = [];
    const r = await createProactiveBotsRuntime({}, {}, { fastChatInvoker: async args => {
      seen.push(args); return '{"mode":"direct"}\nОтвет';
    } });
    try {
      const row = await r.repository.appendChatMessage({ botId, role: 'assistant', text: 'Тема: московское время, точное время.' });
      for (let i = 0; i < 17; i++) await r.repository.appendChatMessage({ botId, role: 'user', text: 'Обсуждение ' + i });
      const replyTo = { messageId: row.id, quote: 'московское время', role: 'user', unexpected: true };
      const response = await trigger(r, { replyTo, async });
      const payload = await response.json();
      assert.equal(response.status, async ? 202 : 200, JSON.stringify(payload));
      const saved = (await r.repository.listChatMessages(botId)).find(x => x.text === 'Что здесь важно?');
      assert.deepEqual(saved.metadata.replyTo, {messageId: row.id, quote: replyTo.quote, role: 'assistant'});
      assert.equal(payload.userMessage.id, saved.id);
      for (let i=0; i<100 && !seen.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(seen.length, 1);
      assert.match(seen[0].prompt, /московское время/);
      assert.doesNotMatch(seen[0].system, /московское время/);
      assert.ok(seen[0].prompt.endsWith(saved.text));
      for (let i=0; i<100 && !(await r.repository.listChatMessages(botId)).some(m=>m.text==='Ответ');i++) await new Promise(resolve => setTimeout(resolve,5));
      assert.ok((await r.repository.listChatMessages(botId)).some(m=>m.text==='Ответ'));
    } finally { await r.dispose(); }
  });
}
test('Cross-chat, forged, empty, missing, oversized or malformed reply targets do not start a run', async () => {
  let n = 0;
  const r = await createProactiveBotsRuntime({}, {}, {fastChatInvoker: async () => {n++;}});
  try {
    const other = await r.repository.appendChatMessage({botId: 'another', text: 'outside'});
    const orig = await r.repository.appendChatMessage({botId, text: 'a'.repeat(800)});
    for (const async of [true,false]) for (const replyTo of [
      {messageId: other.id,quote:'outside'}, {messageId:orig.id,quote:'fake'}, {messageId:orig.id,quote:''},
      {messageId:'missing',quote:'abc'}, {messageId:orig.id,quote:'a'.repeat(501)}, {messageId:orig.id,quote:'\ud800'},
    ]) assert.equal((await trigger(r,{replyTo,async})).status,400);
    assert.equal(n,0);
    assert.ok(!(await r.repository.listChatMessages(botId)).some(m=>m.text==='Что здесь важно?'));
  } finally { await r.dispose(); }
});
test('Reply reaches deep worker and never steers unrelated active lanes', async () => {
  let steered = false;
  const prompts = [];
  const r = await createProactiveBotsRuntime({}, {}, { workerInvoker: async ({ prompt }) => {
    prompts.push(prompt); return {bodyMarkdown:'Готово',summary:'Готово'};
  }});
  try {
    const orig = await r.repository.appendChatMessage({botId,role:'assistant',text:'Первый вывод'});
    r.laneManager.hasActiveGroup = () => true;
    r.laneManager.tryHandleMidFlightSteering = async () => {steered = true;return {handled:true};};
    const res = await trigger(r,{async:true,replyTo:{messageId:orig.id,quote:'вывод'}});
    assert.equal(res.status,202);
    for(let i=0;i<100 && !prompts.length;i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(steered,false);
    assert.match(prompts[0],/вывод/);
  } finally { await r.dispose(); }
});

test('expired file, empty reply, and failed steering cannot become scheduled runs', async t => {
  const r=await createProactiveBotsRuntime({});
  t.after(()=>r.dispose());
  let calls=0;
  r.botRunner.executeTick=async()=>{calls++;return {}};
  await assert.rejects(r.primeHandlers.bot_trigger_now({botId,replyTo:{messageId:'stale',quote:'abc'}}));
  for (const async of [false,true]) {
    const bad=await trigger(r,{async,promptOverride:'',attachments:[{id:'expired'}]});
    assert.ok(bad.status>=400);
    r.laneManager.hasActiveGroup=()=>true;
    r.laneManager.tryHandleMidFlightSteering=async()=>({handled:true,kind:'cancel',result:{ok:true}});
    const cancel=await trigger(r,{async,promptOverride:'отмени все потоки'});
    assert.equal((await cancel.json()).steered,true);
    r.laneManager.tryHandleMidFlightSteering=async()=>{throw Error('interrupted')};
    const failed=await trigger(r,{async,promptOverride:'отмени все потоки'});
    assert.ok(failed.status>=400);
  }
  assert.equal(calls,0);
});

test('abort must match both bot and run identifiers', async t=>{
  const r=await createProactiveBotsRuntime({});
  t.after(()=>r.dispose());
  const ctrl=new AbortController();
  r.killSwitch.registerRunController('protected','other',ctrl);
  const mismatch=await trigger(r,{action:'abort_run',runId:'protected'});
  assert.deepEqual((await mismatch.json()).abortedRuns,[]);
  assert.equal(ctrl.signal.aborted,false);
  const stop=await trigger(r,{action:'abort_run',botId:'other',runId:'protected'});
  assert.deepEqual((await stop.json()).abortedRuns,['protected']);
  assert.equal(ctrl.signal.aborted,true);
});

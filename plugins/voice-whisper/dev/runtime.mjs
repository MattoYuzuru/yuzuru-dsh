#!/usr/bin/env node
import path from 'node:path';
// Development adapter to the application's EXISTING loopback Cordis inspector.
// No browser tokens/cookies/profile files; only allowlisted plugin operations.
const [action, value] = process.argv.slice(2);
const discovery = await fetch('http://127.0.0.1:9230/json/list', { signal: AbortSignal.timeout(5000) });
if (!discovery.ok) throw new Error(`Inspector discovery: HTTP ${discovery.status}`);
const target = (await discovery.json()).find(t => t.title === 'DeepSeek Harness Host');
if (!target?.webSocketDebuggerUrl?.startsWith('ws://127.0.0.1:9230/')) throw new Error('Existing loopback Host inspector unavailable');
const socket = new WebSocket(target.webSocketDebuggerUrl);
const pending = new Map(); let sequence = 0;
const group = `voice-whisper-development-${process.pid}-${Date.now()}`;
await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
socket.addEventListener('message', ({ data }) => { const message = JSON.parse(data); const request = pending.get(message.id); if (!request) return; pending.delete(message.id); clearTimeout(request.timer); message.error ? request.reject(new Error(JSON.stringify(message.error))) : request.resolve(message.result); });
function call(method, params = {}) { return new Promise((resolve, reject) => { const id = ++sequence; const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, action === 'install' ? 180000 : 25000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); }
try {
  const { root } = await call('DOM.getDocument', { depth: 3 });
  const node = root.children?.find(n => n.nodeName === 'HOST')?.children?.[0];
  if (!node) throw new Error('Host Context unavailable');
  const { object } = await call('DOM.resolveNode', { nodeId: node.nodeId, objectGroup: group });
  let fn, values;
  if (action === 'query') {
    fn = 'function(query,id){return this.get("cordisInspect").query(query.platform,query.provider,query.method,query.input,this.get("agents")?.get(id),new AbortController().signal)}'; values = [JSON.parse(value), process.env.DSH_SESSION_ID];
  } else if (action === 'install') {
    const allowed = path.resolve(import.meta.dirname, '..');
    if (value !== allowed) throw new Error('Only this workspace plugin can be installed');
    fn = 'function(spec){return this.get("pluginManager").installBundle(spec,{enabled:true,requestId:"voice-whisper-install-v1"})}'; values = [allowed];
  } else if (action === 'enable' || action === 'disable') {
    fn = 'function(enabled){return this.get("pluginManager").setBundleEnabled("@local/dsh-voice-whisper",enabled)}'; values = [action === 'enable'];
  } else if (action === 'publish') {
    fn = 'async function(){const service=this.get("localVoice");if(!service)throw new Error("localVoice not mounted");const status=await service.status({});const qLen=Array.isArray(service.api.engine.queue)?service.api.engine.queue.length:(service.api.engine.queue?.queue?.length??0);if(status.activeJobs.length||service.api.engine.active||qLen)throw new Error("Refusing to reload while voice or analysis work is active");const result=await this.get("pluginManager").setBundleEnabled("@local/dsh-voice-whisper",true);return {...result,...(result.application==="applied"?{clientRevision:this.get("clientModules").rebuilt("@local/dsh-voice-whisper")}: {})}}'; values = [];
  } else if (action === 'status') {
    fn = 'function(){const service=this.get("localVoice");if(!service)throw new Error("localVoice not mounted");return service.status({})}'; values = [];
  } else if (action === 'plugin-state') {
    fn = 'async function(){const rows=await this.get("pluginManager").listBundles();return rows.filter(row=>row.name==="@local/dsh-voice-whisper"||row.packageName==="@local/dsh-voice-whisper")}'; values = [];
  } else if (action === 'version') {
    fn = 'async function(){const bundle=(await this.get("pluginManager").listBundles()).find(row=>row.name==="@local/dsh-voice-whisper");return {version:bundle?.version,enabled:bundle?.enabled,error:bundle?.error??null}}'; values = [];
  } else if (action === 'correction-contract') {
    fn = 'async function(){try{await this.get("localVoice").dispatch("localVoice/feedback",{sessionId:"voice-ui-contract-nonexistent",expectedProjectId:"contract-probe",before:"добавь кордис сюда",after:"добавь Cordis сюда",expectedRevision:0,requestId:"contract-probe"},new AbortController().signal,{kind:"ui"});return {unexpectedSuccess:true}}catch(error){return {code:error.code,message:error.message}}}'; values = [];
  } else if (action === 'unloaded-session-contract') {
    // Non-inference probe: a verified project must survive an unloaded session; the invalid WAV stops before whisper-cli.
    fn = 'async function(){const service=this.get("localVoice");const project=(await service.status({})).projects[0];try{await service.dispatch("localVoice/transcribe",{sessionId:"voice-ui-contract-unloaded",expectedProjectId:project.id,audioBase64:"AAAA"},new AbortController().signal,{kind:"ui"});return {unexpectedSuccess:true}}catch(error){return {code:error.code,message:error.message}}}'; values = [];
  } else if (action === 'speech-status') {
    fn = 'function(){return this.get("speechToText").snapshot()}'; values = [];
  } else if (action === 'client-graph') {
    fn = 'function(){const modules=this.get("clientModules");return {entries:modules.graph().entries.filter(row=>["@local/dsh-voice-whisper","@deepseek-ai/dsh-experimental-client-ui-voice-input"].includes(row.id)),clientPath:modules.clientPath("@local/dsh-voice-whisper")}}'; values = [];
  } else if (action === 'route-smoke') {
    fn = 'async function(){const connection=this.get("connection");const handler=connection.createSharedFetchHandler("/api");const request=()=>new Request("http://127.0.0.1:64943/api/localVoice/status",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({type:"client-request",rpcId:"voice-status-verification",method:"localVoice/status",payload:{}})});const owner=await handler.fetch(request(),connection.browserPeer);const body=await owner.json();const denied=await handler.fetch(request(),{principal:{kind:"verification-non-owner"}});return {ownerStatus:owner.status,rpcId:body.rpcId,ok:body.result?.ok,engineReady:body.result?.value?.engine?.ready,language:body.result?.value?.settings?.language,hotkey:body.result?.value?.settings?.hotkey,modelsCount:body.result?.value?.models?.length??0,nonOwnerStatus:denied.status}}'; values = [];
  } else throw new Error('Usage: runtime.mjs query JSON | install ABS_PLUGIN | status | plugin-state | speech-status');
  const result = await call('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: fn, arguments: values.map(v => ({ value: v })), awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  console.log(JSON.stringify(result.result?.value ?? result.result, null, 2));
} finally {
  await call('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => {});
  for (const request of pending.values()) clearTimeout(request.timer);
  socket.close();
}

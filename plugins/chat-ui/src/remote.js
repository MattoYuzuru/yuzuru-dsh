// Only the fingerprint and the address cross the transport during hydration.
// The Host re-derives both from a committed assistant event.
export async function connectWidget(key, lang, code, request=fetch) {
  const scope=JSON.parse(key)
  const bytes=new TextEncoder().encode(code.trim().replace(/\r\n/g,'\n'))
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('')
  async function send(payload) {
    const response=await request('/api/intelligent-ui',{
      method:'POST',headers:{'content-type':'application/json','x-intelligent-ui':'1'},
      cache:'no-store',signal:AbortSignal.timeout(10000),
      body:JSON.stringify({scope,lang,digest,...payload})
    })
    if(!response.ok)throw Error('Host не подтвердил действие. Обновите страницу для сверки.')
    return (await response.json()).value
  }
  if(lang==='dsh-ui' && JSON.parse(code)?.template==='cinema')
    return {cinema:(method,args)=>send({action:'cinema',method,args})}
  const loaded=await send({action:'load'})
  let revision=loaded.revision
  let busy=false
  const draft={state:loaded.data,save:change,clear:()=>change(null),get busy(){return busy}}
  async function change(data) {
    if(busy)throw Error('Дождитесь сохранения.')
    busy=true
    try {
      const snapshot=structuredClone(data)
      const result=await send({action:'save',revision,data})
      if(result.conflict)throw Error('Другое окно изменило данные. Обновите страницу, чтобы загрузить новую версию.')
      revision=result.revision
      draft.state=snapshot??{}
      return true
    } finally {busy=false}
  }
  return {draft}
}

import { guidance } from '../prompt.js'

// Agent Hub 0.3.2 exposes this public client action. No background writes. The
// other delegation fields are deliberately left to Hub's merge on the Host.
const marker='[Intelligent UI · DSH]'
const end='[/Intelligent UI · DSH]'
import {guidance as guidanceV01} from '../prompt-legacy.js'
import {guidance as guidanceV02} from '../prompt-0-2.js'
import {guidance as guidanceV030} from '../prompt-0-3-0.js'
const legacySections=[guidanceV01+'\n'+end, guidanceV02, guidanceV030]
const knownSections=[guidance, ...legacySections]
export function planHubChange(snapshot,enable){
  const d=snapshot?.delegation
  if(snapshot?.writable!==true||typeof d?.instructions!=='string')throw Error('Нет доступа к настройкам Agent Hub.')
  if(enable&&(!d.enabled||!d.shareWithExternalOrchestrators))throw Error('В Agent Hub выключена передача контекста внешним агентам. Настройки не изменены.')
  const old=d.instructions
  const section=knownSections.find(candidate=>old===candidate||old.endsWith('\n\n'+candidate))
  const attached=Boolean(section)
  if(!attached&&(old.includes(marker)||old.includes(end)))throw Error('Инструкции изменены вручную. Проверьте раздел делегирования в Agent Hub.')
  if(enable){
    if(attached&&section!==guidance)return {before:old,after:old.slice(0,-section.length)+guidance}
    if(attached)return null
    return {before:old,after:(old?old+'\n\n':'')+guidance}
  }
  if(!attached)return null
  return {before:old,after:old===section?'':old.slice(0,Math.max(0,old.length-section.length-2))}
}
export async function changeHub(enable,request=fetch) {
  async function read(init={}){
    const res=await request('/api/agent-hub',{cache:'no-store',signal:AbortSignal.timeout(15000),...init})
    if(!res.ok)throw Error('Agent Hub недоступен. Проверьте, включён ли плагин.')
    const {writable,delegation}=await res.json()
    return {writable,delegation}
  }
  const plan=planHubChange(await read(),enable)
  if(!plan)return 'Изменений нет.'
  const current=await read()
  if(planHubChange(current,enable)?.before!==plan.before)throw Error('Настройки изменились в другом окне. Проверьте их ещё раз.')
  try{
    await read({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'update-delegation',delegation:{instructions:plan.after}})})
  }catch{ /* Reload may cut off the response. Read the resulting state, never retry a write here. */ }
  const actual=await read().catch(()=>null)
  if(actual?.delegation?.instructions!==plan.after)throw Error('Изменение не подтверждено. Проверьте инструкции в Agent Hub.')
  return enable?'Инструкция добавлена. Откройте новую сессию.':'Инструкция удалена. Начните новую сессию.'
}

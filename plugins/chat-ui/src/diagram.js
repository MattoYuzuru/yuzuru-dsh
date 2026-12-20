import {showDiagram} from './diagram-view.js'

// The engine is supplied as text at build time. Never interpolate diagram data
// into the isolated frame's HTML. Transfer it over a private MessageChannel.
export function validateDiagram(input) {
  if (typeof input !== 'string' || input.length > 12000 || input.split(/\r?\n/).length > 180)
    throw Error('Сократите схему до 180 строк и 12 000 знаков.')
  const source = input.trim().replace(/^(?:%%(?!\{)[^\n]*\n\s*)+/, '')
  if (!/^(?:graph|flowchart|sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|classDiagram|mindmap|timeline)\b/i.test(source))
    throw Error('Неизвестный вид диаграммы.')
  if (/%%\s*\{|(?:^|\n)\s*---\s*(?:\n|$)|<\/?[a-z!][^>]*>|(?:^|[;\n])\s*(?:click|href|classDef|linkStyle|style|callback|links?)\s+|(?:https?|javascript|file|vbscript):|data:(?:[\w.+-]+\/[\w.+-]+|;|,)|url\s*\(|@\{|@import|::icon\(/i.test(source))
    throw Error('Доступны только схемы без ссылок, HTML и директив.')
  if(/^gantt\b/i.test(source) && /(?:^|[;\n])\s*(?:tickInterval|excludes|includes)\b/i.test(source))
    throw Error('Для диаграммы Ганта используйте автоматическую шкалу и календарные дни.')
  const statements=source.split(/[;\n]/).filter(s=>s.trim()&&!s.trim().startsWith('%%'))
  if(statements.length>160 || (source.match(/\bsubgraph\b/gi)||[]).length>18 ||
     (source.match(/&/g)||[]).length>16 || (source.match(/\S+/g)||[]).length>1100)
    throw Error('Разбейте схему на несколько небольших частей.')
  if ((source.match(/--|==|\.->|~~~|\+\+|\[|\{|\(/g) || []).length > 500) throw Error('Слишком сложная схема.')
  return source
}
let shell
function frameSource() {
  return shell ??= '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><body><script>' + __MERMAID_SOURCE__ + '<' + '/script>'
}
let running = 0
const queue = new Set()
function startNext() {
  while (running < 2 && queue.size) {
    const next = queue.values().next().value
    queue.delete(next)
    running++
    next()
  }
}
function renderDiagram(root, code, dark, complete) {
  let cancel
  const run = () => {
    const frame=root.ownerDocument.createElement('iframe')
    frame.setAttribute('sandbox','allow-scripts')
    frame.setAttribute('aria-hidden','true')
    frame.setAttribute('title','Изолированный рендер')
    frame.style.cssText='position:fixed;inset:auto auto 0 -5000px;width:1200px;height:720px;visibility:hidden;pointer-events:none;border:0'
    const channel=new MessageChannel()
    let done=false, primary
    const finish = (vertical, cancelled=false) => {
      if(done) return
      done=true
      clearTimeout(timer)
      channel.port1.close()
      frame.remove()
      --running
      queueMicrotask(startNext)
      if(!cancelled)complete(primary,vertical)
    }
    // A failed or timed-out optional layout must not discard a valid SVG.
    const timer=setTimeout(()=>finish(),12000)
    cancel=()=>finish(null,true)
    channel.port1.onmessage=({data})=>{
      if(data.original)primary=data
      if(!data.pending)finish(data.vertical)
    }
    frame.onload=()=>{if(!done)frame.contentWindow.postMessage({code,dark},'*',[channel.port2])}
    frame.srcdoc=frameSource()
    root.append(frame)
  }
  queue.add(run)
  startNext()
  return ()=>{queue.delete(run);cancel?.()}
}

export function mountDiagram(root, input, ctx) {
  const code = validateDiagram(input)
  const status = root.ownerDocument.createElement('div')
  status.textContent='Строим схему…'
  status.setAttribute('role','status')
  status.style.cssText='padding:20px;font-size:14px;opacity:.8'
  root.append(status)
  let cancel, dispose, observer, dead=false
  function enqueue(){
    if(dead || cancel)return
    cancel=renderDiagram(root,code,ctx.dark,(primary,vertical)=>{
      if(!primary?.original?.svg || primary.original.svg.length>3500000){
        ctx.fail('Не удалось построить схему. Проверьте синтаксис и размер.')
        return
      }
      dispose=showDiagram(root,ctx,primary,vertical?.svg?.length<=3500000?vertical:null)
    })
  }
  if(typeof IntersectionObserver==='function'){
    observer=new IntersectionObserver(items=>{if(items.some(i=>i.isIntersecting)){observer.disconnect();enqueue()}},{rootMargin:'500px'})
    observer.observe(root)
  }else enqueue()
  return ()=>{dead=true;observer?.disconnect();cancel?.();dispose?.()}
}

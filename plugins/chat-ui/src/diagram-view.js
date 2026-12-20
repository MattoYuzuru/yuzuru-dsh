import {preferVertical} from './diagram-layout.js'

const styles = `
.iu-diagram { contain:inline-size }
.iu-diagram img { display:block; margin:auto; height:auto }
.iu-inline-img { max-width:100%; cursor:zoom-in }
.iu-viewer {
  box-sizing:border-box; width:96vw; height:94dvh; max-width:100%; max-height:100%;
  padding:0; overflow:hidden; color:inherit; font:inherit; border-radius:14px;
  border:1px solid var(--dsw-alias-border-l2,var(--iu-line,#dfe3eb));
  background:var(--dsw-alias-bg-layer-1,var(--iu-layer,#fff));
}
.iu-viewer[open] { display:flex; flex-direction:column }
.iu-viewer::backdrop { background:rgb(0 0 0 / 45%) }
.iu-zoom { display:flex; align-items:center; gap:4px; flex-wrap:wrap; padding:8px; font-variant-numeric:tabular-nums }
.iu-zoom button { min-width:32px; min-height:32px }
.iu-zoom output { min-width:5ch; text-align:center; white-space:nowrap }
.iu-zoom button:last-child { margin-inline-start:auto }
.iu-zoom button:disabled { opacity:.5; cursor:default }
.iu-detail { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; display:flex }
.iu-detail:focus-visible { outline:2px solid currentColor; outline-offset:-2px }
.iu-detail img { flex:none; max-width:none }
`

// Only an explicitly opened dialog owns a pan/zoom viewport. The original
// layout remains available here even if the chat uses a vertical variant.
function createViewer(doc, original, url) {
  const dialog=doc.createElement('dialog')
  dialog.className='iu-viewer'
  dialog.setAttribute('aria-label','Схема Mermaid')
  const toolbar=doc.createElement('div'), detail=doc.createElement('div')
  toolbar.className='iu-zoom'
  detail.className='iu-detail'
  detail.tabIndex=0
  detail.setAttribute('role','region')
  detail.setAttribute('aria-label','Схема в исходной раскладке')
  const image=doc.createElement('img')
  image.alt='Схема Mermaid'
  detail.append(image)
  dialog.append(toolbar,detail)

  let zoom=1, fitted=true
  const button=(text,label,action)=>{
    const b=doc.createElement('button')
    b.type='button'; b.textContent=text; b.title=label; b.setAttribute('aria-label',label)
    b.onclick=action
    toolbar.append(b)
    return b
  }
  const minus=button('−','Уменьшить',()=>scale(zoom/1.25))
  const percent=doc.createElement('output')
  percent.setAttribute('aria-label','Масштаб')
  toolbar.append(percent)
  const plus=button('+','Увеличить',()=>scale(zoom*1.25))
  button('1:1','Натуральная величина',()=>scale(1))
  button('Вписать','Вписать схему целиком',()=>scale(fit(),true))
  button('Закрыть','Закрыть',()=>dialog.close()).autofocus=true
  const fit=()=>Math.min(1,detail.clientWidth/original.width,detail.clientHeight/original.height)
  function scale(value,auto=false){
    // Keep the same point in view when moving from overview to detail.
    const x=(detail.scrollLeft+detail.clientWidth/2)/detail.scrollWidth
    const y=(detail.scrollTop+detail.clientHeight/2)/detail.scrollHeight
    fitted=auto
    const min=Math.min(.5,fit())
    zoom=Math.max(min,Math.min(4,value))
    image.style.width=original.width*zoom+'px'
    image.style.height=original.height*zoom+'px'
    percent.textContent=Math.round(zoom*100)+' %'
    minus.disabled=zoom<=min
    plus.disabled=zoom>=4
    detail.scrollTo(x*detail.scrollWidth-detail.clientWidth/2,y*detail.scrollHeight-detail.clientHeight/2)
  }
  const observer=typeof ResizeObserver==='function' && new ResizeObserver(()=>{
    if(dialog.open && detail.clientWidth && detail.clientHeight)scale(fitted?fit():zoom,fitted)
  })
  function open(){
    if(dialog.open)return
    if(!image.src)image.src=url
    dialog.showModal()
    scale(fit(),true)
    if(observer)observer.observe(detail)
  }
  dialog.onclose=()=>{if(observer && !dialog.open)observer.disconnect()}
  function dispose(){
    if(observer)observer.disconnect()
    if(dialog.open)dialog.close()
  }
  return {dialog,open,dispose}
}

export function showDiagram(root,ctx,{original,repaired},vertical){
  const doc=root.ownerDocument
  const style=doc.createElement('style')
  style.textContent=styles
  const urlFor=({svg})=>URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}))
  const url=urlFor(original)
  const {dialog,open,dispose}=createViewer(doc,original,url)
  const img=doc.createElement('img')
  img.className='iu-inline-img'
  img.alt='Схема Mermaid. Текст доступен в исходнике.'
  img.onclick=open
  const expand=ctx.add('Развернуть',open)
  expand.setAttribute('aria-haspopup','dialog')
  let observer,verticalUrl,loaded=false
  function adapt(width){
    const useVertical=vertical && preferVertical(width,original.width,vertical.width)
    const next=useVertical ? (verticalUrl??=urlFor(vertical)) : url
    if(img.src===next)return
    const size=useVertical?vertical:original
    img.width=Math.ceil(size.width)
    img.height=Math.ceil(size.height)
    img.src=next
  }
  img.onload=()=>{
    if(loaded)return
    loaded=true
    ctx.ready(repaired?'Исправлена запись пунктирной связи.':undefined)
  }
  img.onerror=()=>{
    if(img.src===verticalUrl){vertical=null;adapt(0);return}
    expand.remove()
    observer?.disconnect()
    ctx.fail('Ошибка отображения изображения.')
  }
  root.replaceChildren(style,img,dialog)
  adapt(root.clientWidth)
  if(vertical && typeof ResizeObserver==='function'){
    observer=new ResizeObserver(([entry])=>adapt(entry.contentRect.width))
    observer.observe(root)
  }
  return ()=>{
    observer?.disconnect()
    dispose()
    expand.remove()
    img.onload=img.onerror=null
    URL.revokeObjectURL(url)
    if(verticalUrl)URL.revokeObjectURL(verticalUrl)
  }
}

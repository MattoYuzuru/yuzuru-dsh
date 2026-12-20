// Built into the sandbox only. Both layouts pass through the same SVG checks.
import {repairCrossEdge,verticalLayout} from './diagram-layout.js'

function clean(svg){
  if(svg.length>3500000)throw Error()
  const doc=new DOMParser().parseFromString(svg,'image/svg+xml')
  const node=doc.documentElement
  if(node.localName!=='svg'||doc.querySelector('script,iframe,object,image,embed,a,animate,set,animateTransform,animateMotion'))throw Error()
  for(const n of doc.querySelectorAll('*'))for(const a of [...n.attributes]){
    if(/^on/i.test(a.name)||a.localName==='href'&&!a.value.startsWith('#'))n.removeAttributeNode(a)
  }
  const box=node.viewBox.baseVal
  if(!box || box.width<=0 || box.height<=0 || box.width>20000 || box.height>20000)throw Error()
  node.setAttribute('width',String(box.width))
  node.setAttribute('height',String(box.height))
  node.removeAttribute('style')
  return {svg:new XMLSerializer().serializeToString(node),width:box.width,height:box.height}
}

async function render(code){
  for(let attempt=0; ;attempt++){
    try {
      const {svg}=await mermaid.render('diagram'+attempt,code)
      return {original:clean(svg),source:code}
    }catch(error){
      const next=attempt<4 && repairCrossEdge(code,error)
      if(!next)throw error
      code=next
    }
  }
}

addEventListener('message',async event=>{
  if(event.source!==parent || !event.ports[0])return
  const port=event.ports[0],{code,dark}=event.data
  try {
    mermaid.initialize({startOnLoad:false,securityLevel:'strict',maxTextSize:12000,maxEdges:180,
      suppressErrorRendering:true,htmlLabels:false,flowchart:{htmlLabels:false,curve:'basis',wrappingWidth:200},
      theme:dark?'dark':'base',fontFamily:'system-ui, sans-serif',
      themeVariables:dark?{primaryColor:'#293e64',primaryBorderColor:'#8babfb',lineColor:'#b9cbef',primaryTextColor:'#f6f8ff'}:
        {primaryColor:'#eaf0ff',primaryBorderColor:'#6184df',lineColor:'#64789e',primaryTextColor:'#172f58',secondaryColor:'#e3f7ef',tertiaryColor:'#fff1d2'}})
    const {original,source}=await render(code)
    const vertical=original.width>400 && verticalLayout(source)
    port.postMessage({original,repaired:code!==source,pending:!!vertical})
    if(vertical){
      const {svg}=await mermaid.render('vertical',vertical)
      port.postMessage({vertical:clean(svg)})
    }
  }catch{port.postMessage({error:true})}finally{port.close()}
},{once:true})

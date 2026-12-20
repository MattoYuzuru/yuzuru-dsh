import { build } from 'esbuild'
import { readFile,writeFile,mkdir,readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
process.chdir(fileURLToPath(new URL('../',import.meta.url)))
const read = p=>readFile(p,'utf8')
const browser={bundle:true,platform:'browser',target:'chrome120',minify:true,charset:'utf8',legalComments:'inline'}
const frame=await build({...browser,entryPoints:['src/diagram-frame.js'],format:'iife',write:false})
const engine = await read('node_modules/mermaid/dist/mermaid.min.js')+'\n;'+frame.outputFiles[0].text
if(/<\/script/i.test(engine))throw Error('Unsafe embedded script terminator')
const shared={...browser,define:{__MERMAID_SOURCE__:JSON.stringify(engine)}}
await build({...shared,entryPoints:['src/client.js'],external:['react'],format:'cjs',outfile:'client.js',
  banner:{js:'window.__ModuleLoader__.load({id:"@local/dsh-chat-ui",factory:function(require){var module={exports:{}},exports=module.exports;'},
  footer:{js:'return module.exports;}});'}
})
const notices=[]
const lock=JSON.parse(await read('package-lock.json'))
for(const [folder,pkg] of Object.entries(lock.packages)){
  if(!folder||!pkg.version||folder.includes('esbuild'))continue
  const files=await readdir(folder).catch(()=>[])
  const licences=files.filter(n=>/^(?:license|notice|copyright)(?:[.-]|$)/i.test(n))
  const texts=await Promise.all(licences.map(n=>read(folder+'/'+n).catch(()=>'')))
  notices.push([folder.replace(/^node_modules\//,''),pkg.version,pkg.license,...texts].join('\n'))
}
await writeFile('THIRD_PARTY.txt',notices.join('\n\n-----\n'))
if(!process.argv.includes('--plugin-only')){
  await mkdir('../artifacts/intelligent-ui',{recursive:true})
  const result=await build({...shared,entryPoints:['gallery/main.js'],format:'iife',write:false})
  const css=await read('gallery/style.css')
  const markup=(await read('gallery/index.html')).replace('<link rel="stylesheet" href="style.css">',()=>'<style>'+css+'</style>')
    .replace('<script type="module" src="main.js"></script>','')
    .replace('</body>',()=>'<script>'+result.outputFiles[0].text.replace(/<\/script/gi,'<\\/script')+'</script></body>')
  await writeFile('../artifacts/intelligent-ui/index.html',markup)
}

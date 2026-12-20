import {createServer} from 'node:http'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
const file=fileURLToPath(new URL('../../artifacts/intelligent-ui/index.html',import.meta.url))
const host='127.0.0.1'
const server=createServer(async(req,res)=>{
  if(!['GET','HEAD'].includes(req.method)||req.headers.host!==host+':'+server.address().port||!['/','/index.html','/favicon.ico'].includes(req.url))return res.writeHead(404).end()
  if(req.url==='/favicon.ico')return res.writeHead(204).end()
  try{
    const body=await readFile(file)
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-frame-options':'DENY','x-content-type-options':'nosniff'})
    res.end(req.method==='GET'?body:undefined)
  }catch{res.writeHead(503).end()}
})
server.listen(Number(process.argv[2]||0),host,()=>console.log('http://'+host+':'+server.address().port+'/'))

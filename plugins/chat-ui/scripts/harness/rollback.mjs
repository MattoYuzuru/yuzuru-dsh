// Exercise pnpm via the installed CLI in an empty scratch profile only.
import {spawnSync} from 'node:child_process'
import {mkdtemp,readFile,rm,access} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,dirname,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
const cli='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const home=await mkdtemp(join(tmpdir(),'iu-offline-'))
const profile=join(home,'.dsh/profiles/web')
const archives=fileURLToPath(new URL('../../../artifacts/intelligent-ui/',import.meta.url))
const plugins=process.argv.slice(2)
try{
  for(const name of plugins.length?plugins:['chat-ui']){
    const versions=name==='chat-ui'?['0.1.0','0.2.0']:['0.3.2','0.3.3']
    const pkg='@local/dsh-'+name
    const path=join(profile,'node_modules',pkg,'package.json')
    for(const version of [versions[0],versions[1],versions[0],versions[1],null]){
      const op=version?['add','--offline',resolve(archives,'local-dsh-'+name+'-'+version+'.tgz')]:['remove',pkg]
      const child=spawnSync(cli,['plugin','--profile','web',...op],{env:{HOME:home,DSH_HOME:join(home,'.dsh'),DSH_TELEMETRY_DISABLED:'1',PATH:dirname(process.execPath)+':/usr/bin:/bin'},cwd:home,encoding:'utf8',timeout:45000})
      if(child.status!==0)throw Error('CLI '+op[0]+' failed: '+(child.stderr.match(/ERR_[A-Z_]+/g)??[child.status]).join(','))
      if(version)assert.equal(JSON.parse(await readFile(path,'utf8')).version,version)
      else await assert.rejects(access(path),{code:'ENOENT'})
      console.log(pkg,version??'removed')
    }
  }
}finally{await rm(home,{recursive:true,force:true})}

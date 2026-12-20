import { spawn, spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const appCli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const [archive, cli = appCli, hubArchive] = process.argv.slice(2)
if (!archive) {
  console.error('Usage: node scripts/harness/launch.mjs /path/to/chat-ui.tgz [dsh-cli]')
  process.exit(2)
}

const root = await mkdtemp(join(tmpdir(), 'dsh-chat-ui-'))
const home = join(root, 'home')
const dshHome = join(home, '.dsh')
const workspace = join(root, 'workspace')
const env = {
  HOME: home,
  DSH_HOME: dshHome,
  DSH_TELEMETRY_DISABLED: '1',
  PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
}
const options = { cwd: workspace, env }
const host = '127.0.0.1'
const profileDir = join(dshHome, 'profiles', 'web')
let dsh
let bootstrap
let bootstrapTimer

function safe(line) {
  return line.replace(/([?&]token=)[^&\s]*/gu, '$1[redacted]')
}

async function openBootstrap(login) {
  if (bootstrap || login.protocol !== 'http:' || login.hostname !== host || !login.searchParams.has('token')) return
  const destination = new URL('/', login)
  let used = false
  bootstrap = createServer(async (request, response) => {
    const address = bootstrap.address()
    if (used || !address || request.method !== 'GET' || request.url !== '/login' || request.headers.host !== `${host}:${address.port}`) {
      response.writeHead(404).end()
      return
    }
    if (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'none') {
      response.writeHead(403).end()
      return
    }
    used = true
    try {
      const authenticated = await fetch(login, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
      const cookies = authenticated.headers.getSetCookie()
      if (authenticated.status !== 303 || !cookies.length) throw new Error('DSH login failed')
      response.writeHead(303, { location: destination.href, 'set-cookie': cookies, 'cache-control': 'no-store' }).end()
    } catch {
      response.writeHead(502).end('Fixture login failed')
    } finally {
      clearTimeout(bootstrapTimer)
      bootstrap.close()
    }
  })
  const server = bootstrap
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, host, resolveListen)
  })
  bootstrapTimer = setTimeout(() => server.close(), 5 * 60 * 1000).unref()
  console.log(`Fixture default workspace: ${join(workspace, 'deepseek-harness', 'default-workspace')}`)
  console.log(`Fixture DSH: ${destination.href}`)
  console.log(`One-time browser entry: http://${host}:${server.address().port}/login`)
}

try {
  await Promise.all([mkdir(home), mkdir(workspace)])
  const install = spawnSync(resolve(cli), ['plugin', '--profile', 'web', 'add', '--offline', resolve(archive), ...(hubArchive?[resolve(hubArchive)]:[])], {
    ...options,
    encoding: 'utf8',
  })
  if (install.status !== 0) {
    console.error(safe(install.stderr ?? ''))
    throw new Error('Unable to install the test tarball offline')
  }
  for (const file of ['profile.patch.yml', 'fixture-provider.mjs']) {
    await cp(new URL(file, import.meta.url), join(profileDir, file))
  }
  if(hubArchive){
    // Use a single disabled test route, never start a second model adapter.
    const patch=[
      {id:'agent-hub',name:'@local/dsh-agent-hub',config:{providers:[{
        id:'codex-test',displayName:'Codex test',driver:'codex',presetId:'codex',enabled:false,
        commandMode:'manual',command:'/usr/bin/false',roles:{orchestrator:true,subagent:false}
      }],delegation:{enabled:true,additionalAgents:[],instructions:'',shareWithExternalOrchestrators:true}}}
    ]
    await writeFile(join(profileDir,'cordis.patch.yml'),JSON.stringify(patch,null,2))
  }
  let restart = false
  const control = createInterface({input:process.stdin})
  control.on('line',line=>{
    if(line==='restart' && dsh && !restart){
      restart=true
      dsh.kill('SIGTERM')
    }
  })
  const stop = () => {restart=false;dsh?.kill('SIGTERM')}
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  do {
    restart=false
    bootstrap?.close()
    bootstrap=undefined
    clearTimeout(bootstrapTimer)
    dsh = spawn(resolve(cli), ['web', '--patch', join(profileDir, 'profile.patch.yml'), '--no-open', '--host', host, '--port', '0'], {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = createInterface({ input: dsh.stdout })
    const stderr = createInterface({ input: dsh.stderr })
    stdout.on('line', line => {
      const entry = line.match(/^dsh web:\s+(\S+)/u)
      if (entry) {
        void openBootstrap(new URL(entry[1])).catch(() => {
          console.error('Unable to start the fixture browser entry')
          dsh.kill('SIGTERM')
        })
      } else {
        console.log(safe(line))
      }
    })
    stderr.on('line', line => console.error(safe(line)))
    const status = await new Promise((resolveExit, rejectExit) => {
      dsh.once('error', rejectExit)
      dsh.once('close', resolveExit)
    })
    if(!restart)process.exitCode=status??0
  } while (restart)
  control.close()
} finally {
  clearTimeout(bootstrapTimer)
  if (bootstrap?.listening) bootstrap.close()
  dsh?.kill('SIGTERM')
  await rm(root, { recursive: true, force: true })
}

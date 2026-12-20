import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNoAuthError } from './http.js'
import { normalizeQwenCloudQuota } from './providers/qwencloud.js'

const helper = fileURLToPath(new URL('../native/qwen-quota',import.meta.url))
const marker = join(homedir(),'.dsh','model-quota','qwen-webkit.enabled')

export function sessionAvailable(target) {
  // Unit and integration workers must never contact the user's WebKit session.
  return process.env.NODE_TEST_CONTEXT === undefined && process.platform === 'darwin' && process.arch === 'arm64' && existsSync(helper)
    && target?.adapter === 'qwencloud' && target.providerId === 'qwen-token-plan-individual'
    && !target.quotaHost && (!target.region || target.region === 'ap-southeast-1')
}
export function usesSession(target) {
  return sessionAvailable(target) && existsSync(marker)
}
export function projectSession(body, target) {
  const snapshot = normalizeQwenCloudQuota(body.usage, {
    subscriptionBody:body.subscription, quotaConfigBody:body.config,
    providerId:target.providerId, providerName:target.providerName,
  })
  if (!snapshot.windows?.length) throw Error('Empty quota')
  return {project: () => snapshot}
}
export async function fetchSession(target, runtime, login) {
  if (!sessionAvailable(target)) throw Error('Unsupported platform or region')
  const result = await new Promise((resolve,reject) => {
    execFile(helper,[login ? '--login' : '--check'], {
      env:{ HOME:homedir(), PATH:'/usr/bin:/bin', TMPDIR:process.env.TMPDIR },
      signal:runtime.signal, timeout:login ? 305000 : 28000, maxBuffer:1024*1024,
    }, (error, stdout) => {
      if (error?.code === 2) return reject(createNoAuthError('Qwen Cloud · Sign in again'))
      if (!error) {
        try { return resolve(projectSession(JSON.parse(stdout),target)) } catch {}
      }
      reject(Error('Qwen Cloud unavailable'))
    })
  })
  if (login) {
    await mkdir(dirname(marker),{recursive:true,mode:0o700})
    await writeFile(marker,'1',{mode:0o600})
  }
  return result
}

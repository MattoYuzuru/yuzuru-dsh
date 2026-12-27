import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNoAuthError } from './http.js'
import { normalizeQwenCloudQuota } from './providers/qwencloud.js'

const helper = fileURLToPath(new URL('../native/qwen-quota', import.meta.url))
const marker = join(homedir(), '.dsh', 'model-quota', 'qwen-webkit.enabled')

export function isSessionCapableTarget(target, {
  platform = process.platform,
  arch = process.arch,
  hasHelper = existsSync(helper),
  isTest = process.env.NODE_TEST_CONTEXT !== undefined,
} = {}) {
  // Unit and integration workers must never contact the user's WebKit session.
  return !isTest && platform === 'darwin' && arch === 'arm64' && hasHelper
    && target?.adapter === 'qwencloud'
    && !target.quotaHost && (!target.region || target.region === 'ap-southeast-1')
}

export function sessionAvailable(target) {
  return isSessionCapableTarget(target)
}

export function usesSession(target) {
  return sessionAvailable(target) && existsSync(marker)
}

export function projectSession(body, target) {
  if (!body || typeof body !== 'object') throw Error('Malformed Qwen session payload')
  if (body.__qwenStatus === 'no_auth') throw createNoAuthError('Qwen Cloud · Sign in again')
  if (body.__qwenStatus === 'transient') throw Error('Qwen Cloud unavailable')
  const snapshot = normalizeQwenCloudQuota(body.usage, {
    subscriptionBody: body.subscription,
    quotaConfigBody: body.config,
    providerId: target.providerId,
    providerName: target.providerName,
  })
  if (!snapshot.windows?.length) throw Error('Empty quota')
  return { project: () => snapshot }
}

export async function fetchSession(target, runtime = {}, login = false) {
  if (!runtime?.bypassAvailability && !sessionAvailable(target)) {
    throw Error('Unsupported platform or region')
  }
  const runExecFile = typeof runtime?.execFile === 'function' ? runtime.execFile : execFile
  const binPath = typeof runtime?.helperPath === 'string' ? runtime.helperPath : helper
  const result = await new Promise((resolve, reject) => {
    runExecFile(binPath, [login ? '--login' : '--check'], {
      env: { HOME: homedir(), PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR },
      signal: runtime?.signal,
      timeout: login ? 305000 : 28000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error?.code === 2) return reject(createNoAuthError('Qwen Cloud · Sign in again'))
      if (error?.code === 3) return reject(Error('Qwen Cloud quota request timed out.'))
      if (!error) {
        try {
          return resolve(projectSession(JSON.parse(stdout), target))
        } catch (err) {
          if (err?.quotaCode === 'quota/no-auth') return reject(err)
        }
      }
      reject(Error('Qwen Cloud unavailable'))
    })
  })
  if (login && !runtime?.skipMarker) {
    await mkdir(dirname(marker), { recursive: true, mode: 0o700 })
    await writeFile(marker, '1', { mode: 0o600 })
  }
  return result
}

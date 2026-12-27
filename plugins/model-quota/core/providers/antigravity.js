/**
 * Google Antigravity quota adapter (`agy usage --json`).
 *
 * Parses all Antigravity quota groups (e.g. "Gemini Models", "Claude and GPT models")
 * and dynamically selects the active group matching the currently selected model
 * (or the worst-group bottleneck when `modelId` is null/omitted), while surfacing
 * other model groups as compact secondary groups.
 */

import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createNoAuthError } from '../http.js'
import { makeSnapshot, makeWindow, parseResetTimestamp, roundPercent, sortWindows } from '../schema.js'

export const ADAPTER_ID = 'antigravity'
export const MAX_STDOUT_BYTES = 2 * 1024 * 1024

const AGY_NO_AUTH_RE = /not\s+(?:logged|signed)\s+in|login\s+required|please\s+(?:log|sign)\s*in|run\s+[`'"]?agy\s+login|unauthori[sz]ed|unauthenticated|no\s+(?:active\s+)?credentials|authentication\s+(?:required|failed|expired)|session\s+expired/i

export function looksLikeAgyNoAuth(text) {
  return typeof text === 'string' && text.trim() !== '' && AGY_NO_AUTH_RE.test(text)
}

export function resolveAgyBinary(preferred) {
  if (typeof preferred === 'string' && preferred.trim() !== '') return preferred.trim()
  if (typeof process.env.AGY_BIN === 'string' && process.env.AGY_BIN.trim() !== '') {
    return process.env.AGY_BIN.trim()
  }
  if (process.platform !== 'win32' && process.env.HOME) {
    const localBin = `${process.env.HOME}/.local/bin/agy`
    if (existsSync(localBin)) return localBin
    const brewBin = '/opt/homebrew/bin/agy'
    if (existsSync(brewBin)) return brewBin
  }
  return 'agy'
}

/**
 * Extract the best JSON object from stdout that may contain leading/trailing
 * log lines (including `{...}` log tokens or structured JSON log entries).
 */
export function extractJsonObject(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return null

  try {
    const direct = JSON.parse(raw)
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct
  } catch {
    // Fall through to balanced-brace scanner.
  }

  const candidates = []
  let inString = false
  let escape = false
  let depth = 0
  let start = -1

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inString) {
      if (escape) {
        escape = false
      } else if (ch === '\\') {
        escape = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      if (depth > 0) inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
      continue
    }
    if (ch === '}' && depth > 0) {
      depth--
      if (depth === 0 && start >= 0) {
        const slice = raw.slice(start, i + 1)
        try {
          const parsed = JSON.parse(slice)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            candidates.push(parsed)
          }
        } catch {
          // Ignore non-JSON brace blocks (e.g. `[info] config={region:us}`).
        }
        start = -1
      }
    }
  }

  if (candidates.length === 0) return null
  // Prefer the real `agy usage --json` envelope over any leading structured log lines.
  for (let i = candidates.length - 1; i >= 0; i--) {
    const c = candidates[i]
    if (Array.isArray(c?.command?.data?.groups) || typeof c?.status === 'string' || Array.isArray(c?.groups)) {
      return c
    }
  }
  return candidates[candidates.length - 1]
}

/** Run `agy usage --json` via DSH subprocess service when available, else Node execFile. */
export async function runAgyUsage({ command, subprocess, timeoutMs = 12_000, signal }) {
  if (signal?.aborted) throw new Error('aborted')
  const bin = resolveAgyBinary(command)
  const args = ['usage', '--json']

  if (subprocess && typeof subprocess.spawn === 'function') {
    const handle = await subprocess.spawn({
      argv: [bin, ...args],
      cwd: process.cwd(),
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 8192 } },
      graceMs: 3000,
    })
    let timedOut = false
    let aborted = false
    const onAbort = () => {
      aborted = true
      try { handle.kill?.() } catch {}
    }
    if (signal) {
      if (signal.aborted) { onAbort(); throw new Error('aborted') }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { handle.kill?.() } catch {}
    }, timeoutMs)
    timer.unref?.()
    try {
      const chunks = []
      let totalBytes = 0
      let stdoutOverflow = false
      if (handle.stdout) {
        for await (const chunk of handle.stdout) {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
          totalBytes += buf.byteLength
          if (totalBytes > MAX_STDOUT_BYTES) {
            stdoutOverflow = true
            try { handle.kill?.() } catch {}
            break
          }
          chunks.push(buf.toString('utf8'))
        }
      }
      const outcome = await handle.done
      if (aborted) throw new Error('aborted')
      if (timedOut) throw new Error('agy usage timed out')
      if (stdoutOverflow) throw new Error('agy usage stdout exceeded 2 MB limit')

      const stdout = chunks.join('').trim()
      const stderr = typeof outcome?.stderr === 'string' ? outcome.stderr.trim() : ''
      if (outcome && outcome.exitCode !== 0 && stdout === '') {
        if (looksLikeAgyNoAuth(stderr)) {
          throw createNoAuthError('Google Antigravity is not signed in. Run `agy login` to connect.')
        }
        throw new Error(`agy usage exited with code ${outcome.exitCode}`)
      }
      return parseAgyOutput(stdout, stderr)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  const { stdout, stderr } = await new Promise((resolve, reject) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let killTimer = null

    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(val)
    }

    let exited = false
    const terminate = (child) => {
      if (exited) return
      try { child.kill('SIGTERM') } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null
          if (!exited) {
            try { child.kill('SIGKILL') } catch {}
          }
        }, 500)
        killTimer.unref?.()
      }
    }

    const child = execFile(bin, args, {
      maxBuffer: MAX_STDOUT_BYTES,
    }, (error, out, errOut) => {
      if (aborted) { finish(new Error('aborted')); return }
      if (timedOut) { finish(new Error('agy usage timed out')); return }
      const cleanOut = String(out ?? '').trim()
      const cleanErr = String(errOut ?? '').trim()
      if (error && !cleanOut) {
        if (looksLikeAgyNoAuth(cleanErr) || looksLikeAgyNoAuth(error.message)) {
          finish(createNoAuthError('Google Antigravity is not signed in. Run `agy login` to connect.'))
          return
        }
        finish(error)
        return
      }
      finish(null, { stdout: cleanOut, stderr: cleanErr })
    })

    const onAbort = () => {
      aborted = true
      terminate(child)
      finish(new Error('aborted'))
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      terminate(child)
      finish(new Error('agy usage timed out'))
    }, timeoutMs)
    timer.unref?.()

    child.on('exit', () => {
      exited = true
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
    })
  })

  return parseAgyOutput(stdout, stderr)
}

/** Parse JSON stdout emitted by `agy usage --json`. */
export function parseAgyOutput(text, stderr = '') {
  const raw = String(text ?? '').trim()
  if (raw === '') {
    if (looksLikeAgyNoAuth(stderr)) {
      throw createNoAuthError('Google Antigravity is not signed in. Run `agy login` to connect.')
    }
    throw new Error('agy usage returned empty output')
  }
  const parsed = extractJsonObject(raw)
  if (!parsed) {
    if (looksLikeAgyNoAuth(raw) || looksLikeAgyNoAuth(stderr)) {
      throw createNoAuthError('Google Antigravity is not signed in. Run `agy login` to connect.')
    }
    throw new SyntaxError('agy usage did not emit valid JSON')
  }
  if (parsed?.status && parsed.status !== 'SUCCESS') {
    const detail = [parsed.message, parsed.error, parsed.command?.error, parsed.command?.message, stderr]
      .filter(v => typeof v === 'string' && v.trim() !== '')
      .join(' ')
    if (looksLikeAgyNoAuth(detail)) {
      throw createNoAuthError('Google Antigravity is not signed in. Run `agy login` to connect.')
    }
    throw new Error(`agy usage returned status ${parsed.status}`)
  }
  const groups = parsed?.command?.data?.groups
  if (!Array.isArray(groups)) {
    throw new TypeError('agy usage JSON did not contain command.data.groups')
  }
  return parsed.command.data
}

function minRemainingFractionOfGroup(group) {
  let min = Infinity
  const buckets = Array.isArray(group?.buckets) ? group.buckets : []
  for (const bucket of buckets) {
    const frac = bucket?.remaining_fraction
    if (typeof frac === 'number' && Number.isFinite(frac) && frac >= 0) {
      if (frac < min) min = frac
    }
  }
  return min
}

/**
 * Match a selected modelId (e.g. "gemini-4-neon", "claude-opus-5-5") to its
 * Antigravity quota group. When `modelId` is null/empty (e.g. `getOverview()` or
 * provider switcher summary), selects the worst-group bottleneck across all pools
 * (tie-breaking by original group order).
 */
export function selectAntigravityGroup(groups, modelId) {
  if (!Array.isArray(groups) || groups.length === 0) return null
  const needle = String(modelId ?? '').trim().toLowerCase()
  if (needle === '') {
    let best = groups[0]
    let bestMin = minRemainingFractionOfGroup(groups[0])
    for (let i = 1; i < groups.length; i++) {
      const m = minRemainingFractionOfGroup(groups[i])
      if (m < bestMin) {
        best = groups[i]
        bestMin = m
      }
    }
    return best
  }

  const isThirdParty = /^(claude|gpt|o1|o3|o4)/.test(needle)
    || /claude|opus|sonnet|haiku|\bgpt\b|openai/.test(needle)
  const isGemini = needle.includes('gemini') || needle.includes('orchestrator')

  // 1. Direct match by normalized model tokens inside group description ("Models within this group: ...").
  const tokens = needle
    .replace(/-(low|medium|high|xhigh|max|ultra)$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim()
  for (const group of groups) {
    const desc = String(group.description ?? '').toLowerCase().replace(/[-_]+/g, ' ')
    if (tokens && desc.includes(tokens)) return group
  }

  // 2. Family match by group name or bucket id prefix.
  for (const group of groups) {
    const name = String(group.name ?? '').toLowerCase()
    const bucketIds = (group.buckets ?? []).map(b => String(b.id ?? '').toLowerCase())
    if (isThirdParty && (name.includes('claude') || name.includes('gpt') || bucketIds.some(id => id.startsWith('3p-')))) {
      return group
    }
    if (isGemini && (name.includes('gemini') || bucketIds.some(id => id.startsWith('gemini-')))) {
      return group
    }
  }

  return groups[0]
}

function normalizeBucket(bucket, index) {
  if (!bucket || typeof bucket !== 'object') return null
  const rawWindow = String(bucket.window ?? '').toLowerCase()
  const window = rawWindow === '5h' || rawWindow === 'five_hour' || rawWindow === 'fivehour'
    ? 'fiveHour'
    : rawWindow === 'weekly' || rawWindow === '7d' || rawWindow === 'week'
      ? 'weekly'
      : rawWindow === 'daily' || rawWindow === '24h'
        ? 'daily'
        : 'other'
  const fraction = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
    ? bucket.remaining_fraction
    : null
  const remainingPercent = fraction === null ? null : roundPercent(fraction * 100)
  const nextResetTime = parseResetTimestamp(bucket.reset_time)
  const resetNote = nextResetTime === null && remainingPercent !== null && remainingPercent >= 99.9 ? 'idle' : null

  return makeWindow({
    id: bucket.id || `${window}-${index}`,
    window,
    label: null,
    durationSeconds: window === 'fiveHour' ? 18_000 : window === 'weekly' ? 604_800 : null,
    remainingPercent,
    unitKind: 'percent',
    nextResetTime,
    resetNote,
  })
}

function extractModelsFromDescription(description) {
  if (typeof description !== 'string') return null
  const match = /models within this group:\s*(.+)$/i.exec(description.trim())
  return match ? match[1].trim() : null
}

/** Normalize raw `agy usage --json` data into the universal snapshot for a specific model. */
export function normalizeAntigravity(data, { providerId = 'antigravity', providerName = 'Google Antigravity', modelId = null } = {}) {
  const rawGroups = Array.isArray(data?.groups) ? data.groups : []
  const normalizedGroups = rawGroups.map((group, gIdx) => ({
    id: `ag-group-${gIdx}`,
    name: String(group.name ?? `Group ${gIdx + 1}`),
    modelsSummary: extractModelsFromDescription(group.description),
    description: typeof group.description === 'string' ? group.description : null,
    windows: sortWindows((Array.isArray(group.buckets) ? group.buckets : []).map(normalizeBucket).filter(Boolean)),
    raw: group,
  }))

  const matchedRaw = selectAntigravityGroup(rawGroups, modelId)
  const active = normalizedGroups.find(g => g.raw === matchedRaw) ?? normalizedGroups[0] ?? null
  const secondaryGroups = normalizedGroups
    .filter(g => g !== active)
    .map(({ id, name, modelsSummary, windows }) => ({ id, name, modelsSummary, windows }))

  const extras = []
  if (active?.modelsSummary) {
    extras.push({ kind: 'models', label: 'Shared pool', value: active.modelsSummary })
  }

  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'windows',
    plan: 'Antigravity',
    activeGroup: active ? active.name : null,
    windows: active ? active.windows : [],
    secondaryGroups,
    extras,
    origin: 'cli:agy',
  })
}

export function serializeAntigravityProjection(rawProjection) {
  if (!rawProjection || typeof rawProjection !== 'object' || !Array.isArray(rawProjection.groups)) return null
  return {
    kind: ADAPTER_ID,
    providerId: typeof rawProjection.providerId === 'string' ? rawProjection.providerId : 'antigravity',
    providerName: typeof rawProjection.providerName === 'string' ? rawProjection.providerName : 'Google Antigravity',
    groups: rawProjection.groups
      .filter(g => g && typeof g === 'object')
      .map(g => ({
        name: typeof g.name === 'string' ? g.name : '',
        description: typeof g.description === 'string' ? g.description : null,
        buckets: Array.isArray(g.buckets)
          ? g.buckets
            .filter(b => b && typeof b === 'object')
            .map(b => ({
              id: typeof b.id === 'string' ? b.id : '',
              window: typeof b.window === 'string' ? b.window : '',
              remaining_fraction: typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
                ? b.remaining_fraction
                : null,
              reset_time: typeof b.reset_time === 'string' || typeof b.reset_time === 'number'
                ? b.reset_time
                : null,
            }))
          : [],
      })),
  }
}

export function deserializeAntigravityProjection(mp) {
  if (!mp || mp.kind !== ADAPTER_ID || !Array.isArray(mp.groups)) return null
  return (modelId) => normalizeAntigravity({ groups: mp.groups }, {
    providerId: mp.providerId || 'antigravity',
    providerName: mp.providerName || 'Google Antigravity',
    modelId,
  })
}

export async function fetchAntigravityQuota(target, runtime) {
  const providerName = target.providerName || 'Google Antigravity'
  const data = await runAgyUsage({
    command: target.command,
    subprocess: runtime.subprocess,
    timeoutMs: runtime.timeoutMs,
    signal: runtime.signal,
  })
  return {
    raw: data,
    modelProjection: {
      providerId: target.providerId,
      providerName,
      groups: data.groups,
    },
    project: (modelId) => normalizeAntigravity(data, {
      providerId: target.providerId,
      providerName,
      modelId,
    }),
  }
}

/**
 * Saved workflow discovery in `.agents/workflows/` and `~/.dsh/workflows/`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { validateJsonSchema } from '../shared/json-schema.js'
import { WorkflowNotFoundError, WorkflowValidationError } from '../shared/errors.js'

export function resolveDshHomeDir(override = null) {
  if (typeof override === 'string' && override.trim()) return resolve(override.trim())
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()) {
    return resolve(process.env.DSH_HOME.trim())
  }
  return join(homedir(), '.dsh')
}

export function getWorkflowSearchDirs(cwd, { dshHome = null } = {}) {
  const dirs = []
  if (cwd && typeof cwd === 'string') {
    dirs.push({ scope: 'workspace', dir: resolve(cwd, '.agents', 'workflows') })
  }
  dirs.push({ scope: 'global', dir: join(resolveDshHomeDir(dshHome), 'workflows') })
  return dirs
}

function readOptionalMeta(metaPath) {
  if (!existsSync(metaPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function listSavedWorkflows(cwd = null, { dshHome = null } = {}) {
  const results = []
  const seenIds = new Set()

  for (const { scope, dir } of getWorkflowSearchDirs(cwd, { dshHome })) {
    if (!existsSync(dir)) continue
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))
    } catch {
      continue
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = join(dir, entry.name)

      if (entry.isFile() && extname(entry.name) === '.py') {
        const id = basename(entry.name, '.py')
        const meta = readOptionalMeta(join(dir, `${id}.workflow.json`))
          ?? readOptionalMeta(join(dir, `${id}.json`))
        const key = `${scope}:${id}`
        if (seenIds.has(key)) continue
        seenIds.add(key)
        results.push({
          id,
          name: meta?.name || id,
          description: meta?.description || '',
          scope,
          scriptPath: fullPath,
          relativePath: cwd ? relative(cwd, fullPath) : fullPath,
          argsSchema: meta?.argsSchema ?? meta?.parameters ?? null,
          tags: Array.isArray(meta?.tags) ? meta.tags : [],
          version: meta?.version || null,
        })
      } else if (entry.isDirectory()) {
        const wfPy = existsSync(join(fullPath, 'workflow.py'))
          ? join(fullPath, 'workflow.py')
          : (existsSync(join(fullPath, 'main.py')) ? join(fullPath, 'main.py') : null)
        if (!wfPy) continue
        const id = entry.name
        const meta = readOptionalMeta(join(fullPath, 'workflow.json'))
        const key = `${scope}:${id}`
        if (seenIds.has(key)) continue
        seenIds.add(key)
        results.push({
          id,
          name: meta?.name || id,
          description: meta?.description || '',
          scope,
          scriptPath: wfPy,
          relativePath: cwd ? relative(cwd, wfPy) : wfPy,
          argsSchema: meta?.argsSchema ?? meta?.parameters ?? null,
          tags: Array.isArray(meta?.tags) ? meta.tags : [],
          version: meta?.version || null,
        })
      }
    }
  }

  return results
}

function isInsideDir(parentDir, targetPath) {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function resolveWorkflowScript({ scriptPath, cwd, dshHome = null } = {}) {
  const raw = String(scriptPath ?? '').trim()
  if (!raw) throw new WorkflowValidationError('ScriptPath must not be empty')

  const saved = listSavedWorkflows(cwd, { dshHome })
  const byName = saved.find(w => w.id === raw || `${w.id}.py` === raw)
  const resolvedPath = byName
    ? byName.scriptPath
    : (isAbsolute(raw) ? resolve(raw) : resolve(cwd || process.cwd(), raw))

  if (!existsSync(resolvedPath)) {
    throw new WorkflowNotFoundError(`Workflow script not found: ${raw}`, { scriptPath: raw, resolvedPath })
  }
  const st = statSync(resolvedPath)
  if (!st.isFile()) {
    throw new WorkflowValidationError(`Workflow script path is not a file: ${resolvedPath}`)
  }

  const source = readFileSync(resolvedPath, 'utf8')
  const matchedSaved = byName ?? saved.find(w => resolve(w.scriptPath) === resolvedPath)
  const searchDirs = getWorkflowSearchDirs(cwd, { dshHome })
  const isSavedTrusted = Boolean(matchedSaved) || searchDirs.some(d => isInsideDir(d.dir, resolvedPath))

  let argsSchema = matchedSaved?.argsSchema ?? null
  if (!argsSchema) {
    const dir = resolve(resolvedPath, '..')
    const base = basename(resolvedPath, '.py')
    const meta = readOptionalMeta(join(dir, 'workflow.json'))
      ?? readOptionalMeta(join(dir, `${base}.workflow.json`))
    argsSchema = meta?.argsSchema ?? meta?.parameters ?? null
  }

  return {
    resolvedPath,
    source,
    isSavedTrusted,
    metadata: matchedSaved ?? null,
    argsSchema,
  }
}

export function validateWorkflowArgs(args, argsSchema) {
  const normalized = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  if (!argsSchema) return normalized
  const errors = validateJsonSchema(argsSchema, normalized, 'args')
  if (errors.length > 0) {
    throw new WorkflowValidationError(`Invalid workflow args: ${errors.join('; ')}`, { errors })
  }
  return normalized
}

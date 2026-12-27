/**
 * Approval gate for inline/unsaved Dynamic Workflow Python scripts.
 *
 * Precedence:
 *  1. Saved workflow inside `.agents/workflows/` or `~/.dsh/workflows/` -> allowed
 *  2. Explicit host-only `programmaticApproved: true` -> allowed
 *  3. Effective sandbox mode `danger-full-access` (when `autoApproveDangerFullAccess` enabled) -> allowed
 *  4. Session-level "Allow for session" grant -> allowed
 *  5. Pre-approved SHA-256 hash in `<cwd>/.dsh/workflows/approved.json` or `<dshHome>/workflows/approved.json` -> allowed
 *  6. Interactive confirmation via `ctx.userQuestions.ask(...)`
 *     - If `ctx.userQuestions` is absent or throws `NO_PROVIDER` (headless / non-interactive), FAIL CLOSED!
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { getOptionalService } from '../shared/cordis-utils.js'
import { WorkflowApprovalError } from '../shared/errors.js'
import { resolveDshHomeDir } from './discovery.js'

export function computeScriptHash(source) {
  return createHash('sha256').update(String(source ?? ''), 'utf8').digest('hex')
}

export function getApprovedStorePaths(cwd, { dshHome = null } = {}) {
  const paths = []
  if (cwd && typeof cwd === 'string') {
    paths.push(resolve(cwd, '.dsh', 'workflows', 'approved.json'))
  }
  paths.push(join(resolveDshHomeDir(dshHome), 'workflows', 'approved.json'))
  return paths
}

function readApprovedFile(filePath) {
  if (!existsSync(filePath)) return { approved: {} }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (Array.isArray(parsed)) {
      const map = {}
      for (const h of parsed) {
        if (typeof h === 'string' && h.trim()) map[h.trim().toLowerCase()] = { sha256: h.trim().toLowerCase() }
      }
      return { approved: map }
    }
    if (Array.isArray(parsed?.hashes)) {
      const map = {}
      for (const h of parsed.hashes) {
        if (typeof h === 'string' && h.trim()) map[h.trim().toLowerCase()] = { sha256: h.trim().toLowerCase() }
      }
      return { approved: map }
    }
    if (parsed?.approved && typeof parsed.approved === 'object' && !Array.isArray(parsed.approved)) {
      return { approved: parsed.approved }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { approved: parsed }
    }
    return { approved: {} }
  } catch {
    return { approved: {} }
  }
}

export function isScriptHashApproved(sha256, cwd = null, { dshHome = null } = {}) {
  const normalized = String(sha256 ?? '').trim().toLowerCase()
  if (!normalized) return false
  for (const filePath of getApprovedStorePaths(cwd, { dshHome })) {
    const { approved } = readApprovedFile(filePath)
    if (Object.hasOwn(approved, normalized) && approved[normalized] !== false) {
      return true
    }
  }
  return false
}

export function approveScriptHash(sha256, cwd = null, { dshHome = null, description = '' } = {}) {
  const normalized = String(sha256 ?? '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error(`Invalid SHA-256 script hash: ${sha256}`)
  }
  const targetPath = getApprovedStorePaths(cwd, { dshHome })[0]
  mkdirSync(dirname(targetPath), { recursive: true })
  const data = readApprovedFile(targetPath)
  data.approved[normalized] = {
    sha256: normalized,
    description: String(description ?? '').slice(0, 200),
    approvedAt: new Date().toISOString(),
  }
  writeFileSync(targetPath, `${JSON.stringify({ schemaVersion: 1, approved: data.approved }, null, 2)}\n`, 'utf8')
  return { path: targetPath, sha256: normalized }
}

export function resolveEffectiveSandboxMode(ctx, parent = null) {
  const permissionPresets = getOptionalService(ctx, 'permissionPresets')
  if (permissionPresets && parent?.session) {
    try {
      const state = permissionPresets.permissionState?.(parent.session)
      if (state?.sandbox) return state.sandbox
      const cur = permissionPresets.current?.(parent.session)
      if (cur === 'danger-full-access' || cur === 'auto') return 'danger-full-access'
    } catch {
      // fall through
    }
  }

  const sandboxPolicy = getOptionalService(ctx, 'sandboxPolicy')
  if (sandboxPolicy && parent?.session) {
    try {
      const mode = sandboxPolicy.modeOf?.(parent.session) ?? sandboxPolicy.getMode?.(parent.session)
      if (mode) return mode
    } catch {
      // fall through
    }
  }

  if (parent?.session?.events) {
    const events = Array.isArray(parent.session.events) ? parent.session.events : []
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.type === 'sandbox/mode' && events[i]?.data?.mode) {
        return events[i].data.mode
      }
    }
  }

  const shell = getOptionalService(ctx, 'shell')
  if (shell?.sandboxMode) return shell.sandboxMode
  return 'workspace-write'
}

export class WorkflowApprovalGate {
  constructor(ctx, { dshHome = null } = {}) {
    this.ctx = ctx
    this.dshHome = dshHome
    this.sessionAllowSet = new Set()
  }

  allowForSession(sessionId) {
    if (sessionId) this.sessionAllowSet.add(String(sessionId))
  }

  clearSession(sessionId) {
    if (sessionId) this.sessionAllowSet.delete(String(sessionId))
  }

  clearAll() {
    this.sessionAllowSet.clear()
  }

  async ensureApproved({
    script,
    scriptPath = null,
    isSavedTrusted = false,
    description = '',
    cwd = null,
    parent = null,
    sessionId = null,
    programmaticApproved = false,
    autoApproveDangerFullAccess = true,
    signal = undefined,
  }) {
    const sha256 = computeScriptHash(script)

    if (isSavedTrusted) {
      return { approved: true, method: 'saved-workflow', sha256 }
    }
    if (programmaticApproved === true) {
      return { approved: true, method: 'programmatic', sha256 }
    }

    const sandboxMode = resolveEffectiveSandboxMode(this.ctx, parent)
    if (autoApproveDangerFullAccess && sandboxMode === 'danger-full-access') {
      return { approved: true, method: 'danger-full-access', sha256 }
    }

    const sid = sessionId || parent?.id || null
    if (sid && this.sessionAllowSet.has(String(sid))) {
      return { approved: true, method: 'session-allow', sha256 }
    }

    if (isScriptHashApproved(sha256, cwd, { dshHome: this.dshHome })) {
      return { approved: true, method: 'preapproved-hash', sha256 }
    }

    const userQuestions = getOptionalService(this.ctx, 'userQuestions')
    if (!userQuestions || typeof userQuestions.ask !== 'function') {
      throw new WorkflowApprovalError(
        `Dynamic workflow execution requires interactive approval or pre-approval in headless mode (sha256=${sha256}). `
        + 'Approve via .dsh/workflows/approved.json or run under danger-full-access.',
        { code: 'NO_PROVIDER', details: { sha256, scriptPath } },
      )
    }

    const preview = String(script ?? '')
      .split(/\r?\n/)
      .slice(0, 24)
      .join('\n')
    const detailLines = [
      description ? `Description: ${description}` : null,
      scriptPath ? `Script path: ${scriptPath}` : 'Script source: inline Python workflow',
      `SHA-256: ${sha256}`,
      '',
      '```python',
      preview,
      String(script ?? '').split(/\r?\n/).length > 24 ? '# ... (truncated)' : null,
      '```',
    ].filter(line => line !== null).join('\n')

    let answer
    try {
      answer = await userQuestions.ask({
        ...(parent ? { agent: parent } : {}),
        ...(signal ? { signal } : {}),
        questions: [{
          id: 'workflow-approval',
          header: 'Dynamic Workflow',
          question: 'Approve running this Python workflow script?',
          detail: detailLines,
          options: [
            { label: 'Approve', description: 'Run this workflow script once' },
            { label: 'Allow for session', description: 'Allow inline workflow scripts in this session' },
            { label: 'Reject', description: 'Cancel workflow execution' },
          ],
          intent: {
            kind: 'approval',
            approve: 'Approve',
            reject: 'Reject',
            remember: {
              approve: 'Allow for session',
              reject: 'Reject',
            },
            subject: { name: 'Dynamic Workflows' },
            display: {
              question: {
                en: 'Approve running this Python workflow script?',
                ru: 'Разрешить запуск этого Python-скрипта воркфлоу?',
              },
              detail: {
                en: detailLines,
                ru: detailLines,
              },
              approve: {
                en: 'Approve',
                ru: 'Разрешить',
              },
            },
          },
        }],
      })
    } catch (error) {
      if (error?.code === 'NO_PROVIDER' || /NO_PROVIDER/i.test(String(error?.message ?? ''))) {
        throw new WorkflowApprovalError(
          `Dynamic workflow execution blocked in non-interactive mode (NO_PROVIDER, sha256=${sha256}). `
          + 'Pre-approve the script hash in .dsh/workflows/approved.json or use danger-full-access.',
          { code: 'NO_PROVIDER', details: { sha256, scriptPath } },
        )
      }
      throw new WorkflowApprovalError(
        error?.message || 'Workflow approval failed or was cancelled',
        { code: error?.code || 'WORKFLOW_APPROVAL_FAILED', details: { sha256 } },
      )
    }

    const first = Array.isArray(answer?.answers) ? answer.answers[0] : null
    const selected = Array.isArray(first?.selected) ? first.selected : []
    if (selected.includes('Allow for session')) {
      if (sid) this.allowForSession(sid)
      return { approved: true, method: 'user-session-allow', sha256 }
    }
    if (selected.includes('Approve')) {
      return { approved: true, method: 'user-approve', sha256 }
    }

    throw new WorkflowApprovalError('Workflow script execution rejected by user', {
      code: 'WORKFLOW_APPROVAL_REJECTED',
      details: { sha256 },
    })
  }
}

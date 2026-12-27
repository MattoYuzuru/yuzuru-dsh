/**
 * Per-run authenticated loopback HTTP IPC bridge + Python3 runner launcher.
 *
 * Security & lifecycle guarantees:
 *  - Binds strictly to `127.0.0.1:0` with a 256-bit random bearer token per run.
 *  - Token & IPC URL are passed via minimal child environment variables, never CLI argv.
 *  - Script source & metadata are passed over stdin and closed immediately.
 *  - Unconditionally kills the Python process, closes the IPC server, aborts & disposes
 *    all spawned child DSH agents, and removes ephemeral worktrees on exit/error/abort.
 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { queryTrajectorySnapshot } from '../service/trajectory.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const PYTHON_RUNNER_PATH = join(__dirname, '..', '..', 'python', 'runner.py')

function buildSanitizedPythonEnv({ ipcUrl, token }) {
  const base = {}
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'VIRTUAL_ENV', 'CONDA_PREFIX']) {
    if (process.env[key]) base[key] = process.env[key]
  }
  return {
    ...base,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    DSH_WORKFLOW_IPC_URL: ipcUrl,
    DSH_WORKFLOW_IPC_TOKEN: token,
  }
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  const maxBytes = 8 * 1024 * 1024
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw new Error('IPC payload too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

export async function runPythonWorkflowOverIpc({
  script,
  scriptLabel = '<workflow>',
  args = {},
  conversationId = null,
  stepIndex = 0,
  workspaces = [],
  cwd = process.cwd(),
  pythonCommand = 'python3',
  timeoutMs = 1_800_000,
  trajectorySnapshot = [],
  agentDriver,
  toolExecutor,
  parent = null,
  onLog,
  onPhase,
  onAgentUpdate,
  signal,
}) {
  const token = randomBytes(32).toString('hex')
  const runAbort = new AbortController()
  const combinedSignal = signal ? AbortSignal.any([signal, runAbort.signal]) : runAbort.signal

  const scopeAgents = new Map() // scopeId -> Set<agentId>
  let finalPayload = null

  const server = http.createServer(async (req, res) => {
    try {
      const auth = req.headers.authorization || ''
      if (auth !== `Bearer ${token}`) {
        return sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid IPC bearer token' } })
      }
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } })
      }

      const url = new URL(req.url, 'http://127.0.0.1')
      const body = await readJsonBody(req)

      switch (url.pathname) {
        case '/log': {
          onLog?.({ text: String(body.text ?? ''), level: String(body.level ?? 'info') })
          return sendJson(res, 200, { ok: true })
        }
        case '/phase': {
          onPhase?.(String(body.name ?? ''))
          return sendJson(res, 200, { ok: true })
        }
        case '/trajectory': {
          const events = queryTrajectorySnapshot(trajectorySnapshot, {
            last: body.last ?? null,
            types: body.types ?? null,
            tools: body.tools ?? null,
            minIndex: body.min_index ?? body.minIndex ?? null,
            maxIndex: body.max_index ?? body.maxIndex ?? null,
          })
          return sendJson(res, 200, { ok: true, events })
        }
        case '/agent/create': {
          const agentSummary = await agentDriver.createAgent({
            agentId: body.agentId ?? null,
            parent,
            cwd,
            role: body.role ?? null,
            typeName: body.type_name ?? body.typeName ?? 'self',
            workspace: body.workspace ?? 'inherit',
            model: body.model ?? null,
            defaultSchema: body.schema ?? null,
            signal: combinedSignal,
            onUpdate: onAgentUpdate,
          })
          if (body.scopeId) {
            if (!scopeAgents.has(body.scopeId)) scopeAgents.set(body.scopeId, new Set())
            scopeAgents.get(body.scopeId).add(agentSummary.agentId)
          }
          return sendJson(res, 200, { ok: true, agent: agentSummary })
        }
        case '/agent/turn': {
          const agentSummary = body.agentId && agentDriver.agents.has(body.agentId)
            ? null
            : await agentDriver.createAgent({
                agentId: body.agentId ?? null,
                parent,
                cwd,
                role: body.role ?? null,
                typeName: body.type_name ?? body.typeName ?? 'self',
                workspace: body.workspace ?? 'inherit',
                model: body.model ?? null,
                defaultSchema: body.schema ?? null,
                signal: combinedSignal,
                onUpdate: onAgentUpdate,
              })
          const targetId = agentSummary?.agentId ?? body.agentId
          if (body.scopeId) {
            if (!scopeAgents.has(body.scopeId)) scopeAgents.set(body.scopeId, new Set())
            scopeAgents.get(body.scopeId).add(targetId)
          }
          const result = await agentDriver.runTurn({
            agentId: targetId,
            prompt: body.prompt ?? '',
            schema: body.schema ?? null,
            signal: combinedSignal,
          })
          return sendJson(res, 200, {
            ok: true,
            agentId: targetId,
            ...result,
            totalTokens: agentDriver.getAllTokens(),
          })
        }
        case '/agent/dispose': {
          if (body.agentId) {
            await agentDriver.disposeAgent(body.agentId)
          }
          return sendJson(res, 200, { ok: true })
        }
        case '/tokens': {
          const usage = body.agentId
            ? agentDriver.getTokens(body.agentId)
            : agentDriver.getAllTokens()
          return sendJson(res, 200, { ok: true, usage })
        }
        case '/tool': {
          try {
            const output = await toolExecutor.callTool({
              name: body.name,
              args: body.args ?? {},
              parent,
              signal: combinedSignal,
            })
            return sendJson(res, 200, { ok: true, result: output })
          } catch (err) {
            return sendJson(res, 200, {
              ok: false,
              error: {
                code: err?.code || 'TOOL_ERROR',
                message: err?.message || String(err),
                toolName: err?.toolName || body.name || '',
              },
            })
          }
        }
        case '/cancel': {
          const ids = new Set(Array.isArray(body.agentIds) ? body.agentIds : [])
          if (body.scopeId && scopeAgents.has(body.scopeId)) {
            for (const id of scopeAgents.get(body.scopeId)) ids.add(id)
          }
          await Promise.allSettled([...ids].map(id => agentDriver.disposeAgent(id)))
          return sendJson(res, 200, { ok: true, cancelled: [...ids] })
        }
        case '/result': {
          finalPayload = body
          return sendJson(res, 200, { ok: true })
        }
        default:
          return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `Unknown IPC route ${url.pathname}` } })
      }
    } catch (error) {
      return sendJson(res, 500, {
        ok: false,
        error: {
          code: error?.code || 'IPC_INTERNAL_ERROR',
          message: error?.message || String(error),
        },
      })
    }
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  const ipcUrl = `http://127.0.0.1:${addr.port}`

  let child = null
  let timer = null
  let forceKillTimer = null

  const killChild = () => {
    if (!child || child.killed) return
    try { child.kill('SIGTERM') } catch {}
    forceKillTimer = setTimeout(() => {
      try {
        if (child && !child.killed) child.kill('SIGKILL')
      } catch {}
    }, 1500)
    forceKillTimer.unref?.()
  }

  const onAbort = () => {
    runAbort.abort(signal?.reason || new Error('Workflow aborted'))
    killChild()
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      runAbort.abort(new Error(`Workflow timed out after ${timeoutMs}ms`))
      killChild()
    }, timeoutMs)
    timer.unref?.()
  }

  try {
    const exitInfo = await new Promise((resolveExit, rejectExit) => {
      child = spawn(pythonCommand, ['-u', PYTHON_RUNNER_PATH], {
        cwd,
        env: buildSanitizedPythonEnv({ ipcUrl, token }),
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', rejectExit)
      child.on('close', (code, sig) => {
        resolveExit({ code, signal: sig, stdout, stderr })
      })

      const initPayload = JSON.stringify({
        script,
        scriptLabel,
        args,
        conversationId,
        stepIndex,
        workspaces,
      })
      child.stdin.write(initPayload, 'utf8')
      child.stdin.end()
    })

    if (finalPayload?.ok === true) {
      return {
        ok: true,
        returnValue: finalPayload.returnValue ?? null,
        stdout: exitInfo.stdout,
        stderr: exitInfo.stderr,
        tokens: agentDriver.getAllTokens(),
      }
    }

    const errMsg = finalPayload?.error?.message
      || (signal?.aborted ? 'Workflow aborted' : null)
      || (runAbort.signal.aborted ? (runAbort.signal.reason?.message || 'Workflow timed out') : null)
      || exitInfo.stderr.trim()
      || `Python workflow exited with code ${exitInfo.code ?? 'null'}`

    return {
      ok: false,
      error: errMsg,
      errorType: finalPayload?.error?.type || (signal?.aborted ? 'Aborted' : 'WorkflowError'),
      traceback: finalPayload?.error?.traceback || exitInfo.stderr.trim() || null,
      stdout: exitInfo.stdout,
      stderr: exitInfo.stderr,
      tokens: agentDriver.getAllTokens(),
    }
  } finally {
    if (timer) clearTimeout(timer)
    if (forceKillTimer) clearTimeout(forceKillTimer)
    signal?.removeEventListener('abort', onAbort)
    runAbort.abort()
    await agentDriver.disposeAll().catch(() => {})
    await new Promise((resolveClose) => {
      try { server.closeAllConnections?.() } catch {}
      server.close(() => resolveClose())
    })
  }
}

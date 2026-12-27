import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { auditIntegrity } from '../core/service/integrity.js'
import { matchSupportedEffort, resolveRoleRoute } from '../core/shared/model-router.js'
import { InMemoryTeamworkRepository } from '../core/storage/repository.js'
import { TeamworkService } from '../core/service/teamwork-service.js'

test('auditIntegrity in development mode rejects skipped tests, fake true asserts, and swallowed exit codes', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tw-integrity-'))
  try {
    writeFileSync(join(tmp, 'feature.test.mjs'), `
      import test from 'node:test'
      import assert from 'node:assert/strict'
      test.skip('should work later', () => { assert.ok(true) })
    `, 'utf8')

    const res = auditIntegrity({
      projectDir: tmp,
      integrityMode: 'development',
      checks: [{ command: 'npm test || true', exitCode: 0, stdout: '0 passed' }],
      touchedFiles: ['feature.test.mjs'],
    })

    assert.equal(res.ok, false)
    const codes = new Set(res.violations.map(v => v.code))
    assert.ok(codes.has('MOCKED_OR_SKIPPED_TEST'))
    assert.ok(codes.has('SUSPICIOUS_TEST_ASSERTION'))
    assert.ok(codes.has('SWALLOWED_EXIT_CODE'))
    assert.ok(codes.has('SKIPPED_TEST_OUTPUT'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('auditIntegrity distinguishes development vs demo vs benchmark integrity modes', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tw-modes-'))
  try {
    writeFileSync(join(tmp, 'app.js'), 'export const demoData = [{ id: 1 }];\n', 'utf8')

    const demoOk = auditIntegrity({
      projectDir: tmp,
      integrityMode: 'demo',
      checks: [{ command: 'npm run build', exitCode: 0, stdout: 'Built cleanly' }],
    })
    assert.equal(demoOk.ok, true)

    const benchNoBaseline = auditIntegrity({
      projectDir: tmp,
      integrityMode: 'benchmark',
      checks: [{ command: 'node bench.mjs', exitCode: 0, stdout: 'p95=12ms' }],
    })
    assert.equal(benchNoBaseline.ok, false)
    assert.ok(benchNoBaseline.violations.some(v => v.code === 'BENCHMARK_NO_BASELINE'))

    const benchOk = auditIntegrity({
      projectDir: tmp,
      integrityMode: 'benchmark',
      checks: [{ command: 'node bench.mjs', exitCode: 0, stdout: 'p95=12ms' }],
      benchmarkReport: { baseline: 'v1.0.0', runs: 5 },
    })
    assert.equal(benchOk.ok, true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('model-router handles cross-model gates, external agent-hub orchestrator fallback, and effort negotiation', async () => {
  assert.equal(matchSupportedEffort('xhigh', ['low', 'medium', 'high'], 'medium'), 'high')
  assert.equal(matchSupportedEffort('xhigh', [], null), 'high')

  const mockCtx = {
    get(name) {
      if (name === 'localAgentHub') {
        return {
          listProviders: () => [
            { id: 'antigravity', kind: 'acp', enabled: true, supportsSubagent: true, defaultModel: 'gemini-4-neon' },
            { id: 'codex', kind: 'codex', enabled: true, supportsSubagent: true, defaultModel: 'gpt-6.3-astra' },
          ],
          getCatalog: () => ({ providers: {} }),
        }
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'max' }) }
      }
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'zai-54' }, { id: 'openai' }, { id: 'antigravity' }],
          listModels: async (prov) => {
            if (prov === 'zai-54') return [{ id: 'glm-5.4', reasoning: { efforts: ['off', 'low', 'max'], defaultEffort: 'low' } }]
            if (prov === 'openai') return [{ id: 'gpt-6.3-astra', reasoning: { efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' } }]
            if (prov === 'antigravity') return [{ id: 'gemini-4-neon' }]
            return []
          },
        }
      }
      return undefined
    },
  }

  // External parent session automatically routes isolated worker to healthy native route!
  const externalParent = {
    model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-neon' }) },
  }
  const workerRoute = await resolveRoleRoute(mockCtx, {
    parent: externalParent,
    role: 'worker',
    requireNativeIsolation: true,
  })
  assert.equal(workerRoute.provider, 'zai-54')
  assert.equal(workerRoute.model, 'glm-5.4')
  assert.equal(workerRoute.nativeToolsSupported, true)

  // Cross-model gate prefers a different native model family from workerRoute
  const gateRoute = await resolveRoleRoute(mockCtx, {
    parent: externalParent,
    role: 'critic',
    avoidRoute: workerRoute,
  })
  assert.equal(gateRoute.provider, 'openai')
  assert.equal(gateRoute.model, 'gpt-6.3-astra')

  // Bare agent-hub:* route selection (without "/") routes under external agent-hub provider, NOT parent's native provider
  const nativeParent = {
    model: { current: () => ({ provider: 'zai-54', model: 'glm-5.4' }) },
  }
  const hubAgy = await resolveRoleRoute(mockCtx, {
    parent: nativeParent,
    role: 'worker',
    requestedModel: 'agent-hub:antigravity',
  })
  assert.equal(hubAgy.provider, 'agent-hub:antigravity')
  assert.equal(hubAgy.external, true)
  assert.equal(hubAgy.nativeToolsSupported, false)

  const hubCodex = await resolveRoleRoute(mockCtx, {
    parent: nativeParent,
    role: 'worker',
    requestedModel: 'agent-hub:codex',
  })
  assert.equal(hubCodex.provider, 'agent-hub:codex')
  assert.equal(hubCodex.external, true)
})

test('Auditor gate blocks Phase 2 completion when development mode detects mocked/skipped tests even if LLM would pass', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tw-auditor-block-'))
  try {
    writeFileSync(join(tmp, 'bad.test.mjs'), 'import test from "node:test"; test.skip("mock", () => {});\n', 'utf8')
    const repo = new InMemoryTeamworkRepository()
    const service = new TeamworkService({}, repo, {
      runner: async ({ role }) => {
        if (role === 'worker') {
          return {
            structured: {
              summary: 'Done',
              touchedFiles: ['bad.test.mjs'],
              checks: [{ command: 'node --test', exitCode: 0, stdout: 'skipped: 1' }],
            },
          }
        }
        return { structured: { verdict: 'pass', summary: 'looks good', findings: [] } }
      },
    })

    const res = await service.startTeamwork({
      goal: 'Ship reliable math library',
      projectDir: tmp,
      integrityMode: 'development',
      programmaticApproved: true,
      maxRepairIterations: 0,
      milestones: [{
        id: 'M1',
        title: 'Math core',
        objective: 'Implement',
        verificationChecks: ['node --test'],
        workers: [{ id: 'w1', ownedPaths: ['.'] }],
      }],
    })

    assert.equal(res.project.status, 'failed')
    assert.equal(res.project.milestones[0].gates.auditor.status, 'fail')
    assert.ok(res.project.error.includes('auditor'))

    await service.dispose()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

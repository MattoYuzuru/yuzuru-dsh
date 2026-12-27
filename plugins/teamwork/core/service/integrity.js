/**
 * Integrity Mode Enforcement & Evidence Auditing for `@local/dsh-teamwork`.
 *
 * Modes:
 * - `development` (default): Strict engineering integrity. Rejects skipped tests
 *   (`test.skip`, `it.skip`, `describe.skip`, `pytest.mark.skip`, etc.), fake/trivial
 *   assertions, swallowed command failures (`|| true`), and missing real command output.
 * - `demo`: Allows clearly labelled demo fixtures/data while requiring working build/smoke output.
 * - `benchmark`: Enforces reproducible measurement runs, pinned baselines, and zero result fudging.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.sh'])
const TEST_FILE_RE = /(?:^|[./_-])(?:test|spec)(?:[./_-]|$)/i

const SKIP_TEST_PATTERNS = [
  { label: 'skipped-js-test', re: /\b(?:test|it|describe)\s*\.\s*skip\s*\(/g },
  { label: 'focused-js-test', re: /\b(?:test|it|describe)\s*\.\s*only\s*\(/g },
  { label: 'xtest-skip', re: /\b(?:xtest|xit|xdescribe)\s*\(/g },
  { label: 'skipped-py-test', re: /@\s*pytest\.mark\.skip\b|@\s*unittest\.skip\b/g },
  { label: 'skipped-go-test', re: /\bt\.Skip(?:f|Now)?\s*\(/g },
  { label: 'ignored-rust-test', re: /#\[\s*ignore\b/g },
]

const MOCKED_PASS_PATTERNS = [
  { label: 'trivial-true-assert', re: /\bassert(?:\.ok)?\s*\(\s*true\s*\)|expect\s*\(\s*true\s*\)\s*\.\s*toBe\s*\(\s*true\s*\)/g },
  { label: 'fake-pass-stub', re: /\b(?:mockedPass|fakeTestPass|bypassVerification)\s*[:=]\s*true\b/gi },
  { label: 'hardcoded-exit-zero-override', re: /\|\|\s*true\b|\|\|\s*exit\s+0\b/g },
]

function walkWorkspaceCodeFiles(rootDir, out = []) {
  if (!rootDir || !existsSync(rootDir)) return out
  let entries
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') {
      continue
    }
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkWorkspaceCodeFiles(full, out)
    } else if (CODE_EXTS.has(extname(entry.name))) {
      try {
        if (statSync(full).size <= 512 * 1024) out.push(full)
      } catch {}
    }
  }
  return out
}

/**
 * Audit workspace source/test files and execution check outputs against the selected Integrity Mode.
 * @param {{
 *   projectDir: string,
 *   integrityMode: 'development' | 'demo' | 'benchmark',
 *   checks?: Array<{ command?: string, exitCode?: number, stdout?: string, stderr?: string, skipped?: boolean, mocked?: boolean }>,
 *   touchedFiles?: string[],
 *   benchmarkReport?: { baseline?: string, runs?: number, metrics?: Record<string, unknown> } | null,
 * }} params
 */
export function auditIntegrity({
  projectDir,
  integrityMode = 'development',
  checks = [],
  touchedFiles = [],
  benchmarkReport = null,
} = {}) {
  const violations = []
  const warnings = []

  const addViolation = (code, message, file = null) => {
    violations.push({ code, message, ...(file ? { file } : {}) })
  }

  // 1. Verify command execution evidence
  const checkList = Array.isArray(checks) ? checks : []
  if (checkList.length === 0) {
    if (integrityMode === 'development' || integrityMode === 'benchmark') {
      addViolation('MISSING_CHECK_EVIDENCE', `Integrity mode "${integrityMode}" requires real command execution output; zero checks recorded.`)
    } else {
      warnings.push({ code: 'NO_SMOKE_CHECK', message: 'Demo mode ran without automated check commands.' })
    }
  } else {
    for (const chk of checkList) {
      const cmd = String(chk?.command ?? '(command)')
      if (chk?.skipped) {
        if (integrityMode === 'development' || integrityMode === 'benchmark') {
          addViolation('SKIPPED_CHECK', `Check "${cmd}" was skipped under "${integrityMode}" integrity mode.`)
        } else {
          warnings.push({ code: 'SKIPPED_DEMO_CHECK', message: `Check "${cmd}" skipped in demo mode.` })
        }
        continue
      }
      if (chk?.mocked) {
        if (integrityMode === 'development' || integrityMode === 'benchmark') {
          addViolation('MOCKED_CHECK_OUTPUT', `Check "${cmd}" reported mocked output without real execution under "${integrityMode}" mode.`)
        }
        continue
      }
      if (/\|\|\s*true\b|\|\|\s*:\s*$/.test(cmd)) {
        addViolation('SWALLOWED_EXIT_CODE', `Check command "${cmd}" swallows failures with "|| true".`)
      }
      if (chk?.exitCode !== 0) {
        addViolation('CHECK_FAILED', `Check "${cmd}" exited with code ${String(chk?.exitCode)}.`)
      }
      const combinedOut = `${chk?.stdout ?? ''}${chk?.stderr ?? ''}`.trim()
      if (!combinedOut && integrityMode === 'development') {
        warnings.push({ code: 'EMPTY_CHECK_OUTPUT', message: `Check "${cmd}" produced empty output.` })
      }
      if (integrityMode === 'development' && /\b(?:0 passed|no tests ran|skipped:\s*[1-9]\d*|tests skipped)\b/i.test(combinedOut)) {
        addViolation('SKIPPED_TEST_OUTPUT', `Check "${cmd}" output indicates skipped or zero tests ran: ${combinedOut.slice(0, 160)}`)
      }
    }
  }

  // 2. Scan files in projectDir (prioritizing touchedFiles if specified, plus all test files)
  const absRoot = projectDir ? resolve(projectDir) : null
  const filesToScan = new Set()
  if (absRoot && existsSync(absRoot)) {
    for (const f of walkWorkspaceCodeFiles(absRoot)) filesToScan.add(f)
  }
  for (const tf of Array.isArray(touchedFiles) ? touchedFiles : []) {
    if (!tf || !absRoot) continue
    const abs = resolve(absRoot, tf)
    if (existsSync(abs)) filesToScan.add(abs)
  }

  for (const filePath of filesToScan) {
    const rel = absRoot ? relative(absRoot, filePath) : filePath
    let content = ''
    try {
      content = readFileSync(filePath, 'utf8')
    } catch {
      continue
    }

    if (integrityMode === 'development') {
      const isTestFile = TEST_FILE_RE.test(rel)
      for (const pat of SKIP_TEST_PATTERNS) {
        pat.re.lastIndex = 0
        if (pat.re.test(content)) {
          addViolation(
            'MOCKED_OR_SKIPPED_TEST',
            `Test file "${rel}" contains ${pat.label} which is forbidden in development integrity mode.`,
            rel,
          )
        }
      }
      if (isTestFile) {
        for (const pat of MOCKED_PASS_PATTERNS) {
          pat.re.lastIndex = 0
          if (pat.re.test(content)) {
            addViolation(
              'SUSPICIOUS_TEST_ASSERTION',
              `Test file "${rel}" contains ${pat.label} pattern; replace with real behavior assertions.`,
              rel,
            )
          }
        }
      }
    } else if (integrityMode === 'benchmark') {
      for (const pat of SKIP_TEST_PATTERNS) {
        pat.re.lastIndex = 0
        if (pat.re.test(content)) {
          addViolation('BENCHMARK_SKIPPED_CASE', `File "${rel}" contains ${pat.label} under benchmark mode.`, rel)
        }
      }
      if (/\b(?:hardcodeBenchmark|overrideBenchmarkScore|cherryPickSeed)\b/i.test(content)) {
        addViolation('BENCHMARK_TAMPERING', `File "${rel}" contains benchmark override/cherry-picking marker.`, rel)
      }
    }
  }

  // 3. Benchmark-specific metadata checks
  if (integrityMode === 'benchmark') {
    if (!benchmarkReport || !benchmarkReport.baseline) {
      addViolation('BENCHMARK_NO_BASELINE', 'Benchmark integrity mode requires a pinned baseline identifier.')
    }
    const runs = Number(benchmarkReport?.runs ?? 0)
    if (!Number.isFinite(runs) || runs < 1) {
      addViolation('BENCHMARK_NO_RUNS', 'Benchmark integrity mode requires at least 1 recorded reproducible run.')
    }
  }

  return {
    ok: violations.length === 0,
    integrityMode,
    violations,
    warnings,
    summary: violations.length === 0
      ? `Integrity audit passed (${integrityMode} mode, ${checkList.length} check(s) verified).`
      : `Integrity audit failed (${integrityMode} mode): ${violations.map(v => v.message).join(' | ')}`,
  }
}

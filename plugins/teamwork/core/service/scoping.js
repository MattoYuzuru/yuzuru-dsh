/**
 * Phase 1 — Scoping Interview ("Specify what, not how") for `@local/dsh-teamwork`.
 *
 * Locks down:
 *  1. Scope & purpose
 *  2. Requirements
 *  3. Objective verification per requirement
 *  4. Acceptance criteria
 *  5. Integrity Mode (`development` [default] | `demo` | `benchmark`)
 *  6. Execution Path (`general` | `iterative` | `document-review` | `math-proof` | `math-proof-large`)
 *  7. Dedicated project directory (`~/teamwork_projects/{PROJECT_NAME}` via `os.homedir()` or user-chosen path)
 *
 * Generates `ORIGINAL_REQUEST.md`, `SPEC.md`, and `PROJECT_PLAN.md` in `<projectDir>/.teamwork/`
 * and requires explicit user approval before Phase 2 starts.
 */

import { getOptionalService } from '../shared/cordis-utils.js'
import {
  formatSpecMd,
  writeProjectStateArtifact,
  writeScopingArtifacts,
} from '../domain/artifacts.js'
import {
  EXECUTION_PATHS,
  INTEGRITY_MODES,
  normalizeExecutionPath,
  normalizeIntegrityMode,
  normalizeStringList,
  resolveProjectDir,
  sanitizeProjectSlug,
} from '../domain/types.js'

function answerValue(answerItem) {
  if (!answerItem) return ''
  const custom = typeof answerItem.custom === 'string' ? answerItem.custom.trim() : ''
  const selected = Array.isArray(answerItem.selected) ? answerItem.selected.filter(Boolean) : []
  if (custom) return custom
  return selected.join(', ')
}

function parseModeOption(val, allowed, fallback) {
  const raw = String(val ?? '').trim().toLowerCase()
  for (const candidate of allowed) {
    if (raw === candidate || raw.startsWith(`${candidate} `) || raw.startsWith(`${candidate} (`)) {
      return candidate
    }
  }
  return fallback
}

/**
 * Conduct Phase 1 structured interview via `ctx.userQuestions` when interactive,
 * or assemble from explicit structured parameters when non-interactive / headless.
 */
export async function runScopingInterview(ctx, {
  goal,
  projectName = null,
  projectDir = null,
  scopeAndPurpose = null,
  requirements = null,
  verifications = null,
  acceptanceCriteria = null,
  integrityMode = null,
  executionPath = null,
  settings = {},
  agent = undefined,
  signal = undefined,
  interactive = true,
  programmaticApproved = false,
} = {}) {
  const defaultIntegrity = normalizeIntegrityMode(integrityMode ?? settings.defaultIntegrityMode, 'development')
  const defaultPath = normalizeExecutionPath(executionPath ?? settings.defaultExecutionPath, 'general')
  const initialSlug = sanitizeProjectSlug(projectName || goal.split(/\s+/).slice(0, 4).join('-'), 'teamwork-project')
  const defaultDir = resolveProjectDir({
    projectDir,
    projectName: initialSlug,
    goal,
    settings,
  })

  const scoping = {
    scopeAndPurpose: typeof scopeAndPurpose === 'string' && scopeAndPurpose.trim() ? scopeAndPurpose.trim() : goal,
    requirements: normalizeStringList(requirements),
    verifications: normalizeStringList(verifications),
    acceptanceCriteria: normalizeStringList(acceptanceCriteria),
  }
  let resolvedIntegrity = defaultIntegrity
  let resolvedPath = defaultPath
  let resolvedDir = defaultDir
  let usedInteractiveInterview = false

  const needsInterview = interactive && (
    scoping.requirements.length === 0
    || scoping.verifications.length === 0
    || scoping.acceptanceCriteria.length === 0
    || !integrityMode
    || !executionPath
    || !projectDir
  )

  const userQuestions = getOptionalService(ctx, 'userQuestions')
  if (needsInterview && userQuestions && typeof userQuestions.ask === 'function') {
    const questions = []
    if (!scopeAndPurpose) {
      questions.push({
        id: 'scope',
        header: 'Scope & Purpose',
        question: `Confirm or refine the scope and purpose for: "${goal.slice(0, 140)}"`,
        options: [
          { label: 'Use goal as stated', description: 'Keep the stated objective and focus on concrete requirements.' },
          { label: 'Narrow to MVP scope', description: 'Focus strictly on core deliverable first.' },
        ],
      })
    }
    if (scoping.requirements.length === 0) {
      questions.push({
        id: 'requirements',
        header: 'Requirements',
        question: 'List key functional/non-functional requirements (or accept derived baseline).',
        options: [
          { label: 'Derive concrete requirements from goal', description: 'Decompose into testable deliverables in SPEC.md.' },
        ],
      })
    }
    if (scoping.verifications.length === 0) {
      questions.push({
        id: 'verifications',
        header: 'Objective Verification',
        question: 'How should each requirement be objectively verified?',
        options: [
          { label: 'Automated tests + real command checks', description: 'Require real test/lint/build execution with non-mocked output.' },
          { label: 'Static + CLI smoke verification', description: 'Verify generated files, syntax, and CLI/HTTP smoke checks.' },
        ],
      })
    }
    if (scoping.acceptanceCriteria.length === 0) {
      questions.push({
        id: 'acceptance',
        header: 'Acceptance Criteria',
        question: 'What defines final done criteria?',
        options: [
          { label: 'All tests & 4 adversarial gates pass', description: 'Critic, Challenger, Auditor, and Success Auditor must all approve.' },
        ],
      })
    }
    if (!integrityMode) {
      questions.push({
        id: 'integrity_mode',
        header: 'Integrity Mode',
        question: 'Select the verification Integrity Mode:',
        options: [
          { label: 'development (Recommended)', description: 'Strict: no fake mocks, no skipped tests, real command output required.' },
          { label: 'demo', description: 'Demo-ready UX: clearly labelled fixtures allowed, build/smoke must pass.' },
          { label: 'benchmark', description: 'Measurement rigor: pinned baselines, reproducible runs, zero leakage.' },
        ],
      })
    }
    if (!executionPath) {
      questions.push({
        id: 'execution_path',
        header: 'Execution Path',
        question: 'Select the Teamwork Execution Path:',
        options: [
          { label: 'general (Recommended)', description: 'Multi-milestone software & systems engineering.' },
          { label: 'iterative', description: 'Iterative prototype-measure-refine cycles.' },
          { label: 'document-review', description: 'Deep audit & synthesis across structured documents.' },
          { label: 'math-proof', description: 'Formal mathematical proof decomposition & verification.' },
          { label: 'math-proof-large', description: 'Large-scale multi-lemma theorem proving.' },
        ],
      })
    }
    if (!projectDir) {
      questions.push({
        id: 'project_dir',
        header: 'Project Directory',
        question: `Confirm dedicated project directory (default: ${defaultDir})`,
        options: [
          { label: defaultDir, description: 'Create isolated dedicated Teamwork workspace here.' },
        ],
      })
    }

    if (questions.length > 0) {
      try {
        const res = await userQuestions.ask({
          questions,
          ...(agent !== undefined ? { agent } : {}),
          ...(signal !== undefined ? { signal } : {}),
        })
        usedInteractiveInterview = true
        const byId = new Map((res?.answers ?? []).map(a => [a.id, a]))
        const scopeAns = answerValue(byId.get('scope'))
        if (scopeAns && scopeAns !== 'Use goal as stated') {
          scoping.scopeAndPurpose = scopeAns === 'Narrow to MVP scope' ? `${goal} (MVP scope)` : scopeAns
        }
        const reqAns = answerValue(byId.get('requirements'))
        if (reqAns && reqAns !== 'Derive concrete requirements from goal') {
          scoping.requirements = normalizeStringList(reqAns)
        }
        const verAns = answerValue(byId.get('verifications'))
        if (verAns) {
          scoping.verifications = normalizeStringList(verAns)
        }
        const accAns = answerValue(byId.get('acceptance'))
        if (accAns) {
          scoping.acceptanceCriteria = normalizeStringList(accAns)
        }
        const intAns = answerValue(byId.get('integrity_mode'))
        if (intAns) {
          resolvedIntegrity = parseModeOption(intAns, INTEGRITY_MODES, defaultIntegrity)
        }
        const pathAns = answerValue(byId.get('execution_path'))
        if (pathAns) {
          resolvedPath = parseModeOption(pathAns, EXECUTION_PATHS, defaultPath)
        }
        const dirAns = answerValue(byId.get('project_dir'))
        if (dirAns) {
          resolvedDir = resolveProjectDir({ projectDir: dirAns, projectName: initialSlug, goal, settings })
        }
      } catch (error) {
        // Headless / non-interactive fallback when no answerer provider is mounted.
        const code = error?.code
        if (code !== 'NO_PROVIDER' && code !== 'DELEGATED_CALLER' && code !== 'CALLER_NOT_LIVE') {
          throw error
        }
      }
    }
  }

  // Ensure all 4 spec sections are cleanly populated even in non-interactive fallback
  if (scoping.requirements.length === 0) {
    scoping.requirements = [
      `Implement "${goal}" inside dedicated workspace "${resolvedDir}".`,
      'Maintain clean interfaces, modular structure, and zero unrequested stubs.',
    ]
  }
  if (scoping.verifications.length === 0) {
    scoping.verifications = [
      'Execute project test/build/lint commands and capture real exit-0 outputs.',
      'Run independent Critic, Challenger, Auditor, and Success Auditor verification gates.',
    ]
  }
  if (scoping.acceptanceCriteria.length === 0) {
    scoping.acceptanceCriteria = [
      `All milestones pass Critic, Challenger, and Auditor gates under "${resolvedIntegrity}" integrity mode.`,
      'Success Auditor approves end-to-end deliverable against ORIGINAL_REQUEST.md and SPEC.md.',
    ]
  }

  return {
    name: sanitizeProjectSlug(projectName || initialSlug, 'teamwork-project'),
    projectDir: resolvedDir,
    integrityMode: resolvedIntegrity,
    executionPath: resolvedPath,
    scoping,
    usedInteractiveInterview,
    programmaticApproved: Boolean(programmaticApproved),
  }
}

/**
 * Request explicit user approval for the generated SPEC.md / PROJECT_PLAN.md before Phase 2 starts.
 */
export async function requestPlanApproval(ctx, project, { agent = undefined, signal = undefined, interactive = true } = {}) {
  if (project.approved) return { approved: true, method: 'already_approved' }

  const artifacts = writeScopingArtifacts(project)
  const specText = formatSpecMd(project)
  const userQuestions = getOptionalService(ctx, 'userQuestions')

  if (interactive && userQuestions && typeof userQuestions.ask === 'function') {
    try {
      const answer = await userQuestions.ask({
        questions: [{
          id: 'approve_teamwork_plan',
          header: 'Phase 1 Plan Approval',
          question: `Review SPEC.md and PROJECT_PLAN.md in ${project.projectDir}/.teamwork/ and approve Phase 2 launch?`,
          detail: specText,
          options: [
            { label: 'Approve & Launch Phase 2', description: 'Start autonomous milestone execution and 4-gate verification.' },
            { label: 'Hold for manual edits', description: 'Save artifacts and pause in awaiting_approval until /teamwork approve.' },
          ],
          intent: {
            kind: 'plan-review',
            approve: 'Approve & Launch Phase 2',
          },
        }],
        ...(agent !== undefined ? { agent } : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
      const choice = answerValue(answer?.answers?.[0])
      const approved = choice === 'Approve & Launch Phase 2'
      return { approved, method: 'user_questions', artifacts }
    } catch (error) {
      const code = error?.code
      if (code !== 'NO_PROVIDER' && code !== 'DELEGATED_CALLER' && code !== 'CALLER_NOT_LIVE') {
        throw error
      }
    }
  }

  writeProjectStateArtifact(project)
  return { approved: false, method: 'awaiting_manual_approval', artifacts }
}

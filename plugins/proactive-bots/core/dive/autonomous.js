import { randomUUID } from 'node:crypto';
import { ConflictError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { safeText } from './learning-patterns.js';
import { unsafeTitle, validTitle } from '../trust/computer.js';

export const AUTONOMOUS_MODES = Object.freeze(['guide', 'dry_run', 'co_pilot', 'autonomous_drive']);
const ACTUATING_MODES = new Set(['co_pilot', 'autonomous_drive']);

function buildPlanSteps({ goal, skillVersion, bundleId, steps, skillApproved = true }) {
  if (Array.isArray(steps) && steps.length) {
    return steps.slice(0, 24).map((s, idx) => ({
      stepId: String(s.stepId || `step_${idx + 1}`),
      index: idx,
      text: String(s.text || goal || `Step ${idx + 1}`).slice(0, 300),
      bundleId: s.bundleId || bundleId || '',
      app: String(s.app || s.bundleId || bundleId || '').slice(0, 64),
      actionOp: s.actionOp || (s.label ? 'press' : 'observe'),
      label: s.label ? String(s.label).slice(0, 80) : '',
      riskTier: ['L0', 'L1', 'L2', 'L3', 'L4'].includes(s.riskTier) ? s.riskTier : (s.label ? 'L2' : 'L0'),
      tainted: s.tainted === true,
      corroborated: s.corroborated === true,
      anchor: s.anchor && typeof s.anchor === 'object' ? s.anchor : null,
      preconditionCue: s.preconditionCue || '',
      postconditionCue: s.postconditionCue || '',
    }));
  }
  if (skillVersion?.steps?.length) {
    return skillVersion.steps.slice(0, 24).map((s, idx) => ({
      stepId: `step_${idx + 1}`,
      index: idx,
      text: String(s.text || `Step ${idx + 1}`).slice(0, 300),
      bundleId: s.bundleId || bundleId || '',
      app: String(s.app || s.bundleId || bundleId || '').slice(0, 64),
      actionOp: s.actionOp || 'observe',
      label: s.axIdentifier || '',
      riskTier: s.actionOp && s.actionOp !== 'observe' ? 'L2' : 'L0',
      tainted: !skillApproved,
      corroborated: Boolean(skillApproved),
      anchor: null,
      preconditionCue: s.preconditionCue || '',
      postconditionCue: s.postconditionCue || '',
    }));
  }
  return [{
    stepId: 'step_1',
    index: 0,
    text: String(goal || 'Observe active target').slice(0, 300),
    bundleId: bundleId || '',
    app: String(bundleId || 'Desktop').slice(0, 64),
    actionOp: 'observe',
    label: '',
    riskTier: 'L0',
    tainted: false,
    corroborated: true,
    anchor: null,
    preconditionCue: '',
    postconditionCue: '',
  }];
}

export function createAutonomousExecutor({
  services = {},
  overlay = null,
  computer = null,
  learning = null,
  checkSourceBusy = null,
  privateText = null,
  now = Date.now,
  onStateChange = null,
} = {}) {
  let activeRun = null;

  function guard() {
    return services.actuationGateway?.computerUse ?? null;
  }

  function emit(run) {
    const frame = metadata(run);
    services.eventBus?.publish?.('dive/autonomous', frame);
    onStateChange?.(frame);
    return frame;
  }

  function metadata(run = activeRun) {
    if (!run) return null;
    const step = run.steps[run.currentStep] ?? null;
    const safeApp = step?.app ? safeText(step.app, 64, services.redactor) : '';
    const safeLabel = step?.label && validTitle(step.label, services.redactor) ? step.label : '';
    return {
      botId: run.botId,
      runId: run.runId,
      id: run.runId,
      mode: run.mode,
      status: run.status,
      currentStep: run.currentStep,
      totalSteps: run.steps.length,
      awaitingApprovalId: run.awaitingApprovalId ?? null,
      stepId: step?.stepId ?? null,
      previewLabel: safeLabel || null,
      targetApp: safeApp || run.targetApp || '',
      reason: run.reason || '',
    };
  }

  function recordStepMemory(run, step, { status, reason = '' }) {
    if (!services.botMemory?.upsert || !run?.botId) return;
    try {
      const app = step?.app ? safeText(step.app, 64, services.redactor) : '';
      if (app && privateText?.(app, run.exclusions)) return;
      if (status === 'ok') {
        services.botMemory.upsert({
          botId: run.botId,
          layer: 'episodic_run',
          compartment: 'PERSONAL_PRIVATE',
          syncPolicy: 'mac_only',
          trustTier: 'T1_VERIFIED_LOCAL',
          tainted: false,
          sourceRunId: run.runId,
          title: `Autonomous ${run.mode} step ${step.index + 1}${app ? ' · ' + app : ''}`.slice(0, 240),
          content: JSON.stringify({
            runId: run.runId,
            mode: run.mode,
            stepId: step.stepId,
            actionOp: step.actionOp,
            app,
            outcome: 'completed',
          }),
          tags: ['deepdive_autonomous', 'episodic_run', `mode:${run.mode}`],
        }, { caller: 'agent' });
      } else {
        services.botMemory.upsert({
          botId: run.botId,
          layer: 'semantic_note',
          compartment: 'PERSONAL_PRIVATE',
          syncPolicy: 'mac_only',
          trustTier: 'T2_PROPOSED',
          tainted: false,
          sourceRunId: run.runId,
          title: `Reflexion: ${run.mode} step ${step.index + 1} (${reason || 'failed'})`.slice(0, 240),
          content: `Step ${step.index + 1} (${step.actionOp}) interrupted (${reason || 'failed'})${app ? ' in ' + app : ''}. Verify precondition cues and risk policy before retry.`,
          tags: ['deepdive_reflexion', 'autonomous_failure', reason || 'failed'],
        }, { caller: 'agent' });
      }
    } catch {}
  }

  function renderStepPreview(run, step) {
    if (!overlay || !step) return;
    const anchor = step.anchor ?? { mode: 'screen', x: 0.35, y: 0.35, w: 0.25, h: 0.1 };
    const safeLabel = step.label && validTitle(step.label, services.redactor) ? step.label : step.actionOp;
    const previewText = safeText(`${run.mode}: ${safeLabel}`, 96, services.redactor) || run.mode;
    try {
      overlay.draw({
        op: 'upsert',
        layerDepth: 'above_content',
        primitive: {
          id: `auto_box_${run.runId}`,
          type: 'box',
          anchor,
          style: { color: run.mode === 'dry_run' ? '#A78BFA' : '#FBBF24', strokeWidth: 3, opacity: 0.95, variant: run.mode === 'dry_run' ? 'dashed' : 'solid' },
          ttlMs: 30_000,
        },
      });
      overlay.draw({
        op: 'upsert',
        layerDepth: 'above_content',
        primitive: {
          id: `auto_callout_${run.runId}`,
          type: 'callout',
          anchor,
          text: previewText,
          style: { color: '#38BDF8', strokeWidth: 2, opacity: 1, variant: 'solid' },
          ttlMs: 30_000,
        },
      });
      services.eventBus?.publish?.('dive/overlay', overlay.eventFrame(run.botId));
    } catch {}
  }

  function clearStepPreview(run) {
    if (!overlay || !run) return;
    try {
      overlay.draw({ op: 'erase', primitive: { id: `auto_box_${run.runId}` } });
      overlay.draw({ op: 'erase', primitive: { id: `auto_callout_${run.runId}` } });
      services.eventBus?.publish?.('dive/overlay', overlay.eventFrame(run.botId));
    } catch {}
  }

  function evaluateStepRisk(run, step) {
    const bot = run.bot;
    const caps = bot?.capabilities?.computerUse ?? {};
    const allowed = Array.isArray(caps.allowedBundleIds) ? caps.allowedBundleIds : [];
    const targetBundle = step.bundleId || run.bundleId || '';
    const isActuating = ACTUATING_MODES.has(run.mode) && step.actionOp !== 'observe';

    if (!isActuating) {
      return { requiresL4: false, riskTier: 'L0', reason: 'read_only_mode' };
    }

    const labelText = step.label || step.text || '';
    const isUnsafeControl = unsafeTitle.test(labelText) || (step.label ? !validTitle(step.label, services.redactor) : false);
    const outOfScopeApp = !targetBundle || !allowed.includes(targetBundle);
    const highRiskTier = step.riskTier === 'L3' || step.riskTier === 'L4';
    const uncorroboratedTaint = step.tainted === true && step.corroborated !== true;

    if (isUnsafeControl || outOfScopeApp || highRiskTier || uncorroboratedTaint) {
      return {
        requiresL4: true,
        riskTier: 'L4',
        tainted: true,
        reason: isUnsafeControl
          ? 'unsafe_control_title'
          : outOfScopeApp
            ? 'out_of_scope_app'
            : uncorroboratedTaint
              ? 'uncorroborated_tainted_ocr'
              : 'high_risk_tier',
      };
    }

    // Check RiskPolicyGate evaluation for L2
    if (services.policyGate?.evaluate) {
      const evalRes = services.policyGate.evaluate(bot, {
        riskTier: step.riskTier || 'L2',
        tainted: step.tainted === true,
        verifiedByCrossFamily: step.corroborated === true,
        actionType: `dive.autonomous.${step.actionOp}`,
      });
      if (!evalRes.allowed) {
        return {
          requiresL4: evalRes.stepUpRequired === true || step.riskTier === 'L3' || step.riskTier === 'L4',
          requiresConfirm: true,
          riskTier: step.riskTier || 'L2',
          tainted: evalRes.taintEscalated || step.tainted === true,
          reason: evalRes.reason || 'policy_ask_first',
        };
      }
    } else if (run.mode === 'autonomous_drive') {
      const l2Autonomous = bot?.governance?.riskOverrides?.L2 === 'autonomous' || run.sessionConsent === true;
      if (!l2Autonomous) {
        return { requiresL4: false, requiresConfirm: true, riskTier: 'L2', tainted: false, reason: 'l2_requires_consent' };
      }
    }

    return {
      requiresL4: false,
      requiresConfirm: run.mode === 'co_pilot',
      riskTier: step.riskTier || 'L2',
      tainted: false,
      reason: 'allowed',
    };
  }

  async function pauseForApproval(run, step, risk) {
    run.status = 'awaiting_approval';
    run.reason = risk.reason;
    run.awaitingRequiresL4 = Boolean(risk.requiresL4);
    const effectiveTier = risk.requiresL4 ? 'L4' : (risk.riskTier || 'L2');
    const preview = safeText(JSON.stringify({
      runId: run.runId,
      stepId: step.stepId,
      bundleId: step.bundleId || run.bundleId,
      actionOp: step.actionOp,
      label: step.label || undefined,
      reason: risk.reason,
    }), 1800, services.redactor);

    if (services.policyGate?.createApprovalRequest) {
      const approval = await services.policyGate.createApprovalRequest({
        botId: run.botId,
        runId: run.runId,
        actionType: `dive.autonomous.${step.actionOp}`,
        riskTier: effectiveTier,
        tainted: Boolean(risk.tainted),
        title: `DeepDive ${run.mode}: ${step.actionOp}`,
        preview,
        reason: risk.reason,
        pendingOperation: {
          kind: 'dive_autonomous',
          runId: run.runId,
          stepId: step.stepId,
          bundleId: step.bundleId || run.bundleId,
          actionOp: step.actionOp,
          label: step.label || '',
        },
        ttlMs: 120_000,
      });
      run.awaitingApprovalId = approval.id;
    } else {
      run.awaitingApprovalId = `local_confirm_${randomUUID()}`;
    }
    emit(run);
    return metadata(run);
  }

  async function executeSingleStep(run, step) {
    const g = guard();
    if (g?.activeHolder?.yielded) {
      run.status = 'yielded';
      run.reason = g.activeHolder.yieldReason || 'human_takeover';
      recordStepMemory(run, step, { status: 'failure', reason: 'human_takeover' });
      emit(run);
      return false;
    }
    if (run.abort.signal.aborted || services.killSwitch?.isGlobalPaused?.() || services.killSwitch?.isBotPaused?.(run.botId)) {
      run.status = 'stopped';
      run.reason = 'paused';
      emit(run);
      return false;
    }

    if (!ACTUATING_MODES.has(run.mode) || step.actionOp === 'observe') {
      recordStepMemory(run, step, { status: 'ok' });
      return true;
    }
    if (run.bot?.governance?.defaultMode === 'dry_run' || run.bot?.governance?.riskOverrides?.L4 === 'dry_run') {
      throw new PolicyDeniedError('ACCESS_READ_ONLY');
    }

    const targetBundle = step.bundleId || run.bundleId;
    if (!computer?.perform) {
      throw new PolicyDeniedError('COMPUTER_UNAVAILABLE');
    }

    // Map high-level step actionOp to safe Computer operations (`focus` / `controls` / `press`).
    const perfOpts = run.holdsMutex ? { ownerRunId: run.runId } : {};
    if (step.actionOp === 'press' && step.label) {
      await computer.perform(run.bot, { operation: 'controls', bundleId: targetBundle }, run.abort.signal, perfOpts);
      if (g?.activeHolder?.yielded) {
        run.status = 'yielded';
        run.reason = g.activeHolder.yieldReason || 'human_takeover';
        emit(run);
        return false;
      }
      await computer.perform(run.bot, { operation: 'press', bundleId: targetBundle, label: step.label }, run.abort.signal, perfOpts);
    } else {
      await computer.perform(run.bot, { operation: 'focus', bundleId: targetBundle }, run.abort.signal, perfOpts);
    }
    recordStepMemory(run, step, { status: 'ok' });
    return true;
  }

  async function advanceLoop(run) {
    while (activeRun === run && run.currentStep < run.steps.length) {
      if (run.abort.signal.aborted) {
        run.status = 'stopped';
        break;
      }
      const step = run.steps[run.currentStep];
      renderStepPreview(run, step);
      const risk = evaluateStepRisk(run, step);

      if (risk.requiresL4 || risk.requiresConfirm || run.mode === 'co_pilot') {
        if (ACTUATING_MODES.has(run.mode) && step.actionOp !== 'observe') {
          await pauseForApproval(run, step, risk);
          return metadata(run);
        }
      }

      if (run.mode === 'guide') {
        // In guide mode, step advances when caller sends confirm or postcondition cue matches.
        run.status = 'guiding';
        emit(run);
        return metadata(run);
      }

      try {
        const ok = await executeSingleStep(run, step);
        if (!ok) {
          const finalFrame = metadata(run);
          cleanupRun(run);
          return finalFrame;
        }
      } catch (err) {
        run.status = 'failed';
        run.reason = err?.code || err?.message || 'execution_failed';
        recordStepMemory(run, step, { status: 'failure', reason: run.reason });
        stop(run.runId, run.reason);
        return metadata(run);
      }

      run.currentStep += 1;
      emit(run);
    }

    if (activeRun === run && run.currentStep >= run.steps.length) {
      run.status = 'completed';
      run.reason = 'completed';
      const finalFrame = emit(run);
      cleanupRun(run);
      return finalFrame;
    }
    return metadata(run);
  }

  function cleanupRun(run) {
    if (!run) return;
    if (activeRun === run) activeRun = null;
    clearStepPreview(run);
    run.unsubscribeTakeover?.();
    run.unsubscribeTakeover = null;
    run.releaseKillSwitch?.();
    if (run.holdsMutex) {
      guard()?.releaseInputMutex?.(run.runId);
      run.holdsMutex = false;
    }
  }

  async function start({
    bot,
    botId,
    mode = 'guide',
    goal = '',
    skillId = null,
    bundleId = '',
    consent = false,
    exclusions = [],
    steps = null,
    signal = null,
  } = {}) {
    if (!AUTONOMOUS_MODES.includes(mode)) throw new ValidationError('dive_input');
    if (activeRun) throw new ConflictError('dive_changed');
    if (ACTUATING_MODES.has(mode)) {
      if (consent !== true) throw new PolicyDeniedError('dive_denied');
      if (bot?.governance?.defaultMode === 'dry_run' || bot?.governance?.riskOverrides?.L4 === 'dry_run') {
        throw new PolicyDeniedError('ACCESS_READ_ONLY');
      }
      checkSourceBusy?.(botId);
    }
    const cleanGoal = safeText(String(goal || ''), 300, services.redactor);
    if (goal && (!cleanGoal || privateText?.(goal, exclusions))) throw new ValidationError('dive_input');

    let skillVersion = null;
    let skillApproved = true;
    if (skillId && learning?.getSkill) {
      const found = await learning.getSkill({ botId, id: skillId });
      skillApproved = Boolean(found?.approved ?? found?.skill?.approved);
      if (ACTUATING_MODES.has(mode) && !skillApproved) {
        throw new PolicyDeniedError('dive_denied');
      }
      skillVersion = found?.version ?? null;
    }

    const planSteps = buildPlanSteps({ goal: cleanGoal, skillVersion, bundleId, steps, skillApproved });
    const runId = randomUUID();
    const abort = new AbortController();
    if (signal) {
      if (signal.aborted) throw new ConflictError('dive_changed');
      signal.addEventListener('abort', () => stop(runId, 'aborted'), { once: true });
    }

    const run = {
      runId,
      botId,
      bot: bot ?? { id: botId, capabilities: {}, governance: {} },
      mode,
      goal: cleanGoal,
      bundleId,
      exclusions,
      sessionConsent: consent === true,
      targetApp: safeText(String(bundleId || planSteps[0]?.app || ''), 64, services.redactor),
      steps: planSteps,
      currentStep: 0,
      status: 'running',
      reason: '',
      awaitingApprovalId: null,
      awaitingRequiresL4: false,
      holdsMutex: false,
      abort,
      startedAt: now(),
    };

    if (ACTUATING_MODES.has(mode)) {
      const g = guard();
      if (g) {
        if (g.activeHolder && !g.activeHolder.yielded) throw new ConflictError('dive_changed');
        g.acquireInputMutex({ runId, botId, botName: bot?.name || botId });
        run.holdsMutex = true;
      }
    }

    if (typeof services.eventBus?.subscribe === 'function') {
      run.unsubscribeTakeover = services.eventBus.subscribe(({ type }) => {
        if (type === 'computer_use/yielded' || type === 'actuation/human_takeover') {
          onHumanTakeover();
        }
      });
    }

    run.releaseKillSwitch = services.killSwitch?.registerActuatorRelease?.(
      `deepdive:autonomous:${runId}`,
      () => stop(runId, 'paused'),
      { botId },
    );

    activeRun = run;
    emit(run);
    return advanceLoop(run);
  }

  async function confirm({ botId, id, stepId, approvalId = null, decision, stepUpToken = null } = {}) {
    const run = activeRun;
    if (!run || run.botId !== botId || (id && run.runId !== id)) {
      throw new ConflictError('dive_changed');
    }
    if (!['approve', 'reject'].includes(decision)) throw new ValidationError('dive_input');
    const step = run.steps[run.currentStep];
    if (!step || (stepId && step.stepId !== stepId)) throw new ConflictError('dive_changed');

    if (decision === 'reject') {
      if (run.awaitingApprovalId && services.policyGate?.decideApproval) {
        try {
          const rec = await services.repository?.getApproval?.(run.awaitingApprovalId);
          if (rec?.status === 'pending') {
            await services.policyGate.decideApproval(run.awaitingApprovalId, { decision: 'rejected' });
          }
        } catch {}
      }
      run.status = 'rejected';
      run.reason = 'rejected';
      recordStepMemory(run, step, { status: 'failure', reason: 'rejected' });
      const finalFrame = emit(run);
      cleanupRun(run);
      return finalFrame;
    }

    // Verify approvalId matches BEFORE deciding approval in PolicyGate, and fail closed if L4 has no policyGate.
    if (run.awaitingApprovalId && approvalId && approvalId !== run.awaitingApprovalId) {
      throw new ConflictError('dive_changed');
    }
    if (run.awaitingRequiresL4 && !services.policyGate) {
      throw new PolicyDeniedError('ACCESS_APPROVAL_REQUIRED');
    }
    if (run.awaitingApprovalId && services.policyGate && !String(run.awaitingApprovalId).startsWith('local_confirm_')) {
      const rec = await services.repository?.getApproval?.(run.awaitingApprovalId);
      if (!rec) throw new PolicyDeniedError('ACCESS_APPROVAL_REQUIRED');
      if (rec.status === 'pending') {
        await services.policyGate.decideApproval(run.awaitingApprovalId, {
          decision: 'approved',
          stepUpToken,
        });
      } else if (rec.status !== 'approved') {
        throw new PolicyDeniedError('ACCESS_APPROVAL_REQUIRED');
      }
    }

    run.awaitingApprovalId = null;
    run.awaitingRequiresL4 = false;
    run.status = 'running';
    run.reason = '';

    try {
      const ok = await executeSingleStep(run, step);
      if (!ok) {
        const finalFrame = metadata(run);
        cleanupRun(run);
        return finalFrame;
      }
    } catch (err) {
      run.status = 'failed';
      run.reason = err?.code || err?.message || 'execution_failed';
      recordStepMemory(run, step, { status: 'failure', reason: run.reason });
      const frame = emit(run);
      cleanupRun(run);
      return frame;
    }

    run.currentStep += 1;
    emit(run);
    return advanceLoop(run);
  }

  function stop(id = null, reason = 'stopped') {
    const run = activeRun;
    if (!run || (id && run.runId !== id)) return null;
    run.abort.abort();
    if (!['completed', 'rejected', 'failed', 'yielded'].includes(run.status)) {
      run.status = 'stopped';
      run.reason = reason;
    }
    const frame = emit(run);
    cleanupRun(run);
    return frame;
  }

  function onHumanTakeover() {
    const g = guard();
    if (activeRun && g?.activeHolder?.runId === activeRun.runId && g.activeHolder.yielded) {
      activeRun.status = 'yielded';
      activeRun.reason = g.activeHolder.yieldReason || 'human_takeover';
      const step = activeRun.steps[activeRun.currentStep];
      if (step) recordStepMemory(activeRun, step, { status: 'failure', reason: 'human_takeover' });
      const frame = emit(activeRun);
      cleanupRun(activeRun);
      return frame;
    }
    return null;
  }

  return {
    start,
    confirm,
    stop,
    onHumanTakeover,
    busy: () => Boolean(activeRun && ACTUATING_MODES.has(activeRun.mode)),
    active: () => metadata(activeRun),
    dispose: () => { if (activeRun) stop(activeRun.runId, 'disposed'); },
  };
}

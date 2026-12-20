/**
 * Zero-token slash command `/factory` registered on `ctx.commands`.
 * Behaves like built-in `/plan`:
 *  - `/factory`        -> toggles Factory mode ON / OFF for this chat (synced to composer + system prompt)
 *  - `/factory off`    -> turns Factory mode OFF
 *  - `/factory <task>` -> arms Factory mode and immediately synthesizes a Factory graph (opening the right Graph panel)
 *  - Power shortcuts: `on`, `fast|balanced|max`, `review|auto`, `blueprint <name|none>`, `models`, `status`, `approve|pause|resume|stop`, `help`
 */

import { resolveWorkspaceCwd } from '../service/parent-resolver.js';

const HELP_TEXT = [
  'Agent Factory (/factory):',
  '  /factory                                       — toggle Factory mode ON / OFF for this chat',
  '  /factory off                                   — exit Factory mode',
  '  /factory <task description>                    — arm Factory mode & build a verified multi-agent graph immediately',
  '  /factory on [fast|balanced|max] [review|auto]  — arm with specific quality preset & plan gate',
  '  /factory ambition <auto|standard|masterpiece>  — set graph scale & ambition tier',
  '  /factory auto | /factory review                — switch between Auto-Approve and Review & Edit plan gate',
  '  /factory blueprint <id|name|none>              — select a persistent Blueprint (or "none" for Auto-Synthesize)',
  '  /factory models                                — list live discovered providers, models, efforts & remaining quotas',
  '  /factory status                                — show current Factory mode and active run summary',
  '  /factory approve | pause | resume | stop | restart — control the active Factory run',
].join('\n');

function formatModeSummary(mode) {
  const preset = mode.qualityPreset === 'max' ? 'Max Quality' : mode.qualityPreset === 'fast' ? 'Fast' : 'Balanced';
  const gate = mode.approvalMode === 'auto' ? 'Auto-Approve' : 'Review & Edit';
  const ambition = mode.ambitionMode && mode.ambitionMode !== 'auto' ? ` · ambition=${mode.ambitionMode}` : '';
  return `${preset} · ${gate}${ambition}${mode.blueprintId ? ` · blueprint=${mode.blueprintId}` : ''}`;
}

function formatStartedRunMessage(run) {
  const nodeCount = run.graph?.nodes?.length ?? 0;
  const label = nodeCount > 0 ? `${nodeCount} nodes` : 'planning…';
  const statusHint = run.status === 'awaiting-approval'
    ? 'Plan ready for review in the Factory panel (or run /factory approve).'
    : (run.status === 'planning'
      ? 'Synthesizing multi-agent graph in the background — watch live progress in the Factory panel.'
      : `Status: ${run.status}. Watch live progress in the Factory panel.`);
  return `Factory started (${run.id}) — "${run.graph?.title || run.objective.slice(0, 72)}" (${label}).\n${statusHint}`;
}

async function resolveWorkingDir(ctx, agent, sessionId, signal) {
  return await resolveWorkspaceCwd(ctx, { parent: agent ?? null, sessionId, signal });
}

export async function executeFactoryCommand(service, invocation = {}, ctx = null) {
  const sessionId = invocation.agent?.id ?? invocation.agent?.session?.id ?? null;
  const raw = String(invocation.rawInput ?? '').trim();
  const tokens = raw ? raw.split(/\s+/).filter(Boolean) : [];
  const sub = (tokens[0] ?? '').toLowerCase();

  // 1. Bare `/factory` toggles Factory Mode ON <-> OFF like `/plan`
  if (!raw) {
    const prev = service.getSessionMode(sessionId);
    const nextArmed = !prev.armed;
    const mode = service.setSessionMode(sessionId, { armed: nextArmed });
    if (nextArmed) {
      return {
        kind: 'success',
        text: `Factory mode ON (${formatModeSummary(mode)}). Your next message will build a verified multi-agent graph. Run /factory again or /factory off to exit.`,
      };
    }
    return { kind: 'success', text: 'Factory mode OFF.' };
  }

  if (sub === 'help' || sub === '?') {
    return { kind: 'success', text: HELP_TEXT };
  }

  if (sub === 'status') {
    const mode = service.getSessionMode(sessionId);
    const active = service.getActiveRunForSession(sessionId);
    const lines = [
      `Agent Factory Mode: ${mode.armed ? 'ON' : 'OFF'} · ${formatModeSummary(mode)}`,
    ];
    if (active) {
      const done = (active.graph?.nodes ?? []).filter(n => n.status === 'completed').length;
      const total = active.graph?.nodes?.length ?? 0;
      const usd = active.telemetry?.totalUsd ? `$${active.telemetry.totalUsd.toFixed(4)}` : '$0.00';
      lines.push(`Active/Latest Run: ${active.id} [${active.status}] — ${done}/${total} nodes · ${usd}`);
    } else {
      lines.push('No Factory runs recorded for this session yet.');
    }
    return { kind: 'success', text: lines.join('\n') };
  }

  if (['off', 'exit', 'disable', 'disarm'].includes(sub) && tokens.length === 1) {
    service.setSessionMode(sessionId, { armed: false });
    return { kind: 'success', text: 'Factory mode OFF.' };
  }

  if (sub === 'on' || sub === 'arm') {
    const patch = { armed: true };
    const extraTokens = [];
    for (const tok of tokens.slice(1)) {
      const low = tok.toLowerCase();
      if (['fast', 'balanced', 'max'].includes(low)) patch.qualityPreset = low;
      else if (['review', 'auto'].includes(low)) patch.approvalMode = low;
      else if (['standard', 'masterpiece'].includes(low)) patch.ambitionMode = low;
      else extraTokens.push(tok);
    }
    const mode = service.setSessionMode(sessionId, patch);
    if (extraTokens.length === 0) {
      return {
        kind: 'success',
        text: `Factory mode ON (${formatModeSummary(mode)}). Send your next message and the Meta-Orchestrator will build & run your Factory graph.`,
      };
    }
    // `/factory on max <task>` -> arm with options and start immediately
    const cwd = await resolveWorkingDir(ctx, invocation.agent, sessionId, invocation.signal);
    const run = await service.startOrchestratedRun({
      sessionId,
      parent: invocation.agent ?? null,
      cwd,
      objective: extraTokens.join(' '),
      awaitCompletion: false,
    });
    return {
      kind: 'success',
      text: formatStartedRunMessage(run),
    };
  }

  if (tokens.length === 1 && ['fast', 'balanced', 'max'].includes(sub)) {
    const mode = service.setSessionMode(sessionId, { armed: true, qualityPreset: sub });
    return { kind: 'success', text: `Factory mode ON (${formatModeSummary(mode)}).` };
  }

  if (tokens.length === 1 && (sub === 'auto' || sub === 'review')) {
    const mode = service.setSessionMode(sessionId, { armed: true, approvalMode: sub });
    return { kind: 'success', text: `Factory mode ON (${formatModeSummary(mode)}).` };
  }

  if (sub === 'ambition') {
    const val = (tokens[1] ?? '').toLowerCase();
    if (!['auto', 'standard', 'masterpiece'].includes(val)) {
      return { kind: 'error', text: 'Usage: /factory ambition <auto|standard|masterpiece>' };
    }
    const mode = service.setSessionMode(sessionId, { armed: true, ambitionMode: val });
    return { kind: 'success', text: `Ambition mode set to "${val}" (${formatModeSummary(mode)}).` };
  }

  if (sub === 'blueprint' || sub === 'bp') {
    const query = tokens.slice(1).join(' ').trim();
    if (!query || query.toLowerCase() === 'none' || query.toLowerCase() === 'auto') {
      service.setSessionMode(sessionId, { blueprintId: null });
      return { kind: 'success', text: 'Blueprint cleared — Meta-Orchestrator will auto-synthesize the graph.' };
    }
    const bps = service.listBlueprints();
    const hit = bps.find(b => b.id === query || b.name.toLowerCase().includes(query.toLowerCase()));
    if (!hit) {
      return { kind: 'error', text: `Blueprint "${query}" not found. Available: ${bps.map(b => b.id).join(', ')}` };
    }
    service.setSessionMode(sessionId, { armed: true, blueprintId: hit.id });
    return { kind: 'success', text: `Selected Blueprint "${hit.name}" (${hit.id}) and enabled Factory mode.` };
  }

  if (sub === 'models' && tokens.length === 1) {
    const catalog = await service.catalogService.listCatalog();
    const settings = service.getSettings();
    return {
      kind: 'success',
      text: `Live Agent Factory Catalog:\n${service.catalogService.summarizeForPrompt(catalog, {
        quotaAware: settings.quotaAwareAutoRouting !== false,
        quotaGuardPercent: settings.quotaGuardPercent ?? 15,
      })}`,
    };
  }

  if (tokens.length === 1 && ['approve', 'pause', 'resume', 'stop', 'restart'].includes(sub)) {
    const active = service.getActiveRunForSession(sessionId);
    if (!active) return { kind: 'error', text: 'No active Factory run found for this session.' };
    if (sub === 'approve') await service.approveRun(active.id);
    else if (sub === 'pause') service.pauseRun(active.id);
    else if (sub === 'resume') service.resumeRun(active.id);
    else if (sub === 'stop') await service.stopRun(active.id, 'Stopped via /factory stop');
    else if (sub === 'restart') await service.restartRun(active.id, { mode: 'retry_failed' });
    return { kind: 'success', text: `Executed "${sub}" on run ${active.id}.` };
  }

  // 2. Free-text task (`/factory <task description>`) — arm Factory mode and synthesize graph immediately!
  service.setSessionMode(sessionId, { armed: true });
  const cwd = await resolveWorkingDir(ctx, invocation.agent, sessionId, invocation.signal);
  const run = await service.startOrchestratedRun({
    sessionId,
    parent: invocation.agent ?? null,
    cwd,
    objective: raw,
    awaitCompletion: false,
  });
  return {
    kind: 'success',
    text: formatStartedRunMessage(run),
  };
}

export function registerFactoryCommands(ctx, service) {
  const commands = typeof ctx?.get === 'function' ? ctx.get('commands') : ctx?.commands;
  if (!commands || typeof commands.register !== 'function') return () => {};
  try {
    return commands.register({
      definitionId: '@local/dsh-agent-factory:factory',
      name: 'factory',
      description: 'Toggle Agent Factory mode for this chat (or pass off / a task)',
      input: { hint: '[off | task]' },
      async handler(invocation) {
        try {
          return await service.handleRequest(() => executeFactoryCommand(service, invocation, ctx));
        } catch (error) {
          return { kind: 'error', text: error?.message ?? String(error) };
        }
      },
    });
  } catch {
    return () => {};
  }
}

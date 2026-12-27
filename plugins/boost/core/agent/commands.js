/**
 * Human-facing `/boost` slash command registered on `ctx.commands`.
 *
 * - `/boost <task>` — starts immediately with zero scoping interview
 * - `/boost status` — displays active and recent Boost run status
 * - `/boost stop` — aborts active Boost run(s)
 * - `/boost help` — usage help
 */

import { formatBoostMarkdown } from '../helpers.js';
import { getOptionalService } from '../shared/cordis-utils.js';

const HELP_TEXT = [
  'Boost commands (`/boost`):',
  '  /boost <task>   — start 3-phase Boost immediately (DeepCoder/DeepInvestigator + Break-It Challenger)',
  '  /boost status   — show active and recent Boost runs',
  '  /boost stop     — abort the currently running Boost task',
  '  /boost help     — show this help',
].join('\n');

function formatStatusText(service) {
  const status = service.getStatus();
  if (!status.active.length && !status.recent.length) {
    return 'No Boost runs recorded yet. Use `/boost <task>` to start one.';
  }
  const lines = ['### Boost Status'];
  if (status.active.length > 0) {
    lines.push(`**Active (${status.active.length}):**`);
    for (const r of status.active) {
      lines.push(`- \`${r.runId}\` [${r.mode}] phase ${r.phase}, round ${r.round || 1} — ${r.objective.slice(0, 100)}`);
    }
  } else {
    lines.push('**Active:** none');
  }
  if (status.recent.length > 0) {
    lines.push('', `**Recent (${status.recent.length}):**`);
    for (const r of status.recent.slice(0, 8)) {
      lines.push(`- \`${r.runId}\` [${r.status}] (${r.mode}, ${r.rounds?.length ?? 0} round(s), ${r.meteredDelegatedTokens} tok) — ${r.objective.slice(0, 90)}`);
    }
  }
  return lines.join('\n');
}

export async function executeBoostCommand(service, invocation = {}) {
  const raw = String(invocation.rawInput ?? '').trim();
  if (!raw || raw.toLowerCase() === 'help' || raw === '?') {
    return { kind: 'success', text: HELP_TEXT };
  }
  const lower = raw.toLowerCase();
  if (lower === 'status') {
    return { kind: 'success', text: formatStatusText(service) };
  }
  if (lower === 'stop' || lower === 'cancel' || lower === 'abort') {
    const count = service.stopRun();
    return {
      kind: 'success',
      text: count > 0 ? `Stopped ${count} active Boost run(s).` : 'No active Boost run to stop.',
    };
  }

  const result = await service.runBoost({
    objective: raw,
    parent: invocation.agent,
  }, invocation.signal);

  return {
    kind: result.status === 'verified-complete' ? 'success' : 'error',
    text: formatBoostMarkdown(result),
  };
}

export function registerBoostCommand(ctx, service) {
  const commands = getOptionalService(ctx, 'commands');
  if (!commands || typeof commands.register !== 'function') return () => {};
  try {
    return commands.register({
      definitionId: '@local/dsh-boost:boost',
      name: 'boost',
      description: 'Run 3-phase Boost (DeepCoder/DeepInvestigator + Break-It Challenger + verification)',
      input: { hint: '<task description | status | stop | help>' },
      async handler(invocation) {
        try {
          return await executeBoostCommand(service, invocation);
        } catch (error) {
          return { kind: 'error', text: error?.message || String(error) };
        }
      },
    });
  } catch {
    return () => {};
  }
}

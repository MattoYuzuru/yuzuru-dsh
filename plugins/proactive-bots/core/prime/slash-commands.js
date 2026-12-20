/**
 * Zero-Token Slash Command Dispatcher (`/dots`, `/dot`) for `@local/dsh-proactive-bots`.
 *
 * Supports:
 *  - `/dots`                           — fleet status overview
 *  - `/dots pause [reason]`            — activate Global Kill Switch (<100ms)
 *  - `/dots resume`                    — resume Global Kill Switch
 *  - `/dots approve [approvalId]`      — list or approve pending approval
 *  - `/dot model <route|tier|policy|status|NL>` — live model/tier/policy switching
 *  - `/dot <slug> <message>`           — direct prompt/trigger to a bot by slug
 */

import { getOptionalService } from '../shared/cordis-utils.js';
import { PRIME_BOT_ID, resolvePrimaryCompanionBot } from '../domain/prime-bootstrap.js';

const HELP_TEXT = [
  'Dots commands (/dots, /dot):',
  '  /dots                         — list proactive bots & kill-switch/approval status',
  '  /dots pause [reason]          — trigger Global Kill Switch (pause all bots)',
  '  /dots resume                  — resume fleet after pause',
  '  /dots approve [approvalId]    — list pending approvals or approve an ID',
  '  /dot model <provider/model [effort] | tier T0..T3 | policy subscription_first|free_only|budget_cash_allowed | status>',
  '  /dot <slug> <message>         — message or trigger a bot directly',
].join('\n');

export async function executeDotsSlashCommand(services, commandName, rawInput = '') {
  const { repository, killSwitch, policyGate, modelRouter, botRunner, primeHandlers } = services;
  const input = String(rawInput ?? '').trim();
  const cmd = String(commandName ?? 'dots').toLowerCase().replace(/^\//, '');

  if (input === 'help' || input === '?') {
    return { kind: 'success', text: HELP_TEXT };
  }

  if (cmd === 'dots') {
    if (!input || input === 'status' || input === 'list') {
      const fleet = await primeHandlers.bot_list();
      const paused = killSwitch.isGlobalPaused();
      const lines = [
        `Dots Fleet (${fleet.count} bots) — Kill Switch: ${paused ? 'ACTIVE (PAUSED)' : 'OFF'}`,
        ...fleet.bots.map(b => `- ${b.slug} [${b.status}, ${b.horizon}, ${b.billingPolicy}] -> ${b.primaryRoute}${b.pendingApprovals ? ` (${b.pendingApprovals} pending)` : ''}`),
      ];
      return { kind: 'success', text: lines.join('\n'), data: fleet };
    }

    const pauseMatch = /^pause(?:\s+([\s\S]+))?$/i.exec(input);
    if (pauseMatch) {
      const res = await killSwitch.triggerGlobal({ reason: pauseMatch[1]?.trim() || '/dots pause command', actor: 'user' });
      return {
        kind: 'success',
        text: `Global Kill Switch activated in ${res.elapsedMs}ms (aborted ${res.abortedRuns.length} run(s), paused ${res.pausedApprovals} approval(s)).`,
        data: res,
      };
    }

    if (/^resume$/i.test(input)) {
      const res = await killSwitch.resumeGlobal({ actor: 'user' });
      return { kind: 'success', text: 'Global Kill Switch cleared. Fleet resumed.', data: res };
    }

    const approveMatch = /^approve(?:\s+([A-Za-z0-9_-]+))?$/i.exec(input);
    if (approveMatch) {
      const id = approveMatch[1];
      if (!id) {
        const pending = await repository.listApprovals({ status: 'pending' });
        if (pending.length === 0) return { kind: 'success', text: 'No pending approvals.' };
        return {
          kind: 'success',
          text: pending.map(a => `- ${a.id} [${a.riskTier}${a.tainted ? ' TAINTED' : ''}] ${a.title}`).join('\n'),
          data: { pending },
        };
      }
      try {
        const decided = await policyGate.decideApproval(id, { decision: 'approved', decidedBy: 'user' });
        return { kind: 'success', text: `Approval ${decided.id} -> ${decided.status}.`, data: decided };
      } catch (err) {
        return { kind: 'error', text: `Cannot approve ${id} from slash command: ${err?.message || 'step-up required'}. Use the Approvals UI.`, data: { approvalId: id } };
      }
    }

    return { kind: 'error', text: `Unknown /dots subcommand "${input}".\n${HELP_TEXT}` };
  }

  // `/dot ...`
  if (cmd === 'dot') {
    if (!input) return { kind: 'success', text: HELP_TEXT };

    // `/dot model ...`
    const modelMatch = /^model(?:\s+([\s\S]+))?$/i.exec(input);
    if (modelMatch) {
      const rest = (modelMatch[1] ?? 'status').trim();
      const primary = typeof resolvePrimaryCompanionBot === 'function'
        ? await resolvePrimaryCompanionBot(repository).catch(() => null)
        : null;
      const targetBotId = primary?.id ?? PRIME_BOT_ID;
      const res = await primeHandlers.routing_switch_model({
        botId: targetBotId,
        action: 'parse_intent',
        phrase: rest,
      });
      if (!res.ok) {
        return { kind: 'error', text: `Model switch blocked: ${res.preflight?.reason ?? 'preflight rejected'}`, data: res };
      }
      const route = res.resolved?.selected
        ? `${res.resolved.selected.provider}/${res.resolved.selected.model} (${res.resolved.selected.billingTier})`
        : 'pause_and_ask';
      return {
        kind: 'success',
        text: `Model routing [${res.policy.billingPolicy}, tier=${res.policy.tier}] -> ${route} (daily cash: $${(res.dailyCashUsd ?? 0).toFixed(2)})`,
        data: res,
      };
    }

    // `/dot <slug> <msg>`
    const dotMatch = /^([a-z0-9_-]+)\s+([\s\S]+)$/i.exec(input);
    if (!dotMatch) {
      return { kind: 'error', text: `Usage: /dot <slug> <message> or /dot model <...>\n${HELP_TEXT}` };
    }
    const slug = dotMatch[1].toLowerCase();
    const message = dotMatch[2].trim();
    const bot = await repository.getBotBySlug(slug);
    if (!bot) {
      return { kind: 'error', text: `Bot slug "${slug}" not found.` };
    }
    if (bot.status !== 'active') {
      return { kind: 'error', text: `Bot "${bot.slug}" is ${bot.status}; only active bots can be triggered (approve pending scopes first).` };
    }
    try {
      const tick = await botRunner.executeTick({
        bot,
        promptOverride: message,
        triggerKind: 'user_chat',
        directUserRequest: true,
        bypassStage0: false,
      });
      return {
        kind: 'success',
        text: `[${bot.slug}] (${tick.run.status}): ${tick.run.summary}`,
        data: tick,
      };
    } catch (err) {
      return { kind: 'error', text: `[${bot.slug}] ${err?.message || String(err)}` };
    }
  }

  return { kind: 'error', text: HELP_TEXT };
}

export function registerDotsSlashCommands(ctx, services) {
  const commands = getOptionalService(ctx, 'commands');
  if (!commands || typeof commands.register !== 'function') return () => {};

  const disposers = [];
  const specs = [
    {
      definitionId: '@local/dsh-proactive-bots:dots',
      name: 'dots',
      description: 'Inspect proactive bots fleet, trigger Kill Switch (/dots pause/resume), or manage approvals',
      input: { hint: '[status | pause | resume | approve <id>]' },
    },
    {
      definitionId: '@local/dsh-proactive-bots:dot',
      name: 'dot',
      description: 'Message a proactive bot (/dot <slug> <msg>) or live-switch models (/dot model ...)',
      input: { hint: '<slug> <message> | model <route|tier|policy|status>' },
    },
  ];

  for (const spec of specs) {
    try {
      disposers.push(commands.register({
        ...spec,
        async handler(invocation) {
          try {
            return await executeDotsSlashCommand(services, spec.name, invocation?.rawInput ?? '');
          } catch (error) {
            return { kind: 'error', text: error?.message ?? String(error) };
          }
        },
      }));
    } catch {}
  }

  return () => {
    for (const d of [...disposers].reverse()) {
      try { d?.(); } catch {}
    }
  };
}

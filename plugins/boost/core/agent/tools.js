/**
 * Root-scoped `boost_run` tool definition (`@local/dsh-boost`).
 *
 * - Passes DSH 0.4.0-rc.1 `assertSupportedJsonSchema` for Native & PTC compatibility.
 * - Explicitly omits `timeoutMs` so long Boost runs are never killed by tool timeout policy.
 * - Scoped via `tools.include(...)` to root & non-restricted agents (`!isRestrictedPreset`).
 */

import { getOptionalService } from '../shared/cordis-utils.js';
import { formatBoostMarkdown } from '../helpers.js';
import { isRootEligibleAgent } from '../../isolate-tools.js';

export const BOOST_TOOL_NAME = 'boost_run';

export function createBoostTool(service) {
  return {
    name: BOOST_TOOL_NAME,
    description: 'Run a 3-phase Boost loop (Phase 1 strategy -> Phase 2 DeepCoder/DeepInvestigator + adversarial Break-It Challenger + improvement rounds -> Phase 3 verified delivery) with dirty-baseline Git or non-Git delta snapshots and real check logs.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['objective'],
      properties: {
        objective: { type: 'string', description: 'Exact bug, refactor, or investigation objective.' },
        criteria: { type: 'string', description: 'Observable acceptance criteria or invariants to verify.' },
        mode: { type: 'string', enum: ['auto', 'coder', 'investigator'], description: '"auto" (default), "coder" (DeepCoder), or "investigator" (read-only DeepInvestigator).' },
        maxRounds: { type: 'integer', description: 'Optional positive cap within the configured Boost limit.' },
        maxDelegatedTokens: { type: 'integer', description: 'Optional cumulative delegated token ceiling.' },
        allowWhitespaceOnly: { type: 'boolean', description: 'Allow running with whitespace-only check when no test suite is detected.' },
        rollbackOnFailure: { type: 'boolean', description: 'Restore workspace delta back to baseline if the run fails.' },
        checks: {
          type: 'array',
          description: 'Optional acceptance check commands.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'command'],
            properties: {
              name: { type: 'string' },
              command: { type: 'string' },
              timeoutMs: { type: 'integer' },
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['result'],
        properties: {
          result: {
            type: 'object',
            additionalProperties: true,
            required: ['runId', 'status', 'rounds', 'meteredDelegatedTokens', 'maxDelegatedTokens'],
            properties: {
              runId: { type: 'string' },
              mode: { type: 'string' },
              phase: { type: 'integer' },
              status: { type: 'string' },
              rounds: { type: 'array' },
              meteredDelegatedTokens: { type: 'integer' },
              maxDelegatedTokens: { type: 'integer' },
              detail: { type: 'string' },
              summary: { type: 'string' },
              digest: { type: 'string' },
              whitespaceOnly: { type: 'boolean' },
              nonGitWorkspace: { type: 'boolean' },
              rolledBack: { type: 'boolean' },
              rollbackSkipped: { type: 'string' },
              rollbackError: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatBoostMarkdown(value?.result ?? value) }],
      presentationMeta: (_args, value) => ({
        runId: value?.result?.runId ?? '',
        mode: value?.result?.mode ?? 'deep-coder',
        status: value?.result?.status ?? 'unknown',
        rounds: Array.isArray(value?.result?.rounds) ? value.result.rounds.length : 0,
      }),
    },
    presentCall: (args = {}) => ({
      card: 'generic',
      title: `Boost (${args.mode || 'auto'}): ${String(args.objective ?? '').slice(0, 60)}`,
      kind: 'delegate',
      rawInput: args,
    }),
    async execute(args, exec) {
      const result = await service.runBoost({
        ...args,
        parent: exec?.agent,
      }, exec?.signal);
      return { result };
    },
  };
}

export function registerBoostTool(ctx, service) {
  const tools = getOptionalService(ctx, 'tools');
  if (!tools || typeof tools.include !== 'function') return () => {};
  const tool = createBoostTool(service);
  return tools.include({
    get(name, scope) {
      if (name !== tool.name) return undefined;
      return isRootEligibleAgent(ctx, scope) ? tool : undefined;
    },
    getAll(scope) {
      return isRootEligibleAgent(ctx, scope) ? [tool] : [];
    },
  });
}

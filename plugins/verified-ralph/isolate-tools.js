import S from '@deepseek-ai/schemastery';

export const name = 'verified-ralph-isolate-tools';
export const inject = ['tools'];
export const Config = S.object({ allow: S.array(S.string()).required() });

export function apply(ctx, { allow }) {
  // Preset registrations live one scope above the Agent. Apply the mask
  // after composition, from the Agent, to admit the preset's tools as well
  // as the structured-output tool registered directly on that Agent.
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow });
  });
}

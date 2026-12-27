import { z } from 'zod';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';

function contribution(createTypertRemoteInfo, z, pkg, name) {
  const frame = z.strictObject({
    id: z.number().int().nonnegative(),
    type: z.string().min(1).max(128),
    payload: z.record(z.string(), z.json()),
  });
  return createTypertRemoteInfo({
    package: pkg,
    methods: {
      [name + '/follow']: {
        service: name,
        description: 'Watch live DeepDive session, overlay, approval, and action timeline updates.',
        mode: 'stream',
        invocation: { kind: 'direct' },
        parameters: [],
        cancellation: { parameter: 'signal' },
        result: { mode: 'strict', typeSymbol: pkg + '#Frame', create: () => frame },
        sourceLocation: { file: 'core/transport/follow.js', line: 1, column: 1 },
      },
    },
  }, z);
}

const remote = contribution(createTypertRemoteInfo, z, '@local/dsh-deep-dive', 'localDeepDive');
export const TYPERT = {
  package: remote.package,
  face: 'host',
  schemas: [],
  get invocations() { return remote.descriptors; },
  model: { services: [], objects: [], events: [] },
};

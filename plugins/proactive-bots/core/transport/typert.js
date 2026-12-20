/**
 * DSH Gateway Remote Stream contract (`localProactiveBots/follow`) matching
 * `@deepseek-ai/dsh-typert-protocol` conventions.
 */

import { z } from 'zod';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';

function contribution(createInfo, zod, pkg, serviceName) {
  const frame = zod.strictObject({
    id: zod.number().int().nonnegative(),
    type: zod.string().min(1).max(128),
    payload: zod.record(zod.string(), zod.json()),
  });
  return createInfo({
    package: pkg,
    methods: {
      [`${serviceName}/follow`]: {
        service: serviceName,
        description: 'Stream live Proactive Bots fleet updates, approvals, deliveries, kill-switch, cloud sync, and voice call frames.',
        mode: 'stream',
        invocation: { kind: 'direct' },
        parameters: [],
        cancellation: { parameter: 'signal' },
        result: { mode: 'strict', typeSymbol: `${pkg}#Frame`, create: () => frame },
        sourceLocation: { file: 'core/transport/follow.js', line: 1, column: 1 },
      },
    },
  }, zod);
}

const remote = contribution(createTypertRemoteInfo, z, '@local/dsh-proactive-bots', 'localProactiveBots');

export const TYPERT = {
  package: remote.package,
  face: 'host',
  schemas: [],
  get invocations() {
    return remote.descriptors;
  },
  model: { services: [], objects: [], events: [] },
};

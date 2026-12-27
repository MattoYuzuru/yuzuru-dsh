import { ConflictError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { memoryRequester } from './route-policy.js';

const copy = {
  en: {
    title: 'Allow this bot to read its own notes and selected messages?',
    preview: 'This bot can use relevant notes you saved in its profile, including older ones. When you ask about messages, it sees only your question and the excerpts you select. A cloud model may receive this data. Other bots and shared memory keep their existing permissions. Revoke in Profile → Memory. You cannot recall data already sent.',
  },
  ru: {
    title: 'Разрешить боту читать свои заметки и выбранные сообщения?',
    preview: 'Бот сможет учитывать ваши заметки в этом профиле, в том числе старые. При выборе сообщений он увидит только вопрос и отмеченные выдержки. Данные могут попасть в облачную модель. Права других ботов и доступ к общей памяти не изменятся. Отозвать разрешение можно в профиле → «Память». Уже отправленные данные вернуть нельзя.',
  },
};

function requireMatch(bot, op) {
  if (!bot || bot.id !== op.botId || bot.createdAt !== op.expectedCreatedAt ||
      bot.revision !== op.expectedRevision) throw new ConflictError('ACCESS_CHANGED');
}

function requireEligible(services, bot, op) {
  requireMatch(bot, op);
  if (bot.role !== 'specialist' || bot.immutableSystemBot || bot.status !== 'active' || bot.ownMemoryGrant ||
    bot.governance?.defaultMode === 'dry_run' || memoryRequester(bot).allowedCompartments.includes('PERSONAL_PRIVATE')) {
    throw new PolicyDeniedError('ACCESS_DENIED');
  }
  services.killSwitch?.assertCanRun?.(bot.id);
}

// Only called by the owner HTTP controller. No manifest or arbitrary patch
// crosses the boundary. The decision names the exact profile the owner saw.
export async function changeOwnMemory(services, body) {
  const { action, botId, expectedRevision, expectedCreatedAt, language } = body;
  const { repository, policyGate } = services;
  const revoke = action === 'revoke_own_memory';
  if (typeof botId !== 'string' || !botId.trim() || !Number.isInteger(expectedRevision) || !expectedCreatedAt ||
      typeof expectedCreatedAt !== 'string' || (!revoke && !['ru', 'en'].includes(language)) ||
      Object.keys(body).length !== (revoke ? 4 : 5)) throw new ValidationError('Invalid memory access request');
  if (revoke) {
    const bot = await repository.patchBot(botId, current => {
      requireMatch(current, body);
      if (!current.ownMemoryGrant) throw new ConflictError('ACCESS_CHANGED');
      return { ownMemoryGrant: null };
    });
    services.eventBus?.publish?.('bot/updated', { bot });
    await services.auditLedger?.append({ actor: 'user', botId, actionType: 'memory.revoke_own_read',
      riskTier: 'L0', policyDecision: 'approved_by_user', redactedSummary: 'Personal notes and message selection access revoked' });
    return { revoked: true, bot };
  }
  const bot = await repository.getBot(botId);
  requireEligible(services, bot, body);
  const pendingOperation = { kind: 'own_memory_read', botId, expectedRevision, expectedCreatedAt };
  const approval = await policyGate.createApprovalRequest({
    botId, riskTier: 'L3', actionType: 'memory.own_read', pendingOperation, ttlMs: 300_000, ...copy[language],
  });
  services.eventBus?.publish?.('approval/requested', { approval });
  return { approval };
}

export function grantOwnMemory(services, bot, decision) {
  if (decision.actionType !== 'memory.own_read' || decision.riskTier !== 'L3' ||
      decision.decidedBy !== 'user' || decision.pendingOperation?.kind !== 'own_memory_read') {
    throw new PolicyDeniedError('ACCESS_DENIED');
  }
  requireEligible(services, bot, decision.pendingOperation);
  // A new decision ID invalidates previews from before an off/on cycle.
  return { ...bot, ownMemoryGrant: decision.id };
}

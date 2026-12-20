import { ValidationError, PolicyDeniedError } from '../shared/errors.js';
import { createPrefixedId } from '../shared/ids.js';

// factory metadata and the allowFactoryHandoff flag are retained for existing histories/policies.
// Only the owner HTTP route may submit a proposal. Providers own all execution details.
export function createFactoryBridge({ ctx, repository, eventBus, killSwitch, redactor, clock }) {
  const locked = new Set();
  function resolve(id) {
    const p = ctx?.bail?.('workflow/resolve-planner', id);
    if (p?.version !== 1 || typeof p.plan !== 'function' || typeof p.id !== 'string' ||
        !/^[a-z0-9_-]{1,80}$/.test(p.id) || (id && p.id !== id)) return null;
    return p;
  }
  async function check(bot) {
    const settings = await repository.getSettings();
    if (settings.globalPaused || settings.billingPolicy === 'free_only') throw new PolicyDeniedError('Planner disabled by fleet policy');
    if (!bot || bot.status !== 'active' || !bot.modelRouting?.allowFactoryHandoff ||
        bot.modelRouting.billingPolicy === 'free_only' || bot.governance?.defaultMode === 'dry_run') {
      throw new PolicyDeniedError('Planning unavailable under this Dot policy');
    }
    killSwitch.assertCanRun(bot.id);
  }
  async function describe(bot) {
    try {
      await check(bot);
      const p = resolve();
      return p ? { id: p.id, label: p.label, skill: p.skill } : null;
    } catch { return null; }
  }
  async function save(message) {
    const row = await repository.appendChatMessage(message);
    eventBus.publish('chat/message', row);
    return row;
  }
  const lookup = async (botId, id) => (await repository.listChatMessages(botId, {limit:400}))
    .find(m => m.id === id && m.botId === botId);
  async function propose({bot, mission, step, signal}) {
    await check(bot);
    const provider = resolve();
    if (!provider) return { status: 'unavailable', accepted: false };
    let objective = mission?.objective || mission?.title || step?.objective || step?.title || step?.description;
    if (mission?.sourceMessageId) {
      const source = await lookup(bot.id, mission.sourceMessageId);
      if (source?.role !== 'user') throw new ValidationError('Source message unavailable');
      objective = source.text;
    }
    if (typeof objective !== 'string' || !objective.trim() || objective === 'Execute' || objective.length > 5000)
      throw new ValidationError('Specify a concrete objective (1–5000 characters)');
    const criteria = [mission?.criteria, step?.criteria, step?.acceptanceCriteria]
      .flat().filter(s => typeof s === 'string' && s.trim());
    if (criteria.length > 12 || criteria.some(s=>s.length > 450)) throw new ValidationError('At most 12 criteria of 450 characters each');
    signal?.throwIfAborted();
    const row = await save({ id: createPrefixedId('msg'), botId: bot.id, role: 'assistant',
      text: redactor.scrubString(objective), createdAt: clock().toISOString(),
      metadata: { factory: { state: 'proposed', providerId: provider.id, providerLabel: provider.label,
        criteria: criteria.map(s => redactor.scrubString(s)) } } });
    return { status: 'awaiting_owner', accepted: false, messageId: row.id, instructions: 'Proposal saved. No run started. Owner can request and review a plan.' };
  }
  async function transition({botId, messageId, action}) {
    if (action !== 'plan_submit' || !botId || !messageId || locked.has(messageId)) throw new ValidationError('Invalid or busy proposal');
    locked.add(messageId);
    try {
      const row = await lookup(botId, messageId);
      const f = row?.metadata?.factory;
      if (!f || row.role !== 'assistant') throw new ValidationError('Proposal unavailable');
      if (f.state !== 'proposed') throw new ValidationError('Proposal already claimed. Check existing runs.');
      await check(await repository.getBot(botId));
      // Legacy proposals have no provider identity. Never send them to an arbitrary new plugin.
      const provider = f.providerId && resolve(f.providerId);
      if (!provider) throw new ValidationError('Planner unavailable. Request a new proposal.');
      f.state = 'submitting';
      await save(structuredClone(row));
      try {
        const { runId } = await provider.plan({ objective: row.text, criteria: [...f.criteria] });
        if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) throw new ValidationError('Invalid receipt');
        f.state = 'submitted';
        f.runId = runId;
      } catch {
        f.state = 'unknown';
        await save(row);
        throw new ValidationError('Submission unconfirmed. Check existing runs before retrying.');
      }
      return { userVisibleMessage: await save(row) };
    } finally { locked.delete(messageId); }
  }
  async function listStatuses(botId) {
    const rows = await repository.listChatMessages(botId, {limit:400});
    const result = [];
    for (const row of rows.filter(m => m.botId === botId && m.role === 'assistant' && m.metadata?.factory?.runId).slice(-5)) {
      const f = row.metadata.factory;
      let status;
      try { status = f.providerId && resolve(f.providerId)?.inspect?.(f.runId)?.status; } catch {}
      const labels = new Map(Object.entries({
        planning:'составляется план', 'awaiting-approval':'план ждёт подтверждения', running:'выполняется',
        completed:'завершено', succeeded:'завершено', failed:'ошибка', cancelled:'отменено', paused:'на паузе',
      }));
      result.push({ runId:f.runId, messageId:row.id, title:row.text.slice(0,90),
        providerLabel:f.providerLabel, status:labels.get(status) ?? 'статус недоступен' });
    }
    return result;
  }
  return { propose, transition, describe, listStatuses };
}

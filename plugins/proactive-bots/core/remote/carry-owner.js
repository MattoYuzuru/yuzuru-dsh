import { carryLimit, carryText, importText, isProjectPacket, projectCommand, temporaryThread, transferText } from './shared/carry.js';
import { shouldSkipMemory } from '../memory/fact-extractor.js';
import { ValidationError } from '../shared/errors.js';

const fail = code => { throw new ValidationError('transfer_' + code); };
const allowed = new Set(['busy', 'private', 'expired', 'budget', 'cancelled', 'project_size', 'destination', 'delivery', 'selection']);

export function createOwnerCarry({ adapter, scrub, now, life, sender }) {
  const sessions = new Map();
  let generation = 0;
  function remove(key) {
    const thread = sessions.get(key);
    thread?.clear();
    sessions.delete(key);
  }
  function reset() { generation++; for (const key of sessions.keys()) remove(key); }
  async function handle({ body, signal }, issue = true) {
    const { op, botId, sessionId } = body;
    const stop = AbortSignal.any([signal, life.signal, AbortSignal.timeout(95_000)].filter(Boolean));
    const revision = generation;
    const valid = () => revision === generation && !stop.aborted && typeof botId === 'string' && botId.length > 0 && botId.length <= 160;
    if (!valid()) fail('expired');
    for (const [key, thread] of sessions) if (!thread.live()) remove(key);
    const command = text => {
      const project = Object.hasOwn(body, 'goal');
      if (project && (shouldSkipMemory(body.goal) || shouldSkipMemory(text))) fail('private');
      const command = project ? projectCommand(body.goal, text, scrub) : '/carry\n' + text;
      const direct = issue && sender?.preview(botId, op, command);
      return { command, ...(direct && { direct }) };
    };
    try {
      if (op === 'send' && issue && sender && ['summary', 'copy', 'export'].includes(body.source)) {
        return await sender.send({ botId, op: body.source, ticket: body.ticket, signal: stop,
          rebuild: () => handle({ body: { ...body, op: body.source }, signal: stop }, false) });
      }
      if (op === 'summary') {
        // A newly authored public note. Do not fetch a mission, its title,
        // checkpoint, conversation or other LocalBound material here.
        if (!Object.hasOwn(body, 'goal') || sessionId || !body.note) fail('selection');
        await adapter.carryAccess(botId);
        if (!valid()) fail('expired');
        return command(body.note);
      }
      if (op === 'list' || op === 'export') {
        const rows = await adapter.carryHistory({ botId });
        if (!valid()) fail('expired');
        if (op === 'list') return { items: rows };
        const ids = body.ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > 6) fail('selection');
        const selected = rows.filter(r => ids.includes(r.id));
        if (selected.length !== ids.length) fail('selection');
        const text = transferText(selected, scrub, body.locale === 'en');
        if (!text) fail('size');
        return command(text);
      }
      if (op === 'review') {
        const context = importText(body.text, scrub);
        if (isProjectPacket(body.text) && (!context || shouldSkipMemory(context))) fail('packet');
        if (!context) fail(typeof body.text === 'string' && body.text.trim().replace(/^\/carry\s+/i, '').length > carryLimit ? 'size' : 'private');
        const state = await adapter.describe({ botId });
        if (state.paused || state.botId !== botId || !state.modelId) fail('unavailable');
        const selection = { botId, modelId: state.modelId, effort: state.effort, revision: state.revision };
        const route = await adapter.carryRoute(selection);
        if (!valid()) fail('expired');
        if (sessions.size >= 6) fail('busy');
        const thread = temporaryThread({ adapter, scrub, now, route, context, selection });
        sessions.set(thread.id, Object.assign(thread, { botId, accepted: false }));
        return { sessionId: thread.id, expiresAt: thread.deadline, context, label: route.label, paid: route.paid, rates: route.rates };
      }
      const thread = sessions.get(sessionId);
      if (!thread || thread.botId !== botId || !thread.live()) {
        if (op === 'clear') return { cleared: true };
        fail('expired');
      }
      if (op === 'clear') { remove(thread.id); return { cleared: true }; }
      if (op === 'accept' || op === 'copy') {
        await thread.revalidate();
        if (!valid() || !thread.live()) fail('expired');
      }
      if (op === 'accept' && !thread.accepted) { thread.accepted = true; return { accepted: true }; }
      if (!thread.accepted) fail('expired');
      if (op === 'cancel') { thread.cancel(); return { cancelled: true }; }
      if (op === 'ask' && Number.isSafeInteger(body.version)) {
        const result = await thread.ask(body.text, stop, body.version);
        if (!valid() || !thread.live() || !carryText(result.text, scrub, 4800)) fail('expired');
        return { answer: result.text, version: result.version };
      }
      if (op === 'copy') {
        if (body.version !== thread.version) fail('expired');
        const rows = thread.rows();
        const indexes = body.indexes;
        if (!Array.isArray(indexes) || !indexes.length || indexes.length > 6) fail('selection');
        const selected = rows.filter((_, n) => indexes.includes(n));
        if (selected.length !== indexes.length) fail('selection');
        const text = transferText(selected, scrub, body.locale === 'en');
        if (!text) fail('size');
        return command(text);
      }
      fail('request');
    } catch (error) {
      if (error instanceof ValidationError && /^transfer_/.test(error.message)) throw error;
      fail(allowed.has(error?.code) ? error.code : 'unavailable');
    }
  }
  return { handle, reset };
}

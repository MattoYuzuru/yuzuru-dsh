import { canReuseChatMessage } from '../shared/chat-reply.js';
import { computeStateHash } from '../shared/hash.js';
import { ConflictError, ValidationError } from '../shared/errors.js';
import { shouldBypassMemory, shouldSkipMemory } from '../memory/fact-extractor.js';
import { hasBorrowedSpeech, disownedRevision } from '../memory/attribution.js';
import { carryText } from '../remote/shared/carry.js';

// Keep this boundary smaller than the chat renderer. A visible call summary,
// form, imported excerpt or attachment description is not an ordinary turn.
const allowedFields = new Set(['id', 'botId', 'runId', 'createdAt', 'role', 'text', 'metadata', 'envelopeId', 'dryRun', 'attachments']);
const allowedMeta = new Set(['beat', 'route', 'reasoningEffort', 'durationMs', 'tainted']);
const reserved = /(?:^|\s)\/[\p{L}_]|(?:^|\n)\s*(?:\[[^\]]+\]:|\[\/?dots(?:\b| ·)|~~~|```)|<[/!?a-z]|(?:^|\s)(?:local[_-]?only|mac[_-]?only|localbound|owner[_-]?only)\b/iu;

function plain(value, redactor) {
  const text = carryText(value, v => redactor.scrubString(v), 4000);
  return text && !reserved.test(text.normalize('NFKC')) && !shouldSkipMemory(text) ? text : '';
}

function ordinary(row, botId, services, allowUpdates = false) {
  if (!row.id || !row.runId || !['user', 'assistant'].includes(row.role) ||
      row.dryRun || (row.attachments != null && (!Array.isArray(row.attachments) || row.attachments.length)) ||
      !Object.keys(row).every(k => allowedFields.has(k))) return false;
  const meta = row.metadata ?? {};
  if (meta.tainted || !Object.entries(meta).every(([k, v]) =>
    allowedMeta.has(k) && (v == null || ['string', 'number', 'boolean'].includes(typeof v)))) return false;
  if (meta.beat && !(row.role === 'assistant' && (['direct', 'deep', 'single'].includes(meta.beat)
    || (allowUpdates && ['ack', 'progress'].includes(meta.beat))))) return false;
  const memory = services.memoryIngestor?.isHistorySuppressed ? services.memoryIngestor : services.sqliteStore;
  return memory?.isHistorySuppressed && canReuseChatMessage(row, botId, memory)
    && Boolean(plain(row.text, services.redactor));
}

// The client provides only the identity of the last rendered row for a role.
// Never find an older substitute for an ineligible or stale selection.
export async function assignmentExcerpt(services, botId, source, offer = null) {
  const { messageId, role } = source ?? {};
  const unavailable = () => { throw new ConflictError('Assignment message unavailable'); };
  if (typeof botId !== 'string' || !botId || botId.length > 128 ||
      !['user', 'assistant'].includes(role) || typeof messageId !== 'string' || !messageId || messageId.length > 200 ||
      !services.redactor?.scrubString || !services.repository.listChatMessages) unavailable();
  const rows = await services.repository.listChatMessages(botId, { limit: 400 });
  const row = rows.findLast(m => m.botId === botId && m.role === role);
  const bot = await services.repository.getBot(botId);
  if (!bot || bot.id !== botId || bot.status === 'archived' || bot.locality === 'LocalBound' ||
      bot.channels?.desktopUi === false || !row || row.id !== messageId) unavailable();
  const sent = Date.parse(row.createdAt);
  if (offer && (role !== 'user' || !(sent > offer.since && sent <= +offer.now))) unavailable();
  if (!ordinary(row, botId, services)) unavailable();
  // A clean-looking answer may belong to a protected question. A missing
  // question (e.g. after history trimming) is not evidence of permission.
  const turn = rows.filter(m => m.runId === row.runId && m.botId === botId);
  if (turn.filter(m => m.role === 'user').length !== 1 || turn.some(m => !ordinary(m, botId, services, true))) unavailable();
  // A passive draft offer is narrower than a deliberate copy. It requires a
  // newly submitted owner turn with a final reply, after explicit consent.
  if (offer && (turn[0] !== row || turn.at(-1)?.role !== 'assistant' ||
      !['direct', 'deep', 'single'].includes(turn.at(-1).metadata?.beat) ||
      hasBorrowedSpeech(row.text) || disownedRevision(row.text) || shouldBypassMemory(row.text))) unavailable();
  const text = plain(row.text, services.redactor);
  const stamp = computeStateHash([botId, row.runId, row.id, role, text]);
  return offer ? { stamp, sent } : { text, stamp };
}

export function checkChatText(services, values) {
  if (!services.redactor?.scrubString || !values.every(value => plain(value, services.redactor))) {
    throw new ValidationError('Plain assignment text required');
  }
}

export async function checkChatAssignment(services, input, spec, guidance) {
  // Explicit text only. Keep the transient selection out of the stored row,
  // audit entries, events and model instructions.
  checkChatText(services, [spec.title, spec.objective, ...spec.successCriteria, ...(guidance ? [guidance] : [])]);
  if (input.excerpt != null) {
    const current = await assignmentExcerpt(services, input.botId, input.excerpt);
    if (current.stamp !== input.excerpt.stamp) throw new ConflictError('Assignment message changed');
  }
}

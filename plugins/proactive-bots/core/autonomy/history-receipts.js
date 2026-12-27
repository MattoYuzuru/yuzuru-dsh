import { selectionCandidates } from '../memory/selected-excerpts.js';
import { isLocalFreeRoute } from '../memory/route-policy.js';
import { sha256Hex } from '../shared/hash.js';
import { canReuseChatMessage } from '../shared/chat-reply.js';
import { ValidationError } from '../shared/errors.js';

const TTL = 20 * 60_000;
const LIMIT = 80;
const expired = () => ({ excerpts: [], omitted: 0, expired: true });
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 200;
const digest = slice => slice ? sha256Hex(slice) : null;

// Context assembly can drop a line to accommodate a smaller model. Describe
// only lines actually sent. No original text or source IDs enter chat metadata.
export function historyReceipt(block, packed, prompt, route, selection = false) {
  const keys = packed.excerpts.map(index => digest(block?.historySlices?.[index]));
  return {
    keys, question: sha256Hex(prompt),
    route: { provider: route.provider, model: route.model },
    metadata: {
      v: 1, ...(selection && { selection: true }), excerpts: keys.length, recent: packed.recent,
      clipped: Boolean(packed.clipped), unavailable: !block || Boolean(block.stats?.memoryUnavailable),
    },
  };
}

function original(rows, slice, botId, memory) {
  if (!slice.runId || !slice.user || slice.kind !== 'chat') return;
  const clean = text => String(text ?? '').replace(/\s+/gu, ' ').trim();
  const part = clean(slice.user).replace(/^…|…$/gu, '');
  return part && rows.find(row => row.role === 'user' && row.runId === slice.runId &&
    !row.dryRun && !row.metadata?.source && !row.attachments?.length &&
    canReuseChatMessage(row, botId, memory) && clean(row.text).includes(part))?.id;
}

// Only the built-in Connection owner handler exposes previews. A receipt
// cannot look up an arbitrary memory ID. Recompute the same scoped retrieval
// under the CURRENT policy and check the exact rendered fragments. Suppressed,
// changed, replaced, expired and no-longer-selected records disappear.
export function createHistoryReceipts(services) {
  const receipts = new Map();
  const memory = services.memoryIngestor;
  const now = () => (services.clock?.() ?? new Date()).getTime();
  function forget(id) {
    clearTimeout(receipts.get(id)?.timer);
    receipts.delete(id);
  }
  function clear() { for (const id of receipts.keys()) forget(id); }
  function remember(message, receipt) {
    if (!receipt?.keys.length || !validId(message?.id) || !validId(message.runId) || !validId(message.botId)
      || services.lifecycleSignal?.aborted || message.role !== 'assistant') return;
    if (receipt.metadata.selection ? message.metadata?.source !== 'selection' : message.metadata?.source) return;
    const { id, botId, runId } = message;
    forget(id);
    while (receipts.size >= LIMIT) forget(receipts.keys().next().value);
    const timer = setTimeout(() => forget(id), TTL);
    timer.unref?.();
    receipts.set(id, { ...receipt, botId, runId, at: now(), timer });
  }
  async function handle({ method, body, signal }) {
    if (method !== 'POST' || !validId(body?.messageId) || !validId(body?.botId)
      || Object.keys(body).some(k => !['area', 'botId', 'messageId'].includes(k))) {
      throw new ValidationError('Invalid chat history preview');
    }
    const { botId, messageId } = body;
    const proof = receipts.get(messageId);
    if (!proof || proof.botId !== botId) return expired();
    const alive = () => !signal?.aborted && !services.lifecycleSignal?.aborted && receipts.get(messageId) === proof
      && now() >= proof.at && now() < proof.at + TTL;
    if (!alive()) { forget(messageId); return expired(); }
    const selection = proof.metadata.selection === true;
    const [bot, rows] = await Promise.all([
      services.repository.getBot(botId),
      services.repository.listChatMessages(botId, { limit: 400, contextChannel: selection ? undefined : null }),
    ]);
    if (!alive() || !bot || bot.status !== 'active' || bot.id !== botId) return expired();
    const eligible = m => m.runId === proof.runId && !m.dryRun && (selection
      ? m.botId === botId && m.metadata?.source === 'selection' && !m.metadata?.channelId &&
        !memory.isHistorySuppressed(botId, m.runId)
      : !m.metadata?.source && canReuseChatMessage(m, botId, memory));
    const reply = rows.find(m => m.id === messageId && m.role === 'assistant' && eligible(m));
    const query = rows.find(m => m.role === 'user' && eligible(m) && sha256Hex(m.text) === proof.question);
    if (!query || reply?.metadata?.historyRead?.v !== 1) return expired();
    const block = selection ? {
      historySlices: (await selectionCandidates(services, bot, isLocalFreeRoute(proof.route))).map(row => row.slice),
    } : await memory.buildPromptMemoryBlock({
      bot, queryText: query.text, route: proof.route, historyOnly: true, ownerNotes: Boolean(bot.ownMemoryGrant),
    });
    if (!alive()) return expired();
    const available = new Map((block?.historySlices ?? []).filter(Boolean).map(s => [digest(s), s]));
    const excerpts = [];
    for (const key of proof.keys) {
      const row = key && available.get(key);
      if (!row || (row.runId && memory.isHistorySuppressed(botId, row.runId))) continue;
      const { id, runId, ...entry } = row;
      const target = original(rows, row, botId, memory);
      excerpts.push(target ? { ...entry, messageId: target } : entry);
    }
    return { excerpts, omitted: proof.keys.length - excerpts.length, expired: false };
  }
  return { handle, remember, reset: clear, dispose: clear };
}

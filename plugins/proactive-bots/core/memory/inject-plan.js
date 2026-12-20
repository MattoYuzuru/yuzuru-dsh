/**
 * 4-Tier KV-Cache-Safe `InjectPlan` Builder for `@local/dsh-proactive-bots`.
 *
 * Implements DendrEM's cache economics invariants:
 *  - Tier 0 (`BP1`, 1h TTL frozen sink): Static SOUL.md + immutable rules.
 *    NEVER contains volatile timestamps, UUIDs, or turn counters -> 100% prefix stability!
 *  - Tier 1 (Stable Branch Prefix): Canonically sorted branch summaries & pinned Working Core.
 *  - Tier 2 (`BP2`, 5m TTL append-only log): Verbatim recent turns/runs (append-only, never mutated mid-history).
 *  - Tier 3 (Volatile Turn Tail): Recalled episodes, Life Graph hits, prospective cues, and `<active_plan>`
 *    injected strictly at the user-role tail so BP1 & BP2 stay 100% KV-cache hot!
 *  - Larimar Scope Detector: injects 0 memory tokens on pure general-knowledge queries.
 *  - ConvoMem Small-Corpus Pass-Through: below threshold (`<= 30` records & `<= 4000` tokens),
 *    emits compact chronological observational log directly instead of fragmented RAG chunks.
 */

import { estimateTokens, sha256Hex } from '../shared/hash.js';
import { visibleInPrompt } from './dendrem-service.js';

const VOLATILE_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;
const VOLATILE_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

const PERSONAL_SCOPE_CUES_RE = /\b(my|mine|me|i\b|our|project|mission|goal|habit|schedule|calendar|telegram|inbox|email|budget|portfolio|bot|prime|remember|last time|yesterday|tomorrow|daily plan|deadline|trip|tokyo|preference|prefer)\b|(?:мо[йяеи]|меня|мне|наш|проект|мисси|цел[ьи]|привычк|расписан|календар|телеграм|почт|бюджет|портфел|бот|прайм|помни|вчера|завтра|план дня|дедлайн|предпочита)/i;

const GENERAL_KNOWLEDGE_RE = /^(?:what is|who is|define|explain|how does|syntax of|calculate|convert|translate|что такое|кто такой|объясни|как работает|синтаксис|посчитай|переведи)\b/i;

/**
 * Larimar Scope Detector: determines whether personal/episodic memory recall adds
 * expected free-energy reduction or if the query is pure general knowledge (0 memory tokens!).
 */
export function needsPersonalMemory(query) {
  const text = String(query ?? '').trim();
  if (!text) return false;
  if (PERSONAL_SCOPE_CUES_RE.test(text)) return true;
  if (GENERAL_KNOWLEDGE_RE.test(text)) return false;
  // Pure arithmetic or short generic code syntax lookup -> 0 memory tokens
  if (/^[\d\s+\-*/().=^%]+$/.test(text)) return false;
  if (text.length <= 24 && !PERSONAL_SCOPE_CUES_RE.test(text)) return false;
  return true;
}

/**
 * Strip volatile timestamps and random UUIDs from static Tier 0 sink text so BP1 never busts cache.
 */
export function sanitizeFrozenSink(text) {
  return String(text ?? '')
    .replace(VOLATILE_TIMESTAMP_RE, '[STATIC_REF]')
    .replace(VOLATILE_UUID_RE, '[STATIC_ID]')
    .trim();
}

/**
 * Build a deterministic, KV-cache-safe 4-Tier `InjectPlan`.
 */
export function buildInjectPlan({
  botSoul,
  staticPrimitives = '',
  workingCoreRecords = [],
  branchSummaries = [],
  appendOnlyLog = [],
  episodicRecords = [],
  recalledEdges = [],
  prospectiveCues = [],
  activePlan = '',
  userQuery = '',
  smallCorpusMaxRecords = 30,
  smallCorpusMaxTokens = 4000,
  forcePersonalRecall = false,
} = {}) {
  // Tier 0: BP1 Frozen Sink (1h TTL) — strictly static, never contains volatile tokens
  const tier0Parts = [];
  if (botSoul?.rawMarkdown) {
    tier0Parts.push(sanitizeFrozenSink(botSoul.rawMarkdown));
  } else if (botSoul?.identity) {
    tier0Parts.push(sanitizeFrozenSink(`# Identity\n${botSoul.identity}\n# Tone\n${botSoul.toneAndVoice ?? ''}`));
  }
  if (staticPrimitives) {
    tier0Parts.push(sanitizeFrozenSink(staticPrimitives));
  }
  const tier0Text = tier0Parts.filter(Boolean).join('\n\n');
  const bp1Hash = sha256Hex(tier0Text);

  // Tier 1: Stable Branch Prefix — canonically sorted, physically strips T2_PROPOSED!
  const visibleCore = (workingCoreRecords ?? [])
    .filter(visibleInPrompt)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const sortedSummaries = [...(branchSummaries ?? [])]
    .filter(Boolean)
    .map(s => String(s).trim())
    .sort((a, b) => a.localeCompare(b));

  const tier1Parts = [];
  if (visibleCore.length > 0) {
    tier1Parts.push('## Working Core\n' + visibleCore.map(r => `- [${r.title}] ${r.content}`).join('\n'));
  }
  if (sortedSummaries.length > 0) {
    tier1Parts.push('## Stable Summaries\n' + sortedSummaries.map(s => `- ${s}`).join('\n'));
  }
  const tier1Text = tier1Parts.join('\n\n');

  // Tier 2: BP2 Append-Only Session Log (5m TTL) — verbatim append-only
  const tier2Lines = (appendOnlyLog ?? []).map((entry) => {
    if (typeof entry === 'string') return entry;
    return `[${entry.role ?? 'event'}] ${entry.content ?? ''}`;
  });
  const tier2Text = tier2Lines.join('\n');
  const bp2Hash = sha256Hex(`${bp1Hash}\n${tier1Text}\n${tier2Text}`);

  // Scope Detection (Larimar): 0 memory tokens on pure general-knowledge queries!
  const scopeNeedsMemory = forcePersonalRecall || needsPersonalMemory(userQuery);

  // Tier 3: Volatile Turn Tail (user-role tail injection — NEVER mutates BP1 or BP2!)
  let retrievalMode = 'skipped_general_knowledge';
  let injectedMemoryTokens = 0;
  const tier3Blocks = [];

  if (scopeNeedsMemory) {
    const visibleEpisodic = (episodicRecords ?? []).filter(visibleInPrompt);
    const totalEpisodicTokens = visibleEpisodic.reduce((s, r) => s + (r.tokenEstimate || estimateTokens(r.content)), 0);

    // ConvoMem Small-Corpus Mode Switch
    if (visibleEpisodic.length > 0 && visibleEpisodic.length <= smallCorpusMaxRecords && totalEpisodicTokens <= smallCorpusMaxTokens) {
      retrievalMode = 'convomem_small_corpus_passthrough';
      const chronological = [...visibleEpisodic].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const block = '<observational_log mode="convomem">\n'
        + chronological.map(r => `- ${r.title}: ${r.content}`).join('\n')
        + '\n</observational_log>';
      tier3Blocks.push(block);
      injectedMemoryTokens += estimateTokens(block);
    } else {
      retrievalMode = 'hybrid_recalled_tail';
      const visibleEdges = (recalledEdges ?? [])
        .map(item => (item?.edge ? item.edge : item))
        .filter(visibleInPrompt);
      if (visibleEdges.length > 0) {
        const block = '<recalled_memory>\n'
          + visibleEdges.map(e => `- (${e.trustTier}${e.tainted ? ',TAINTED' : ''}) ${e.summaryText}`).join('\n')
          + '\n</recalled_memory>';
        tier3Blocks.push(block);
        injectedMemoryTokens += estimateTokens(block);
      }
    }

    if (Array.isArray(prospectiveCues) && prospectiveCues.length > 0) {
      const cueBlock = '<prospective_cues>\n'
        + prospectiveCues.map(c => `- [${c.ceilingLevel}] ${c.cueSignature}`).join('\n')
        + '\n</prospective_cues>';
      tier3Blocks.push(cueBlock);
      injectedMemoryTokens += estimateTokens(cueBlock);
    }
  }

  if (activePlan && String(activePlan).trim()) {
    tier3Blocks.push(`<active_plan>\n${String(activePlan).trim()}\n</active_plan>`);
  }

  const tier3TailText = tier3Blocks.join('\n\n');

  return {
    cacheBreakpoints: {
      bp1: { ttl: '1h', hash: bp1Hash, tokens: estimateTokens(tier0Text) },
      bp2: { ttl: '5m', hash: bp2Hash, tokens: estimateTokens(`${tier0Text}\n${tier1Text}\n${tier2Text}`) },
    },
    scopeNeedsMemory,
    retrievalMode,
    injectedMemoryTokens,
    tiers: {
      tier0FrozenSink: tier0Text,
      tier1StablePrefix: tier1Text,
      tier2AppendOnlyLog: tier2Text,
      tier3VolatileTail: tier3TailText,
    },
    systemPrefix: [tier0Text, tier1Text].filter(Boolean).join('\n\n'),
    userTailInjection: tier3TailText,
  };
}

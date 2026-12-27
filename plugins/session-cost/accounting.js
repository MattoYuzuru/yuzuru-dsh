// Pure, JSON-checkpointable accounting over committed DSH session events.
// inputTokens is UNCACHED input; cache reads/writes must not be subtracted again.
const BUCKETS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
const RATES = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];
const ISSUE_KEYS = [
  'retriedErrorAttempts',
  'erroredAttemptsWithoutUsage',
  'abortedWithoutUsage',
  'completedWithoutUsage',
  'invalidUsageEvents',
];

const zero = () => Object.fromEntries(BUCKETS.map(key => [key, 0]));
const zeroIssues = () => ({
  retriedErrorAttempts: 0,
  erroredAttemptsWithoutUsage: 0,
  abortedWithoutUsage: 0,
  completedWithoutUsage: 0,
  invalidUsageEvents: 0,
});
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const name = value => typeof value === 'string' && value.trim() !== '' ? value : null;
const routeOf = value => ({ provider: name(value?.provider), model: name(value?.model) });
const sameRoute = (a, b) => a.provider === b.provider && a.model === b.model;
const sameBuckets = (a, b) => a !== null && b !== null && BUCKETS.every(key => a[key] === b[key]);
const sameIssues = (a, b) => a === b || (Boolean(a && b) && ISSUE_KEYS.every(key => a[key] === b[key]));
const sameSlot = (slot, data) => slot !== null && slot.turn === data.turn && slot.step === data.step;
const samePending = (a, b) => (a === null && b === null)
  || (a !== null && b !== null && a.turn === b.turn && a.step === b.step);
const empty = buckets => BUCKETS.every(key => buckets[key] === 0);

function incIssue(issues, kind) {
  const field = kind === 'erroredAttempt' ? 'erroredAttemptsWithoutUsage' : kind;
  if (!ISSUE_KEYS.includes(field)) return issues;
  const next = issues[field] + 1;
  if (!count(next)) return issues;
  return { ...issues, [field]: next };
}

/** Scope matches native tokenUsage: the complete log, including fork inheritance. */
export function initialState(header, inheritedEventCount = 0) {
  const issues = zeroIssues();
  return {
    route: routeOf(header?.config ?? header),
    last: null,
    pendingRetry: null,
    incomplete: false,
    issues,
    view: {
      routes: [],
      incomplete: false,
      issues,
      scope: 'session-history',
      inheritedEventCount: count(inheritedEventCount) ? inheritedEventCount : 0,
    },
  };
}

function isSeparateReasoningRoute(route) {
  const p = typeof route?.provider === 'string' ? route.provider.toLowerCase() : '';
  const m = typeof route?.model === 'string' ? route.model.toLowerCase() : '';
  if (p === 'antigravity' || p === 'google' || p === 'google-vertex') {
    if (p === 'antigravity' && (m.includes('claude') || m.includes('gpt'))) return false;
    return true;
  }
  if (m.includes('gemini')) return true;
  return false;
}

export function separateReasoningTokens(usage, route = null) {
  if (!record(usage) || usage.reasoningTokens === undefined) return 0;
  const r = usage.reasoningTokens;
  if (!count(r) || r === 0) return 0;
  const input = count(usage.inputTokens) ? usage.inputTokens : 0;
  const output = count(usage.outputTokens) ? usage.outputTokens : 0;
  const cacheRead = count(usage.cacheReadTokens) ? usage.cacheReadTokens : 0;
  const cacheWrite = count(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0;
  if (r > output) return r;
  if (count(usage.totalTokens)) {
    const baseWithoutCacheWrite = input + output + cacheRead;
    const baseWithCacheWrite = baseWithoutCacheWrite + cacheWrite;
    if (usage.totalTokens >= baseWithCacheWrite + r || usage.totalTokens === baseWithoutCacheWrite + r) {
      return r;
    }
    if (usage.totalTokens === baseWithoutCacheWrite || usage.totalTokens === baseWithCacheWrite) {
      return 0;
    }
  }
  return isSeparateReasoningRoute(route) ? r : 0;
}

function bucketsOf(usage, route = null) {
  if (!record(usage)) return null;
  if (usage.reasoningTokens !== undefined && !count(usage.reasoningTokens)) return null;
  const values = [
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens === undefined ? 0 : usage.cacheReadTokens,
    usage.cacheWriteTokens === undefined ? 0 : usage.cacheWriteTokens,
    separateReasoningTokens(usage, route),
  ];
  return values.every(count) ? Object.fromEntries(BUCKETS.map((key, i) => [key, values[i]])) : null;
}

function usageOf(event) {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) {
    return { present: true, value: event.data.usage };
  }
  const stream = event.data.stream;
  if (Array.isArray(stream)) {
    for (let i = stream.length - 1; i >= 0; i--) {
      const item = stream[i];
      if (item?.type === 'chunk' && item.chunk?.type === 'usage') {
        return { present: true, value: item.chunk.usage };
      }
    }
  }
  return { present: false };
}

// Inspect compact stream once to classify generation activity, structural validity, and finish reason.
// An empty failed/aborted attempt can precede generation; step boundaries alone prove nothing.
function classifyStream(stream) {
  if (!Array.isArray(stream)) return { malformed: true, hasGeneration: true, finishKind: null };
  let malformed = false;
  let hasGeneration = false;
  let finishKind = null;
  for (const item of stream) {
    if (!record(item)) {
      malformed = true;
      hasGeneration = true;
      continue;
    }
    if (item.type === 'text-chunks' || item.type === 'reasoning-chunks') {
      if (!Array.isArray(item.texts)) {
        malformed = true;
        hasGeneration = true;
      } else {
        for (const text of item.texts) {
          if (typeof text !== 'string') { malformed = true; hasGeneration = true; }
          else if (text.length > 0) hasGeneration = true;
        }
      }
      continue;
    }
    if (item.type === 'tool-call-chunks') {
      if (item.name !== undefined) {
        if (typeof item.name !== 'string') { malformed = true; hasGeneration = true; }
        else if (item.name.length > 0) hasGeneration = true;
      }
      if (!Array.isArray(item.args)) {
        malformed = true;
        hasGeneration = true;
      } else {
        for (const arg of item.args) {
          if (typeof arg !== 'string') { malformed = true; hasGeneration = true; }
          else if (arg.length > 0) hasGeneration = true;
        }
      }
      continue;
    }
    if (item.type !== 'chunk' || !record(item.chunk)) {
      malformed = true;
      hasGeneration = true;
      continue;
    }
    const chunk = item.chunk;
    if (chunk.type === 'finish') {
      const kind = typeof chunk.reason?.kind === 'string' ? chunk.reason.kind : null;
      if (kind !== null) finishKind = kind;
      if (kind === 'stop' || kind === 'tool-calls' || kind === 'max-tokens') hasGeneration = true;
    } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      if (chunk.text !== undefined) {
        if (typeof chunk.text !== 'string') { malformed = true; hasGeneration = true; }
        else if (chunk.text.length > 0) hasGeneration = true;
      }
    } else if (chunk.type === 'tool-call-delta') {
      if (chunk.name !== undefined) {
        if (typeof chunk.name !== 'string') { malformed = true; hasGeneration = true; }
        else if (chunk.name.length > 0) hasGeneration = true;
      }
      if (chunk.argumentsDelta !== undefined) {
        if (typeof chunk.argumentsDelta !== 'string') { malformed = true; hasGeneration = true; }
        else if (chunk.argumentsDelta.length > 0) hasGeneration = true;
      }
    } else if (chunk.type === 'block-end') {
      if (chunk.block !== undefined && !record(chunk.block)) {
        malformed = true;
        hasGeneration = true;
      } else if (record(chunk.block)) {
        if (chunk.block.type === 'text' || chunk.block.type === 'reasoning') {
          if (chunk.block.text !== undefined) {
            if (typeof chunk.block.text !== 'string') { malformed = true; hasGeneration = true; }
            else if (chunk.block.text.length > 0) hasGeneration = true;
          }
        } else {
          hasGeneration = true;
        }
      }
    }
  }
  return { malformed, hasGeneration, finishKind };
}

function lookup(resolvePrice, route) {
  if (typeof resolvePrice !== 'function' || route.provider === null || route.model === null) return null;
  try { return resolvePrice(route.provider, route.model) ?? null; } catch { return null; }
}

function validTiers(price) {
  return record(price) && (price.tiers === undefined || (Array.isArray(price.tiers)
    && price.tiers.every(tier => record(tier) && count(tier.inputTokensAbove))
    && new Set(price.tiers.map(tier => tier.inputTokensAbove)).size === price.tiers.length));
}

// null = flat or unclassified route (guarantees checkpoint-resume === cold-replay across flat-rate edits);
// -1 = base band of a tiered tariff; >=0 = matched tier threshold (inputTokensAbove).
function bandOf(route, buckets, resolvePrice) {
  const price = lookup(resolvePrice, route);
  if (!validTiers(price) || !(price.tiers?.length > 0)) return null;
  const input = buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
  let threshold = -1;
  for (const tier of price.tiers) {
    if (input > tier.inputTokensAbove && tier.inputTokensAbove > threshold) threshold = tier.inputTokensAbove;
  }
  return threshold;
}

function adjust(routes, sample, sign) {
  if (sample === null || empty(sample.buckets)) return routes;
  const index = routes.findIndex(route => sameRoute(route, sample.route));
  const current = index < 0 ? { ...sample.route, ...zero(), bands: [] } : routes[index];
  const bandIndex = current.bands.findIndex(band => band.threshold === sample.threshold);
  const band = bandIndex < 0 ? { threshold: sample.threshold, ...zero() } : current.bands[bandIndex];
  const next = { ...current };
  const nextBand = { ...band };
  for (const key of BUCKETS) {
    next[key] += sign * sample.buckets[key];
    nextBand[key] += sign * sample.buckets[key];
    if (!count(next[key]) || !count(nextBand[key])) return null;
  }
  next.bands = current.bands.slice();
  if (empty(nextBand)) {
    if (bandIndex >= 0) next.bands.splice(bandIndex, 1);
  } else if (bandIndex < 0) next.bands.push(nextBand);
  else next.bands[bandIndex] = nextBand;
  const result = routes.slice();
  if (empty(next)) {
    if (index >= 0) result.splice(index, 1);
  } else if (index < 0) result.push(next);
  else result[index] = next;
  return result;
}

function computeViewIssues(baseIssues, last, pendingRetry) {
  if (last?.incomplete && last.issueKind) return incIssue(baseIssues, last.issueKind);
  if (pendingRetry !== null) return incIssue(baseIssues, 'erroredAttemptsWithoutUsage');
  return baseIssues;
}

function publish(state, updates, routes = state.view.routes) {
  const next = { ...state, ...updates };
  const incomplete = next.incomplete || (next.last?.incomplete ?? false) || next.pendingRetry !== null;
  const viewIssues = computeViewIssues(next.issues, next.last, next.pendingRetry);
  const unchanged = routes === state.view.routes
    && incomplete === state.view.incomplete
    && sameIssues(viewIssues, state.view.issues);
  next.view = unchanged ? state.view : { ...state.view, routes, incomplete, issues: viewIssues };
  return next;
}

function closeSlot(state, clearMatchingPending = false) {
  if (state.last === null) return state;
  let issues = state.issues;
  const permanent = state.incomplete || state.last.incomplete;
  if (state.last.incomplete && state.last.issueKind) {
    issues = incIssue(issues, state.last.issueKind);
  }
  let pendingRetry = state.pendingRetry;
  if (clearMatchingPending && pendingRetry !== null
      && (sameSlot(pendingRetry, state.last) || pendingRetry.turn === state.last.turn)) {
    pendingRetry = null;
  }
  return publish(state, { last: null, pendingRetry, incomplete: permanent, issues });
}

/**
 * Fold in log order. resolvePrice is optional for flat tariffs, but must have
 * matching tier thresholds as priceUsage for per-request tiers (O(routes * tiers)).
 * Partial live chunks are not events: only durable settlements contribute.
 */
export function foldUsage(state, event, resolvePrice) {
  if (!record(event)) return state;
  const data = record(event.data) ? event.data : {};
  if (event.type === 'request/header') {
    const route = routeOf(data.header?.config);
    return sameRoute(route, state.route) ? state : { ...state, route };
  }
  if (event.type === 'llm/retry-started') {
    if (!sameSlot(state.last, data)) return state;
    if (state.last.incomplete && state.last.issueKind === 'erroredAttempt') {
      const issues = incIssue(state.issues, 'retriedErrorAttempts');
      return publish(state, {
        last: null,
        pendingRetry: { turn: data.turn, step: data.step },
        issues,
      });
    }
    return closeSlot(state, false);
  }
  if (event.type === 'step/end') {
    if (sameSlot(state.last, data)) return closeSlot(state, true);
    if (sameSlot(state.pendingRetry, data)) {
      const issues = incIssue(state.issues, 'erroredAttemptsWithoutUsage');
      return publish(state, { pendingRetry: null, incomplete: true, issues });
    }
    return state;
  }
  if (event.type === 'turn/end') {
    if (state.last?.turn === data.turn) return closeSlot(state, true);
    if (state.pendingRetry?.turn === data.turn) {
      const issues = incIssue(state.issues, 'erroredAttemptsWithoutUsage');
      return publish(state, { pendingRetry: null, incomplete: true, issues });
    }
    return state;
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state;
  if (!count(data.turn) || !count(data.step)) {
    const issues = incIssue(state.issues, 'invalidUsageEvents');
    return publish(state, { incomplete: true, issues });
  }
  const sample = usageOf({ ...event, data });
  const streamInfo = event.type === 'assistant/attempt'
    ? classifyStream(data.stream)
    : (data.stream === undefined ? { malformed: false, hasGeneration: false, finishKind: null } : classifyStream(data.stream));

  if (!sample.present && event.type === 'assistant/attempt' && !streamInfo.malformed && !streamInfo.hasGeneration) {
    return state;
  }

  const previous = sameSlot(state.last, data) ? state.last : null;
  let permanent = state.incomplete;
  let committedIssues = state.issues;
  let pendingRetry = state.pendingRetry;

  if (previous === null && state.last !== null) {
    if (state.last.incomplete) {
      permanent = true;
      if (state.last.issueKind) committedIssues = incIssue(committedIssues, state.last.issueKind);
    }
    if (pendingRetry !== null && sameSlot(pendingRetry, state.last)) pendingRetry = null;
  }
  if (pendingRetry !== null) {
    if (sameSlot(pendingRetry, data)) {
      pendingRetry = null;
    } else {
      permanent = true;
      committedIssues = incIssue(committedIssues, 'erroredAttemptsWithoutUsage');
      pendingRetry = null;
    }
  }

  const exact = data.message?.source;
  const route = exact?.kind === 'model' ? routeOf(exact)
    : previous?.buckets ? previous.route : state.route;
  const buckets = sample.present ? bucketsOf(sample.value, route) : null;
  const threshold = buckets === null ? previous?.threshold ?? null : bandOf(route, buckets, resolvePrice);

  let routes = state.view.routes;
  let accounted = previous?.buckets ? previous : null;
  let overflow = false;
  if (buckets !== null) {
    const unchanged = accounted !== null && sameRoute(accounted.route, route)
      && accounted.threshold === threshold && sameBuckets(accounted.buckets, buckets);
    if (!unchanged) {
      const removed = adjust(routes, accounted, -1);
      const added = removed === null ? null : adjust(removed, { route, buckets, threshold }, 1);
      if (added === null) overflow = true;
      else {
        routes = added;
        accounted = { route, buckets, threshold };
      }
    }
  }

  let incomplete = false;
  let issueKind = null;
  if (buckets !== null) {
    if (overflow || (!empty(buckets) && (route.provider === null || route.model === null))) {
      incomplete = true;
      issueKind = 'invalidUsageEvents';
    }
  } else {
    incomplete = true;
    if (sample.present) {
      issueKind = 'invalidUsageEvents';
    } else if (event.type === 'assistant/attempt') {
      if (streamInfo.malformed) issueKind = 'invalidUsageEvents';
      else if (streamInfo.finishKind === 'error') issueKind = 'erroredAttempt';
      else if (streamInfo.finishKind === 'aborted') issueKind = 'abortedWithoutUsage';
      else issueKind = 'completedWithoutUsage';
    } else {
      if (Boolean(data.interrupted) || streamInfo.finishKind === 'aborted') issueKind = 'abortedWithoutUsage';
      else issueKind = 'completedWithoutUsage';
    }
  }

  const last = {
    turn: data.turn,
    step: data.step,
    route: accounted?.route ?? route,
    buckets: accounted?.buckets ?? null,
    threshold: accounted !== null ? accounted.threshold : threshold,
    incomplete,
    issueKind,
  };

  if (previous !== null && routes === state.view.routes && permanent === state.incomplete
      && committedIssues === state.issues && samePending(pendingRetry, state.pendingRetry)
      && last.incomplete === previous.incomplete && last.issueKind === previous.issueKind
      && sameRoute(last.route, previous.route) && last.threshold === previous.threshold
      && (last.buckets === previous.buckets || sameBuckets(last.buckets, previous.buckets))) {
    return state;
  }
  return publish(state, { last, pendingRetry, incomplete: permanent, issues: committedIssues }, routes);
}

/** Stable by reference even when a header/retry changes internal bookkeeping. */
export function viewUsage(state) { return state.view; }

function priceBand(band, rates) {
  const missingRates = [];
  let knownUsd = 0;
  for (let i = 0; i < BUCKETS.length; i++) {
    const bucketKey = BUCKETS[i];
    const rateKey = RATES[i];
    const tokens = band[bucketKey] ?? 0;
    const isReasoning = bucketKey === 'reasoningTokens';
    const rate = isReasoning && rates?.reasoning === undefined ? rates?.output : rates?.[rateKey];
    if (rate === undefined && tokens === 0) continue;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
      missingRates.push(isReasoning && rates?.reasoning === undefined ? 'output' : rateKey);
      continue;
    }
    const usd = tokens * (rate / 1_000_000);
    if (!Number.isFinite(usd) || !Number.isFinite(knownUsd + usd)) missingRates.push(rateKey);
    else knownUsd += usd;
  }

  let cacheSavingsUsd = 0;
  if (band.cacheReadTokens > 0) {
    const inputRate = rates?.input;
    const cacheReadRate = rates?.cacheRead;
    if (typeof inputRate === 'number' && Number.isFinite(inputRate) && inputRate >= 0
        && typeof cacheReadRate === 'number' && Number.isFinite(cacheReadRate) && cacheReadRate >= 0
        && inputRate > cacheReadRate) {
      const saved = band.cacheReadTokens * ((inputRate - cacheReadRate) / 1_000_000);
      if (Number.isFinite(saved) && saved > 0) cacheSavingsUsd = saved;
    }
  }

  return { knownUsd, missingRates, cacheSavingsUsd };
}

/** Tariffs are USD / 1M tokens. Unknown is never silently treated as free. */
export function priceUsage(view, resolvePrice) {
  const perRoute = view.routes.map(route => {
    const counted = !empty(route);
    const price = lookup(resolvePrice, route);
    const reasons = [];
    const missingRates = new Set();
    let knownUsd = 0;
    let cacheSavingsUsd = 0;
    if (counted && (route.provider === null || route.model === null)) reasons.push('unknown-route');
    else if (counted && !validTiers(price)) reasons.push('unknown-tariff');
    else if (counted) {
      for (const band of route.bands ?? [{ threshold: null, ...route }]) {
        let rates = price;
        if (band.threshold === null && (price.tiers?.length ?? 0) > 0) {
          reasons.push('unclassified-tier');
          continue;
        }
        if (band.threshold !== null && band.threshold !== -1) {
          rates = price.tiers?.find(tier => tier.inputTokensAbove === band.threshold);
          if (!rates) { reasons.push('unknown-tier'); continue; }
        }
        const priced = priceBand(band, rates);
        if (Number.isFinite(knownUsd + priced.knownUsd)) knownUsd += priced.knownUsd;
        else reasons.push('cost-overflow');
        if (Number.isFinite(cacheSavingsUsd + priced.cacheSavingsUsd)) cacheSavingsUsd += priced.cacheSavingsUsd;
        for (const field of priced.missingRates) missingRates.add(field);
      }
    }
    if (missingRates.size > 0) reasons.push('missing-or-invalid-rate');
    const unpriced = reasons.length > 0;
    const totalInput = route.uncachedInputTokens + route.cacheReadTokens + route.cacheWriteTokens;
    const cacheHitRatio = totalInput > 0 ? route.cacheReadTokens / totalInput : null;
    return {
      ...route,
      knownUsd,
      totalUsd: unpriced ? null : knownUsd,
      unpriced,
      reasons: [...new Set(reasons)],
      missingRates: [...missingRates],
      cacheSavingsUsd,
      cacheHitRatio,
    };
  });

  const unpriced = perRoute.filter(route => route.unpriced);
  let knownUsd = 0;
  let cacheSavingsUsd = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let overflow = false;
  for (const route of perRoute) {
    if (Number.isFinite(knownUsd + route.knownUsd)) knownUsd += route.knownUsd;
    else overflow = true;
    if (Number.isFinite(cacheSavingsUsd + route.cacheSavingsUsd)) cacheSavingsUsd += route.cacheSavingsUsd;
    totalInput += route.uncachedInputTokens + route.cacheReadTokens + route.cacheWriteTokens;
    totalCacheRead += route.cacheReadTokens;
  }
  const cacheHitRatio = totalInput > 0 ? totalCacheRead / totalInput : null;
  return {
    knownUsd,
    totalUsd: view.incomplete || unpriced.length > 0 || overflow ? null : knownUsd,
    incomplete: view.incomplete || overflow,
    cacheSavingsUsd,
    cacheHitRatio,
    unpriced,
    perRoute,
  };
}

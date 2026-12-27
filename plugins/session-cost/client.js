// Pure helpers are top-level so unit & E2E tests can evaluate them directly without a bundler.
// Only projections are read. The topology comes from parent-owned catalogs,
// which exclude children copied into a fork's historical prefix.
function collectSessionCost(key, rootId, rootView, rootCatalog, snapshot, exhaustedSet = null) {
  const BUCKETS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
  const ISSUE_KEYS = [
    'retriedErrorAttempts',
    'erroredAttemptsWithoutUsage',
    'abortedWithoutUsage',
    'completedWithoutUsage',
    'invalidUsageEvents',
  ];

  const childViews = [];
  const seen = new Set([rootId]);
  const pending = [];
  const stack = [...(rootCatalog ?? [])];
  let localChildren = 0;
  let external = 0;
  let unavailable = 0;

  const projectionsBySession = snapshot?.projectionsBySession ?? {};
  const byId = snapshot?.byId ?? {};

  while (stack.length > 0) {
    const child = stack.pop();
    if (!child || !child.id || seen.has(child.id)) continue;
    seen.add(child.id);
    if (child.mode === 'external') {
      external++;
      continue;
    }
    localChildren++;
    const loaded = projectionsBySession[child.id];
    const summary = byId[child.id];
    const costView = loaded?.values?.[key] ?? summary?.projectionValues?.[key];
    const childCatalog = loaded?.values?.subagentCatalog ?? summary?.projectionValues?.subagentCatalog;

    if (costView) childViews.push(costView);
    if (Array.isArray(childCatalog)) {
      for (const descendant of childCatalog) stack.push(descendant);
    }

    if (loaded?.state === 'migration-required' || summary?.formatStatus === 'migration-required') {
      unavailable++;
    } else if (loaded?.state === 'ready') {
      if (!costView || !Array.isArray(childCatalog)) unavailable++;
    } else if (loaded?.state === 'error') {
      if (exhaustedSet?.has?.(child.id)) unavailable++;
      else pending.push(child.id);
    } else if (costView && Array.isArray(childCatalog) && !summary?.running) {
      // Summary projections already carry both session cost and subagentCatalog; skip redundant RPC.
    } else if (exhaustedSet?.has?.(child.id)) {
      unavailable++;
    } else {
      pending.push(child.id);
    }
  }

  const routes = new Map();
  const issues = {
    retriedErrorAttempts: 0,
    erroredAttemptsWithoutUsage: 0,
    abortedWithoutUsage: 0,
    completedWithoutUsage: 0,
    invalidUsageEvents: 0,
  };

  function emptySection() {
    return {
      knownUsd: 0,
      incomplete: false,
      tokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheSavingsUsd: 0,
    };
  }

  const rootAcc = emptySection();
  const subAcc = emptySection();
  if (unavailable > 0 || pending.length > 0) subAcc.incomplete = true;

  function foldViewInto(view, acc) {
    const priced = view && view.inheritedEventCount > 0 ? view.own : view;
    if (!priced) {
      acc.incomplete = true;
      return;
    }
    if (priced.totalUsd === null) acc.incomplete = true;
    if (!Number.isFinite(acc.knownUsd + priced.knownUsd)) acc.incomplete = true;
    else acc.knownUsd += priced.knownUsd;

    const viewSavings = typeof priced.cacheSavingsUsd === 'number' && Number.isFinite(priced.cacheSavingsUsd) && priced.cacheSavingsUsd > 0
      ? priced.cacheSavingsUsd : 0;
    if (Number.isFinite(acc.cacheSavingsUsd + viewSavings)) acc.cacheSavingsUsd += viewSavings;

    if (priced.issues && typeof priced.issues === 'object') {
      for (const k of ISSUE_KEYS) {
        const val = priced.issues[k];
        if (Number.isSafeInteger(val) && val > 0 && Number.isSafeInteger(issues[k] + val)) {
          issues[k] += val;
        }
      }
    }

    for (const route of priced.perRoute ?? []) {
      const routeTokens = (route.uncachedInputTokens ?? 0) + (route.outputTokens ?? 0)
        + (route.cacheReadTokens ?? 0) + (route.cacheWriteTokens ?? 0) + (route.reasoningTokens ?? 0);
      const routeInput = (route.uncachedInputTokens ?? 0) + (route.cacheReadTokens ?? 0) + (route.cacheWriteTokens ?? 0);
      if (Number.isSafeInteger(acc.tokens + routeTokens)) acc.tokens += routeTokens;
      if (Number.isSafeInteger(acc.inputTokens + routeInput)) acc.inputTokens += routeInput;
      if (Number.isSafeInteger(acc.cacheReadTokens + (route.cacheReadTokens ?? 0))) acc.cacheReadTokens += (route.cacheReadTokens ?? 0);

      const id = JSON.stringify([route.provider, route.model]);
      const existing = routes.get(id);
      const routeSavings = typeof route.cacheSavingsUsd === 'number' && Number.isFinite(route.cacheSavingsUsd) && route.cacheSavingsUsd > 0
        ? route.cacheSavingsUsd : 0;

      if (!existing) {
        routes.set(id, {
          ...route,
          bands: (route.bands ?? []).map(band => ({ ...band })),
          reasons: [...(route.reasons ?? [])],
          missingRates: [...(route.missingRates ?? [])],
          cacheSavingsUsd: routeSavings,
          cacheHitRatio: routeInput > 0 ? (route.cacheReadTokens ?? 0) / routeInput : null,
        });
        continue;
      }

      const bands = new Map(existing.bands.map(band => [band.threshold, { ...band }]));
      let overflow = false;
      for (const bucket of BUCKETS) {
        const val = route[bucket] ?? 0;
        if (Number.isSafeInteger((existing[bucket] ?? 0) + val)) existing[bucket] = (existing[bucket] ?? 0) + val;
        else overflow = true;
      }
      for (const band of route.bands ?? []) {
        const previous = bands.get(band.threshold);
        if (!previous) bands.set(band.threshold, { ...band });
        else for (const bucket of BUCKETS) {
          const val = band[bucket] ?? 0;
          if (Number.isSafeInteger((previous[bucket] ?? 0) + val)) previous[bucket] = (previous[bucket] ?? 0) + val;
          else overflow = true;
        }
      }
      existing.bands = [...bands.values()];

      const sum = existing.knownUsd + route.knownUsd;
      if (Number.isFinite(sum)) existing.knownUsd = sum;
      else overflow = true;

      if (Number.isFinite(existing.cacheSavingsUsd + routeSavings)) existing.cacheSavingsUsd += routeSavings;
      if (!existing.name && route.name) existing.name = route.name;
      if (!existing.rates && route.rates) existing.rates = route.rates;
      if (!existing.pricingSource && route.pricingSource) existing.pricingSource = route.pricingSource;
      if (!existing.referenceTarget && route.referenceTarget) existing.referenceTarget = route.referenceTarget;

      const reasonSet = new Set(existing.reasons);
      for (const reason of route.reasons ?? []) reasonSet.add(reason);
      if (overflow) reasonSet.add('cost-overflow');
      existing.reasons = [...reasonSet];

      const missingSet = new Set(existing.missingRates);
      for (const field of route.missingRates ?? []) missingSet.add(field);
      existing.missingRates = [...missingSet];

      existing.unpriced = Boolean(existing.unpriced || route.unpriced || overflow || existing.reasons.length > 0);
      existing.totalUsd = overflow || existing.totalUsd === null || route.totalUsd === null
        ? null : existing.knownUsd;

      const mergedInput = existing.uncachedInputTokens + existing.cacheReadTokens + existing.cacheWriteTokens;
      existing.cacheHitRatio = mergedInput > 0 ? existing.cacheReadTokens / mergedInput : null;

      if (overflow) acc.incomplete = true;
    }
  }

  foldViewInto(rootView, rootAcc);
  for (const childView of childViews) foldViewInto(childView, subAcc);

  let knownUsd = rootAcc.knownUsd;
  let overflow = false;
  if (Number.isFinite(knownUsd + subAcc.knownUsd)) knownUsd += subAcc.knownUsd;
  else overflow = true;

  let cacheSavingsUsd = rootAcc.cacheSavingsUsd;
  if (Number.isFinite(cacheSavingsUsd + subAcc.cacheSavingsUsd)) cacheSavingsUsd += subAcc.cacheSavingsUsd;

  const totalInput = rootAcc.inputTokens + subAcc.inputTokens;
  const totalCacheRead = rootAcc.cacheReadTokens + subAcc.cacheReadTokens;
  const cacheHitRatio = totalInput > 0 ? totalCacheRead / totalInput : null;

  // External subagents are reported separately and NEVER poison local root + native subagent totals.
  const incomplete = rootAcc.incomplete || subAcc.incomplete || overflow;
  const perRoute = [...routes.values()];
  const unpricedRoutes = perRoute.filter(route => route.unpriced).length;

  return {
    knownUsd,
    totalUsd: incomplete ? null : knownUsd,
    perRoute,
    children: seen.size - 1,
    localChildren,
    external,
    unavailable,
    pending,
    cacheSavingsUsd,
    cacheHitRatio,
    issues,
    unpricedRoutes,
    root: {
      knownUsd: rootAcc.knownUsd,
      totalUsd: rootAcc.incomplete ? null : rootAcc.knownUsd,
      tokens: rootAcc.tokens,
      cacheSavingsUsd: rootAcc.cacheSavingsUsd,
      cacheHitRatio: rootAcc.inputTokens > 0 ? rootAcc.cacheReadTokens / rootAcc.inputTokens : null,
    },
    subagents: {
      count: localChildren,
      knownUsd: subAcc.knownUsd,
      totalUsd: subAcc.incomplete ? null : subAcc.knownUsd,
      tokens: subAcc.tokens,
      cacheSavingsUsd: subAcc.cacheSavingsUsd,
      cacheHitRatio: subAcc.inputTokens > 0 ? subAcc.cacheReadTokens / subAcc.inputTokens : null,
    },
  };
}

/**
 * Bounded-concurrency subagent projection refresh scheduler with exponential backoff.
 * 4 total attempts (1 initial + 3 retries at [1000, 3000, 8000]ms), zero deadlocks, clean disposal.
 */
function createRefreshScheduler({
  refresh,
  isSettled,
  onTick,
  concurrency = 4,
  delays = [1000, 3000, 8000],
  setTimeout: setTimer = globalThis.setTimeout,
  clearTimeout: clearTimer = globalThis.clearTimeout,
}) {
  const running = new Set();
  const attempts = new Map();
  const exhausted = new Set();
  let disposed = false;

  function schedule(pendingIds) {
    if (disposed || !Array.isArray(pendingIds)) return;
    for (const childId of pendingIds) {
      if (running.size >= concurrency) break;
      if (running.has(childId) || exhausted.has(childId)) continue;
      const existing = attempts.get(childId);
      if (existing && existing.timer !== null) continue;

      const attemptCount = (existing?.count ?? 0) + 1;
      attempts.set(childId, { count: attemptCount, timer: null });
      running.add(childId);

      void Promise.resolve()
        .then(() => (disposed ? undefined : refresh(childId)))
        .catch(() => undefined)
        .finally(() => {
          running.delete(childId);
          if (disposed) return;

          if (typeof isSettled === 'function' && isSettled(childId)) {
            const rec = attempts.get(childId);
            if (rec?.timer !== null && rec?.timer !== undefined) clearTimer(rec.timer);
            attempts.delete(childId);
            exhausted.delete(childId);
            onTick?.();
            return;
          }

          if (attemptCount <= delays.length) {
            const delay = delays[attemptCount - 1];
            const timer = setTimer(() => {
              if (disposed) return;
              const rec = attempts.get(childId);
              if (rec) rec.timer = null;
              onTick?.();
            }, delay);
            attempts.set(childId, { count: attemptCount, timer });
            onTick?.();
          } else {
            attempts.delete(childId);
            exhausted.add(childId);
            onTick?.();
          }
        });
    }
  }

  function dispose() {
    disposed = true;
    for (const rec of attempts.values()) {
      if (rec?.timer !== null && rec?.timer !== undefined) clearTimer(rec.timer);
    }
    attempts.clear();
    running.clear();
    exhausted.clear();
  }

  return {
    schedule,
    exhausted,
    isExhausted: (childId) => exhausted.has(childId),
    dispose,
    stats: () => ({ running: running.size, pendingRetries: attempts.size, exhausted: exhausted.size, disposed }),
  };
}

/**
 * Compute viewport-clamped fixed coordinates for the floating cost popover.
 * Computes effectiveWidth BEFORE horizontal clamping so narrow panes never overflow right or left.
 */
function computePopoverPosition(rect, vw, vh, panelWidth = 420) {
  const safeVw = Number.isFinite(vw) && vw > 0 ? vw : 1024;
  const safeVh = Number.isFinite(vh) && vh > 0 ? vh : 768;
  const effectiveWidth = Math.max(0, Math.min(panelWidth, safeVw - 24));
  const rightEdge = Number.isFinite(rect?.right) ? rect.right : ((rect?.left ?? 0) + 64);
  const rightAlignedLeft = rightEdge - effectiveWidth;
  const maxLeft = Math.max(12, safeVw - effectiveWidth - 12);
  const left = Math.max(12, Math.min(rightAlignedLeft, maxLeft));

  const top = Number.isFinite(rect?.top) ? rect.top : safeVh - 40;
  const bottomEdge = Number.isFinite(rect?.bottom) ? rect.bottom : (top + 28);
  const spaceAbove = Math.max(0, top - 20);
  const spaceBelow = Math.max(0, safeVh - bottomEdge - 20);
  const preferAbove = top > 220 || spaceAbove >= spaceBelow;
  const available = Math.floor(preferAbove ? spaceAbove : spaceBelow);
  const maxHeight = Math.max(0, Math.min(560, available));

  if (preferAbove) {
    return {
      left,
      bottom: Math.max(12, Math.floor(safeVh - top + 8)),
      width: effectiveWidth,
      maxHeight,
      placement: 'above',
    };
  }
  return {
    left,
    top: Math.max(12, Math.floor(bottomEdge + 8)),
    width: effectiveWidth,
    maxHeight,
    placement: 'below',
  };
}

/**
 * Resolve displayable tariff schedule rows for a route's active bands.
 * Treats threshold === null as base tariff ONLY for flat tariffs (never for tiered tariffs),
 * deduplicates the base row, and sorts deterministically (base first, then ascending thresholds).
 */
function resolveBandRates(route) {
  if (!route?.rates) return [];
  const tiers = Array.isArray(route.rates.tiers) ? route.rates.tiers : [];
  const hasTiers = tiers.length > 0;
  const byKey = new Map();

  for (const band of route.bands ?? []) {
    if (band.threshold === -1 || (band.threshold === null && !hasTiers)) {
      if (!byKey.has('base')) {
        byKey.set('base', { key: 'base', threshold: -1, isBase: true, rates: route.rates });
      }
      continue;
    }
    if (typeof band.threshold === 'number' && band.threshold >= 0) {
      const matched = tiers.find(tier => tier.inputTokensAbove === band.threshold);
      if (matched && !byKey.has(String(band.threshold))) {
        byKey.set(String(band.threshold), {
          key: String(band.threshold),
          threshold: band.threshold,
          isBase: false,
          rates: matched,
        });
      }
    }
  }

  return [...byKey.values()].sort((a, b) => {
    if (a.isBase !== b.isBase) return a.isBase ? -1 : 1;
    return a.threshold - b.threshold;
  });
}

window.__ModuleLoader__.load({
  id: '@yuzuru/dsh-session-cost',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'yuzuru-session-cost';
    const KEY = 'yuzuruSessionCost';
    const STYLE_ID = 'dsh-session-cost-styles';
    const PANEL_ID = 'yz-sc-popover';

    const dictionaries = {
      en: {
        title: 'Session cost', estimate: 'Estimated cost', unavailable: 'Cost —', known: 'Known estimate', close: 'Close',
        tokens: 'tokens', input: 'Input', output: 'Output', reasoning: 'Reasoning', cacheRead: 'Cache read', cacheWrite: 'Cache write',
        model: 'Model', cost: 'Estimate, USD', unknownModel: 'Unknown model', unknownProvider: 'Unknown provider', noTariff: 'Tariff unavailable',
        thisSession: 'This session', localSubagents: 'Local subagents',
        externalInfo: 'external subagent(s) (usage reported separately)',
        cacheHit: 'Cache hit', cacheSaved: 'Saved',
        unavailableChildren: 'Local subagents with unavailable usage', loading: 'Loading subagent usage…',
        unpricedRoutes: 'Models without a tariff',
        abortedWithoutUsage: 'Interrupted turn(s) without reported usage',
        erroredAttemptsWithoutUsage: 'Failed attempt(s) ended without reported usage',
        completedWithoutUsage: 'Completed request(s) without reported usage',
        invalidUsageEvents: 'Request(s) with malformed or overflowing usage',
        retriedErrorAttempts: 'Retried transport error(s) without usage (recovered)',
        missingRates: 'Missing rate(s)',
        sourceOverride: 'Custom tariff',
        sourceSubscription: 'API equivalent',
        sourceReference: 'Catalog reference',
        refPrefix: 'ref',
        bill: 'Reference estimate, not an invoice. Subscriptions (Codex, Antigravity, Qwen Plan) show API-equivalent rates and may not bill per token.',
        scope: 'Includes this session and its local subagents, with retries. Forked history is counted only in the session that incurred it.',
        settled: 'Updates after a request reports durable usage; an in-flight request is not included yet.',
        catalog: 'Catalog snapshot', custom: 'Custom tariff', perMillion: 'USD / 1M tokens', longContext: 'Long-context tier applied', base: 'Base tariff', above: 'Prompt tokens above',
        empty: 'No reported token usage yet.', numberLocale: 'en-US',
      },
      ru: {
        title: 'Стоимость сессии', estimate: 'Оценка стоимости', unavailable: 'Стоимость —', known: 'Известная часть', close: 'Закрыть',
        tokens: 'токенов', input: 'Вход', output: 'Выход', reasoning: 'Рассуждения', cacheRead: 'Чтение кэша', cacheWrite: 'Запись кэша',
        model: 'Модель', cost: 'Оценка, USD', unknownModel: 'Неизвестная модель', unknownProvider: 'Неизвестный провайдер', noTariff: 'Нет тарифа',
        thisSession: 'Эта сессия', localSubagents: 'Локальные подагенты',
        externalInfo: 'внешн. подагент(ов) (расход учитывается отдельно)',
        cacheHit: 'Попадания в кэш', cacheSaved: 'Экономия',
        unavailableChildren: 'Локальные подагенты с недоступными данными', loading: 'Загружаем расход подагентов…',
        unpricedRoutes: 'Моделей без тарифа',
        abortedWithoutUsage: 'Прерванных ходов без данных о токенах',
        erroredAttemptsWithoutUsage: 'Сбойных попыток без данных о токенах',
        completedWithoutUsage: 'Завершённых запросов без данных о токенах',
        invalidUsageEvents: 'Запросов с некорректными данными usage',
        retriedErrorAttempts: 'Сетевых сбоев до успешного повтора (без usage)',
        missingRates: 'Нет тарифа для',
        sourceOverride: 'Свой тариф',
        sourceSubscription: 'API-эквивалент',
        sourceReference: 'Справочный тариф',
        refPrefix: 'база',
        bill: 'Справочная оценка, не счёт к оплате. Подписки (Codex, Antigravity, Qwen Plan) показаны в API-эквиваленте и могут не тарифицироваться по токенам.',
        scope: 'Расход этой сессии и её локальных подагентов с учётом повторов. Скопированная при форке история повторно не учитывается.',
        settled: 'Обновляется после сохранения usage запроса; текущий незавершённый запрос пока не учтён.',
        catalog: 'Снимок тарифов', custom: 'Свой тариф', perMillion: 'USD / 1 млн токенов', longContext: 'Учтён тариф длинного контекста', base: 'Базовый тариф', above: 'Вход запроса свыше',
        empty: 'Провайдер пока не сообщил расход токенов.', numberLocale: 'ru-RU',
      },
      zh: {
        title: '会话费用', estimate: '估算费用', unavailable: '费用 —', known: '已知估算', close: '关闭',
        tokens: 'tokens', input: '输入', output: '输出', reasoning: '推理', cacheRead: '缓存读取', cacheWrite: '缓存写入',
        model: '模型', cost: '估算，USD', unknownModel: '未知模型', unknownProvider: '未知提供商', noTariff: '无可用价格',
        thisSession: '当前会话', localSubagents: '本地子代理',
        externalInfo: '个外部子代理（用量单独统计）',
        cacheHit: '缓存命中', cacheSaved: '已节省',
        unavailableChildren: '用量不可用的本地子代理', loading: '正在加载子代理用量…',
        unpricedRoutes: '缺少价格的模型',
        abortedWithoutUsage: '未报告用量的中断回合',
        erroredAttemptsWithoutUsage: '未报告用量的失败尝试',
        completedWithoutUsage: '未报告用量的已完成请求',
        invalidUsageEvents: '用量数据异常或溢出的请求',
        retriedErrorAttempts: '已重试恢复的传输错误（无用量）',
        missingRates: '缺少费率',
        sourceOverride: '自定义价格',
        sourceSubscription: 'API 等效价',
        sourceReference: '目录参考价',
        refPrefix: '参考',
        bill: '参考估算而非账单。Codex、Antigravity、Qwen Plan 等订阅按 API 等效价展示，可能不按 token 计费。',
        scope: '包含本会话和本地子代理的费用与重试。分支继承的历史不会重复计费。',
        settled: '请求的用量持久化后更新，尚不包含正在进行的请求。',
        catalog: '价格快照', custom: '自定义价格', perMillion: 'USD / 百万 tokens', longContext: '已应用长上下文价格', base: '基础价格', above: '请求输入大于',
        empty: '提供商尚未报告用量。', numberLocale: 'zh-CN',
      },
    };

    const CSS = `
.yz-sc-btn{display:inline-flex;align-items:center;gap:5px;min-width:0;padding:1px 6px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:20px;cursor:pointer;white-space:nowrap;font-variant-numeric:tabular-nums;transition:background-color 120ms ease,color 120ms ease}
.yz-sc-btn:hover,.yz-sc-btn[aria-expanded="true"]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.yz-sc-btn:focus-visible,.yz-sc-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.yz-sc-backdrop{position:fixed;inset:0;z-index:1190;background:transparent}
.yz-sc-panel{position:fixed;z-index:1200;overflow-y:auto;box-sizing:border-box;padding:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 12px 32px rgba(0,0,0,.18);font-size:12px;line-height:1.5;text-align:left}
.yz-sc-panel:focus{outline:none}
.yz-sc-header{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:10px}
.yz-sc-header h3{font-size:14px;font-weight:600;margin:0}
.yz-sc-close{border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:16px;line-height:1;cursor:pointer;border-radius:4px;padding:2px 6px}
.yz-sc-close:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.yz-sc-total{font-size:22px;line-height:1.3;font-weight:600;font-variant-numeric:tabular-nums;margin:0 0 2px}
.yz-sc-muted{color:var(--dsw-alias-label-secondary)}
.yz-sc-cache{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:8px 0 0;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-size:11.5px;font-variant-numeric:tabular-nums}
.yz-sc-cache-strong{font-weight:600;color:var(--dsw-alias-label-primary)}
.yz-sc-split{display:grid;grid-template-columns:1fr auto;column-gap:12px;row-gap:3px;margin:10px 0 0;padding:8px 0 0;border-top:1px solid var(--dsw-alias-border-l1);font-size:11.5px;font-variant-numeric:tabular-nums}
.yz-sc-split dt,.yz-sc-split dd{margin:0}.yz-sc-split dt{color:var(--dsw-alias-label-secondary)}
.yz-sc-note{margin:8px 0 0;font-size:11px}
.yz-sc-warning{color:var(--dsw-alias-state-warn-primary)}
.yz-sc-route{border-top:1px solid var(--dsw-alias-border-l1);margin-top:12px;padding-top:12px;overflow-wrap:anywhere}
.yz-sc-route-head{display:flex;justify-content:space-between;gap:12px;align-items:baseline;font-weight:600;font-variant-numeric:tabular-nums}
.yz-sc-route-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:2px;font-size:11px;color:var(--dsw-alias-label-secondary);font-weight:400}
.yz-sc-badge{display:inline-flex;align-items:center;padding:0 5px;border-radius:4px;border:1px solid var(--dsw-alias-border-l2);font-size:10.5px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.yz-sc-buckets{display:grid;grid-template-columns:1fr auto;column-gap:12px;row-gap:3px;margin:8px 0 0;font-variant-numeric:tabular-nums}
.yz-sc-buckets dt,.yz-sc-buckets dd{margin:0}.yz-sc-buckets dt{color:var(--dsw-alias-label-secondary)}
`;

    function createStore(initial) {
      let state = initial;
      const listeners = new Set();
      return {
        get: () => state,
        set(next) {
          state = typeof next === 'function' ? next(state) : next;
          for (const listener of [...listeners]) listener();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
    }

    function useStore(store) {
      const [state, setState] = React.useState(() => store.get());
      React.useEffect(() => store.subscribe(() => { setState(store.get()); }), [store]);
      return state;
    }

    function rectChanged(a, b) {
      if (!a || !b) return a !== b;
      return Math.abs((a.left ?? 0) - (b.left ?? 0)) > 0.5
        || Math.abs((a.top ?? 0) - (b.top ?? 0)) > 0.5
        || Math.abs((a.right ?? 0) - (b.right ?? 0)) > 0.5
        || Math.abs((a.bottom ?? 0) - (b.bottom ?? 0)) > 0.5;
    }

    const USD_FORMATTER = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 });
    const NUMBER_FORMATTERS = new Map();
    const EMPTY_LIST_SLICE = Object.freeze({ byId: Object.freeze({}), projectionsBySession: Object.freeze({}) });

    function formatNumber(value, locale) {
      const loc = locale || 'en-US';
      let fmt = NUMBER_FORMATTERS.get(loc);
      if (!fmt) {
        try {
          fmt = new Intl.NumberFormat(loc);
        } catch {
          fmt = new Intl.NumberFormat('en-US');
        }
        NUMBER_FORMATTERS.set(loc, fmt);
      }
      return fmt.format(value);
    }

    function selectSessionCostSlice(key, rootId, rootCatalog, rawSnapshot, cacheState) {
      if (!Array.isArray(rootCatalog) || rootCatalog.length === 0) {
        cacheState.tuples = null;
        cacheState.slice = EMPTY_LIST_SLICE;
        return EMPTY_LIST_SLICE;
      }
      const projectionsBySession = rawSnapshot?.projectionsBySession ?? {};
      const byId = rawSnapshot?.byId ?? {};
      const seen = new Set([rootId]);
      const stack = [...rootCatalog];
      const tuples = [];
      const sliceProj = {};
      const sliceById = {};
      let hasLocal = false;

      while (stack.length > 0) {
        const child = stack.pop();
        if (!child || !child.id || seen.has(child.id)) continue;
        seen.add(child.id);
        if (child.mode === 'external') continue;
        hasLocal = true;
        const loaded = projectionsBySession[child.id];
        const summary = byId[child.id];
        const loadedState = loaded?.state;
        const loadedCost = loaded?.values?.[key];
        const loadedCatalog = loaded?.values?.subagentCatalog;
        const sumRunning = summary?.running;
        const sumFormat = summary?.formatStatus;
        const sumCost = summary?.projectionValues?.[key];
        const sumCatalog = summary?.projectionValues?.subagentCatalog;

        const childCatalog = loadedCatalog ?? sumCatalog;
        if (Array.isArray(childCatalog)) {
          for (const descendant of childCatalog) stack.push(descendant);
        }

        tuples.push(child.id, loadedState, loadedCost, loadedCatalog, sumRunning, sumFormat, sumCost, sumCatalog);
        if (loaded) sliceProj[child.id] = loaded;
        if (summary) sliceById[child.id] = summary;
      }

      if (!hasLocal) {
        cacheState.tuples = null;
        cacheState.slice = EMPTY_LIST_SLICE;
        return EMPTY_LIST_SLICE;
      }

      const prev = cacheState.tuples;
      if (prev && prev.length === tuples.length) {
        let same = true;
        for (let i = 0; i < tuples.length; i++) {
          if (!Object.is(prev[i], tuples[i])) { same = false; break; }
        }
        if (same) return cacheState.slice;
      }

      const nextSlice = { byId: sliceById, projectionsBySession: sliceProj };
      cacheState.tuples = tuples;
      cacheState.slice = nextSlice;
      return nextSlice;
    }

    function money(value) {
      if (value === null || value === undefined || !Number.isFinite(value)) return '—';
      if (value > 0 && value < 0.0001) return '<$0.0001';
      return USD_FORMATTER.format(value);
    }

    function formatPercent(ratio) {
      if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return null;
      const pct = Math.max(0, Math.min(100, ratio * 100));
      return pct >= 99.95 ? '100%' : `${pct.toFixed(1)}%`;
    }

    function formatEstimate(knownUsd, totalUsd, t) {
      if (totalUsd !== null) return `≈ ${money(totalUsd)}`;
      return knownUsd > 0 ? `≈ ${money(knownUsd)}+` : t('unavailable');
    }

    function Coin() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, 'aria-hidden': true },
        h('circle', { cx: 10, cy: 10, r: 7.1 }),
        h('path', { d: 'M12.6 7.1c-.6-.7-1.3-1-2.5-1-1.4 0-2.4.7-2.4 1.8 0 2.8 5.1 1.1 5.1 3.9 0 1.1-1.1 1.9-2.6 1.9-1 0-2-.4-2.8-1.1M10 4.8v10.4', strokeLinecap: 'round' }));
    }

    const EMPTY_POPOVER = Object.freeze({
      open: false,
      sessionId: null,
      anchor: null,
      rect: null,
      totals: null,
      view: null,
    });

    return {
      inject: ['slots', 'locale', 'sessions'],
      apply(ctx) {
        // Track only this plugin's mounted trigger buttons and shared overlay panel ref.
        const mounted = new Map();
        const popoverStore = createStore(EMPTY_POPOVER);
        const panelRef = { current: null };

        const closePopover = (restoreFocus = false) => {
          const prev = popoverStore.get();
          if (!prev.open) return;
          const anchor = prev.anchor;
          popoverStore.set(EMPTY_POPOVER);
          if (restoreFocus) anchor?.focus?.({ preventScroll: true });
        };

        for (const [language, dictionary] of Object.entries(dictionaries)) {
          ctx.effect(() => ctx.locale.register(NS, language, dictionary), `session-cost: locale:${language}`);
        }

        // Inject CSS once into document.head (deduplicated across all mounted pills and panes).
        ctx.effect(() => {
          if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') {
            return () => {};
          }
          let styleEl = typeof document.getElementById === 'function' ? document.getElementById(STYLE_ID) : null;
          const created = !styleEl;
          if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.id = STYLE_ID;
            styleEl.setAttribute?.('data-yz-sc', '');
            styleEl.textContent = CSS;
            document.head.appendChild(styleEl);
          }
          return () => {
            if (created) {
              try { styleEl.remove?.(); } catch {}
            }
          };
        }, 'session-cost: styles');

        // Clean up shared overlay state and mounted trigger refs on plugin disposal.
        ctx.effect(() => () => {
          popoverStore.set(EMPTY_POPOVER);
          panelRef.current = null;
          mounted.clear();
        }, 'session-cost: cleanup');

        function CostPill({ useProjection, sessionId, t, sessions }) {
          const view = useProjection(KEY);
          const catalog = useProjection('subagentCatalog');
          const catalogRef = React.useRef(catalog);
          catalogRef.current = catalog;
          const sliceCacheRef = React.useRef({ tuples: null, slice: EMPTY_LIST_SLICE });
          const getSlice = React.useCallback(
            () => selectSessionCostSlice(KEY, sessionId, catalogRef.current, sessions.list.getSnapshot(), sliceCacheRef.current),
            [sessions, sessionId],
          );
          const snapshot = React.useSyncExternalStore(
            React.useCallback(listener => sessions.list.subscribe(() => {
              const prev = sliceCacheRef.current.slice;
              const next = getSlice();
              if (next !== prev) listener();
            }), [sessions, getSlice]),
            getSlice,
          );
          const [loadVersion, bumpLoad] = React.useReducer(version => version + 1, 0);
          const button = React.useRef(null);
          const pop = useStore(popoverStore);

          const scheduler = React.useMemo(() => createRefreshScheduler({
            refresh: (childId) => sessions.refreshProjections(childId),
            isSettled: (childId) => {
              const latest = sessions.list.getSnapshot();
              const loaded = latest?.projectionsBySession?.[childId];
              const summary = latest?.byId?.[childId];
              if (loaded?.state === 'ready' || loaded?.state === 'migration-required'
                  || summary?.formatStatus === 'migration-required') {
                return true;
              }
              const hasSummaryData = Boolean(summary?.projectionValues?.[KEY])
                && Array.isArray(summary?.projectionValues?.subagentCatalog)
                && !summary?.running;
              return hasSummaryData;
            },
            onTick: () => bumpLoad(),
          }), [sessions, sessionId]);

          React.useEffect(() => () => { scheduler.dispose(); }, [scheduler]);

          const totals = React.useMemo(
            () => view && collectSessionCost(KEY, sessionId, view, catalog, snapshot, scheduler.exhausted),
            [sessionId, view, catalog, snapshot, scheduler, loadVersion],
          );

          const pendingKey = JSON.stringify(totals?.pending ?? []);
          React.useEffect(() => {
            const pendingIds = JSON.parse(pendingKey);
            if (pendingIds.length > 0) scheduler.schedule(pendingIds);
          }, [scheduler, pendingKey, loadVersion]);

          // Register trigger button for cordisInspect and close popover cleanly if this trigger unmounts.
          React.useEffect(() => {
            const element = button.current;
            if (element) mounted.set(sessionId, element);
            return () => {
              if (mounted.get(sessionId) === element) mounted.delete(sessionId);
              const cur = popoverStore.get();
              if (cur.open && cur.anchor === element) closePopover(false);
            };
          }, [sessionId, Boolean(view)]);

          // Keep open overlay live-updated only for the exact pane/anchor that opened it.
          React.useEffect(() => {
            const cur = popoverStore.get();
            if (!cur.open || cur.anchor !== button.current) return;
            if (!totals || !view) {
              closePopover(false);
              return;
            }
            if (cur.totals !== totals || cur.view !== view) {
              popoverStore.set(prev => (prev.open && prev.anchor === button.current
                ? { ...prev, totals, view }
                : prev));
            }
          }, [totals, view]);

          if (!totals) return null;

          const routes = totals.perRoute;
          const label = formatEstimate(totals.knownUsd, totals.totalUsd, t);
          const number = (value) => formatNumber(value, t('numberLocale'));
          const tokens = routes.reduce((sum, route) => sum + route.uncachedInputTokens + route.outputTokens + route.cacheReadTokens + route.cacheWriteTokens + (route.reasoningTokens ?? 0), 0);
          const hitText = formatPercent(totals.cacheHitRatio);
          const tooltipParts = [`${t('estimate')} · ${number(tokens)} ${t('tokens')}`];
          if (hitText && totals.cacheSavingsUsd > 0) {
            tooltipParts.push(`${t('cacheHit')} ${hitText} (${t('cacheSaved')} ≈ ${money(totals.cacheSavingsUsd)})`);
          }
          if (totals.external > 0) {
            tooltipParts.push(`+${number(totals.external)} ${t('externalInfo')}`);
          }
          const isOpen = Boolean(pop.open && pop.sessionId === sessionId && pop.anchor === button.current);

          const onToggle = () => {
            const cur = popoverStore.get();
            if (cur.open && cur.anchor === button.current) {
              closePopover(false);
              return;
            }
            const rect = button.current?.getBoundingClientRect?.() ?? { left: 16, top: 240, right: 96, bottom: 268 };
            popoverStore.set({
              open: true,
              sessionId,
              anchor: button.current,
              rect,
              totals,
              view,
            });
          };

          return h('button', {
            ref: button,
            type: 'button',
            className: 'yz-sc-btn',
            'data-composer-stat': 'session-cost',
            title: tooltipParts.join(' · '),
            'aria-label': `${t('title')}: ${label}`,
            'aria-haspopup': 'dialog',
            'aria-expanded': isOpen,
            'aria-controls': isOpen ? PANEL_ID : undefined,
            onMouseDown: (event) => { event.preventDefault(); },
            onClick: onToggle,
          }, h(Coin), label);
        }

        function CostPopover({ t }) {
          const pop = useStore(popoverStore);
          const open = Boolean(pop.open && pop.rect && pop.totals && pop.view);

          React.useEffect(() => {
            if (!open) {
              panelRef.current = null;
              return;
            }
            const onKey = (event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              closePopover(true);
            };
            const syncAnchorRect = () => {
              const cur = popoverStore.get();
              if (!cur.open || !cur.anchor) return;
              if (cur.anchor.isConnected === false) {
                closePopover(false);
                return;
              }
              if (typeof cur.anchor.getBoundingClientRect !== 'function') return;
              const nextRect = cur.anchor.getBoundingClientRect();
              if (rectChanged(cur.rect, nextRect)) {
                popoverStore.set(prev => (prev.open && prev.anchor === cur.anchor ? { ...prev, rect: nextRect } : prev));
              }
            };
            const onScroll = (event) => {
              if (panelRef.current && typeof panelRef.current.contains === 'function'
                  && event?.target && panelRef.current.contains(event.target)) {
                return;
              }
              syncAnchorRect();
            };

            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
              document.addEventListener('keydown', onKey, true);
            }
            if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
              window.addEventListener('resize', syncAnchorRect);
              window.addEventListener('scroll', onScroll, true);
            }
            let ro = null;
            if (typeof ResizeObserver === 'function' && pop.anchor) {
              try {
                ro = new ResizeObserver(syncAnchorRect);
                ro.observe(pop.anchor);
                if (pop.anchor.parentElement) ro.observe(pop.anchor.parentElement);
              } catch {
                ro = null;
              }
            }
            panelRef.current?.focus?.({ preventScroll: true });

            return () => {
              if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                document.removeEventListener('keydown', onKey, true);
              }
              if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('resize', syncAnchorRect);
                window.removeEventListener('scroll', onScroll, true);
              }
              try { ro?.disconnect?.(); } catch {}
            };
          }, [open, pop.anchor]);

          if (!open || pop.anchor?.isConnected === false) return null;

          const { totals, view, rect } = pop;
          const routes = totals.perRoute;
          const label = formatEstimate(totals.knownUsd, totals.totalUsd, t);
          const number = (value) => formatNumber(value, t('numberLocale'));
          const tokens = routes.reduce((sum, route) => sum + route.uncachedInputTokens + route.outputTokens + route.cacheReadTokens + route.cacheWriteTokens + (route.reasoningTokens ?? 0), 0);
          const totalCacheRead = routes.reduce((sum, route) => sum + route.cacheReadTokens, 0);
          const hitPct = formatPercent(totals.cacheHitRatio);

          const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024;
          const vh = (typeof window !== 'undefined' && window.innerHeight) || 768;
          const pos = computePopoverPosition(rect, vw, vh, 420);
          const panelStyle = {
            left: `${pos.left}px`,
            width: `${pos.width}px`,
            maxHeight: `${pos.maxHeight}px`,
            ...(pos.placement === 'above' ? { bottom: `${pos.bottom}px` } : { top: `${pos.top}px` }),
          };

          const ratePairs = [
            ['input', 'uncachedInputTokens', 'input'],
            ['output', 'outputTokens', 'output'],
            ['cacheRead', 'cacheReadTokens', 'cacheRead'],
            ['cacheWrite', 'cacheWriteTokens', 'cacheWrite'],
          ];

          function sourceBadge(route) {
            if (route.pricingSource === 'override') {
              return h('span', { className: 'yz-sc-badge' }, t('sourceOverride'));
            }
            if (route.pricingSource === 'subscription-equivalent') {
              const ref = route.referenceTarget ? ` · ${t('refPrefix')}: ${route.referenceTarget}` : '';
              return h('span', { className: 'yz-sc-badge', title: route.referenceTarget ?? undefined }, `${t('sourceSubscription')}${ref}`);
            }
            if (route.pricingSource === 'catalog-reference') {
              return h('span', { className: 'yz-sc-badge', title: route.referenceTarget ?? undefined }, t('sourceReference'));
            }
            return null;
          }

          function routePriceLabel(route) {
            if (route.totalUsd !== null) return `≈ ${money(route.totalUsd)}`;
            if (route.knownUsd > 0) return `≈ ${money(route.knownUsd)}+`;
            return t('noTariff');
          }

          function detail(route) {
            const bandRows = resolveBandRates(route);
            const routeHit = route.cacheReadTokens > 0 ? formatPercent(route.cacheHitRatio) : null;
            return h('section', { key: JSON.stringify([route.provider, route.model]), className: 'yz-sc-route' },
              h('div', { className: 'yz-sc-route-head' },
                h('span', null, route.name || t('unknownModel')),
                h('span', null, routePriceLabel(route))),
              h('div', { className: 'yz-sc-route-meta' },
                h('span', null, `${route.provider || t('unknownProvider')} / ${route.model || t('unknownModel')}`),
                sourceBadge(route)),
              h('dl', { className: 'yz-sc-buckets' },
                ratePairs.flatMap(([labelKey, field]) => [
                  h('dt', { key: `${field}-l` }, t(labelKey)),
                  h('dd', { key: `${field}-v` }, number(route[field])),
                ]),
                (route.reasoningTokens ?? 0) > 0 && [
                  h('dt', { key: 'reasoningTokens-l' }, t('reasoning')),
                  h('dd', { key: 'reasoningTokens-v' }, number(route.reasoningTokens)),
                ]),
              routeHit && h('p', { className: 'yz-sc-note yz-sc-muted' },
                route.cacheSavingsUsd > 0
                  ? `${t('cacheHit')} ${routeHit} · ${t('cacheSaved')} ≈ ${money(route.cacheSavingsUsd)}`
                  : `${t('cacheHit')} ${routeHit}`),
              route.missingRates?.length > 0 && h('p', { className: 'yz-sc-note yz-sc-warning' },
                `${t('missingRates')}: ${route.missingRates.map(field => t(field)).join(', ')}`),
              route.bands?.some((band) => typeof band.threshold === 'number' && band.threshold >= 0)
                && h('p', { className: 'yz-sc-note yz-sc-muted' }, t('longContext')),
              bandRows.length > 0 && h('div', { className: 'yz-sc-note yz-sc-muted' },
                h('div', null, route.pricingSource === 'override' ? `${t('custom')} · ${t('perMillion')}` : t('perMillion')),
                bandRows.map((row) => {
                  const bandLabel = row.isBase ? t('base') : `${t('above')} ${number(row.threshold)} ${t('tokens')}`;
                  return h('div', { key: row.key }, `${bandLabel}: ${ratePairs.map(([lKey, _f, rateKey]) => `${t(lKey)} ${row.rates[rateKey] ?? '—'}`).join(' · ')}`);
                })));
          }

          const issues = totals.issues ?? {};

          return h(React.Fragment, null,
            h('div', { className: 'yz-sc-backdrop', onClick: () => closePopover(false) }),
            h('div', {
              ref: (el) => { panelRef.current = el; },
              id: PANEL_ID,
              className: 'yz-sc-panel',
              style: panelStyle,
              role: 'dialog',
              'aria-label': t('title'),
              tabIndex: -1,
              'data-session-cost-details': 'true',
            },
            h('div', { className: 'yz-sc-header' },
              h('h3', null, t('title')),
              h('button', { className: 'yz-sc-close', type: 'button', onClick: () => closePopover(true), 'aria-label': t('close') }, '×')),
            h('p', { className: 'yz-sc-total' }, label),
            h('div', { className: 'yz-sc-muted' }, `${number(tokens)} ${t('tokens')}`),
            totalCacheRead > 0 && hitPct && h('div', { className: 'yz-sc-cache' },
              h('span', { className: 'yz-sc-muted' }, t('cacheHit')),
              h('span', { className: 'yz-sc-cache-strong' }, hitPct),
              totals.cacheSavingsUsd > 0 && h(React.Fragment, null,
                h('span', { className: 'yz-sc-muted' }, '·'),
                h('span', { className: 'yz-sc-muted' }, t('cacheSaved')),
                h('span', { className: 'yz-sc-cache-strong' }, `≈ ${money(totals.cacheSavingsUsd)}`))),
            totals.subagents.count > 0 && h('dl', { className: 'yz-sc-split' },
              h('dt', null, t('thisSession')),
              h('dd', null, `${formatEstimate(totals.root.knownUsd, totals.root.totalUsd, t)} · ${number(totals.root.tokens)} ${t('tokens')}`),
              h('dt', null, `${t('localSubagents')} (${number(totals.subagents.count)})`),
              h('dd', null, `${formatEstimate(totals.subagents.knownUsd, totals.subagents.totalUsd, t)} · ${number(totals.subagents.tokens)} ${t('tokens')}`)),
            totals.external > 0 && h('p', { className: 'yz-sc-note yz-sc-muted' }, `+ ${number(totals.external)} ${t('externalInfo')}`),
            totals.pending.length > 0 && h('p', { className: 'yz-sc-note yz-sc-muted' }, t('loading')),
            totals.unavailable > 0 && h('p', { className: 'yz-sc-note yz-sc-warning' }, `${t('unavailableChildren')} · ${number(totals.unavailable)}`),
            totals.unpricedRoutes > 0 && h('p', { className: 'yz-sc-note yz-sc-warning' }, `${t('unpricedRoutes')} · ${number(totals.unpricedRoutes)}`),
            issues.abortedWithoutUsage > 0 && h('p', { className: 'yz-sc-note yz-sc-warning' }, `${t('abortedWithoutUsage')} · ${number(issues.abortedWithoutUsage)}`),
            issues.erroredAttemptsWithoutUsage > 0 && h('p', { className: 'yz-sc-note yz-sc-warning' }, `${t('erroredAttemptsWithoutUsage')} · ${number(issues.erroredAttemptsWithoutUsage)}`),
            issues.completedWithoutUsage > 0 && h('p', { className: 'yz-sc-note yz-sc-warning' }, `${t('completedWithoutUsage')} · ${number(issues.completedWithoutUsage)}`),
            issues.invalidUsageEvents > 0 && h('p', { className: 'yz-sc-note yz-sc-warning' }, `${t('invalidUsageEvents')} · ${number(issues.invalidUsageEvents)}`),
            issues.retriedErrorAttempts > 0 && h('p', { className: 'yz-sc-note yz-sc-muted' }, `${t('retriedErrorAttempts')} · ${number(issues.retriedErrorAttempts)}`),
            routes.length === 0 && h('p', { className: 'yz-sc-note yz-sc-muted' }, t('empty')),
            routes.map(detail),
            h('p', { className: 'yz-sc-note yz-sc-muted' }, t('bill')),
            h('p', { className: 'yz-sc-note yz-sc-muted' }, t('scope')),
            h('p', { className: 'yz-sc-note yz-sc-muted' }, t('settled')),
            h('p', { className: 'yz-sc-note yz-sc-muted' }, `${t('catalog')}: ${view.catalog.asOf}`)));
        }

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'session-cost', order: 2, locale: NS,
        }, props => h(CostPill, { ...props, sessions: ctx.sessions })));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'session-cost-popover', order: 52, locale: NS,
        }, props => h(CostPopover, props)));

        ctx.inject(['cordisInspect'], (scope) => {
          scope.effect(() => scope.cordisInspect.register({
            manifest: {
              id: 'SessionCost',
              description: 'Read-only health of the Session Cost control in this actual Harness page.',
              methods: [{
                name: 'getStatus',
                description: 'Read this plugin’s own rendered control, not other plugins or conversation text.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { type: 'object', properties: {}, additionalProperties: true },
              }],
            },
            query(method, _input, context) {
              if (method !== 'getStatus') throw new Error('Unknown SessionCost diagnostic');
              const button = mounted.get(context.sessionId);
              const rect = button?.getBoundingClientRect?.();
              const style = button && typeof getComputedStyle === 'function' ? getComputedStyle(button) : null;
              const pop = popoverStore.get();
              const isOpen = Boolean(pop.open && pop.sessionId === context.sessionId && pop.anchor === button);
              const panel = isOpen ? panelRef.current : null;
              return {
                rendered: Boolean(button?.isConnected && rect?.width > 0 && rect?.height > 0),
                label: button?.textContent?.trim() ?? null,
                accessibleName: button?.getAttribute?.('aria-label') ?? null,
                open: isOpen,
                detailsRendered: Boolean(panel?.isConnected),
                rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
                viewport: {
                  width: typeof innerWidth === 'number' ? innerWidth : 0,
                  height: typeof innerHeight === 'number' ? innerHeight : 0,
                },
                color: style?.color ?? null,
                background: style?.backgroundColor ?? null,
              };
            },
          }));
        });
      },
    };
  },
});

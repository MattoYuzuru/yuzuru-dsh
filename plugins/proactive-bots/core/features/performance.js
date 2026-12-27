import { ValidationError } from '../shared/errors.js';
import { VoicePerformance } from '../voice-call/voice-performance.js';
import { summary } from '../execution/chat-latency.js';

import { TARGETS } from '../domain/performance-targets.js';
export { TARGETS };
const WINDOW = 128;
const ROLES = new Set(['reflex', 'worker', 'calculation', 'historyAnswer', 'carry', 'form', 'cardReply', 'triage', 'review', 'lane', 'synthesis', 'verification']);
const isCount = v => Number.isSafeInteger(v) && v >= 0 && v <= 1e9;
const count = v => isCount(v) ? v : 0;

// Some SDKs report cached input included, DSH adapters may report it
// separately. Use the vendor total as a guard against double accounting.
export function readUsage(usage = {}) {
  const ordinary = count(usage?.inputTokens ?? usage?.input);
  const out = count(usage?.outputTokens ?? usage?.output);
  const cached = usage?.cacheReadTokens ?? usage?.cacheReadInputTokens ?? usage?.inputTokensDetails?.cachedTokens;
  const write = count(usage?.cacheWriteTokens ?? usage?.cacheCreationInputTokens);
  const cacheReported = isCount(cached);
  const sum = ordinary + count(cached) + write;
  const excluded = isCount(usage?.totalTokens) ? usage.totalTokens >= sum + out
    : isCount(usage?.cacheReadTokens) || isCount(usage?.cacheWriteTokens);
  return {
    input: excluded ? sum : Math.max(ordinary, count(cached)), output: out,
    cached: cacheReported ? cached : null, write,
  };
}

export function createFeature(services) {
  const events = new Map(), calls = [];
  const voice = new VoicePerformance();
  let generation = 0;
  const elapsed = (key, ms, ok = true) => {
    if (!Object.hasOwn(TARGETS, key) || !Number.isFinite(ms) || ms < 0) return;
    if (!events.has(key)) events.set(key, []);
    const rows = events.get(key);
    rows.push({ ms: Math.round(ms), ok: ok === true });
    if (rows.length > WINDOW) rows.shift();
  };
  // Capture the reset generation, never a request object or message.
  const begin = (role, { stream = false } = {}) => {
    const started = performance.now(), epoch = generation;
    let first = null, closed = false;
    return {
      delta() { first ??= performance.now() - started; },
      source(name, ms, ok) {
        if (closed || epoch !== generation) return;
        if (name === 'web_search') elapsed('webSearch', ms, ok);
        if (name === 'web_fetch') elapsed('webFetch', ms, ok);
      },
      end({ ok, usage, usageIncomplete = false, clipped = false, effort } = {}) {
        if (closed || epoch !== generation) return;
        closed = true;
        const u = readUsage(usage);
        // Only a completed stream has a usable first chunk. A rejected
        // tool frame or an empty timeout still counts against delivery.
        if (stream || first != null) elapsed('firstText', first ?? performance.now() - started, ok === true && first != null);
        calls.push({ kind: ROLES.has(role) ? role : 'worker', ok: ok === true,
          measured: isCount(usage?.inputTokens ?? usage?.input), clipped: clipped === true, incomplete: usageIncomplete === true,
          effort: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh', 'ultra'].includes(effort) ? effort : 'other',
          ...u });
        if (calls.length > WINDOW) calls.shift();
      },
    };
  };
  function snapshot() {
    const chat = services.botRunner?.responsiveness?.snapshot?.() ?? {};
    const timings = Object.fromEntries(Object.entries(TARGETS).map(([key, target]) => {
      const rows = events.get(key) ?? [];
      const success = rows.filter(r => r.ok);
      return [key, { ...summary(success.map(row => row.ms), target), failed: rows.length - success.length }];
    }));
    const byRole = [];
    for (const role of ROLES) {
      const rows = calls.filter(r => r.kind === role);
      if (!rows.length) continue;
      const measured = rows.filter(row => row.measured);
      const cache = measured.filter(row => row.cached != null);
      const sum = (values, field) => values.reduce((total, row) => total + row[field], 0);
      const efforts = {};
      for (const { effort } of rows) efforts[effort] = (efforts[effort] ?? 0) + 1;
      byRole.push({ role, count: rows.length, failed: rows.filter(r => !r.ok).length, measured: measured.length,
        incomplete: rows.filter(r => r.incomplete).length,
        clipped: rows.filter(r => r.clipped).length, input: sum(measured, 'input'), output: sum(measured, 'output'),
        reported: cache.length, cached: cache.length ? sum(cache, 'cached') : null, cacheInput: sum(cache, 'input'),
        cacheWrite: sum(measured, 'write'), efforts });
    }
    const policy = services.browserAuth?.managedStatus?.()?.resources;
    const browser = policy ? {
      cooldownSeconds: count(policy.cooldownSeconds), maxTasks: count(policy.maxTasks),
      rssLimitMiB: count(policy.rssLimitMiB), cpuLimitPercent: count(policy.cpuLimitPercent),
      cpuPercent: Number.isFinite(policy.cpuPercent) ? Math.round(policy.cpuPercent) : null,
      rssMiB: Number.isFinite(policy.rssMiB) ? Math.round(policy.rssMiB) : null,
    } : null;
    return { window: WINDOW, chat, timings, byRole, browser, voice: voice.snapshot() };
  }
  function reset() {
    generation++;
    voice.reset();
    events.clear();
    calls.length = 0;
    services.botRunner?.responsiveness?.reset?.();
  }
  return {
    begin, elapsed, voice, snapshot, reset, dispose: reset,
    handle({ method, body }) {
      if (method === 'POST' && body?.action === 'clear') reset();
      else if (method !== 'GET') throw new ValidationError('Unsupported performance action');
      return snapshot();
    },
  };
}

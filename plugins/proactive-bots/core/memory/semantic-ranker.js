import { isAbsolute } from 'node:path';
import { Worker } from 'node:worker_threads';
import { encodeStatic, similarity } from './static-embedding.js';

// Only explicit host configuration can start a load. Requests never await it.
export function localSemanticRanker(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || directory.includes('\0')) return null;
  let model, close, disposal;
  const ready = new Promise(resolve => {
    let worker;
    try {
      worker = new Worker(new URL('./static-loader.worker.js', import.meta.url),
        { workerData: directory, env: {}, execArgv: [] });
    } catch { resolve(false); return; }
    const timer = setTimeout(() => {
      done(null);
      void worker.terminate().catch(() => {});
    }, 10_000);
    function done(result) {
      if (model !== undefined) return;
      clearTimeout(timer);
      model = result;
      resolve(Boolean(model));
    }
    close = () => {
      done(null);
      model = null;
      return worker.terminate().catch(() => {});
    };
    worker.once('message', done);
    worker.once('error', () => done(null));
    worker.once('exit', () => { close = null; done(null); });
  });
  return {
    ready,
    dispose() {
      disposal ??= close?.() ?? Promise.resolve();
      model = null;
      return disposal;
    },
    get enabled() { return Boolean(model); },
    rank(query, rows) { return model ? rankSemantically(model, query, rows) : rows; },
  };
}

// Scoring a small, already authorized set cannot create nominees, cross a
// pinned fact or promote a model's advice. The scope and the revision guards
// are stronger than any similarity signal.
export function semanticEligible(intent) {
  return intent.topics.size && !intent.window && !intent.pins && !intent.meal && !intent.profile
    && !intent.advice && !intent.deadlineKey && !intent.updates?.current && !intent.updates?.past;
}

function orderGroup(group, query, model, deadline) {
  const scored = [];
  for (const row of group) {
    if (performance.now() > deadline) return null;
    const vector = encodeStatic(model, row.semantic.text);
    if (!vector) return group;
    // One extra exact anchor is worth at least .20 cosine.
    scored.push({ row, score: row.score + 50 * similarity(query, vector) });
  }
  scored.sort((a, b) => b.score - a.score);

  // The lexical tie-breaker already favors recency. Do not lose the newer
  // account of the same multiple anchors in a semantic tie or near-match.
  // This is an ordering constraint, never permission to erase a fact.
  const remaining = new Set(group);
  const ordered = [];
  function emit(row) {
    if (!remaining.delete(row)) return;
    if (row.matches.length >= 2) {
      for (const candidate of remaining) {
        if (candidate.semantic.at > row.semantic.at
            && row.matches.every(term => candidate.matches.includes(term))) emit(candidate);
      }
    }
    ordered.push(row);
  }
  for (const { row } of scored) emit(row);
  return ordered;
}

export function rankSemantically(model, query, rows) {
  if (!query || query.length > 512 || rows.length < 2 || !/[\p{Script=Latin}\p{Script=Cyrillic}]/u.test(query)) return rows;
  // Limit both total work and CPU time. No awaits between checking scope
  // and rendering the shortlisted rows. Never keep chat vectors between calls.
  const deadline = performance.now() + 5;
  const end = Math.min(rows.length, 24);
  let vector, output;
  for (let i = 0; i < end;) {
    const start = i++;
    const first = rows[start].semantic;
    if (!first) continue;
    while (i < end && rows[i].semantic && rows[i].semantic.compartment === first.compartment
        && rows[i].semantic.syncPolicy === first.syncPolicy) i++;
    if (i - start < 2) continue;
    vector ??= encodeStatic(model, query);
    if (!vector) return rows;
    const group = orderGroup(rows.slice(start, i), vector, model, deadline);
    if (!group || performance.now() > deadline) return rows;
    output ??= rows.slice();
    output.splice(start, group.length, ...group);
  }
  return output ?? rows;
}

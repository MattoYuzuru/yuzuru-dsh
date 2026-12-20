import { isDeepStrictEqual } from 'node:util';

// Index patches are valid only against the exact, immutable graph sent on this
// subscription. Structural edits and fresh subscriptions always get a full graph.
function projectRun(event, graphs) {
  const { run } = event.payload;
  if (!run?.id || !Array.isArray(run.graph?.nodes)) return event;
  const previous = graphs.get(run.id);
  graphs.delete(run.id);
  if (!['completed', 'failed', 'stopped', 'cancelled'].includes(run.status)) {
    graphs.set(run.id, { id: event.id, graph: run.graph });
    if (graphs.size > 8) graphs.delete(graphs.keys().next().value);
  }
  if (!previous || event.type !== 'run:updated') return event;
  const { nodes: oldNodes, ...oldMeta } = previous.graph;
  const { nodes, ...meta } = run.graph;
  if (nodes.length !== oldNodes.length || !isDeepStrictEqual(meta, oldMeta)) return event;

  const changed = [];
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].id !== oldNodes[i].id) return event;
    if (!isDeepStrictEqual(nodes[i], oldNodes[i])) changed.push([i, nodes[i]]);
  }
  if (changed.length === nodes.length) return event;
  const { graph, ...summary } = run;
  return { ...event, payload: { ...event.payload, run: summary, graphDelta: { base: previous.id, changed } } };
}

/** Ordered notifications for the DSH Remote stream. Late readers start from a fresh baseline. */
export class FactoryEventBus {
  constructor() {
    this.seq = 0;
    this.listeners = new Set();
  }

  publish(type, payload = {}) {
    const event = { id: ++this.seq, type, payload, at: Date.now() };
    if (!this.listeners.size) return event;
    // Detach mutable domain objects and omit undefined properties before the
    // strict Typert JSON codec sees them. A malformed payload must not stop work.
    let snapshot;
    try {
      snapshot = { ...event, payload: JSON.parse(JSON.stringify(payload)) };
    } catch {
      snapshot = { ...event, type: 'state:invalidated', payload: {} };
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // A failed consumer cannot interrupt the running factory.
      }
    }
    return event;
  }

  subscribe(listener) {
    const graphs = new Map();
    const emit = event => {
      if (event.type === 'state:invalidated') graphs.clear();
      listener(projectRun(event, graphs));
    };
    this.listeners.add(emit);
    return () => {
      this.listeners.delete(emit);
      graphs.clear();
    };
  }

  clear() {
    this.listeners.clear();
  }
}

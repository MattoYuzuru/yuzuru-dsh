export function install(ctx, worldState, serviceName, TypertRemoteService) {
  if (!ctx || !TypertRemoteService) return () => {};
  async function* follow(signal) {
    yield {
      id: worldState.seq,
      type: 'deepdive/baseline',
      payload: worldState.snapshot(),
    };
    const queue = [];
    let wake = null;
    const onFrame = (frame) => {
      queue.push(frame);
      if (wake) { const w = wake; wake = null; w(); }
    };
    worldState.on('frame', onFrame);
    const onAbort = () => { if (wake) { const w = wake; wake = null; w(); } };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      while (!signal?.aborted) {
        if (queue.length === 0) {
          await new Promise(resolve => { wake = resolve; });
        }
        while (queue.length > 0 && !signal?.aborted) {
          yield queue.shift();
        }
      }
    } finally {
      worldState.off('frame', onFrame);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  class DeepDiveFollowService extends TypertRemoteService {
    constructor(targetCtx) {
      super(targetCtx, serviceName);
    }
    follow(signal) { return follow(signal); }
  }
  const instance = new DeepDiveFollowService(ctx);
  return () => { try { instance?.dispose?.(); } catch {} };
}

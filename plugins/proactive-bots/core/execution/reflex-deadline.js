// A silent provider hands off at the original deadline. A pinned thinking
// model can get one short allowance when the provider confirms generation.
// Only a confirmed direct reply with visible progress can use the full grace.
// Store deadlines, never deltas. One timer per request, no timer per token.
export function reflexDeadline(parent, timeoutMs, now = () => performance.now()) {
  const local = new AbortController();
  const signal = AbortSignal.any([parent, local.signal]);
  const start = now();
  const soft = start + timeoutMs;
  const hard = soft + Math.min(timeoutMs, 2500);
  const idle = Math.min(timeoutMs, 1250);
  let until = soft;
  let timer;
  let closed = false;
  function check() {
    if (closed || signal.aborted) return;
    const remaining = until - now();
    if (remaining <= 0) local.abort(new DOMException('Fast response deadline', 'TimeoutError'));
    else {
      timer = setTimeout(check, Math.ceil(remaining));
      timer.unref?.();
    }
  }
  check();
  return {
    signal,
    get timedOut() { return local.signal.aborted; },
    generating() {
      if (closed || signal.aborted || now() >= soft) return;
      // This is a fixed offset from the original deadline. A second signal
      // cannot push it out again and no reasoning content is accessed.
      until = Math.max(until, soft + Math.min(timeoutMs / 2, 1250));
    },
    progress() {
      if (closed || signal.aborted) return false;
      const at = now();
      // A late event-loop turn cannot revive an expired attempt.
      if (at >= until) {
        local.abort(new DOMException('Fast response deadline', 'TimeoutError'));
        return false;
      }
      until = Math.max(until, Math.min(hard, at + idle));
      return true;
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}

// An idle fast provider still hands off at the normal deadline. Only a
// confirmed direct reply making visible progress can postpone that handoff.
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

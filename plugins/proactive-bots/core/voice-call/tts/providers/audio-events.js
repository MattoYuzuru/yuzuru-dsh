/** JSON lines / SSE audio events. A terminal event finishes the utterance even
 * when the HTTP connection stays open. Never wait for more data after abort. */
export async function* audioEvents(response, signal) {
  const reader = response.body?.getReader?.();
  const decoder = new TextDecoder();
  const cancel = () => { void Promise.resolve(reader?.cancel?.()).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  let pending = '';
  let finished = false;
  try {
    while (!finished) {
      signal?.throwIfAborted?.();
      if (reader) {
        const { value, done } = await reader.read();
        signal?.throwIfAborted?.();
        finished = done;
        pending += decoder.decode(value, { stream: !done });
      } else {
        pending = await response.text();
        signal?.throwIfAborted?.();
        finished = true;
      }
      const lines = pending.split(/\r?\n/);
      pending = finished ? '' : lines.pop();
      for (const raw of lines) {
        const line = raw.trim().replace(/^data:\s*/, '');
        if (!line || line.startsWith(':') || line.startsWith('event:')) continue;
        if (line === '[DONE]') return;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        yield event;
        if (event?.done === true || event?.type === 'done' || event?.event_type === 'interaction.completed') return;
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (!finished) cancel();
    reader?.releaseLock?.();
  }
}

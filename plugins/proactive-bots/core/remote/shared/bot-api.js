// Vendored identically in dots-cloud/src/remote-shared for standalone installs.
// The token only ever appears in a request URL to the fixed Telegram origin.
const origin = 'https://api.telegram.org';
const maxPhoto = 4 * 1024 * 1024;
const maxMedia = 12 * 1024 * 1024;

export function failure(code, retrySeconds = 0) {
  return Object.assign(new Error(code), { code, retrySeconds });
}

export function validUserId(value) {
  return /^[1-9]\d{0,15}$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

async function boundedBody(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw failure('media');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw failure('media');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

export class BotApi {
  #token;
  #fetch;
  #maxWait;

  constructor({ token, fetchImpl = globalThis.fetch, maxWaitMs = Infinity }) {
    if (typeof token !== 'string' || !/^[1-9]\d{3,15}:[A-Za-z0-9_-]{30,128}$/.test(token)) {
      throw failure('token');
    }
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#maxWait = maxWaitMs;
    this.id = token.split(':', 1)[0];
  }

  scrub(text) {
    return String(text ?? '').replaceAll(this.#token, '[redacted]')
      .replaceAll(encodeURIComponent(this.#token), '[redacted]')
      .replace(/\b\d{4,16}:[A-Za-z0-9_-]{30,}/g, '[redacted]');
  }

  async #request(path, params, signal, limit, timeout) {
    const deadline = AbortSignal.timeout(Math.min(timeout, this.#maxWait));
    const guard = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const end = Promise.withResolvers();
    const abort = () => end.reject(failure('stopped'));
    try {
      guard.throwIfAborted();
      guard.addEventListener('abort', abort, { once: true });
      // Include header and body reads. A transport which never settles after
      // cancellation must not trap the sole polling loop or an answer forever.
      const response = await Promise.race([end.promise, this.#fetch(origin + path, {
        ...(params === null ? {} : {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
        }),
        signal: guard,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      })]);
      guard.throwIfAborted();
      const bytes = await Promise.race([end.promise, boundedBody(response, limit)]);
      guard.throwIfAborted();
      if (params === null && response.ok) return bytes;
      let json;
      try { json = JSON.parse(bytes.toString('utf8')); } catch {}
      if (response.ok && json?.ok === true) return json.result;
      const status = Number(json?.error_code || response.status);
      if (status === 429) throw failure('rate', Math.min(3600, Math.max(1, Number(json?.parameters?.retry_after) || 5)));
      if (status === 409) throw failure('conflict');
      if (status === 404 && params === null) throw failure('media');
      if (status === 401 || status === 404) throw failure('token');
      if (status === 403) throw failure('blocked');
      if (status === 400 && /\bmessage is not modified\b/i.test(json?.description)) throw failure('unchanged');
      throw failure(status === 400 ? 'request' : 'network');
    } catch (error) {
      // Neither undici errors nor Telegram descriptions are safe for logs/UI.
      if (signal?.aborted) throw failure('stopped');
      if (deadline.aborted) throw failure('timeout');
      if (['rate', 'conflict', 'token', 'blocked', 'request', 'media', 'unchanged'].includes(error?.code)) {
        throw failure(error.code, error.retrySeconds);
      }
      throw failure('network');
    } finally { guard.removeEventListener('abort', abort); }
  }

  call(method, params, signal) {
    return this.#request('/bot' + this.#token + '/' + method, params, signal,
      4 * 1024 * 1024, method === 'getUpdates' ? 34_000 : 10_000);
  }

  async media(message, signal) {
    const photos = Array.isArray(message.photo) ? message.photo : [];
    const kind = photos.length ? 'photo' : message.voice ? 'voice' : message.video_note ? 'video_note' : '';
    if (!kind) return null;
    const limit = kind === 'photo' ? maxPhoto : maxMedia;
    const file = kind === 'photo'
      ? photos.filter(p => p && !(p.file_size > limit)).sort((a, b) => b.width * b.height - a.width * a.height)[0]
      : message[kind];
    const duration = kind === 'photo' ? 0 : Number(file?.duration);
    if (!file || typeof file.file_id !== 'string' || !file.file_id || file.file_size > limit
      || !Number.isFinite(duration) || duration < 0 || duration > 180) throw failure('media');
    const info = await this.call('getFile', { file_id: file.file_id }, signal);
    const path = info?.file_path;
    if (typeof path !== 'string' || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.[a-zA-Z0-9]+$/.test(path)
      || info.file_size > limit || path.length > 255) throw failure('media');
    const bytes = await this.#request('/file/bot' + this.#token + '/' + path, null, signal, limit, 25_000);
    const supported = kind === 'photo' ? bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
      : kind === 'voice' ? bytes.toString('ascii', 0, 4) === 'OggS'
        : bytes.toString('ascii', 4, 8) === 'ftyp';
    if (!supported) throw failure('media');
    return { kind, bytes, mime: { photo: 'image/jpeg', voice: 'audio/ogg', video_note: 'video/mp4' }[kind], duration };
  }
}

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

async function boundedBody(response, limit, signal) {
  if (Number(response.headers.get('content-length')) > limit) {
    void response.body?.cancel().catch(() => {});
    throw failure('media');
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.length;
      if (length > limit) {
        cancel();
        throw failure('media');
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export class BotApi {
  #token;
  #fetch;
  #maxWait;
  #widgetDenied = false;

  get widgetDenied() { return this.#widgetDenied; }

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
          ...(params === null ? {} : params instanceof FormData ? { method: 'POST', body: params } : {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
        }),
        signal: guard,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      })]);
      guard.throwIfAborted();
      const bytes = await Promise.race([end.promise, boundedBody(response, limit, guard)]);
      guard.throwIfAborted();
      if (params === null && response.ok) return bytes;
      let json;
      try { json = JSON.parse(bytes.toString('utf8')); } catch {}
      if (response.ok && json?.ok === true) return json.result;
      const status = Number(json?.error_code || response.status);
      if (status === 429) throw failure('rate', Math.min(3600, Math.max(1, Number(json?.parameters?.retry_after) || 5)));
      if (status === 409) throw failure('conflict');
      if (status === 404 && params === null) throw failure('media');
      if (status === 404 && path.endsWith('/sendWidget')) throw failure('request');
      if (status === 401 || status === 404) throw failure('token');
      if (status === 403) throw failure('blocked');
      // Some bots lack widget permission in production. Only an explicit
      // denial is sticky, and only for this bot connection. Never retain the
      // response description, which can contain sensitive data.
      if (status === 400 && path.endsWith('/sendWidget') &&
          /^(?:Bad Request:\s*)?INPUT_MEDIA_WIDGET_NOT_ALLOWED$/i.test(json?.description)) {
        this.#widgetDenied = true;
      }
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

  // Only for the bot's own authenticated transfer cards. Never resolve a
  // document supplied by an ordinary user message or an arbitrary URL.
  async desktopFile(document, signal) {
    const limit = 9000;
    if (document?.file_name !== 'Dots.bin' || !Number.isSafeInteger(document.file_size) ||
        document.file_size < 29 || document.file_size > limit ||
        !/^[\w-]{1,512}$/.test(document.file_id || '') || !/^[\w-]{1,256}$/.test(document.file_unique_id || '')) throw failure('media');
    const info = await this.call('getFile', { file_id: document.file_id }, signal);
    if (info?.file_unique_id !== document.file_unique_id || info.file_size !== document.file_size ||
        !/^documents\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)?$/.test(info.file_path || '')) throw failure('media');
    const bytes = await this.#request('/file/bot' + this.#token + '/' + info.file_path, null, signal, limit, 10_000);
    if (bytes.length !== document.file_size) throw failure('media');
    return bytes;
  }

  async media(message, signal) {
    const photos = Array.isArray(message.photo) ? message.photo : [];
    const kinds = ['photo', 'voice', 'video_note'].filter(key => message[key]);
    if (!kinds.length) return null;
    if (kinds.length !== 1) throw failure('media');
    const [kind] = kinds;
    const limit = kind === 'photo' ? maxPhoto : maxMedia;
    const fits = size => size === undefined || (Number.isSafeInteger(size) && size > 0 && size <= limit);
    const valid = file => typeof file?.file_id === 'string' && file.file_id.length > 0 &&
      file.file_id.length <= 512 && fits(file.file_size);
    const dimension = n => Number.isSafeInteger(n) && n > 0 && n <= 16_384;
    const area = p => p.width === undefined && p.height === undefined ? 0
      : dimension(p.width) && dimension(p.height) && p.width * p.height <= 32_000_000 ? p.width * p.height : -1;
    const file = kind === 'photo'
      ? photos.filter(p => valid(p) && area(p) >= 0).sort((a, b) => area(b) - area(a))[0]
      : message[kind];
    const duration = kind === 'photo' ? 0 : file?.duration;
    if (!valid(file) || !Number.isSafeInteger(duration) || duration < 0 || duration > 180) throw failure('media');
    const info = await this.call('getFile', { file_id: file.file_id }, signal);
    const path = info?.file_path;
    if (typeof path !== 'string' || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.[a-zA-Z0-9]+$/.test(path)
      || !fits(info.file_size) || path.length > 255) throw failure('media');
    const bytes = await this.#request('/file/bot' + this.#token + '/' + path, null, signal, limit, 25_000);
    // A connection can end cleanly after the media header. Retry the
    // download, never a paid inference with a partial recording or photo.
    if ((info.file_size !== undefined && bytes.length !== info.file_size) ||
        (file.file_size !== undefined && bytes.length !== file.file_size)) throw failure('network');
    const supported = kind === 'photo' ? bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
      : kind === 'voice' ? bytes.toString('ascii', 0, 4) === 'OggS'
        : bytes.toString('ascii', 4, 8) === 'ftyp';
    if (!supported) throw failure('media');
    return { kind, bytes, mime: { photo: 'image/jpeg', voice: 'audio/ogg', video_note: 'video/mp4' }[kind], duration };
  }
}

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ConflictError, DisposedError, ValidationError } from '../shared/errors.js';
import { createLocalAdapter } from '../remote/local.js';
import { createOwnerCarry } from '../remote/carry-owner.js';
import { createDirectSender } from '../remote/direct-sender.js';
import { RemoteStore } from '../remote/remote-store.js';
import { TelegramRemote } from '../remote/shared/telegram.js';
import { validUserId } from '../remote/shared/bot-api.js';

const digest = text => createHash('sha256').update(text).digest();
const allowedErrors = new Set(['storage', 'token', 'menu', 'webhook', 'conflict', 'rate', 'timeout', 'owner', 'request', 'blocked']);
const secret = 'dots-telegram';

export function createFeature(services, overrides = {}) {
  const dir = overrides.dataDir ?? (services.sqliteStore?.dbPath === ':memory:' ? null : services.dataDir);
  const store = new RemoteStore(dir);
  const adapter = overrides.adapter || createLocalAdapter(services, overrides);
  const now = overrides.nowFn || Date.now;
  const life = new AbortController();
  const sender = createDirectSender({ dir, now, life, redactor: services.redactor,
    fetchImpl: overrides.fetchImpl ?? services.fetchImpl ?? globalThis.fetch, maxWaitMs: overrides.requestTimeoutMs });
  const transfer = createOwnerCarry({ adapter, now, life, sender, scrub: value => services.redactor?.scrubString?.(value) ?? value });
  let config, remote, error, timer, started = false, disposed = false;
  let queue = Promise.resolve();
  const serialize = task => {
    const next = queue.then(task);
    queue = next.catch(() => {});
    return next;
  };

  function result(extra) {
    return {
      status: {
        enabled: false, connected: false, running: false, username: null, mode: 'local',
        ownerId: null, error: error || null, ...remote?.status(),
        pendingOwnerId: config?.pendingOwnerId || null,
        expiresAt: config?.expiresAt || null,
        videoFrames: config?.videoFrames ?? (services.env?.DSH_DOTS_TELEGRAM_VIDEO_FRAMES === '1'),
        persistent: Boolean(dir && dir !== ':memory:'),
        sender: sender.status(),
      }, ...extra,
    };
  }

  function save(next) {
    try { store.write(next); } catch { throw Object.assign(new Error('storage'), { code: 'storage' }); }
    config = next;
  }

  function forget() {
    clearTimeout(timer);
    remote = config = null;
    services.redactor?.unregisterSecret?.(secret);
    error = null;
    try { store.clear(); } catch { error = 'storage'; throw new ValidationError('telegram_storage'); }
  }

  async function revoke() {
    const active = remote;
    clearTimeout(timer);
    await active?.dispose();
    forget();
    const released = active ? await active.release() : true;
    return result({ released });
  }

  function receivePair({ ownerId, text }) {
    if (!config?.pairHash || config.expiresAt <= now() || config.pendingOwnerId) return;
    const match = /^\/start(?:@[a-zA-Z0-9_]+)?\s+([A-Za-z0-9_-]{24})\s*$/.exec(text);
    if (!match || !timingSafeEqual(digest(match[1]), Buffer.from(config.pairHash, 'hex'))) return;
    save({ ...config, pendingOwnerId: ownerId, pairHash: null });
  }

  function build(record) {
    const instance = new TelegramRemote({
      mode: 'local', adapter, token: record.token, ownerId: record.ownerId, initialBotId: record.botId,
      initialOffset: record.initialOffset,
      videoFrames: record.videoFrames,
      fetchImpl: overrides.fetchImpl ?? services.fetchImpl ?? globalThis.fetch,
      claimDelayMs: overrides.claimDelayMs, taskTimeoutMs: overrides.taskTimeoutMs,
      progressMs: overrides.progressMs, speechTimeoutMs: overrides.speechTimeoutMs,
      requestTimeoutMs: overrides.requestTimeoutMs, onDelivery: overrides.onDelivery,
      nowFn: now, scrub: value => services.redactor?.scrubString?.(value) ?? value,
      onPair: receivePair,
      onRevoke: () => { if (remote === instance) forget(); },
      state: {
        read: () => record.state,
        write: state => {
          if (instance !== remote || disposed) throw new DisposedError();
          save({ ...config, state });
        },
      },
    });
    return instance;
  }

  function scheduleExpiry(instance) {
    clearTimeout(timer);
    if (config.expiresAt) {
      timer = setTimeout(() => {
        void serialize(async () => {
          if (remote === instance && !disposed) { await revoke(); error = 'expired'; }
        }).catch(() => {});
      }, Math.max(0, config.expiresAt - now()));
      timer.unref?.();
    }
  }

  async function activate(instance) {
    remote = instance;
    error = null;
    services.redactor?.registerSecret?.(secret, config.token);
    scheduleExpiry(instance);
    await remote.start();
  }

  async function start() {
    if (started || disposed) return;
    started = true;
    try {
      config = store.read();
      if (!config) sender.start();
      if (!config) return;
      if (config.state?.revoked) { forget(); return; }
      if (!config.ownerId && (!config.expiresAt || config.expiresAt <= now())) {
        forget(); error = 'expired'; return;
      }
      await activate(build(config));
    } catch { error = 'storage'; }
  }

  async function mutate({ body, signal }) {
    if (disposed) throw new DisposedError();
    if (body?.action === 'desktop_off') { sender.disconnect(); return result(); }
    if (body?.action === 'revoke') {
      if (sender.status()) sender.disconnect();
      return revoke();
    }
    if (error === 'storage') throw new ValidationError('telegram_storage');
    if (body?.action === 'desktop_connect' || body?.action === 'desktop_confirm') {
      if (config || remote) throw new ConflictError('telegram_connected');
      if (body.action === 'desktop_connect') await sender.begin(body, signal);
      else sender.confirm(body.code);
      return result();
    }
    if (body?.action === 'connect') {
      if (config || remote || sender.status()) throw new ConflictError('telegram_connected');
      const token = typeof body.token === 'string' ? body.token.trim() : '';
      const ownerId = String(body.ownerId ?? '').trim();
      if (ownerId && !validUserId(ownerId)) throw new ValidationError('telegram_owner');
      const botId = typeof body.botId === 'string' && body.botId.trim() ? body.botId.trim() : undefined;
      if (botId && (await adapter.describe({ botId })).botId !== botId) throw new ValidationError('telegram_bot');
      const pairingCode = ownerId ? null : randomBytes(18).toString('base64url');
      const record = {
        token, ownerId, botId,
        videoFrames: typeof body.videoFrames === 'boolean' ? body.videoFrames : undefined,
        ...(pairingCode && { pairHash: digest(pairingCode).toString('hex'), expiresAt: now() + 10 * 60_000 }),
      };
      const instance = build(record);
      const stop = signal ? AbortSignal.any([signal, life.signal]) : life.signal;
      await instance.verify(stop);
      stop.throwIfAborted();
      save(record);
      await activate(instance);
      return result(pairingCode ? { pairingCode } : {});
    }
    if (body?.action === 'renew' && remote && !config?.ownerId && !config.pendingOwnerId) {
      const pairingCode = randomBytes(18).toString('base64url');
      save({ ...config, pairHash: digest(pairingCode).toString('hex'), expiresAt: now() + 10 * 60_000 });
      scheduleExpiry(remote);
      return result({ pairingCode });
    }
    if (body?.action === 'confirm') {
      const ownerId = String(body.ownerId ?? '');
      if (!remote || !config?.pendingOwnerId || ownerId !== config.pendingOwnerId || config.expiresAt <= now()) {
        throw new ValidationError('telegram_pair');
      }
      const previous = remote;
      clearTimeout(timer);
      await previous.dispose();
      if (disposed) throw new DisposedError();
      const record = { token: config.token, botId: config.botId, ownerId, initialOffset: config.state?.offset, videoFrames: config.videoFrames };
      save(record);
      await activate(build(record));
      return result();
    }
    if (body?.action === 'retry' && remote && config?.ownerId) {
      await remote.dispose();
      await activate(build(config));
      return result();
    }
    if (body?.action === 'frames' && remote && config?.ownerId && typeof body.enabled === 'boolean') {
      if (remote.status().running) throw new ConflictError('telegram_busy');
      save({ ...config, videoFrames: body.enabled });
      remote.videoFrames = body.enabled;
      return result();
    }
    throw new ValidationError('telegram_request');
  }

  return {
    start: () => serialize(start),
    async handle(request) {
      if (disposed) throw new DisposedError();
      if (request.method === 'GET') return result();
      if (request.method !== 'POST') throw new ValidationError('telegram_request');
      if (request.body?.action === 'transfer') return transfer.handle(request);
      try { return await serialize(() => mutate(request)); }
      catch (err) {
        if (err instanceof ValidationError || err instanceof ConflictError || err instanceof DisposedError) throw err;
        throw new ValidationError('telegram_' + (allowedErrors.has(err?.code) ||
          ['pair', 'busy', 'expired'].includes(err?.code) ? err.code : 'network'));
      }
    },
    reset() {
      transfer.reset();
      return serialize(async () => { sender.disconnect(); return revoke(); });
    },
    async dispose() {
      disposed = true;
      life.abort();
      transfer.reset();
      clearTimeout(timer);
      await serialize(async () => {
        await remote?.dispose();
        sender.close();
        store.close();
        services.redactor?.unregisterSecret?.(secret);
        remote = config = null;
      });
    },
  };
}

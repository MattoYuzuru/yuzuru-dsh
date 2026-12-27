import { randomUUID } from 'node:crypto';
import { BLINK_BYTES } from '../memory/blink-assets.js';
import { localSemanticRanker } from '../memory/semantic-ranker.js';
import { ConflictError, DisposedError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { BlinkError, cachedBlink, installBlink } from './blink-cache.js';

// Installation-wide preference. A fresh profile gets no table, writes or
// network activity. Never store a path, model data or memory in this setting.
function preference(db) {
  function exists() {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dots_blink_optin_v1'").get();
  }
  return {
    read: () => Boolean(exists() && db.prepare('SELECT 1 FROM dots_blink_optin_v1 WHERE id=1').get()),
    write(enabled) {
      if (enabled) {
        db.exec('CREATE TABLE IF NOT EXISTS dots_blink_optin_v1 (id INTEGER PRIMARY KEY CHECK(id=1))');
        db.exec('INSERT OR IGNORE INTO dots_blink_optin_v1 (id) VALUES (1)');
      } else if (exists()) db.exec('DELETE FROM dots_blink_optin_v1');
    },
  };
}

function reason(error, downloading) {
  if (error instanceof BlinkError) return error.message;
  if (error?.code === 'ENOSPC') return 'space';
  if (['EACCES', 'EPERM', 'EROFS', 'EIO', 'ENOENT', 'ENOTDIR', 'EEXIST'].includes(error?.code)) return 'storage';
  return downloading ? 'network' : 'load';
}

// Only the built-in Connection owner handler dispatches this area. This is
// not an agent tool, template setting, imported preference or cloud API.
export function createSources(services) {
  const memory = services.memoryIngestor;
  const db = services.sqliteStore?.db;
  const managed = Boolean(services.env?.DSH_DOTS_MEMORY_BLINK_DIR);
  const configurable = memory && Object.getOwnPropertyDescriptor(memory, 'semanticRanker')?.writable;
  const prefs = !managed && configurable && db ? preference(db) : null;
  const paused = () => Boolean((services.killSwitch?.isGlobalPaused?.() ?? services.settings?.globalPaused)
    || services.settings?.dotsEnabled === false);
  let desired = false, disposed = false, started = false, installed = false;
  let phase = 'off', error = null, downloaded = 0, version = randomUUID(), active = null;
  const subscriptions = [];
  let stopping = Promise.resolve();

  function transition(next, reason = null) {
    phase = next;
    error = reason;
    version = randomUUID();
  }

  function live() {
    if (disposed || services.lifecycleSignal?.aborted) throw new DisposedError();
  }

  function begin(download) {
    const job = { controller: new AbortController(), epoch: services.resetEpoch };
    active = job;
    downloaded = 0;
    transition(download ? 'downloading' : 'loading');
    const signal = job.controller.signal;
    let expired = false;
    function guard() {
      live();
      signal.throwIfAborted();
      if (active !== job || job.epoch !== services.resetEpoch) throw new DisposedError();
      if (paused()) throw new BlinkError('paused');
    }
    const timer = setTimeout(() => {
      expired = true;
      job.controller.abort();
    }, 120_000);
    timer.unref?.();
    job.task = (async () => {
      let ranker;
      try {
        guard();
        const dir = download ? await installBlink({
          fetchImpl: services.fetchImpl ?? globalThis.fetch, signal,
          progress(amount) { guard(); downloaded += amount; },
        }) : await cachedBlink();
        guard();
        if (!dir) throw new BlinkError('missing');
        phase = 'loading';
        ranker = localSemanticRanker(dir);
        const abort = () => { void ranker?.dispose(); };
        signal.addEventListener('abort', abort, { once: true });
        const ready = await ranker?.ready;
        signal.removeEventListener('abort', abort);
        guard();
        if (!ready) throw new BlinkError('integrity');
        // One synchronous commit point after all asynchronous work. A reset,
        // cancellation or failed load cannot turn the next launch on.
        try { if (!desired) prefs.write(true); } catch { throw new BlinkError('storage'); }
        desired = true;
        installed = true;
        memory.semanticRanker = ranker;
        ranker = null;
        transition('on');
      } catch (e) {
        if (active !== job || disposed || services.lifecycleSignal?.aborted) return;
        const code = expired ? 'timeout' : reason(e, phase === 'downloading');
        if (['missing', 'integrity'].includes(code)) installed = false;
        transition('failed', code);
      } finally {
        clearTimeout(timer);
        await ranker?.dispose();
        if (active === job) active = null;
      }
    })();
  }

  async function stop(forget) {
    const previous = active;
    active = null;
    previous?.controller.abort();
    const ranker = managed || prefs ? memory?.semanticRanker : null;
    if (ranker && configurable) memory.semanticRanker = null;
    transition('off');
    downloaded = 0;
    if (forget && prefs) {
      try { prefs.write(false); desired = false; }
      catch { transition('failed', 'storage'); }
    }
    // A kill event can start cancellation just before reset or disposal.
    // Wait for that earlier cleanup too, even if the active slot is empty.
    stopping = Promise.allSettled([stopping, previous?.task, ranker?.dispose?.()]).then(() => {});
    await stopping;
  }

  function resume() {
    if (!disposed && !paused() && desired && !active && phase === 'off') begin(false);
  }

  function start() {
    live();
    if (started) return;
    started = true;
    if (managed) {
      const current = memory?.semanticRanker;
      transition('loading');
      void Promise.resolve(current?.ready).then(ready => {
        if (!disposed) transition(ready ? 'on' : 'failed', ready ? null : 'managed');
      });
      return;
    }
    if (!prefs) return;
    try { desired = prefs.read(); } catch { transition('failed', 'storage'); }
    const listen = (topic, fn) => subscriptions.push(services.eventBus?.subscribeTopic?.(topic, fn));
    listen('kill_switch/global', () => { void stop(false); });
    listen('kill_switch/resumed', resume);
    listen('settings/updated', () => { if (paused()) void stop(false); else resume(); });
    resume();
  }

  function view() {
    return {
      available: managed || Boolean(prefs), managed, version, phase, error, installed,
      paused: paused(), enabled: phase === 'on' && Boolean(memory?.semanticRanker?.enabled),
      selected: desired, downloaded, total: BLINK_BYTES,
    };
  }

  async function handle({ method, body, query, signal }) {
    live();
    signal?.throwIfAborted();
    if (query && [...query.keys()].some(key => key !== 'area')) throw new ValidationError('Invalid source query');
    if (method === 'GET') {
      if (prefs && phase === 'off') {
        const observed = version;
        try {
          const dir = await cachedBlink();
          if (observed === version) installed = Boolean(dir);
        } catch { if (observed === version) transition('failed', 'storage'); }
      }
      live();
      return view();
    }
    if (method !== 'POST' || !['install', 'enable', 'disable'].includes(body?.action)
        || Object.keys(body).some(k => !['action', 'area', 'version', 'confirmDownload'].includes(k))
        || (body.action === 'install' ? body.confirmDownload !== true : body.confirmDownload !== undefined)) {
      throw new ValidationError('Invalid source settings');
    }
    if (!prefs) throw new PolicyDeniedError('Local model settings are unavailable');
    if (body.version !== version) throw new ConflictError('Source settings have changed');
    if (body.action === 'disable') {
      await stop(true);
      live();
    } else {
      if (paused()) throw new PolicyDeniedError('Dots is paused');
      if (active || phase === 'on') throw new ConflictError('Local model is busy');
      begin(body.action === 'install');
    }
    return view();
  }

  return {
    start, handle,
    async reset() { if (!managed) await stop(true); },
    async dispose() {
      disposed = true;
      for (const unsubscribe of subscriptions) unsubscribe?.();
      await stop(false);
    },
  };
}

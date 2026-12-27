import { randomUUID } from 'node:crypto';
import { ConflictError, DisposedError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { createLearning } from '../dive/learning.js';
import { checkNoteTemplate, safeText } from '../dive/learning-patterns.js';
import { analyze, analysisRoute } from '../dive/analysis.js';
import { createCallWindows } from '../dive/call-window.js';
import { createPractice } from '../dive/practice.js';
import { available, launchNative } from '../dive/native.js';

const MODES = ['local', 'hybrid', 'cloud'];
const CAPTURE = ['window', 'video', 'snapshot'];
const ACTIVE = ['starting', 'picking', 'recording', 'paused'];
const END = ['idle', 'review', 'blocked', 'failed'];
const REASONS = ['display', 'private', 'picker', 'cancelled', 'timeout', 'sleep', 'hidden', 'empty', 'video', 'capture', 'limit'];
const sensitive = /incognito|inprivate|private (window|browsing|tab)|приватн|инкогнито|частный доступ|банковск|banking|onepassword|1password|sign[ -]?in|войти в|log[ -]?in|password|passkey|номер карты|CVV|2fa|seed phrase|[\u200b-\u200f]/iu;
const conflict = () => new ConflictError('dive_changed');
const denied = () => new PolicyDeniedError('dive_denied');
const invalid = () => new ValidationError('dive_input');

function demo(language) {
  const notes = language === 'ru'
    ? ['Открыть отчёт «Поставки»', 'Выбрать период «май»', 'Проверить итог по поставкам', 'Экспортировать отчёт в «PDF»']
    : ['Open the “Deliveries” report', 'Filter by “May”', 'Review the total deliveries', 'Export the report as “PDF”'];
  return notes.map((note, i) => ({ kind: 'note', atMs: i * 3200, app: 'Numbers', labels: [], note }));
}

function selection(body, session) {
  if (!Array.isArray(body.selected) || body.selected.length > session.events.length ||
      body.selected.some((i, k) => !Number.isSafeInteger(i) || i < 0 || !session.events[i] || (k && body.selected[k - 1] >= i))) throw invalid();
  return [...body.selected];
}

function config(body) {
  const word = s => typeof s === 'string' && /^[A-Za-z]{1,24}$/.test(s) ? s : undefined;
  const exclusions = (body.exclusions ?? []);
  if (!Array.isArray(exclusions) || exclusions.length > 16 || exclusions.some(s =>
    typeof s !== 'string' || s.length > 60 || !s.trim() || /[\p{Cc}\p{Cf}]/u.test(s))) throw invalid();
  return {
    language: body.language === 'en' ? 'en' : 'ru', mode: MODES.includes(body.mode) ? body.mode : 'local',
    style: word(body.style) || 'whale', palette: word(body.palette) || 'sapphire',
    exclusions: exclusions.map(s => s.trim()),
  };
}

export function createFeature(services = {}, overrides = {}) {
  const learning = overrides.learning ?? createLearning(services, overrides);
  const native = overrides.launchNative ?? launchNative;
  const supported = overrides.available ?? available();
  const now = overrides.now ?? Date.now;
  const grants = new Map();
  let current = null, disposed = false;
  const windows = createCallWindows({ services, native, supported, now, active, config, privateText, local:overrides.localModel });
  const practice = createPractice({ services, learning, active, native, supported, now, config, privateText,
    checkSource(body, replace = false) {
      if (windows.busy()) throw conflict();
      if (!current) return;
      // Only replace the same Dot's empty panel. A picker opened in the
      // meantime wins even if the request carries the old idle panel ID.
      if (current.phase !== 'idle' || current.botId !== body.botId ||
          current.id !== body.idleId || current.events.length) throw conflict();
      if (replace) stop(current);
    } });

  function paused(id) {
    return disposed || !!(services.killSwitch?.isGlobalPaused?.() || services.killSwitch?.isBotPaused?.(id) ||
      services.attentionState?.globalPaused);
  }
  async function active(id) {
    if (typeof id !== 'string' || !/^[\p{L}\d_.:-]{1,128}$/u.test(id) || paused(id)) throw denied();
    const bot = await services.repository?.getBot?.(id);
    if (paused(id) || (services.repository?.getBot && (bot?.status !== 'active' || bot.id !== id))) throw denied();
    return bot ?? { id };
  }
  function isCurrent(s) { return current === s && !s.abort.signal.aborted && !paused(s.botId); }
  function check(s) { if (!isCurrent(s)) throw conflict(); }
  function metadata(s = current) {
    return {
      supported,
      session: s ? {
        id: s.id, botId: s.botId, phase: s.phase, source: s.source, mode: s.mode, manual: s.manual, multiple: s.multiple,
        count: s.events.length, reason: s.reason, pictureCount: s.pictures.size, native: !!s.bridge,
        startedAt: s.startedAt, expiresAt: s.expiresAt, analyzing: !!s.analyzing,
      } : null,
    };
  }
  function erase(s) {
    s.events.length = 0;
    s.pictures.clear();
  }
  function stop(s) {
    if (!s || s !== current) return;
    current = null;
    clearTimeout(s.timer);
    s.release?.();
    s.abort.abort();
    s.bridge?.close();
    s.bridge = null;
    erase(s);
  }
  function expire(s, ms) {
    clearTimeout(s.timer);
    s.expiresAt = now() + ms;
    s.timer = setTimeout(() => stop(s), ms);
    s.timer.unref?.();
  }
  function revoke(key) {
    clearTimeout(grants.get(key)?.timer);
    grants.get(key)?.release?.();
    grants.delete(key);
  }
  function clear() {
    practice.stop();
    windows.stop();
    stop(current);
    for (const key of grants.keys()) revoke(key);
  }
  function register(s) {
    if (current || windows.busy() || practice.busy()) throw conflict();
    current = s;
    s.release = services.killSwitch?.registerActuatorRelease?.('deepdive:' + s.id, () => stop(s), { botId: s.botId });
    expire(s, s.source === 'demo' ? 600000 : 3600000);
  }
  function privateText(text, exclusions) {
    if (typeof text !== 'string') return true;
    const clean = text.normalize('NFKC').replace(/\s+/gu, ' ');
    return sensitive.test(clean) || exclusions.some(word => clean.toLowerCase().includes(word.normalize('NFKC').toLowerCase())) ||
      !!(services.redactor && (services.redactor.scrubString(text) !== text || services.redactor.scrubString(clean) !== clean));
  }
  function block(s) {
    s.phase = 'blocked';
    s.reason = 'private';
    erase(s);
    s.bridge?.close();
    s.bridge = null;
  }
  function privatePicture(s, audit) {
    // All OCR candidates travel on the private pipe, only for images. Summary
    // labels alone omit repeated rows, low-confidence text and clipped lines.
    if (typeof audit !== 'string' || Buffer.byteLength(audit) > 16000 || !audit.trim()) return true;
    return privateText(audit, s.exclusions) || !safeText(audit.replace(/[\r\n]+/g, ' '), 16000, services.redactor);
  }
  function reviewable(s) {
    check(s);
    if (s.phase !== 'review') throw conflict();
    // Credentials can rotate between the capture, route lookup and consent.
    for (const [index, event] of s.events.entries()) {
      if ([event.app, event.note ?? '', ...event.labels].some(text => privateText(text, s.exclusions)) ||
          (s.pictures.has(index) && privatePicture(s, s.pictures.get(index).audit))) {
        block(s);
        throw denied();
      }
    }
  }
  function frame(s, msg) {
    if (s.phase !== 'recording' || s.events.length >= 120 || !Array.isArray(msg.labels) || msg.labels.length > 48) return;
    const values = [msg.app, ...msg.labels];
    const picture = s.mode === 'cloud' && s.source !== 'snapshot' && msg.jpeg != null;
    const blocked = values.some(value => typeof value !== 'string' || value.length > 96 ||
      privateText(value, s.exclusions) || (s.mode === 'cloud' && !safeText(value, 96, services.redactor)));
    if (blocked || (picture && privatePicture(s, msg.audit))) return block(s);
    const app = safeText(msg.app, 64, services.redactor);
    if (!app) return;
    const labels = msg.labels.map(value => safeText(value, 96, services.redactor)).filter(Boolean);
    const index = s.events.length;
    s.events.push({ kind: msg.marked === true ? 'mark' : 'frame', atMs: Math.max(0, Math.min(900000, Number(msg.atMs) || 0)), app, labels });
    if (picture && labels.length && typeof msg.jpeg === 'string' &&
        msg.jpeg.length < 580000 && /^\/9j\/[a-zA-Z0-9+/]+=*$/.test(msg.jpeg)) {
      if (s.pictures.size === 6) {
        const keys = [...s.pictures.keys()];
        const drop = keys.slice(1).find(i => s.events[i].kind !== 'mark') ?? keys[1];
        s.pictures.delete(drop);
      }
      s.pictures.set(index, { jpeg: msg.jpeg, audit: msg.audit });
    }
    if (s.events.length >= 120) s.bridge?.send({ cmd: 'stop' });
  }
  function suggest(s, selected, signal) {
    if (!s.onDevice || !s.bridge || s.mode !== 'local') throw denied();
    const evidence = JSON.stringify(selected.map(i => s.events[i]));
    const request = randomUUID();
    const payload = { cmd:'suggest', request, evidence };
    if (Buffer.byteLength(evidence) > 5600 || Buffer.byteLength(JSON.stringify(payload)) > 8192) {
      throw new ValidationError('dive_shorter');
    }
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const fail = () => reject(new ValidationError('dive_analysis'));
      signal.addEventListener('abort', fail, { once:true });
      s.pending = { request, fail, finish(raw) {
        const notes = Array.isArray(raw) ? raw.slice(0, 10)
          .map(note => safeText(note, 240, services.redactor)).filter(note => note && !sensitive.test(note)) : [];
        if (notes.length) resolve({ notes }); else fail();
      } };
      s.bridge.send(payload);
    }).finally(() => {
      if (s.pending?.request === request) {
        signal.removeEventListener('abort', s.pending.fail);
        s.pending = null;
      }
    });
  }
  function receive(s, msg) {
    if (!isCurrent(s) || (s.phase === 'blocked' && !s.bridge)) return;
    if (s.phase === 'review') {
      if (msg?.kind === 'discard') return stop(s);
      if (msg?.kind === 'suggestions' && s.pending && msg.request === s.pending.request) s.pending.finish(msg.notes);
      return;
    }
    if (msg?.kind === 'frame') { frame(s, msg); return; }
    if (msg?.kind !== 'state' || ![...ACTIVE.slice(1), ...END].includes(msg.phase)) return;
    if (msg.phase === 'idle' && s.phase === 'starting' && s.source) return; // configuration ack
    if (msg.phase === 'picking') {
      if (!CAPTURE.includes(msg.source) || (s.source && s.source !== msg.source)) return;
      s.source = msg.source;
      s.manual = msg.manual === true;
      s.startedAt = now();
      expire(s, 1000000);
    }
    if (['recording', 'paused', 'review'].includes(msg.phase) && (msg.source !== s.source || !s.source)) return;
    s.phase = msg.phase;
    s.reason = REASONS.includes(msg.reason) ? msg.reason : '';
    if (s.phase === 'review') {
      s.onDevice = msg.onDevice === true && s.mode === 'local' && s.source !== 'snapshot';
      expire(s, s.source === 'snapshot' ? 120000 : 600000);
      if (s.source === 'snapshot') { s.bridge?.close(); s.bridge = null; }
    } else if (END.includes(s.phase)) {
      erase(s);
      s.source = '';
      expire(s, 3600000);
    }
  }
  async function begin(body, signal) {
    const { action, botId } = body;
    await active(botId);
    signal?.throwIfAborted();
    if (current && (current.botId !== botId || (current.id !== body.id && action !== 'snapshot') ||
        ACTIVE.includes(current.phase) || current.phase === 'review')) throw conflict();
    if (action !== 'demo' && !supported) throw new ValidationError('dive_mac');
    if (action === 'window' && body.continuous && body.consent !== true) throw denied();
    const options = config(body);
    if (action === 'snapshot' || action === 'demo') options.mode = 'local';
    const multiple = action === 'window' && body.multiple === true;
    if (multiple && options.mode !== 'local') throw denied();
    stop(current);
    const s = {
      ...options, id: randomUUID(), botId, source: action === 'show' ? '' : action,
      manual: body.continuous !== true, multiple, phase: action === 'demo' ? 'review' : 'starting',
      events: [], pictures: new Map(), startedAt: now(), reason: '', abort: new AbortController(),
    };
    register(s);
    if (action === 'demo') {
      s.events = demo(s.language);
      return metadata(s);
    }
    try {
      s.bridge = await native({
        dataDir: services.dataDir, signal: s.abort.signal, onMessage: msg => receive(s, msg),
        onClose: failed => {
          if (!isCurrent(s)) return;
          s.bridge = null;
          s.pending?.fail();
          if (['review', 'blocked'].includes(s.phase)) return;
          if (!failed) return stop(s);
          erase(s);
          s.phase = 'failed';
          s.reason = 'start';
        },
      });
      signal?.throwIfAborted();
      check(s);
      s.bridge.send({ cmd: 'configure', ...options });
      if (action !== 'show') s.bridge.send({ cmd: action, manual: s.manual, multiple });
      return metadata(s);
    } catch {
      s.bridge?.close();
      stop(s);
      throw new ValidationError('dive_start');
    }
  }
  function grantShare(s, body) {
    if (s.phase !== 'review' || s.source !== 'snapshot' || !['chat', 'voice'].includes(body.destination)) throw denied();
    const { destination, localOnly } = body;
    if (typeof localOnly !== 'boolean' || (destination === 'voice' && localOnly) || (!localOnly && body.cloudConsent !== true)) throw denied();
    const prompt = body.prompt;
    if (typeof prompt !== 'string' || prompt.length > 1500 || !prompt.trim() || privateText(prompt, s.exclusions) ||
      !safeText(prompt.replace(/[\r\n]/g, ' '), 1500, services.redactor)) throw invalid();
    const shareId = randomUUID();
    const botId = s.botId;
    for (const [k, item] of grants) if (item.botId === botId) revoke(k);
    const timer = setTimeout(() => revoke(shareId), 60000);
    timer.unref?.();
    const release = services.killSwitch?.registerActuatorRelease?.('deepdive:grant:' + shareId, () => revoke(shareId), { botId });
    grants.set(shareId, { destination, prompt, localOnly, botId, timer, release, expiresAt: now() + 60000 });
    stop(s);
    return { shareId, localOnly };
  }
  const sourceBusy = botId => practice.busy() || Boolean(current && (current.botId !== botId || current.phase !== 'idle'));
  return {
    practiceVoice(args) { return paused(args.botId) ? null : practice.voice(args); },
    async callWindowOptions(args) {
      // Teaching and window guidance share a single source. Do not query
      // provider availability or reveal whose demonstration holds it.
      if (sourceBusy(args.botId)) {
        await active(args.botId);
        return { supported, sourceBusy:true };
      }
      return windows.options(args);
    },
    startCallWindow(args) {
      if (disposed || paused(args.botId)) throw denied();
      if (sourceBusy(args.botId)) throw conflict();
      const lease = windows.start(args);
      stop(current);
      return lease;
    },
    authorizeShare({ botId, body, destination = 'chat' }) {
      const match = grants.get(body?.shareId);
      if (!match) throw denied();
      revoke(body.shareId);
      if (paused(botId) || match.botId !== botId || match.destination !== destination ||
          match.expiresAt <= now() || match.prompt !== body.prompt || privateText(match.prompt, [])) throw denied();
      return { localOnly: match.localOnly };
    },
    async recall(args) { return !paused(args?.botId) ? learning.recall(args) : ''; },
    async reset() { clear(); await learning.reset(); },
    async dispose() { disposed = true; clear(); },
    async handle({ method, body = {}, query, signal }) {
      if (disposed) throw new DisposedError();
      if (method === 'GET') {
        if (query?.get('skills') === '1') return learning.handle({ method, query, signal });
        return metadata();
      }
      if (method !== 'POST') throw invalid();
      const action = body?.action;
      if (typeof action !== 'string') throw invalid();
      if (action.startsWith('practice.')) return practice.handle(body, signal);
      if (action.startsWith('skill.')) {
        if (['skill.revoke','skill.delete','skill.edit','skill.restore','skill.approve'].includes(action)) practice.invalidate(body);
        const result = await learning.handle({ method, body, signal });
        // A stale correction from a second view must not interrupt practice.
        if (action === 'skill.correct') practice.invalidate(body);
        return result;
      }
      if (['show', 'demo', ...CAPTURE].includes(action)) return begin(body, signal);
      const s = current;
      if (!s || s.id !== body.id || s.botId !== body.botId) throw conflict();
      if (action === 'discard') { stop(s); return metadata(); }
      if (['stop', 'pause', 'resume', 'mark'].includes(action)) {
        if (!s.bridge || !ACTIVE.includes(s.phase)) throw conflict();
        s.bridge.send({ cmd: action });
        return metadata();
      }
      const bot = await active(s.botId);
      check(s);
      if (action === 'note' && (s.phase === 'recording' || s.phase === 'paused') && s.source === 'window') {
        const note = safeText(body.note, 300, services.redactor);
        if (!note || privateText(note, s.exclusions) || s.events.length >= 120) throw invalid();
        checkNoteTemplate(note, services.redactor);
        s.events.push({ kind: 'note', atMs: now() - s.startedAt, note, labels: [], app: '' });
        s.bridge?.send({ cmd: 'note' });
        if (s.events.length >= 120) s.bridge?.send({ cmd: 'stop' });
        return metadata();
      }
      reviewable(s);
      if (action === 'review') {
        const details = await analysisRoute(services, bot, s.mode);
        reviewable(s);
        return {
          ...metadata(), route: details?.label ?? null, onDevice: !!s.onDevice && !!s.bridge,
          events: s.events.map((e, i) => ({ ...e, labels: [...e.labels], ...(s.pictures.has(i) ? { jpeg: s.pictures.get(i).jpeg } : {}) })),
        };
      }
      if (action === 'share') return grantShare(s, body);
      if (s.source === 'snapshot' || s.analyzing || s.saving) throw conflict();
      const selected = selection(body, s);
      const bound = signal ? AbortSignal.any([signal, s.abort.signal]) : s.abort.signal;
      if (action === 'analyze') {
        if (!selected.length || body.consent !== true) throw denied();
        s.analyzing = true;
        try {
          const deadline = AbortSignal.any([bound, AbortSignal.timeout(90000)]);
          const result = s.mode === 'local' ? await suggest(s, selected, deadline)
            : await analyze(services, bot, s, selected, body.route, deadline, reviewable);
          reviewable(s);
          return result;
        } finally { s.analyzing = false; }
      }
      if (action === 'save') {
        const notes = body.notes ?? [];
        if (!Array.isArray(notes) || notes.length > 24 || selected.length + notes.length > 120 || !selected.length && !notes.length) throw invalid();
        const events = selected.map(i => s.events[i]);
        for (const raw of notes) {
          const note = safeText(raw, 300, services.redactor);
          if (!note || privateText(note, s.exclusions)) throw invalid();
          checkNoteTemplate(note, services.redactor);
          events.push({ kind: 'note', app: '', labels: [], note, atMs: now() - s.startedAt });
        }
        s.saving = true;
        try {
          const result = await learning.ingest({
            events, source: s.source === 'demo' ? 'demo' : 'window', botId: s.botId, locale: s.language, signal: bound,
            requireAll:true,
          });
          check(s);
          if (!result.drafts && !result.updated) throw invalid();
          stop(s);
          return { ...metadata(), ...result };
        } finally { s.saving = false; }
      }
      throw invalid();
    },
  };
}

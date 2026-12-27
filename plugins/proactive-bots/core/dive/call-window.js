import { randomUUID } from 'node:crypto';
import { ConflictError, PolicyDeniedError } from '../shared/errors.js';
import { safeText } from './learning-patterns.js';
import { visualCues, guideReply } from './visual-cues.js';
import { answerVisual, failWindow, visualRoute, windowTask } from './visual-analysis.js';

const reasons = ['display','private','changed','limit','timeout','cancelled','capture','paused','stopped','route','hidden','offline','budget','empty'];
const asReason = (reason, fallback) => reasons.includes(reason) ? reason : fallback;
const lifetime = 900_000;
const ownerTimeout = 16_000;
const secret = /(?:p[aа]ss[wш][oо]rd|p[aа]ssc[oо]de|secret|[аa]pi[kк]ey|recoveryphrase|seedphrase|verificationcode|парол|секрет|одноразов|кодподтверждения|номеркарт|кодизсмс|коддоступ|twofactor|privatekey|incognito|inprivate|billing|keychain|oauth|cookie|authtoken|accesskey|bearer|банк|платёж|платеж|пинкод|связкаключей|[•●*]{4,})/iu;
const token = /(?:^|[^\d])(?:\d[ -]?){6,}|\b(?=[\w-]{16,}\b)(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]+\b|(?:^|\W)(?:otp|pin|cvc|cvv|2fa|ssn)\b|\b(?:sk|ghp|gho|glpat|xox[bp])[ _-]\w+/iu;

function guarded(value, limit, services, exclusions, privateText) {
  if (typeof value !== 'string' || value.length > limit || privateText(value, exclusions)) failWindow('private');
  const text = safeText(value.replace(/[\n\r]/g, ' '), limit, services.redactor);
  const compact = text.replace(/[\s\p{P}]/gu, '');
  if (!text || secret.test(compact) || token.test(text) || /[•●*]{4,}/u.test(text) ||
      services.redactor?.scrubString?.(compact) !== compact) failWindow('private');
  return text;
}

function readRows(message, verify) {
  if (message.jpeg != null || !Array.isArray(message.rows) || message.rows.length > 96 ||
      typeof message.audit !== 'string' || Buffer.byteLength(message.audit) > 16000) failWindow('private');
  if (!message.audit.trim() && !message.rows.length) return [];
  verify(message.audit, 16000);
  const lines = new Set(message.audit.split('\n'));
  return message.rows.map(row => {
    const { x, y, text } = row ?? {};
    if (![x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 1) || !lines.has(text)) failWindow('private');
    return { x, y, text:verify(text, 180) };
  });
}

// The practice panel gets exactly the same image, audit and row checks as
// live call guidance. Only the closed vocabulary leaves this function.
export function practiceCues(message, services, exclusions, privateText) {
  return visualCues(readRows(message, (text, max) => guarded(text, max, services, exclusions, privateText)));
}

// No public frame or polling endpoint. Only an in-memory lease held by the
// active call can request one observation. The capture helper owns the picker.
export function createCallWindows({ services, native, supported, now, active, config, privateText, local }) {
  let current = null;

  async function options({ botId, policy, signal }) {
    if (!supported || typeof services.redactor?.scrubString !== 'function') return { supported:false };
    const bot = await active(botId);
    const get = mode => visualRoute(services, bot, mode, policy, signal, local).then(r => r?.label ?? null).catch(() => null);
    const [localRoute, cloudRoute] = await Promise.all([get('local'), get('cloud')]);
    return { supported:true, localRoute, cloudRoute };
  }

  function start({ callId, botId, policy, signal, params, language, onEnd }) {
    if (current) throw new ConflictError('dive_changed');
    if (!supported || !callId || !botId || signal.aborted || typeof services.redactor?.scrubString !== 'function' ||
        params.consent !== true || !['guide','local','cloud'].includes(params.mode) ||
        (params.mode === 'cloud' && params.cloudConsent !== true)) throw new PolicyDeniedError('dive_denied');
    const { mode, route, speechConsent } = params;
    if (typeof route !== 'string' || (mode === 'guide' ? route !== '' : !route || route.length > 285)) throw new PolicyDeniedError('dive_route');
    const chosen = { ...config({ language, style:params.style, palette:params.palette, exclusions:params.exclusions }), mode };
    const verify = (text, max) => guarded(text, max, services, chosen.exclusions, privateText);
    const controller = new AbortController();
    const started = now();
    let phase = 'picking', count = 0, reason = '', previous = [], last = -Infinity;
    let bridge, pending, reading, release, heartbeat, timeout, ready = false;
    const ownerGone = () => close('stopped');
    const info = () => ({ phase, mode, route, count, reason });
    function close(why) {
      if (phase === 'ended') return;
      phase = 'ended';
      reason = asReason(why, 'capture');
      current = null;
      clearTimeout(heartbeat);
      clearTimeout(timeout);
      signal.removeEventListener('abort', ownerGone);
      release?.();
      previous = [];
      controller.abort();
      pending?.reject(new Error(reason));
      pending = null;
      bridge?.close();
      bridge = null;
      onEnd?.(info());
    }
    function beat() {
      if (phase !== 'ended') {
        clearTimeout(heartbeat);
        heartbeat = setTimeout(() => close('offline'), ownerTimeout);
        heartbeat.unref?.();
      }
      return info();
    }
    function check() {
      controller.signal.throwIfAborted();
      signal.throwIfAborted();
      if (now() - started >= lifetime) failWindow('timeout');
      services.killSwitch?.assertCanRun?.(botId);
    }
    async function resolve() {
      const bot = await active(botId);
      check();
      const details = await visualRoute(services, bot, mode, policy, controller.signal, local);
      check();
      if (!details || details.label !== route) failWindow('route');
      return { bot, details };
    }
    function receive(message) {
      if (phase === 'ended') return;
      if (message?.kind === 'state') {
        if (message.phase === 'idle' && !ready && !message.reason) return;
        if (message.phase === 'picking' && !ready && message.source === 'call') return;
        if (message.phase === 'recording' && !ready && message.source === 'call') {
          ready = true;
          phase = 'ready';
          return;
        }
        close(asReason(message.reason, 'changed'));
        return;
      }
      if (!['slow','reading'].includes(message?.kind)) return close('private');
      if (!pending || message.request !== pending.request) return;
      if (message.kind === 'slow') { pending.reject(new Error('slow')); return; }
      try {
        const rows = readRows(message, verify);
        pending.resolve({ rows, audit:message.audit });
      } catch { close('private'); }
    }
    function observe(stop) {
      const request = randomUUID();
      const task = Promise.withResolvers();
      pending = { ...task, request };
      const abort = () => {
        task.reject(new Error('cancelled'));
        try { bridge?.send({ cmd:'cancel', request }); } catch { close('capture'); }
      };
      stop.addEventListener('abort', abort, { once:true });
      try { bridge.send({ cmd:'read', request }); }
      catch { task.reject(new Error('capture')); }
      return task.promise.finally(() => {
        stop.removeEventListener('abort', abort);
        if (pending?.request === request) pending = null;
      });
    }
    async function answer({ callId: owner, botId: dot, question, signal: turn }) {
      if (owner !== callId || dot !== botId) throw new PolicyDeniedError('dive_denied');
      if (!ready || phase === 'ended') return { reason:reason || 'picking' };
      if (now() - started >= lifetime || count >= 60) { close(count >= 60 ? 'limit' : 'timeout'); return { reason }; }
      if (now() - last < 1000 || reading) return { reason:'slow' };
      const deadline = AbortSignal.timeout(24000);
      const stop = AbortSignal.any([turn, controller.signal, deadline]);
      const currentRead = randomUUID();
      reading = currentRead;
      phase = 'reading';
      last = now();
      const verifyLife = () => { check(); stop.throwIfAborted(); };
      const abort = () => { if (deadline.aborted) close('timeout'); };
      stop.addEventListener('abort', abort, { once:true });
      try {
        verifyLife();
        const clean = verify(question, 1500);
        const initialized = await windowTask(stop, resolve);
        verifyLife();
        count++;
        const { rows, audit } = await observe(stop);
        verifyLife();
        if (!rows.length) return { reason:'empty' };
        const cues = visualCues(rows);
        let text;
        if (mode === 'guide' || (mode === 'cloud' && !cues.length)) {
          text = guideReply({ cues, previous, question:clean, language });
        } else {
          // Re-fetch policy after recognition and recheck all OCR immediately
          // before dispatch, including text outside the rows used to answer.
          const { bot, details } = await windowTask(stop, resolve);
          if (details.label !== initialized.details.label) failWindow('route');
          const protect = () => { verifyLife(); verify(audit, 16000); verify(clean, 1500); };
          text = await answerVisual({ services, bot, details, language, mode, question:clean, cues, previous,
            rows, signal:stop, check:protect, local });
        }
        verifyLife();
        let cloudSpeech = mode === 'cloud';
        if (cloudSpeech) {
          await windowTask(stop, resolve);
          verifyLife();
          verify(audit, 16000);
        }
        if (mode === 'guide' && speechConsent === true) {
          const { bot, details } = await windowTask(stop, resolve);
          verifyLife();
          cloudSpeech = bot.locality !== 'LocalBound' && details.policy.billingPolicy !== 'free_only';
        }
        previous = cues;
        return { text:verify(text, 560), mode, cloudSpeech };
      } catch (error) {
        if (turn.aborted) return { aborted:true };
        if (error?.message === 'slow') return { reason:'slow' };
        if (phase !== 'ended') close(asReason(error?.message, deadline.aborted ? 'timeout' : 'route'));
        return { reason };
      } finally {
        stop.removeEventListener('abort', abort);
        if (reading === currentRead) {
          reading = null;
          if (phase === 'reading') phase = 'ready';
        }
      }
    }
    async function launch() {
      try {
        await resolve();
        const helper = await native({ dataDir:services.dataDir, signal:controller.signal, onMessage:receive,
          onClose:() => close('capture') });
        if (controller.signal.aborted) { helper.close(); return; }
        bridge = helper;
        check();
        bridge.send({ cmd:'configure', ...chosen, voice:true });
        bridge.send({ cmd:'call' });
      } catch (error) { close(asReason(error?.message, 'capture')); }
    }
    const lease = { answer, close, info, beat, signal:controller.signal };
    current = lease;
    signal.addEventListener('abort', ownerGone, { once:true });
    timeout = setTimeout(() => close('timeout'), lifetime);
    timeout.unref?.();
    beat();
    release = services.killSwitch?.registerActuatorRelease?.('deepdive:call:' + callId, () => close('paused'), { botId });
    void launch();
    return lease;
  }
  return { options, start, busy:() => !!current, stop:() => current?.close('stopped') };
}

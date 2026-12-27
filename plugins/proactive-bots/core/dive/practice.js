import { randomUUID } from 'node:crypto';
import { ConflictError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { practiceTarget, safeText } from './learning-patterns.js';
import { practiceCues } from './call-window.js';
import { practiceHint } from './visual-cues.js';

const duration = 600_000;
const ownerTimeout = 16_000;
const hintLifetime = 12_000;
const invalid = () => new ValidationError('dive_input');
const denied = () => new PolicyDeniedError('dive_denied');
const stale = () => new ConflictError('dive_changed');
const commands = new Map([
  ['дальше', 'next'], ['следующий шаг', 'next'], ['next', 'next'], ['next step', 'next'],
  ['назад', 'back'], ['предыдущий шаг', 'back'], ['back', 'back'], ['previous step', 'back'],
  ['пауза', 'pause'], ['pause', 'pause'], ['продолжить', 'resume'], ['resume', 'resume'],
  ['подсказка', 'hint'], ['hint', 'hint'], ['какой шаг', 'status'], ['which step', 'status'],
  ['готово', 'finish'], ['завершить', 'finish'], ['finish', 'finish'], ['done', 'finish'],
  ['стоп', 'stop'], ['stop', 'stop'],
]);

// During owner-enabled practice, reserve the wake word even for an
// incomplete command. Recognizer variants and the common word «Практика»
// are local only when the entire phrase is one navigation command.
const wake = text => typeof text === 'string' && (/^\s*(?:deep[\s-]*dive|дип[\s-]*дайв|дибдев)/iu.test(text)
  || Boolean(command(text)));
function command(text) {
  if (typeof text !== 'string' || text.length > 90) return;
  const normalized = text.toLowerCase().trim().replace(/ +/gu, ' ');
  // GigaAM sometimes moves the last «в» to the next word or merges
  // adjacent words at a high speech rate. Limit repairs to the name and
  // one complete Russian command. Never approximate the action itself.
  const clipped = /^(?:дип[ -]?д(?:ай|ы)(?: в)?|дип[ -]?д[еэ]в|дибэв|дип[ -]?дайф|ди[пк][ -]?д[аеэ]йв|deep[ -]?dave)(?:[,.:!] +| ?[-–—] ?| +)([а-яё ]+?)[.!?]*$/u.exec(normalized)
    || /^дип[ -]?дев(пауза|стоп)[.!?]*$/u.exec(normalized);
  if (clipped) return commands.get(clipped[1]);
  const match = /^(?:deep[ -]?dive|дип[ -]?дайв|дибдев|практика)(?:[,.:!] +| ?[-–—] ?| +)([a-zа-яё ]+?)[.!?]*$/u.exec(normalized);
  return match && commands.get(match[1]);
}

// Exactly one owner-held, non-resumable session. The unguessable id is
// returned only to the initiating component, never in the feature snapshot.
export function createPractice({ services, learning, active, native, supported, now, config, privateText, checkSource }) {
  let current = null;
  let ended = null;
  const failureReasons = new Set(['capture', 'timeout', 'changed', 'hidden', 'private', 'revoked', 'offline']);
  function recordMemory(s, { action, stepIndex = 0, stepApp = '', status = 'ok', reason = '' }) {
    if (!services.botMemory?.upsert || !s?.botId) return;
    try {
      const app = stepApp ? safeText(stepApp, 64, services.redactor) : '';
      if (app && privateText(app, s.options?.exclusions ?? [])) return;
      if (status === 'ok') {
        services.botMemory.upsert({
          botId: s.botId,
          layer: 'episodic_run',
          compartment: 'PERSONAL_PRIVATE',
          syncPolicy: 'mac_only',
          trustTier: 'T1_VERIFIED_LOCAL',
          tainted: false,
          title: `Practice step ${stepIndex + 1}${app ? ' · ' + app : ''}`.slice(0, 240),
          content: JSON.stringify({
            skillId: s.binding?.id ?? '',
            step: stepIndex + 1,
            surface: s.surface,
            action,
            app,
            outcome: 'completed',
          }),
          tags: ['deepdive_practice', 'episodic_run', 'outcome:ok'],
        }, { caller: 'agent' });
      } else if (failureReasons.has(reason)) {
        services.botMemory.upsert({
          botId: s.botId,
          layer: 'semantic_note',
          compartment: 'PERSONAL_PRIVATE',
          syncPolicy: 'mac_only',
          trustTier: 'T2_PROPOSED',
          tainted: false,
          title: `Reflexion: Practice ${reason}${app ? ' · ' + app : ''}`.slice(0, 240),
          content: `Practice step ${stepIndex + 1} failed (${reason})${app ? ' in ' + app : ''}. Verify window focus, target control visibility, and precondition cues before retrying.`,
          tags: ['deepdive_reflexion', 'practice_failure', reason],
        }, { caller: 'agent' });
      }
    } catch {}
  }
  function stop(s, reason = 'stopped') {
    if (!s || current !== s) return;
    current = null;
    if (failureReasons.has(reason)) {
      recordMemory(s, { action: 'stop', stepIndex: s.index || 0, stepApp: s.app || '', status: 'failure', reason });
    }
    const receipt = { id:s.id, botId:s.botId, reason };
    ended = receipt;
    setTimeout(() => { if (ended === receipt) ended = null; }, ownerTimeout).unref?.();
    clearTimeout(s.timer);
    clearTimeout(s.heartbeat);
    clearTimeout(s.readTimer);
    s.release?.();
    s.abort.abort();
    s.bridge?.close();
    s.pending?.resolve();
    s.bridge = s.pending = s.binding = s.options = s.app = s.hint = null;
  }
  function heartbeat(s) {
    clearTimeout(s.heartbeat);
    s.deadline = now() + ownerTimeout;
    s.heartbeat = setTimeout(() => stop(s, 'offline'), ownerTimeout);
    s.heartbeat.unref?.();
  }
  function check(s) {
    if (current !== s) throw stale();
    if (now() >= s.expiresAt || now() >= s.deadline) {
      stop(s, 'timeout');
      throw stale();
    }
    services.killSwitch?.assertCanRun?.(s.botId);
  }
  function voiceAllowed(s) {
    if (!s.callId) return false;
    try {
      const call = services.callManager?.getState?.(s.callId);
      return call?.callId === s.callId && call.botId === s.botId && !call.held && !call.muted &&
        !call.chatMode && !call.endedAt && call.state !== 'ENDED';
    } catch { return false; }
  }
  async function verify(s) {
    try {
      check(s);
      await active(s.botId);
      const settings = await services.getEffectiveSettings?.() ?? await services.repository?.getSettings?.() ?? services.settings;
      if (settings?.globalPaused || settings?.dotsEnabled === false) throw denied();
      check(s);
      const { template, trial } = await learning.practice(s.binding);
      check(s);
      // Expansion can join separately harmless fragments into a sensitive
      // value, or produce a step too large for the native protocol.
      const fields = [trial.title, trial.trigger, trial.outcome, ...trial.steps.flatMap(step => [step.app, step.text])];
      if (fields.some(value => value && (!safeText(value, 1000, services.redactor) ||
          privateText(value, s.options.exclusions)))) throw invalid();
      return { template, trial };
    } catch (error) {
      stop(s, 'revoked');
      throw error;
    }
  }
  function show(s, { template, trial }) {
    check(s);
    if (s.hint && now() >= s.hintUntil) s.hint = '';
    const step = trial.steps[s.index];
    const activeStep = s.phase === 'active';
    const target = activeStep && step ? practiceTarget(template.steps[s.index]) : null;
    const differentApp = !!(step?.app && s.app && step.app.toLowerCase() !== s.app.toLowerCase());
    const canRead = s.surface === 'window' && !!target && !differentApp && s.reads < 60;
    const view = {
      id:s.id, phase:s.phase, version:s.version, expiresAt:s.expiresAt, surface:s.surface,
      step:Math.min(s.index + 1, trial.steps.length), total:trial.steps.length, result:!step,
      voice:voiceAllowed(s), reads:s.reads, reading:!!s.pending, canRead,
      differentApp:activeStep && differentApp,
      app:activeStep ? step?.app || '' : '', text:activeStep ? step?.text ?? trial.outcome : '',
      hint:activeStep ? s.hint : '',
    };
    s.target = canRead ? target : null;
    // Polling rechecks approval and liveness but should not continually
    // copy private instructions down the pipe or refresh native controls.
    const renderKey = [s.version, view.reading, !!view.hint].join('/');
    if (s.bridge && ['active','paused'].includes(s.phase) && s.rendered !== renderKey) {
      try {
        s.rendered = renderKey;
        s.bridge.send({ cmd:'card', version:s.version, step:view.step, total:view.total, result:view.result,
          text:view.text, app:view.app, paused:s.phase === 'paused', hint:view.hint, reading:view.reading,
          canRead, differentApp:view.differentApp, reads:view.reads });
      } catch { stop(s, 'capture'); throw stale(); }
    }
    return view;
  }
  function cancelRead(s) {
    if (!s.pending) return;
    const { request, resolve } = s.pending;
    s.pending = null;
    clearTimeout(s.readTimer);
    resolve();
    try { s.bridge?.send({ cmd:'cancel', request }); } catch { stop(s, 'capture'); }
  }
  async function hint(s, plan, signal, fromCall) {
    if (!s.target || s.pending || now() - s.last < 1000) throw stale();
    const request = randomUUID();
    const pending = { request, ...Promise.withResolvers() };
    const target = s.target;
    s.pending = pending;
    s.reads++;
    s.last = now();
    s.hint = '';
    s.version++;
    const abort = () => { if (s.pending === pending) cancelRead(s); };
    signal?.addEventListener('abort', abort, { once:true });
    s.readTimer = setTimeout(() => stop(s, 'timeout'), 24_000);
    s.readTimer.unref?.();
    try {
      show(s, plan);
      try { s.bridge.send({ cmd:'read', request }); } catch { stop(s, 'capture'); }
      const result = await pending.promise;
      const refreshed = await verify(s);
      if (signal?.aborted || s.pending !== pending || !result || (fromCall && !voiceAllowed(s))) throw stale();
      s.hint = result.slow ? (s.options.language === 'ru' ? 'Подождите секунду.' : 'Wait a second.')
        : practiceHint(result.cues, target, s.options.language);
      s.hintUntil = now() + hintLifetime;
      clearTimeout(s.readTimer);
      s.pending = null;
      s.version++;
      return show(s, refreshed);
    } finally {
      signal?.removeEventListener('abort', abort);
      if (current === s && s.pending === pending) cancelRead(s);
    }
  }
  async function act(s, action, version, signal, fromCall = false) {
    check(s);
    if (action === 'stop') { stop(s); return null; }
    const plan = await verify(s);
    check(s);
    signal?.throwIfAborted();
    if (fromCall && !voiceAllowed(s)) throw denied();
    if (action === 'status') return show(s, plan);
    if (version !== s.version || !['active','paused'].includes(s.phase)) throw stale();
    if (s.phase === 'paused') {
      if (action !== 'resume') throw stale();
      s.phase = 'active';
    } else if (action === 'pause') s.phase = 'paused';
    else if (action === 'hint') return hint(s, plan, signal, fromCall);
    else if (action === 'back' && s.index > 0) s.index--;
    else if (action === 'next' && s.index < plan.trial.steps.length) {
      const completed = plan.trial.steps[s.index];
      recordMemory(s, { action: 'next', stepIndex: s.index, stepApp: completed?.app || s.app || '', status: 'ok' });
      s.index++;
    }
    else if (action === 'finish' && s.index === plan.trial.steps.length) {
      recordMemory(s, { action: 'finish', stepIndex: s.index, stepApp: s.app || '', status: 'ok' });
      stop(s, 'finished');
      return null;
    }
    else throw stale();
    cancelRead(s);
    s.hint = '';
    s.version++;
    return show(s, plan);
  }

  // Never send the skill, its arguments, or window prose to call handling.
  // Even a local voice may only announce the ordinal or a dictionary cue.
  function voice(s) {
    return {
      signal:s.abort.signal,
      matches:wake,
      async answer({ text, signal }) {
        const action = command(text);
        if (!wake(text) || current !== s || !voiceAllowed(s) || signal?.aborted) return { aborted:true };
        const ru = s.options.language === 'ru';
        const say = (en, russian) => ({ text:ru ? russian : en });
        try {
          const view = await act(s, action || 'status', s.version, signal, true);
          if (!view) return action === 'finish' ? say('Practice complete.', 'Практика завершена.')
            : say('Practice stopped.', 'Практика остановлена.');
          if (current !== s || !voiceAllowed(s) || signal?.aborted || view.version !== s.version) return { aborted:true };
          if (!action) return say('Say DeepDive, then next, back, pause, resume, hint, which step, finish or stop.',
            'После слова «Практика» скажите дальше, назад, пауза, продолжить, подсказка, какой шаг, завершить или стоп.');
          if (view.phase === 'paused') return say('Practice paused.', 'Практика на паузе.');
          if (view.phase !== 'active') return say('Preparing the panel.', 'Готовлю панель.');
          if (action === 'hint') return { text:view.hint };
          if (view.result) return say('Check the result, then say “DeepDive, finish”.',
            'Сверьте результат и скажите «Практика, завершить».');
          return say('Step ' + view.step + ' of ' + view.total + '.', 'Шаг ' + view.step + ' из ' + view.total + '.');
        } catch {
          if (current !== s || !voiceAllowed(s) || signal?.aborted) return { aborted:true };
          if (s.phase === 'paused') return say('Say “DeepDive, resume”.', 'Скажите «Практика, продолжить».');
          if (action === 'finish') return say('Complete the steps first.', 'Сначала пройдите все шаги.');
          if (action === 'hint' && !s.target) return say('No window hint for this step.',
            'Для этого шага нет подсказки по окну.');
          return say('Check the practice panel.', 'Проверьте панель практики.');
        }
      },
    };
  }

  function receive(s, message) {
    if (current !== s) return;
    try {
      check(s);
      if (message?.kind === 'state') {
        const { phase, source, reason } = message;
        if (phase === 'idle' && !reason && s.phase === 'starting') return;
        const expected = s.surface === 'window' ? 'call' : 'practice';
        if (phase === 'picking' && source === expected && s.phase === 'starting') { s.phase = 'picking'; return; }
        if (phase === 'recording' && source === expected && ['starting','picking'].includes(s.phase)) {
          if (s.surface === 'window') {
            s.app = safeText(message.app, 64, services.redactor);
            if (!s.app || privateText(s.app, s.options.exclusions)) return stop(s, 'private');
          }
          s.phase = 'active';
          s.version++;
          void act(s, 'status').catch(() => stop(s, 'revoked'));
          return;
        }
        return stop(s, ['display','sleep','hidden','private','timeout','cancelled','changed','stopped'].includes(reason) ? reason : 'capture');
      }
      if (message?.kind === 'practice' && ['next','back','pause','resume','hint','finish','stop'].includes(message.action)) {
        void act(s, message.action, message.version).catch(() => {});
        return;
      }
      if (!['reading','slow'].includes(message?.kind) || s.surface !== 'window') return stop(s, 'private');
      if (!s.pending || s.pending.request !== message.request) return;
      s.pending.resolve(message.kind === 'slow' ? { slow:true } : {
        cues:practiceCues(message, services, s.options.exclusions, privateText),
      });
    } catch { stop(s, 'private'); }
  }
  async function launch(s) {
    try {
      const helper = await native({ dataDir:services.dataDir, signal:s.abort.signal,
        onMessage:message => receive(s, message), onClose:() => stop(s, 'capture') });
      if (current !== s) { helper.close(); return; }
      s.bridge = helper;
      await verify(s);
      check(s);
      helper.send({ cmd:'configure', ...s.options, mode:'guide', practice:s.surface });
      helper.send({ cmd:'practice' });
    } catch { stop(s, 'start'); }
  }
  async function begin(body, signal) {
    const { botId, id, revision, params = {}, surface = 'list', callId, voiceConsent } = body;
    if (current) throw stale();
    if (!['list','island','window'].includes(surface) || !id || !Number.isSafeInteger(revision) ||
        body.mode && body.mode !== 'local' || body.multiple || body.continuous || body.cloudConsent) throw invalid();
    if (surface !== 'list' && !supported) throw new ValidationError('dive_mac');
    if (surface === 'window' && (body.consent !== true || !services.redactor?.scrubString)) throw denied();
    if (voiceConsent === true && (typeof callId !== 'string' || !callId || callId.length > 128)) throw denied();
    const s = {
      id:randomUUID(), botId, surface, options:config(body), binding:{ botId, id, revision, params:structuredClone(params) },
      callId:voiceConsent === true ? callId : null, abort:new AbortController(), expiresAt:now() + duration,
      phase:surface === 'list' ? 'active' : 'starting', index:0, version:1, reads:0, last:-Infinity, hint:'',
    };
    if (s.callId && !voiceAllowed(s)) throw denied();
    checkSource(body);
    current = s;
    s.timer = setTimeout(() => stop(s, 'timeout'), duration);
    s.timer.unref?.();
    heartbeat(s);
    try {
      s.release = services.killSwitch?.registerActuatorRelease?.('deepdive:practice:' + s.id, () => stop(s, 'revoked'), { botId });
      const plan = await verify(s);
      signal?.throwIfAborted();
      // Approval checks await storage. Recheck the panel before replacing
      // it, and keep it open if either the skill or the request was stale.
      checkSource(body, true);
      const practice = show(s, plan);
      if (s.callId) s.voice = voice(s);
      if (surface !== 'list') void launch(s);
      return { practice };
    } catch (error) { stop(s); throw error; }
  }
  return {
    busy:() => !!current,
    stop:() => stop(current),
    invalidate({ botId, id }) {
      if (current?.botId === botId && current?.binding?.id === id) stop(current, 'revoked');
    },
    voice({ botId, callId }) {
      const s = current;
      return s && s.voice && s.botId === botId && s.callId === callId && voiceAllowed(s) ? s.voice : null;
    },
    async handle(body, signal) {
      signal?.throwIfAborted();
      if (body.action === 'practice.start') return begin(body, signal);
      const s = current;
      if (!s || body.id !== s.id || s.botId !== body.botId) {
        if (ended && ended.botId === body.botId && ended.id === body.id) return { practice:null, reason:ended.reason };
        throw stale();
      }
      const action = body.action.slice('practice.'.length);
      check(s);
      if (action === 'status') heartbeat(s);
      const practice = await act(s, action, body.version, signal);
      return { practice, ...(!practice && { reason:ended?.reason }) };
    },
  };
}

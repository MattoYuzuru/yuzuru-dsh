import { PolicyDeniedError } from '../shared/errors.js';
import { getTtsEngineMeta } from './tts/tts-catalog.js';

const deny = () => { throw new PolicyDeniedError('dive_denied'); };
const closed = { phase:'ended', mode:'guide', route:'', count:0, reason:'stopped' };
const localSpeech = session => [session.ttsConfig?.activeEngineId, session.ttsConfig?.preferredEngineId]
  .every(id => ['local','browser'].includes(getTtsEngineMeta(id)?.location));

export function stopWindow(session, reason = 'stopped') {
  session.liveWindow?.close(reason);
}

export async function windowControl(manager, session, action, params) {
  const { callId, botId, routingPolicy:policy, language, abortController:{ signal } } = session;
  const dive = manager.servicesRef?.features?.dive;
  if (action === 'window_stop') {
    stopWindow(session);
    return { ok:true, visual:session.windowSummary || closed };
  }
  if (action === 'window_status') {
    return { ok:true, visual:session.liveWindow?.beat() ?? session.windowSummary ?? null };
  }
  manager._assertRunning(botId);
  if (action === 'window_options') {
    const options = await dive?.callWindowOptions?.({ botId, policy, signal }) ?? { supported:false };
    return { ok:true, ...options, localSpeech:localSpeech(session) };
  }
  if (action !== 'window_start' || !dive?.startCallWindow || session.liveWindow ||
      session.held || session.muted || session.chatMode || !manager._isCallActive(session)) deny();
  const lease = dive.startCallWindow({
    callId, botId, policy, language, signal, params,
    onEnd(info) {
      session.windowSummary = info;
      session.liveWindow = null;
      if (session.visualTurn && session.activeTurnId === session.visualTurn) {
        session.activeFastController?.abort();
        session.ttsRouter.discardTurn?.(callId, session.visualTurn);
        session.browserReceipt = null;
        manager._finishPlayback(session, session.visualTurn);
      }
    },
  });
  // An utterance already being transcribed predates this approval.
  session.captureAbort.abort();
  session.captureAbort = new AbortController();
  session.inputEpoch++;
  session.windowSummary = null;
  session.liveWindow = lease;
  return { ok:true, visual:lease.info() };
}

function guidance(language, reason) {
  const messages = {
    slow:['Please leave a second between requests.', 'Сделайте паузу в секунду между вопросами.'],
    picking:['Choose a window first.', 'Сначала выберите окно.'],
    empty:['No text was readable in the selected window.', 'Не получилось прочитать текст в выбранном окне.'],
    stopped:['Window sharing stopped.', 'Показ окна завершён.'],
  };
  return (messages[reason] ?? ['Window sharing stopped. Choose the window again.', 'Показ остановлен. Выберите окно заново.'])[language === 'en' ? 0 : 1];
}

export async function answerWindow(manager, session, turnId, question, { stop = false } = {}) {
  const { callId, botId, language, liveWindow:lease, turnIndex } = session;
  const ac = new AbortController();
  session.activeFastController = ac;
  session.visualTurn = turnId;
  session.incompleteReply = true;
  session.lastBargeIn = null;
  session.lastUserActivityMs = manager.clock().getTime();
  const active = () => manager._isCallActive(session) && turnIndex === session.turnIndex && !session.held &&
    !session.muted && !session.chatMode;
  // Do not keep window turns in either transcript, barge-in history, handoff,
  // prewarming, chat notes or summaries. This answer has no control parser.
  const interrupted = () => ({ callId, turnId, aborted:true, visual:true, spokenText:'' });
  manager._setState(session, 'FAST_SPEAKING', { turnId });
  let cancel;
  try {
    let result;
    if (stop) {
      stopWindow(session);
      result = { reason:'stopped' };
    } else {
      const cancelled = new Promise(resolve => {
        cancel = () => resolve({ aborted:true });
        ac.signal.addEventListener('abort', cancel, { once:true });
      });
      result = await Promise.race([
        lease.answer({ callId, botId, question, signal:ac.signal }), cancelled,
      ]);
    }
    if (!active()) return interrupted();
    const ended = lease.signal.aborted;
    if (!ended && (ac.signal.aborted || result.aborted)) return interrupted();
    const text = ended ? guidance(language, lease.info().reason) : result.text || guidance(language, result.reason);
    if (!ended && session.liveWindow !== lease) return interrupted();
    const canSpeak = !!result.text && !ended && (result.cloudSpeech || localSpeech(session));
    manager._emit('call.fast.delta', { callId, turnId, fullText:text, done:true, visual:true, playbackPending:canSpeak });
    if (canSpeak) {
      if (session.activeFastController === ac) session.activeFastController = null;
      const previous = session.ttsRouter.localOnly;
      const epoch = session.voiceEpoch;
      if (!result.cloudSpeech) session.ttsRouter.localOnly = true;
      try {
        await manager._speakQuickSystemConfirmation(session, turnId, text, { recordInTranscript:false, visual:true });
      } finally {
        if (!result.cloudSpeech && epoch === session.voiceEpoch && session.routingPolicy.billingPolicy !== 'free_only') {
          session.ttsRouter.localOnly = previous;
        }
      }
      if (!active() || lease.signal.aborted) return interrupted();
    } else manager._finishPlayback(session, turnId);
    return { callId, turnId, visual:true, spokenText:text, deepSpawned:false };
  } finally {
    if (cancel) ac.signal.removeEventListener('abort', cancel);
    if (session.activeFastController === ac) session.activeFastController = null;
  }
}

import { getOptionalService } from '../shared/cordis-utils.js';
import { ConflictError } from '../shared/errors.js';

export function localSpeechId(voice) {
  if (!voice) return 'none';
  return voice.provider === 'dots-local-gigaam' ? 'dots-local-gigaam' : '@local/dsh-voice-whisper';
}

// Resolve a route once per request. A local recognizer takes precedence,
// and a provider not selected by the host is never tried opportunistically.
export function dictationInput(services) {
  const local = services.callManager?._getLocalVoice?.() ?? services.localVoice ??
    getOptionalService(services.ctx, 'localVoice');
  if (typeof local?.transcribeCallChunk === 'function') {
    const providerId = localSpeechId(local);
    return {
      local, provider: 'localVoice', providerId,
      label: providerId === 'dots-local-gigaam' ? 'GigaAM v4 · Dots' : providerId,
    };
  }
  const host = getOptionalService(services.ctx, 'speechToText');
  if (!host?.transcribe || !host?.listProviders) return null;
  const list = (host.listProviders() ?? []).filter(entry => typeof entry?.id === 'string' && entry.id);
  // Newer DSH versions expose the owner's explicit or resolved automatic choice.
  // Older providers are unambiguous only when exactly one is installed.
  const selected = typeof host.snapshot === 'function'
    ? host.snapshot()?.selection?.providerId : (list.length === 1 ? list[0].id : null);
  const target = list.find(entry => entry.id === selected);
  if (!target) return null;
  return { host, provider: 'speechToText', providerId: target.id, label: target.name || target.id };
}

export function requireDictationInput(input, { expectedProvider, expectedProviderId }) {
  // A pre-upgrade composer can still submit a local clip. Network-capable
  // providers always require the exact destination approved before capture.
  if (expectedProvider === undefined && expectedProviderId === undefined && input?.local) return;
  if (!input || input.provider !== expectedProvider || input.providerId !== expectedProviderId) {
    throw new ConflictError('Dictation provider changed. Please select a provider and record again.');
  }
}

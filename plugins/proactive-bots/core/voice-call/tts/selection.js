import { getTtsEngineMeta } from './tts-catalog.js';

// Per-call overrides may pick a different engine. Never forward a provider's
// private style, named voice or reference to another engine automatically.
export function voiceSelection({ override = {}, bot = {}, settings = {}, router = {} } = {}) {
  const preferred = bot?.voiceConfig ?? {};
  const engineId = override.engineId || preferred.ttsEngineId || settings?.defaultTtsEngineId
    || router?.engineId || 'browser-webspeech';
  const meta = getTtsEngineMeta(engineId);
  const own = preferred.ttsEngineId || settings?.defaultTtsEngineId || engineId;
  const fleetVoice = engineId === settings?.defaultTtsEngineId && settings?.defaultTtsVoice &&
    (meta?.location === 'browser' || meta?.voices.includes(settings.defaultTtsVoice))
    ? settings.defaultTtsVoice : undefined;
  const voice = override.voice ?? (engineId === own ? preferred.voice : undefined) ?? fleetVoice;
  const style = override.style ?? (engineId === own ? preferred.style : undefined);
  return { engineId, voice, style };
}

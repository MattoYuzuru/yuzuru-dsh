/**
 * Full-Duplex Voice Pipeline for DeepDive:
 * - Receives VAD-gated PCM16 utterances from native AudioCapture.swift (zero burn in silence)
 * - Transcribes via DSH `localVoice` (`voice-whisper` GigaAM/Silero)
 * - Dispatches to `VisionAgent.handleCommand(..., { source: 'voice', speakReply: true })`
 * - Immediately cancels speech output on `audio.barge_in` (< 150 ms)
 */

export class VoicePipeline {
  constructor({ bridge, worldState, visionAgent, getLocalVoice = () => null }) {
    this.bridge = bridge;
    this.worldState = worldState;
    this.visionAgent = visionAgent;
    this.getLocalVoice = getLocalVoice;
    this.transcribing = false;
  }

  attach() {
    this.bridge.on('audio.barge_in', () => {
      this.handleBargeIn();
    });
    this.bridge.on('audio.utterance', (msg) => {
      void this.handleUtterance(msg);
    });
    this.bridge.on('audio.state', (msg) => {
      this.worldState.patch({ micActive: Boolean(msg?.active) });
    });
  }

  handleBargeIn() {
    // Voice barge-in cancels speech immediately; physical mouse/Esc×2 stops actions
    this.bridge.call('audio.stop_speaking', {}).catch(() => {});
    this.worldState.recordTimeline({ tier: 'Voice', kind: 'barge_in', text: 'Voice barge-in interrupted speech' });
  }

  async handleUtterance(msg) {
    if (this.transcribing || !msg?.pcm16Base64) return;
    const localVoice = this.getLocalVoice();
    if (!localVoice || typeof localVoice.transcribeCallChunk !== 'function') {
      this.worldState.recordTimeline({ tier: 'Voice', kind: 'stt_unavailable', text: 'localVoice STT unavailable' });
      return;
    }
    this.transcribing = true;
    try {
      const pcm = Buffer.from(msg.pcm16Base64, 'base64');
      const res = await localVoice.transcribeCallChunk({
        pcm16: pcm,
        sampleRate: Number(msg.sampleRate) || 16000,
        language: this.worldState.state.language || 'ru',
      });
      const transcript = String(res?.text || res?.transcript || '').trim();
      if (!transcript) return;
      this.worldState.recordTimeline({ tier: 'Voice', kind: 'transcript', text: transcript });
      await this.visionAgent.handleCommand(transcript, { source: 'voice', speakReply: true });
    } catch (err) {
      this.worldState.recordTimeline({ tier: 'Voice', kind: 'stt_error', text: err?.message || 'stt_failed' });
    } finally {
      this.transcribing = false;
    }
  }
}

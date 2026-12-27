    // -------------------------------------------------------------------------
    // Real-Time Web Audio Capture, AEC3 Barge-In VAD & Double-Buffered Playback
    // -------------------------------------------------------------------------

    const callMonotonicMs = () => globalThis.performance?.now?.() ?? Date.now();

    function encodeWave16k(samples, sampleRate = 16000) {
      if (!(samples instanceof Float32Array) || sampleRate !== 16000) {
        throw new Error('Expected mono 16 kHz Float32Array samples');
      }
      const bytes = new Uint8Array(44 + samples.length * 2);
      const view = new DataView(bytes.buffer);
      const writeAscii = (offset, str) => {
        for (let i = 0; i < str.length; i++) bytes[offset + i] = str.charCodeAt(i);
      };
      writeAscii(0, 'RIFF');
      view.setUint32(4, bytes.length - 8, true);
      writeAscii(8, 'WAVE');
      writeAscii(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeAscii(36, 'data');
      view.setUint32(40, samples.length * 2, true);
      for (let i = 0; i < samples.length; i++) {
        const v = Number.isFinite(samples[i]) ? Math.max(-1, Math.min(1, samples[i])) : 0;
        view.setInt16(44 + i * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
      }
      return bytes;
    }

    function resampleTo16kMono(channels, sourceRate, targetRate = 16000) {
      if (!Array.isArray(channels) || !channels.length) throw new Error('Invalid audio channels');
      if (!Number.isFinite(sourceRate) || sourceRate < 8000 || sourceRate > 384000) throw new Error('Invalid audio rate');
      const srcLen = channels[0].length;
      if (sourceRate === targetRate && channels.length === 1) return channels[0];
      const outLen = Math.floor((srcLen * targetRate) / sourceRate);
      const output = new Float32Array(outLen);
      const ratio = sourceRate / targetRate;
      for (let i = 0; i < outLen; i++) {
        const start = i * ratio;
        const end = Math.min(srcLen, (i + 1) * ratio);
        let sum = 0;
        let weight = 0;
        for (let idx = Math.floor(start); idx < Math.ceil(end); idx++) {
          const overlap = Math.max(0, Math.min(end, idx + 1) - Math.max(start, idx));
          for (const ch of channels) sum += (Number.isFinite(ch[idx]) ? ch[idx] : 0) * overlap;
          weight += overlap * channels.length;
        }
        output[i] = weight ? sum / weight : 0;
      }
      return output;
    }

    function bytesToBase64(bytes, env = globalThis) {
      let bin = '';
      for (let off = 0; off < bytes.length; off += 16384) {
        bin += String.fromCharCode(...bytes.subarray(off, off + 16384));
      }
      if (typeof env.btoa === 'function') return env.btoa(bin);
      if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
      throw new Error('Base64 encoder unavailable');
    }

    function base64ToBytes(b64, env = globalThis) {
      const clean = String(b64 ?? '').trim();
      if (!clean) return new Uint8Array(0);
      if (typeof env.atob === 'function') {
        const bin = env.atob(clean);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
      if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(clean, 'base64'));
      throw new Error('Base64 decoder unavailable');
    }

    function pcm16Base64ToFloat32(b64, env = globalThis) {
      const bytes = base64ToBytes(b64, env);
      const sampleCount = Math.floor(bytes.byteLength / 2);
      const out = new Float32Array(sampleCount);
      const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
      for (let i = 0; i < sampleCount; i++) {
        out[i] = view.getInt16(i * 2, true) / 32768;
      }
      return out;
    }

    function computeRms(samples) {
      if (!samples || !samples.length) return 0;
      let sum = 0;
      for (let i = 0; i < samples.length; i++) {
        const v = samples[i];
        sum += Number.isFinite(v) ? v * v : 0;
      }
      return Math.sqrt(sum / samples.length);
    }

    function dbFromRms(rms) {
      return 20 * Math.log10(Math.max(0, Number(rms) || 0) + 1e-9);
    }

    function levelFromRms(rms) {
      if (!Number.isFinite(rms) || rms <= 0) return 0;
      const val = (20 * Math.log10(rms) + 56) / 44;
      return val < 0.05 ? 0 : Math.min(1, val);
    }

    /**
     * Adaptive noise-floor + state-aware speech onset & barge-in detector.
     * Operates on 512-sample (32 ms @ 16 kHz) frames:
     *  - Higher threshold during playback, smaller margin over a loud floor.
     *  - Confirms speech after two consecutive voiced frames (64 ms).
     */
    class BargeInVadDetector {
      constructor({
        sampleRate = 16000,
        frameSize = 512,
        confirmFrames = 2,
        normalMarginDb = 10,
        normalMinDb = -42,
        speakingMarginDb = 16,
        speakingMinDb = -32,
      } = {}) {
        this.sampleRate = sampleRate;
        this.frameSize = frameSize;
        this.confirmFrames = Math.max(1, confirmFrames);
        this.normalMarginDb = normalMarginDb;
        this.normalMinDb = normalMinDb;
        this.speakingMarginDb = speakingMarginDb;
        this.speakingMinDb = speakingMinDb;

        this.noiseFloorDb = -58;
        this.noiseCandidateDb = -Infinity;
        this.noiseStreak = 0;
        this.calibrated = false;
        this.calibCount = 0;
        this.voicedStreak = 0;
        this.speechActive = false;
        this.bargeInFiredForTurn = false;
      }

      resetTurn() {
        this.bargeInFiredForTurn = false;
        this.speechActive = false;
        this.voicedStreak = 0;
        this.noiseStreak = 0;
        this.noiseCandidateDb = -Infinity;
      }

      _trackBackground(samples, db) {
        // A fan or hiss can be above the initial speech threshold. Learn a
        // step up only from steady, non-periodic frames. Don't calibrate away
        // a sustained vowel (or the opening words of a quiet speaker).
        // The floor can straddle the opening threshold. Counting only its
        // louder frames can keep a turn open until the hard cap. Include the
        // softer continuation range when checking for stationary noise.
        if (db > -29 || db < this.normalMinDb - 6 || db < this.noiseFloorDb + 4) {
          this.noiseStreak = 0;
          return false;
        }
        // Look for a recurring waveform at about 73–400 Hz at 16 kHz.
        for (let lag = 40; lag <= 220; lag += 3) {
          let dot = 0, power = 0;
          for (let i = lag; i < samples.length; i++) {
            const x = samples[i], y = samples[i - lag];
            dot += x * y;
            power += x * x + y * y;
          }
          if (2 * dot > 0.55 * power) {
            this.noiseStreak = 0;
            return false;
          }
        }
        if (Math.abs(db - this.noiseCandidateDb) > 2.5) this.noiseStreak = 0;
        this.noiseCandidateDb = this.noiseStreak ? 0.75 * this.noiseCandidateDb + 0.25 * db : db;
        this.noiseStreak++;
        if (this.noiseStreak >= 8) this.noiseFloorDb = this.noiseCandidateDb;
        return this.noiseStreak >= 2 && !this.speechActive;
      }

      processFrame(samples, { isBotSpeaking = false, hasReference = false, continuing = false } = {}) {
        const rms = computeRms(samples);
        const db = dbFromRms(rms);
        const level = levelFromRms(rms);

        if (db < -90) {
          this.noiseStreak = 0;
          this.voicedStreak = 0;
          this.speechActive = false;
          if (!isBotSpeaking) this.bargeInFiredForTurn = false;
          return { db, rms, level, voiced: false, speechOnset: false, bargeIn: false, thresholdDb: this.getThreshold(isBotSpeaking) };
        }

        const clamped = Math.max(-72, db);
        if (!this.calibrated && !isBotSpeaking) {
          // Opening words can arrive before calibration. Never learn them as the room floor.
          if (clamped < this.normalMinDb) {
            this.noiseFloorDb = this.calibCount === 0
              ? clamped
              : Math.min(-28, this.noiseFloorDb * 0.72 + clamped * 0.28);
            this.calibCount += 1;
            if (this.calibCount >= 8) this.calibrated = true;
          } else {
            this.calibrated = true;
          }
        }

        const background = !isBotSpeaking && this._trackBackground(samples, db);
        let thresholdDb = this.getThreshold(isBotSpeaking);
        // Quiet interruptions are safer after checking the playback signal.
        // Once the caller has the floor, keep weak syllables in the same turn.
        if (isBotSpeaking && hasReference && this.calibrated) {
          thresholdDb = Math.min(thresholdDb, Math.max(-37.5, this.noiseFloorDb + 3.5));
        } else if (!isBotSpeaking && continuing) {
          thresholdDb = Math.min(thresholdDb, Math.max(-46, this.noiseFloorDb + 2.5));
        }
        const voiced = db >= thresholdDb && !background;

        if (!voiced && !isBotSpeaking) {
          // Gentle floor adaptation on quiet frames
          if (clamped < this.noiseFloorDb) {
            this.noiseFloorDb = Math.max(-72, this.noiseFloorDb * 0.85 + clamped * 0.15);
          } else if (clamped < this.noiseFloorDb + 5) {
            this.noiseFloorDb = Math.min(-28, this.noiseFloorDb + 0.1);
          }
        }

        if (voiced) {
          this.voicedStreak += 1;
        } else {
          this.voicedStreak = 0;
          if (!isBotSpeaking) this.bargeInFiredForTurn = false;
        }

        const confirmed = this.voicedStreak >= this.confirmFrames;
        const speechOnset = confirmed && !this.speechActive;
        if (confirmed) this.speechActive = true;
        else if (!voiced && this.voicedStreak === 0) this.speechActive = false;

        let bargeIn = false;
        if (isBotSpeaking && confirmed && !this.bargeInFiredForTurn) {
          bargeIn = true;
          this.bargeInFiredForTurn = true;
        }

        return { db, rms, level, voiced, confirmed, speechOnset, bargeIn, thresholdDb };
      }

      getThreshold(isBotSpeaking = false) {
        const margin = isBotSpeaking ? this.speakingMarginDb : this.normalMarginDb;
        const minimum = isBotSpeaking ? this.speakingMinDb : this.normalMinDb;
        // Compress the margin in a loud room. Do not require a quiet
        // interruption to beat an already loud floor by another 12 dB.
        return Math.max(minimum, Math.min(this.noiseFloorDb + margin, Math.max(-36, this.noiseFloorDb + 4)));
      }
    }

    /**
     * Dual-Horizon Utterance Segmenter (16 kHz mono, 512-sample / 32 ms frames):
     *  - Emits speculative `1.8 s` partial WAV chunks (`isPartial: true`) while user is speaking.
     *  - Emits final WAV chunk (`isPartial: false`) after `650 ms` silence EOU
     *    (or `450 ms` for short phrases `< 1.5 s`!).
     */
    class DualHorizonSegmenter {
      constructor({
        sampleRate = 16000,
        frameSize = 512,
        partialHorizonMs = 1800,
        eouSilenceMs = 650,
        shortPhraseEouMs = 450,
        shortPhraseLimitMs = 1500,
        preRollFrames = 4,
        probePauses = false,
        minVoicedFrames = 7,
        minPeakRms = 0.018,
        maxUtteranceMs = 30000,
        partialWindowMs = 12000,
      } = {}) {
        this.sampleRate = sampleRate;
        this.frameSize = frameSize;
        this.frameMs = (frameSize / sampleRate) * 1000;
        this.partialHorizonFrames = Math.max(1, Math.round(partialHorizonMs / this.frameMs));
        this.eouFrames = Math.max(1, Math.round(eouSilenceMs / this.frameMs));
        this.shortEouFrames = Math.max(1, Math.round(shortPhraseEouMs / this.frameMs));
        this.shortPhraseLimitFrames = Math.max(1, Math.round(shortPhraseLimitMs / this.frameMs));
        this.preRollFrames = Math.max(0, preRollFrames);
        this.minVoicedFrames = Math.max(1, minVoicedFrames);
        this.minPeakRms = Math.max(0, Number(minPeakRms) || 0);
        this.maxUtteranceSamples = Math.max(frameSize, Math.round((Math.max(1000, Number(maxUtteranceMs) || 30000) / 1000) * sampleRate));
        this.maxUtteranceFrames = Math.max(1, Math.round(this.maxUtteranceSamples / frameSize));
        this.partialWindowSamples = Math.max(frameSize, Math.round((Math.max(1000, Number(partialWindowMs) || 12000) / 1000) * sampleRate));

        this.preRoll = [];
        this.activeFrames = [];
        this.inUtterance = false;
        this.voicedFrames = 0;
        this.silentFrames = 0;
        this.peakFrameRms = 0;
        this.framesSinceLastPartial = 0;
        this.seq = 0;
        this.turnCounter = 0;
        this.currentTurnId = null;
        this.extraPauseFrames = 0;
        this.longPauses = false;
        this.manualEndpoint = false;
        this.probePauses = probePauses;
        this.lastVoicedFrame = 0;
      }

      // Late partials from a previous turn or rolling window must not delay a new endpoint.
      acceptPartial(turnId, seq, text) {
        if (!this.inUtterance || !turnId || this.currentTurnId !== turnId || this.seq !== seq) return;
        // A pause probe can return after speech has already resumed.
        if (this.activeFrames.length - this.framesSinceLastPartial < this.lastVoicedFrame) return;
        const tail = String(text || '').trim().slice(-96);
        const incomplete = /(?:[,—…]|\.{2,}|(?:^|\s)(?:и|или|но|чтобы|потому что|если|что|то есть|значит|ну|э+|and|or|but|because|so|if|to|um+|uh+)[.!?]?)$/iu.test(tail);
        this.extraPauseFrames = incomplete ? Math.ceil(1300 / this.frameMs) : 0;
      }

      _concatFrames(frames) {
        let total = 0;
        for (const f of frames) total += f.length;
        const out = new Float32Array(total);
        let offset = 0;
        for (const f of frames) {
          out.set(f, offset);
          offset += f.length;
        }
        return out;
      }

      _ensureTurnId() {
        if (!this.currentTurnId) {
          this.turnCounter += 1;
          this.currentTurnId = `voice_turn_${this.turnCounter}`;
        }
        return this.currentTurnId;
      }

      pushFrame(samples16k, voiced, confirmedPair = false, softLeadRms = Infinity) {
        const events = [];
        const copy = new Float32Array(samples16k);

        if (!this.inUtterance) {
          if (voiced) {
            this.inUtterance = true;
            this.currentTurnId = null; // Defer turnCounter increment until real speech passes thresholds!
            this.seq = 0;
            // The live detector waits for two consecutive frames. The first
            // was already buffered and should count for a short response.
            this.voicedFrames = confirmedPair && this.preRoll.length ? 2 : 1;
            this.silentFrames = 0;
            this.briefPauseAt = 0;
            this.peakFrameRms = computeRms(copy);
            this.framesSinceLastPartial = 1;
            this.extraLeadFrames = Math.max(0, this.preRoll.length - this.preRollFrames);
            this.activeFrames = [...this.preRoll, copy];
            this.preRoll = [];
          } else {
            this.preRoll.push(copy);
            // A weak onset above the room floor can precede a loud vowel.
            // Only keep the extra lead while that onset is in the buffer.
            while (this.preRoll.length > this.preRollFrames &&
              (this.preRoll.length > 2 * this.preRollFrames || computeRms(this.preRoll[0]) < softLeadRms)) {
              this.preRoll.shift();
            }
          }
          return events;
        }

        this.activeFrames.push(copy);
        this.framesSinceLastPartial += 1;

        if (voiced) {
          if (this.silentFrames >= 6) {
            this.lastVoicedFrame = this.activeFrames.length;
            this.extraPauseFrames = 0;
          } else if (this.silentFrames >= 2) {
            this.briefPauseAt = this.voicedFrames;
          }
          this.voicedFrames += 1;
          this.silentFrames = 0;
          const r = computeRms(copy);
          if (r > this.peakFrameRms) this.peakFrameRms = r;
        } else {
          this.silentFrames += 1;
        }

        // Hard cap single-utterance buffer at 30s (480k samples @ 16kHz) so memory never grows unbounded!
        if (this.activeFrames.length >= this.maxUtteranceFrames) {
          const hadSpeech = this.voicedFrames >= this.minVoicedFrames && this.peakFrameRms >= this.minPeakRms;
          const allSamples = hadSpeech ? this._concatFrames(this.activeFrames) : null;
          const capped = allSamples && allSamples.length > this.maxUtteranceSamples
            ? allSamples.subarray(0, this.maxUtteranceSamples)
            : allSamples;
          const turnId = hadSpeech ? this._ensureTurnId() : null;
          const seq = hadSpeech ? ++this.seq : 0;
          this.reset();
          if (hadSpeech && capped) {
            events.push({ turnId, seq, isPartial: false, samples: capped });
          }
          return events;
        }

        // A rolling transcript can be seconds old by the time the speaker
        // pauses. Request a fresh tail while the endpoint timer is running,
        // once per pause and only if enough new audio has accumulated.
        const checkPause = this.probePauses && !this.manualEndpoint && !this.longPauses
          && this.silentFrames === 5 && this.activeFrames.length - this.extraLeadFrames >= 32 && this.framesSinceLastPartial >= 12;
        if (
          (checkPause || (this.framesSinceLastPartial >= this.partialHorizonFrames && this.silentFrames < 3))
          && this.voicedFrames >= this.minVoicedFrames
          && this.peakFrameRms >= this.minPeakRms
        ) {
          this.framesSinceLastPartial = 0;
          const turnId = this._ensureTurnId();
          this.seq += 1;
          const rawPartial = this._concatFrames(this.activeFrames);
          const boundedPartial = rawPartial.length > this.partialWindowSamples
            ? rawPartial.slice(rawPartial.length - this.partialWindowSamples)
            : rawPartial;
          events.push({
            turnId,
            seq: this.seq,
            isPartial: true,
            samples: boundedPartial,
          });
        }

        // A speaker who has just resumed after hesitating gets extra room.
        // PTT release is the endpoint in manual mode (the hard cap still applies).
        const recentPause = this.lastVoicedFrame && this.activeFrames.length - this.lastVoicedFrame < 65;
        // After a 2–5 frame pause, allow an extra 96 ms for a second gap
        // within the next 18 voiced frames. No change to longer timeouts.
        const recentGap = this.probePauses && this.briefPauseAt && this.voicedFrames - this.briefPauseAt <= 18;
        const baseFrames = this.activeFrames.length - this.extraLeadFrames - this.silentFrames <= this.shortPhraseLimitFrames
          ? this.shortEouFrames : this.eouFrames;
        const requiredSilence = Math.max(
          baseFrames + (recentGap ? Math.round(96 / this.frameMs) : 0),
          this.framesSinceLastPartial < Math.ceil(1800 / this.frameMs) ? this.extraPauseFrames : 0,
          recentPause ? Math.ceil(850 / this.frameMs) : 0,
          this.longPauses ? Math.ceil(1500 / this.frameMs) : 0,
        );

        if (!this.manualEndpoint && this.silentFrames >= requiredSilence) {
          const hadSpeech = this.voicedFrames >= this.minVoicedFrames && this.peakFrameRms >= this.minPeakRms;
          // Take the clock before WAV/base64 conversion. Count the actual
          // trailing VAD frames, including hesitation and long-pause settings.
          const endpointMs = Math.round(this.silentFrames * this.frameMs);
          const endpointAt = callMonotonicMs();
          const finalSamples = hadSpeech ? this._concatFrames(this.activeFrames) : null;
          const turnId = hadSpeech ? this._ensureTurnId() : null;
          const seq = hadSpeech ? ++this.seq : 0;
          this.reset();
          if (hadSpeech) {
            events.push({
              turnId,
              seq,
              isPartial: false,
              samples: finalSamples, endpointMs, endpointAt,
            });
          }
        }

        return events;
      }

      flush() {
        if (!this.inUtterance || this.voicedFrames < this.minVoicedFrames || this.peakFrameRms < this.minPeakRms) {
          this.reset();
          return null;
        }
        const turnId = this._ensureTurnId();
        const event = {
          turnId,
          seq: ++this.seq,
          isPartial: false,
          samples: this._concatFrames(this.activeFrames),
        };
        this.reset();
        return event;
      }

      reset() {
        this.extraPauseFrames = 0;
        this.lastVoicedFrame = 0;
        this.inUtterance = false;
        this.preRoll = [];
        this.activeFrames = [];
        this.voicedFrames = 0;
        this.silentFrames = 0;
        this.peakFrameRms = 0;
        this.framesSinceLastPartial = 0;
        this.currentTurnId = null;
      }
    }

    /**
     * Exact Playback Clock mapping Web Audio `AudioContext.currentTime` to `spokenCharOffset`
     * on mid-utterance barge-in!
     */
    class PlaybackClock {
      constructor() {
        this.turnId = null;
        this.segments = [];
        this.maxSpokenOffset = 0;
      }

      reset(turnId = null) {
        this.turnId = turnId;
        this.segments = [];
        this.maxSpokenOffset = 0;
      }

      scheduleSegment(seg = {}) {
        const {
          turnId,
          clauseIndex = 0,
          text = '',
          charStart,
          charEnd,
          startTimeSec,
          durationSec,
          nowSec,
          clauseComplete,
          expectedDurationSec,
          expectedTotalSec,
          totalChars,
          chunkChars,
          pcmSampleCount,
          sampleRate,
        } = seg;

        if (turnId && this.turnId && turnId !== this.turnId) {
          this.segments = [];
          this.maxSpokenOffset = 0;
        }
        this.turnId = turnId ?? this.turnId;
        const cleanText = String(text ?? '');
        const lastEnd = this.segments.length > 0 ? this.segments[this.segments.length - 1].charEnd : 0;
        const start = typeof charStart === 'number' ? charStart : lastEnd;
        const end = typeof charEnd === 'number'
          ? charEnd
          : (typeof totalChars === 'number' && totalChars > 0 ? start + totalChars : start + cleanText.length);
        const rawStartSec = Number(startTimeSec) || 0;
        const effectiveStartSec = typeof nowSec === 'number' && Number.isFinite(nowSec)
          ? Math.max(nowSec, rawStartSec)
          : rawStartSec;
        const durSec = Math.max(
          0.001,
          Number(durationSec)
            || (pcmSampleCount && sampleRate ? Number(pcmSampleCount) / Number(sampleRate) : 0.001),
        );
        const effectiveEndSec = effectiveStartSec + durSec;
        const explicitComplete = typeof clauseComplete === 'boolean' ? clauseComplete : undefined;
        const expDur = Number(expectedDurationSec ?? expectedTotalSec);
        const resolvedChunkChars = typeof chunkChars === 'number' && Number.isFinite(chunkChars) && chunkChars >= 0
          ? chunkChars
          : null;

        const chunkRecord = {
          startSec: effectiveStartSec,
          endSec: effectiveEndSec,
          durationSec: durSec,
          chunkChars: resolvedChunkChars,
        };

        // Deduplicate streaming PCM chunks belonging to the same clause or identical char span
        const existing = this.segments.find(s =>
          (typeof clauseIndex === 'number' && s.clauseIndex === clauseIndex)
          || (end > start && s.charStart === start && s.charEnd === end),
        );
        if (existing) {
          existing.chunks.push(chunkRecord);
          existing.totalScheduledSec += durSec;
          existing.startTimeSec = Math.min(existing.startTimeSec, effectiveStartSec);
          existing.endTimeSec = Math.max(existing.endTimeSec, effectiveEndSec);
          existing.durationSec = existing.totalScheduledSec;
          if (cleanText.length > existing.text.length) existing.text = cleanText;
          if (end > existing.charEnd) existing.charEnd = end;
          if (Number.isFinite(expDur) && expDur > 0) {
            existing.expectedDurationSec = Math.max(existing.expectedDurationSec || 0, expDur);
          }
          if (resolvedChunkChars !== null) {
            existing.scheduledChars = (existing.scheduledChars || 0) + resolvedChunkChars;
          }
          if (explicitComplete !== undefined) {
            existing.clauseComplete = explicitComplete;
          }
          return;
        }

        this.segments.push({
          clauseIndex,
          text: cleanText,
          charStart: start,
          charEnd: end,
          startTimeSec: effectiveStartSec,
          durationSec: durSec,
          endTimeSec: effectiveEndSec,
          totalScheduledSec: durSec,
          expectedDurationSec: Number.isFinite(expDur) && expDur > 0 ? expDur : null,
          scheduledChars: resolvedChunkChars,
          clauseComplete: explicitComplete !== undefined ? explicitComplete : true,
          chunks: [chunkRecord],
        });
      }

      _computeEntryProgress(entry, nowTimeSec) {
        const chunks = Array.isArray(entry.chunks) && entry.chunks.length > 0
          ? entry.chunks
          : [{ startSec: entry.startTimeSec, endSec: entry.endTimeSec ?? (entry.startTimeSec + entry.durationSec), durationSec: entry.durationSec, chunkChars: null }];
        const totalScheduled = entry.totalScheduledSec || chunks.reduce((acc, ch) => acc + Math.max(0.001, ch.durationSec), 0);

        // Sum ONLY actual played audio duration across chunks — silent network gaps contribute 0!
        let playedSec = 0;
        let playedChunkChars = 0;
        let allChunksHaveChars = true;
        for (const ch of chunks) {
          const clampedPlayed = Math.max(0, Math.min(nowTimeSec, ch.endSec) - ch.startSec);
          playedSec += clampedPlayed;
          if (typeof ch.chunkChars === 'number' && ch.chunkChars >= 0) {
            const chFrac = ch.durationSec > 0 ? Math.min(1, clampedPlayed / ch.durationSec) : 0;
            playedChunkChars += ch.chunkChars * chFrac;
          } else {
            allChunksHaveChars = false;
          }
        }

        const spanChars = Math.max(entry.text.length, entry.charEnd - entry.charStart);
        if (playedSec <= 0) {
          return { localChars: 0, ratio: 0, playedSec: 0 };
        }

        const denom = Math.max(totalScheduled, entry.expectedDurationSec || 0, 0.001);
        const isFinished = entry.clauseComplete !== false
          && playedSec >= totalScheduled - 0.005
          && (!entry.expectedDurationSec || playedSec >= entry.expectedDurationSec - 0.005);

        if (isFinished) {
          return { localChars: spanChars, ratio: 1, playedSec };
        }

        if (allChunksHaveChars && spanChars > 0) {
          const bounded = Math.min(spanChars, Math.round(playedChunkChars));
          return { localChars: Math.max(0, bounded), ratio: Math.min(1, bounded / spanChars), playedSec };
        }

        let ratio = Math.max(0, Math.min(1, playedSec / denom));
        if (entry.clauseComplete === false && !entry.expectedDurationSec && ratio >= 1) {
          const estChars = Math.round(playedSec * 12);
          const localChars = Math.min(Math.max(0, spanChars - 1), Math.max(0, estChars));
          return { localChars, ratio: spanChars > 0 ? localChars / spanChars : 0, playedSec };
        }
        const localChars = Math.max(0, Math.min(spanChars, Math.round(spanChars * ratio)));
        return { localChars, ratio, playedSec };
      }

      computeSpokenAt(nowTimeSec) {
        if (this.segments.length === 0) {
          return { turnId: this.turnId, spokenCharOffset: 0, spokenText: '', unspokenTail: '' };
        }
        let spokenCharOffset = 0;
        let spokenParts = [];
        let unspokenParts = [];

        for (const seg of this.segments) {
          const { localChars } = this._computeEntryProgress(seg, nowTimeSec);
          const textLen = seg.text.length;
          const clampedTextChars = Math.max(0, Math.min(textLen, localChars));
          const clampedSpanChars = Math.max(0, Math.min(seg.charEnd - seg.charStart, localChars));
          if (clampedSpanChars > 0 || clampedTextChars > 0) {
            spokenCharOffset = Math.max(spokenCharOffset, seg.charStart + clampedSpanChars);
          }
          if (clampedTextChars > 0) spokenParts.push(seg.text.slice(0, clampedTextChars));
          if (clampedTextChars < textLen) unspokenParts.push(seg.text.slice(clampedTextChars));
        }

        const clampedOffset = Math.max(this.maxSpokenOffset, spokenCharOffset);
        this.maxSpokenOffset = clampedOffset;

        return {
          turnId: this.turnId,
          spokenCharOffset: clampedOffset,
          spokenText: spokenParts.join(''),
          unspokenTail: unspokenParts.join(''),
        };
      }

      getSpokenState(nowTimeSec) {
        return this.computeSpokenAt(nowTimeSec);
      }
    }

    // Estimate residual PCM playback after browser echo cancellation with
    // a short list of delayed copies. Web Speech has no PCM reference and
    // stays on the amplitude + transcript path.
    const CALL_AUDIO_AHEAD_SEC = 180;

    class CallPlaybackReference {
      constructor() {
        // Index by audio graph time. A fast provider can queue thousands of
        // small packets before the first reaches the speakers. Keep one
        // 16 kHz copy, independent of packet count and native output rate.
        this.pages = new Map();
        this.history = new Float32Array(6144); // 384 ms at 16 kHz
        this.peaks = new Float32Array(12);
        this.lags = new Float32Array(12);
        this.resetPath();
      }

      _trim(now) {
        const first = Math.floor(now - this.history.length / 16000);
        for (const second of this.pages.keys()) {
          if (second >= first) break;
          this.pages.delete(second);
        }
      }

      schedule(samples, rate, start, now = 0) {
        if (!samples.length || !Number.isFinite(rate) || rate <= 0 || !Number.isFinite(start)) return;
        this._trim(now);
        const first = Math.max(Math.round(start * 16000), Math.floor(now * 16000) - this.history.length);
        const end = Math.round(Math.min(start + samples.length / rate, now + CALL_AUDIO_AHEAD_SEC) * 16000);
        for (let tick = first; tick < end;) {
          const second = Math.floor(tick / 16000);
          let page = this.pages.get(second);
          if (!page) this.pages.set(second, page = new Float32Array(16000));
          const stop = Math.min(end, (second + 1) * 16000);
          for (; tick < stop; tick++) {
            const at = Math.max(0, (tick / 16000 - start) * rate);
            const left = Math.floor(at), x = samples[left] || 0;
            page[tick - second * 16000] = x + ((samples[left + 1] ?? x) - x) * (at - left);
          }
        }
      }

      clear() {
        this.pages.clear();
        this.resetPath();
      }

      resetPath() {
        this.history.fill(0);
        this.end = 0;
        this.path = null;
        this.candidate = null;
        this.echoUntil = -Infinity;
      }

      // Find a delayed playback component in the current residual. Screen
      // sparsely, but rank the finalists against every sample. The shortlist
      // also bounds the work for a sustained note with many equal peaks.
      _component(frame, lo, hi, energy) {
        const window = this.history;
        const peaks = this.peaks;
        peaks.fill(0);
        const lags = this.lags;
        for (let lag = hi; lag >= lo; lag--) {
          let dot = 0, power = 0;
          for (let i = 0; i < frame.length; i += 13) {
            const y = window[lag + i];
            dot += frame[i] * y;
            power += y * y;
          }
          if (dot * dot <= power * peaks[0]) continue;
          const score = dot * dot / power;
          let k = 0;
          while (k + 1 < peaks.length && peaks[k + 1] < score) {
            peaks[k] = peaks[k + 1];
            lags[k] = lags[k + 1];
            k++;
          }
          peaks[k] = score;
          lags[k] = lag;
        }
        let best = null, fit = 0.1 * energy;
        for (let k = -1; k < peaks.length; k++) {
          const lag = k < 0 ? this.path?.[0].lag : peaks[k] ? lags[k] : null;
          if (lag == null || lag < lo || lag > hi) continue;
          let dot = 0, power = 0;
          for (let i = 0; i < frame.length; i++) {
            const y = window[lag + i];
            dot += frame[i] * y;
            power += y * y;
          }
          if (dot * dot > fit * power) {
            fit = dot * dot / power;
            best = { lag, gain: dot / power, power, fit };
          }
          // A sub-sample delay has same-sign gains on adjacent samples.
          // Fit each pair by least squares and skip nearly singular pairs.
          if (k >= 0 && dot * dot < 0.4 * fit * power) continue;
          for (let step = -1; step <= 1; step += 2) {
            const other = lag + step;
            if (other < lo || other > hi) continue;
            let cross = 0, dot2 = 0, power2 = 0;
            for (let i = 0; i < frame.length; i++) {
              const y = window[other + i];
              dot2 += frame[i] * y;
              cross += window[lag + i] * y;
              power2 += y * y;
            }
            const det = power * power2 - cross * cross;
            if (det <= 0.001 * power * power2) continue;
            const gain = (dot * power2 - dot2 * cross) / det;
            const adjacent = (dot2 * power - dot * cross) / det;
            const score = dot * gain + dot2 * adjacent;
            if (gain * adjacent <= 0 || score <= fit) continue;
            fit = score;
            best = { lag, gain, power, fit, extra: { lag: other, gain: adjacent, power: power2 } };
          }
        }
        return best;
      }

      _subtract(residual, lag, gain) {
        const window = this.history;
        let error = 0;
        for (let i = 0; i < residual.length; i++) {
          const v = residual[i] - gain * window[lag + i];
          residual[i] = v;
          error += v * v;
        }
        return error;
      }

      // Each tap can represent a reflection or one side of a fractional
      // delay. Refit the gains jointly by coordinate descent. Voiced samples
      // at different offsets can be highly correlated.
      _fit(frame, energy, noise) {
        const last = this.history.length - frame.length;
        const first = this._component(frame, 0, last, energy);
        if (!first || first.fit < 0.27 * energy) return null;
        const taps = [], residual = new Float32Array(frame);
        let error;
        const add = tap => {
          taps.push(tap);
          error = this._subtract(residual, tap.lag, tap.gain);
          if (tap.extra) {
            taps.push(tap.extra);
            error = this._subtract(residual, tap.extra.lag, tap.extra.gain);
          }
        };
        add(first);
        const firstGain = Math.abs(first.gain + (first.extra?.gain || 0));
        // Search within 48 ms of the strongest path, in either direction.
        // A reflection can dominate when the direct sound falls silent.
        for (let n = 1; n < 5 && error > 1.15 * noise + 0.005 * energy; n++) {
          const tap = this._component(residual, Math.max(first.lag - 768, 0), Math.min(first.lag + 768, last), error);
          if (!tap || Math.abs(tap.gain + (tap.extra?.gain || 0)) > 2.8 * firstGain) break;
          add(tap);
          for (let pass = 0; pass < 2; pass++) {
            for (const t of taps) {
              let dot = 0;
              for (let i = 0; i < frame.length; i++) dot += residual[i] * this.history[t.lag + i];
              const correction = dot / t.power;
              t.gain += correction;
              error = this._subtract(residual, t.lag, correction);
            }
          }
        }
        return { taps, residual, error };
      }

      // The speaker fades for 15 ms, and already rendered samples can still
      // reach the microphone after stopImmediate clears the playback queue.
      // Predict only that short tail from the last verified playback path.
      predictTail() {
        if (!this.path || this.end > this.echoUntil * 16000) return null;
        const samples = new Float32Array(this.history.length);
        for (const tap of this.path) {
          const delay = this.history.length - 512 - tap.lag;
          for (let i = 0; i < delay; i++) samples[i] += tap.gain * this.history[tap.lag + 512 + i];
          for (let i = 0; i < 240; i++) {
            const tick = this.end + i;
            const y = this.pages.get(Math.floor(tick / 16000))?.[tick % 16000];
            if (y) samples[delay + i] += tap.gain * y * (1 - i / 240);
          }
        }
        return { samples, offset: 0, expiresAt: Date.now() + samples.length / 16 + 32 };
      }

      matches(frame, now, noiseFloorDb) {
        return Boolean(this.filter(frame, now, noiseFloorDb)?.matched);
      }

      filter(frame, now, noiseFloorDb = -Infinity) {
        if (!this.pages.size || !Number.isFinite(now)) return null;
        this._trim(now);
        if (!this.pages.size) return null;
        const rms = computeRms(frame);
        const window = this.history;
        // AudioWorklet messages arrive on the UI thread with some jitter.
        // Track the sample clock through short delays, re-anchor after a gap.
        const actual = Math.round(now * 16000);
        const expected = this.end + frame.length;
        const end = this.end && Math.abs(actual - expected) < 192 ? expected : actual;
        this.end = end;
        if (rms < 0.009) return null;
        const from = end - window.length;
        window.fill(0);
        for (let tick = from; tick < end;) {
          const second = Math.floor(tick / 16000);
          const base = second * 16000;
          const stop = Math.min(end, base + 16000);
          const page = this.pages.get(second);
          if (page) window.set(page.subarray(tick - base, stop - base), tick - from);
          tick = stop;
        }
        // Try the previous model before adapting. An independent near voice
        // should reach the segmenter, without teaching it to the echo filter.
        const energy = rms * rms * frame.length;
        const noise = frame.length * 10 ** (Math.min(-34, noiseFloorDb) / 10);
        const tolerance = noise + frame.length * 0.012 ** 2;
        const signal = Math.max(0.6 * energy, energy - noise);
        if (now > this.echoUntil) this.path = null;
        let filtered = frame;
        if (this.path) {
          const residual = new Float32Array(frame);
          let error;
          for (const tap of this.path) error = this._subtract(residual, tap.lag, tap.gain);
          if (error < energy * 0.97) {
            filtered = residual;
            if (energy - error > 0.75 * signal && error < tolerance) {
              this.echoUntil = now + 0.32;
              return { filtered, matched: true };
            }
          }
        }
        const fit = this._fit(frame, energy, noise);
        if (!fit) return { filtered, matched: false };
        const lag = fit.taps[0].lag;
        const agrees = this.candidate?.end === end - frame.length && Math.abs(this.candidate.lag - lag) <= 3;
        this.candidate = fit.error < tolerance && energy - fit.error > 0.4 * energy ? { end, lag } : null;
        // One coincident vowel is weak evidence. Accept a looser fit only
        // after confirming a delay, then expire that evidence after 320 ms.
        const needed = this.path ? 0.72 : agrees ? 0.84 : 0.88;
        if (energy - fit.error < needed * signal) {
          return { filtered, matched: false };
        }
        if (fit.error > tolerance) {
          if (fit.error < 0.12 * energy) return { filtered: fit.residual, matched: false, uncertain: true };
          return { filtered, matched: false };
        }
        this.path = fit.taps;
        this.echoUntil = now + 0.32;
        return { filtered: fit.residual, matched: true };
      }
    }

    // Inline AudioWorklet emitting 512-sample (32ms @ 16kHz) mono PCM frames off the main thread.
    const CALL_PCM_WORKLET = "class DotsCallPcm extends AudioWorkletProcessor{constructor(){super();this.port.onmessage=e=>{if(e.data==='stop')this.stopped=true};this.size=512;this.buf=new Float32Array(this.size);this.used=0}process(inputs){if(this.stopped)return false;const inp=inputs[0];if(inp&&inp.length){const ch=inp.length,len=inp[0].length;for(let i=0;i<len;i++){let s=0;for(let c=0;c<ch;c++)s+=inp[c][i];this.buf[this.used++]=s/ch;if(this.used===this.size){this.port.postMessage(this.buf,[this.buf.buffer]);this.buf=new Float32Array(this.size);this.used=0}}}return true}}registerProcessor('dots-call-pcm',DotsCallPcm);";

    const PREFERRED_WEBSPEECH_VOICES = {
      ru: ['milena', 'yuri', 'katya', 'google русский', 'irina', 'pavel', 'elena'],
      en: ['samantha', 'daniel', 'karen', 'alex', 'google us english', 'moira', 'tessa'],
    };

    /**
     * Double-Buffered Web Audio TTS Playback Engine with 15 ms click-free barge-in fade-out,
     * 120 ms two-tone amendment chime (440 Hz -> 554 Hz @ -20 dBFS), and deterministic Web Speech fallback.
     */
    class CallPlaybackEngine {
      constructor({ audioContext = null, env = globalThis, onSpeakingChange = () => {}, onVoiceResult = () => {}, onVoiceOutput = () => {}, onPlaybackIssue = () => {}, onLevel = () => {} } = {}) {
        this.env = env;
        this.audioContext = null;
        this._ownsContext = false;
        this.onSpeakingChange = onSpeakingChange;
        this.onVoiceResult = onVoiceResult;
        this.onVoiceOutput = onVoiceOutput;
        this.onPlaybackIssue = onPlaybackIssue;
        this._graphTimer = null;
        this._lastPacket = -1;
        this._droppedTurns = new Set();
        this._outputTimer = null;
        this._output = null;
        this.onLevel = onLevel;
        this.clock = new PlaybackClock();
        this.masterGain = null;
        this.analyser = null;
        this.levelBuf = null;
        this.activeSources = new Set();
        this._queuedOutputs = new Map();
        this.echo = new CallPlaybackReference();
        this._pendingUtterances = new Set();
        this._playbackGen = 0;
        this._pendingStopFn = null;
        this._speechVoice = null;
        this._speechLang = null;
        this._voiceEpoch = -1;
        this._waitingForVoices = [];
        this._voiceWaitTimer = null;
        this._utteranceTimers = new Map();
        this._voicesListener = null;
        this.nextPlayTime = 0;
        this.isSpeaking = false;
        this.fadeResetTimer = null;
        this._clockMode = null;
        this._lastPlayedTurnId = null;

        if (audioContext) this.attachContext(audioContext);
        if (this.env.speechSynthesis && typeof this.env.speechSynthesis.addEventListener === 'function') {
          this._voicesListener = () => {
            if (this._waitingForVoices.length && this._getSpeechVoices().length) this._releaseSpeechQueue();
          };
          try {
            this.env.speechSynthesis.addEventListener('voiceschanged', this._voicesListener);
          } catch {}
        }
      }

      speechIdentity() {
        return { voice: this._speechVoice, lang: this._speechLang, epoch: this._voiceEpoch };
      }

      hasWindowSpeech() {
        for (const item of this._queuedOutputs.values()) if (item.visual) return true;
        return this._waitingForVoices.some(chunk => chunk.visual);
      }

      restoreSpeechIdentity(identity, resumedEpoch) {
        // Chat increments the server epoch exactly once. A second increment
        // means an explicit voice switch/retry and must not restore the old one.
        if (!identity?.voice || !Number.isSafeInteger(resumedEpoch) || identity.epoch + 1 !== resumedEpoch) return;
        this._speechVoice = identity.voice;
        this._speechLang = identity.lang;
        this._voiceEpoch = resumedEpoch;
      }

      noteEndpoint(turnId, endpointAt, endpointMs) {
        clearTimeout(this._outputTimer);
        this._output = Number.isFinite(endpointAt) && Number.isSafeInteger(endpointMs)
          ? { turnId, endpointMs, lastVoiceAt: endpointAt - endpointMs } : null;
      }

      _reportOutput(seq, failed = false) {
        const sample = this._output;
        if (!sample || !Number.isSafeInteger(seq) || seq !== sample.playbackSeq) return;
        this._output = null;
        clearTimeout(this._outputTimer);
        const { turnId, voiceEpoch, playbackSeq, endpointMs, receivedMs } = sample;
        try {
          this.onVoiceOutput({ turnId, voiceEpoch, playbackSeq, endpointMs, receivedMs,
            ...(failed ? { failed:true } : { startedMs: Math.round(callMonotonicMs() - sample.lastVoiceAt) }) });
        } catch {}
      }

      _observePcmStart(ctx, startAt, seq) {
        if (this._output?.playbackSeq !== seq || !Number.isSafeInteger(seq)) return;
        // source.start() schedules a future graph time. Never confirm playback
        // solely because a buffer was queued, especially in a suspended tab.
        const until = callMonotonicMs() + 5000;
        const check = () => {
          if (this._output?.playbackSeq !== seq) return;
          if (ctx.state === 'running' && ctx.currentTime >= startAt) this._reportOutput(seq);
          else if (ctx.state === 'closed' || callMonotonicMs() >= until) this._reportOutput(seq, true);
          else this._outputTimer = setTimeout(check, ctx.state === 'running' ? 16 : 120);
        };
        check();
      }

      _getSpeechVoices() {
        try { return Array.from(this.env.speechSynthesis?.getVoices?.() ?? []); }
        catch { return []; }
      }

      _releaseSpeechQueue() {
        clearTimeout(this._voiceWaitTimer);
        this._voiceWaitTimer = null;
        const generation = this._playbackGen;
        for (const chunk of this._waitingForVoices.splice(0)) {
          if (generation !== this._playbackGen) break;
          this.enqueueChunk(chunk, true);
        }
      }

      _selectWebSpeechVoice(voices, targetLang, requestedVoice, localOnly, voiceExplicit) {
        const eligible = voices.filter(v => !localOnly || v.localService === true);
        // Keep one identity, including on English terms in a Russian call. The OS
        // may rebuild voice objects or reorder them after a voiceschanged event.
        const pinned = this._speechVoice;
        if (pinned) {
          return eligible.find(v => (pinned.voiceURI ? v.voiceURI === pinned.voiceURI :
            v.name === pinned.name && v.lang === pinned.lang)) ?? null;
        }
        const language = /^en/i.test(targetLang) ? 'en' : 'ru';
        const prefs = PREFERRED_WEBSPEECH_VOICES[language];
        const requested = String(requestedVoice ?? '').trim().toLowerCase();
        const explicit = voiceExplicit !== false && requested && !['default', 'system-default'].includes(requested);
        const candidates = eligible.filter(v => String(v.lang).toLowerCase().split(/[-_]/)[0] === language);
        const rank = v => {
          const name = String(v.name ?? '').toLowerCase();
          const uri = String(v.voiceURI ?? '').toLowerCase();
          const quality = /premium|премиум/.test(name + uri) ? 300 :
            /enhanced|neural|natural|улучшенн/.test(name + uri) ? 200 : 0;
          const preferred = prefs.findIndex(key => name.includes(key));
          const requestedRank = explicit && (name === requested || uri === requested) ? 5000 :
            explicit && name.includes(requested) ? 3000 : 0;
          return requestedRank + (v.localService ? 1000 : 0) + quality +
            (preferred < 0 ? 0 : 50 - preferred) + (v.default ? 0.1 : 0);
        };
        candidates.sort((a, b) => rank(b) - rank(a) ||
          String(a.voiceURI || a.name).localeCompare(String(b.voiceURI || b.name)));
        this._speechVoice = candidates[0] ?? null;
        return this._speechVoice;
      }

      _flushPendingFadeStop() {
        clearTimeout(this.fadeResetTimer);
        this.fadeResetTimer = null;
        if (typeof this._pendingStopFn === 'function') {
          const fn = this._pendingStopFn;
          this._pendingStopFn = null;
          fn();
        }
      }

      _nowSec() {
        const hasCtxTime = this.audioContext && typeof this.audioContext.currentTime === 'number' && Number.isFinite(this.audioContext.currentTime);
        const nextMode = hasCtxTime ? 'ctx' : 'perf';
        if (this._clockMode && this._clockMode !== nextMode) {
          this.clock.reset();
          this.nextPlayTime = 0;
        }
        this._clockMode = nextMode;
        if (hasCtxTime) return this.audioContext.currentTime;
        if (this.env.performance && typeof this.env.performance.now === 'function') {
          return this.env.performance.now() / 1000;
        }
        return Date.now() / 1000;
      }

      attachContext(ctx) {
        if (!ctx || this.audioContext === ctx) return;
        const prevCtx = this.audioContext;
        const prevOwned = this._ownsContext;
        try { this.masterGain?.disconnect(); } catch {}
        try { this.analyser?.disconnect(); } catch {}
        if (prevOwned && prevCtx && prevCtx.state !== 'closed') {
          void prevCtx.close?.().catch(() => {});
        }
        this._ownsContext = false;
        if (this._clockMode === 'perf') {
          this.clock.reset();
          this.nextPlayTime = 0;
        }
        this.audioContext = ctx;
        this._clockMode = typeof ctx.currentTime === 'number' ? 'ctx' : this._clockMode;
        this.masterGain = ctx.createGain();
        this.masterGain.gain.value = 1;
        this.analyser = ctx.createAnalyser?.() ?? null;
        if (this.analyser) {
          this.analyser.fftSize = 512;
          this.levelBuf = new Float32Array(this.analyser.fftSize);
          this.masterGain.connect(this.analyser);
          this.analyser.connect(ctx.destination);
        } else {
          this.masterGain.connect(ctx.destination);
        }
      }

      ensureContext({ reopen = false } = {}) {
        if (this._disposed) return null;
        if (!this.audioContext || (reopen && this._ownsContext && this.audioContext.state === 'closed')) {
          if (this.activeSources.size) this._failPlayback(this._lastPlayedTurnId);
          const Ctx = this.env.AudioContext || this.env.webkitAudioContext;
          if (!Ctx) return null;
          const ctx = new Ctx();
          try { this.attachContext(ctx); }
          catch (error) {
            this.audioContext = null;
            try { void ctx.close?.().catch(() => {}); } catch {}
            throw error;
          }
          this._ownsContext = true;
        }
        if (this.audioContext?.state === 'suspended') {
          void this.audioContext.resume?.().catch(() => {});
        }
        return this.audioContext;
      }

      _setSpeaking(flag, endedTurnId = null, meta = {}) {
        if (this.isSpeaking === flag) return;
        this.isSpeaking = flag;
        try { this.onSpeakingChange(flag, endedTurnId, meta); } catch {}
      }

      acceptsPacket(chunk) {
        const epoch = Number.isSafeInteger(chunk?.voiceEpoch) ? chunk.voiceEpoch : 0;
        if (epoch !== this._voiceEpoch) return epoch > this._voiceEpoch;
        if (this._droppedTurns.has(chunk.turnId)) return false;
        return !Number.isSafeInteger(chunk.playbackSeq) || chunk.playbackSeq > this._lastPacket;
      }

      _dropOutput(turnId) {
        if (!turnId) return;
        this._droppedTurns.add(turnId);
        if (this._droppedTurns.size > 64) this._droppedTurns.delete(this._droppedTurns.values().next().value);
      }

      _failPlayback(turnId, { browserVoice = false } = {}) {
        if (this._droppedTurns.has(turnId)) return;
        this._dropOutput(turnId);
        this._reportOutput(this._output?.playbackSeq, true);
        this.stopImmediate({ discardQueue:true });
        // A suspended graph cannot execute a fade. Never leave buffered
        // speech queued for the next resume or the next device.
        this._flushPendingFadeStop();
        const voiceEpoch = this._voiceEpoch;
        if (browserVoice) this.onVoiceResult({ turnId, voiceEpoch, ok:false });
        try { this.onPlaybackIssue({ turnId, voiceEpoch, playbackSeq:this._lastPacket }, { browserVoice }); } catch {}
      }

      _watchGraph(ctx) {
        if (this._graphTimer != null || typeof setTimeout !== 'function') return;
        const generation = this._playbackGen;
        let graphTime = ctx.currentTime, advancedAt = callMonotonicMs();
        const check = () => {
          if (generation !== this._playbackGen || ctx !== this.audioContext) return;
          this._graphTimer = null;
          if (!this.activeSources.size) return;
          const current = ctx.currentTime, now = callMonotonicMs();
          if (current > graphTime) { graphTime = current; advancedAt = now; }
          // Check actual graph progress, never the gap between packets.
          // New packets must not reset a stuck device's deadline.
          if (ctx.state === 'closed' || now - advancedAt >= 3000 || current > this.nextPlayTime + 2) {
            this._failPlayback(this._lastPlayedTurnId);
            return;
          }
          this._graphTimer = setTimeout(check, 500);
          this._graphTimer?.unref?.();
        };
        this._graphTimer = setTimeout(check, 500);
        this._graphTimer?.unref?.();
      }

      enqueueChunk(chunk, voicesWaited = false) {
        if (this._disposed || !chunk || typeof chunk !== 'object') return;
        const {
          turnId = null,
          clauseIndex = 0,
          text = '',
          charStart,
          charEnd,
          sampleRate = 24000,
          pcm16Base64 = null,
          audioBase64 = null,
          format = null,
          lang = null,
          voice = null,
          rate: speechRate = null,
          fallbackSpeechText = null,
          engineId = null,
        } = chunk;
        const rawPcmBase64 = pcm16Base64 ?? audioBase64 ?? null;
        const epoch = Number.isSafeInteger(chunk.voiceEpoch) ? chunk.voiceEpoch : 0;
        if (epoch < this._voiceEpoch || (!voicesWaited && !this.acceptsPacket(chunk))) return;
        if (epoch > this._voiceEpoch) {
          if (this._voiceEpoch >= 0) {
            const next = this._output;
            this.stopImmediate();
            if (next?.turnId === turnId && next.receivedMs == null) this._output = next;
          }
          this._voiceEpoch = epoch;
          this._lastPacket = -1;
          this._droppedTurns.clear();
          this._speechVoice = null;
          this._speechLang = null;
        }

        if (!voicesWaited && Number.isSafeInteger(chunk.playbackSeq)) this._lastPacket = chunk.playbackSeq;
        const measure = this._output;
        if (measure && measure.turnId === turnId && !chunk.visual && !chunk.isAmendment &&
            chunk.measureOutput === true && measure.receivedMs == null) {
          measure.voiceEpoch = epoch;
          measure.playbackSeq = chunk.playbackSeq;
          measure.receivedMs = Math.round(callMonotonicMs() - measure.lastVoiceAt);
        }

        // Browser Web Speech fallback when engine is browser-webspeech, format is webspeech_directive, or fallbackSpeechText provided without PCM
        if (
          (!rawPcmBase64 && fallbackSpeechText)
          || ((engineId === 'browser-webspeech' || format === 'webspeech_directive') && (fallbackSpeechText || text))
        ) {
          const spokenStr = String(fallbackSpeechText || text || '').trim();
          if (spokenStr && this.env.speechSynthesis && typeof this.env.SpeechSynthesisUtterance === 'function') {
            const canList = typeof this.env.speechSynthesis.getVoices === 'function';
            const voices = this._getSpeechVoices();
            // Safari/Chromium may populate the list asynchronously. Never speak
            // the first clause in an arbitrary default while waiting for it.
            if (canList && !voicesWaited && (!voices.length || this._waitingForVoices.length)) {
              this._waitingForVoices.push(chunk);
              if (voices.length) this._releaseSpeechQueue();
              else if (!this._voiceWaitTimer) this._voiceWaitTimer = setTimeout(() => this._releaseSpeechQueue(), 400);
              return;
            }
            const target = this._speechLang || lang || (/[А-Яа-яЁё]/u.test(spokenStr) ? 'ru-RU' : 'en-US');
            const selectedVoice = this._selectWebSpeechVoice(voices, target, voice, chunk.localOnly, chunk.voiceExplicit);
            if (!selectedVoice && (canList || chunk.localOnly || this._speechVoice)) {
              return this._failPlayback(turnId, { browserVoice:true });
            }
            this._speechLang = selectedVoice?.lang || target;
            this._flushPendingFadeStop();
            const now = this._nowSec();
            const estDuration = Math.max(0.4, spokenStr.length * 0.065);
            const startAt = Math.max(now, this.nextPlayTime);
            this.nextPlayTime = startAt + estDuration;
            this._lastPlayedTurnId = turnId ?? this._lastPlayedTurnId;
            this.clock.scheduleSegment({ turnId, clauseIndex, text: spokenStr, charStart, charEnd, startTimeSec: startAt, durationSec: estDuration });
            const utt = new this.env.SpeechSynthesisUtterance(spokenStr);
            utt.lang = this._speechLang;
            if (selectedVoice) utt.voice = selectedVoice;
            if (Number.isFinite(Number(speechRate)) && Number(speechRate) > 0) {
              utt.rate = Math.max(0.5, Math.min(2.0, Number(speechRate)));
            }

            const gen = this._playbackGen;
            this._pendingUtterances.add(utt);
            this._queuedOutputs.set(utt, { turnId, visual:chunk.visual });
            const finishUtterance = () => {
              if (gen !== this._playbackGen || !this._pendingUtterances.has(utt)) return;
              this._pendingUtterances.delete(utt);
              this._queuedOutputs.delete(utt);
              clearTimeout(this._utteranceTimers.get(utt));
              this._utteranceTimers.delete(utt);
              if (this._pendingUtterances.size === 0 && this.activeSources.size === 0) {
                const finished = turnId ?? this.clock.turnId ?? this._lastPlayedTurnId;
                this.lastDrain = this.clock.computeSpokenAt(Infinity);
                this.clock.reset();
                this.nextPlayTime = 0;
                this._setSpeaking(false, finished, { interrupted: false });
              }
            };
            utt.onstart = () => {
              if (gen !== this._playbackGen || !this._pendingUtterances.has(utt)) return;
              this._reportOutput(chunk.playbackSeq);
              this._setSpeaking(true, null, {});
            };
            const settle = ok => {
              if (gen !== this._playbackGen || !this._pendingUtterances.has(utt)) return;
              // Keep the failed utterance registered through cancellation.
              // Even a single timed-out utterance can still start on the OS.
              if (!ok) return this._failPlayback(turnId, { browserVoice:true });
              this.onVoiceResult({turnId, voiceEpoch:chunk.voiceEpoch, ok, voice:selectedVoice?.name || null,
                mapped: Boolean(selectedVoice && chunk.voiceExplicit !== false && voice && !['default','system-default',selectedVoice.name,selectedVoice.voiceURI].includes(voice))});
              finishUtterance();
            };
            // Some browser engines omit both callbacks after a device fault.
            // Stop the whole pending queue if a clause times out, never swap.
            this._utteranceTimers.set(utt, setTimeout(() => settle(false),
              5000 + 1000 * (startAt - now + 2.5 * estDuration / (utt.rate || 1))));
            utt.onend = () => settle(true);
            utt.onerror = () => settle(false);
            this._setSpeaking(true, null, {});
            try { this.env.speechSynthesis.speak(utt); } catch { settle(false); }
          } else {
            this._failPlayback(turnId, { browserVoice:true });
          }
          return;
        }

        if (!rawPcmBase64) return;
        let ctx;
        try { ctx = this.ensureContext(); } catch { return this._failPlayback(turnId); }
        if (!ctx || !this.masterGain || ctx.state === 'closed') return this._failPlayback(turnId);

        // Immediately stop any fading sources from a prior barge-in so old audio NEVER overlaps new PCM!
        this._flushPendingFadeStop();
        const now = this._nowSec();
        if (this.masterGain.gain.value < 0.99) {
          this.masterGain.gain.cancelScheduledValues?.(now);
          this.masterGain.gain.setValueAtTime?.(1, now);
        }

        const samples = pcm16Base64ToFloat32(rawPcmBase64, this.env);
        if (!samples.length) return this._reportOutput(chunk.playbackSeq, true);

        const rate = Number(sampleRate) || 24000;
        if (this.activeSources.size >= 8192 || Math.max(0, this.nextPlayTime - now) + samples.length / rate > CALL_AUDIO_AHEAD_SEC) {
          return this._failPlayback(turnId);
        }
        let audioBuf, source;
        try {
          audioBuf = ctx.createBuffer(1, samples.length, rate);
          audioBuf.getChannelData(0).set(samples);
          source = ctx.createBufferSource();
          source.buffer = audioBuf;
          source.connect(this.masterGain);
        } catch {
          try { source?.disconnect(); } catch {}
          return this._failPlayback(turnId);
        }

        const startAt = Math.max(now + 0.015, this.nextPlayTime);
        this.nextPlayTime = startAt + audioBuf.duration;
        this.echo.schedule(samples, rate, startAt, now);
        this._lastPlayedTurnId = turnId ?? this._lastPlayedTurnId;

        this.clock.scheduleSegment({
          turnId,
          clauseIndex,
          text,
          charStart,
          charEnd,
          startTimeSec: startAt,
          durationSec: audioBuf.duration,
          nowSec: now,
          clauseComplete: chunk.clauseComplete ?? chunk.isFinalClause ?? chunk.clauseFinal ?? true,
          expectedDurationSec: chunk.expectedDurationSec ?? chunk.expectedTotalSec,
          totalChars: chunk.totalChars,
          chunkChars: chunk.chunkChars,
          pcmSampleCount: samples.length,
          sampleRate: rate,
        });

        const gen = this._playbackGen;
        this.activeSources.add(source);
        this._queuedOutputs.set(source, { turnId, visual:chunk.visual });
        this._setSpeaking(true, null, {});
        source.onended = () => {
          try { source.disconnect(); } catch {}
          this.activeSources.delete(source);
          this._queuedOutputs.delete(source);
          if (gen !== this._playbackGen) return;
          // A short packet can finish before the first graph poll.
          if (chunk.measureOutput && ctx.state === 'running' && ctx.currentTime >= startAt) this._reportOutput(chunk.playbackSeq);
          if (this.activeSources.size === 0 && this._pendingUtterances.size === 0) {
            clearTimeout(this._graphTimer);
            this._graphTimer = null;
            const finished = this.clock.turnId ?? this._lastPlayedTurnId;
            this.lastDrain = this.clock.computeSpokenAt(Infinity);
            this.nextPlayTime = 0;
            this.clock.reset();
            this._setSpeaking(false, finished, { interrupted: false });
          }
        };
        try { source.start(startAt); } catch { this._failPlayback(turnId); return; }
        this._watchGraph(ctx);
        if (chunk.measureOutput) this._observePcmStart(ctx, startAt, chunk.playbackSeq);
      }

      /**
       * Instant barge-in stop: 15 ms linear ramp fade-out + stop all queued sources + exact PlaybackClock offset!
       * Invalidates playback generation immediately so stale onended/onerror callbacks can NEVER fire!
       */
      stopImmediate({ discardQueue = false } = {}) {
        const now = this._nowSec();
        const waitingId = this._waitingForVoices[0]?.turnId;
        const position = this.clock.turnId ? this.clock.computeSpokenAt(now)
          : this.lastDrain && (!waitingId || waitingId === this.lastDrain.turnId) ? this.lastDrain
          : { turnId: waitingId ?? null, spokenCharOffset: 0, spokenText: '', unspokenTail: '' };

        this.echo.clear();
        clearTimeout(this._graphTimer);
        this._graphTimer = null;
        clearTimeout(this._outputTimer);
        this._output = null;
        // Bump generation immediately to neutralize all stale callbacks
        this._playbackGen += 1;

        // Flush any already-fading sources from a previous stopImmediate before replacing
        this._flushPendingFadeStop();

        for (const utt of this._pendingUtterances) {
          try { utt.onstart = null; utt.onend = null; utt.onerror = null; } catch {}
        }
        const wasUsingSpeech = this.isSpeaking || this._pendingUtterances.size > 0;
        this._pendingUtterances.clear();
        // A queue can span more than one turn. After an output failure or
        // revocation of window sharing, late packets must not revive it.
        if (discardQueue) {
          for (const item of this._queuedOutputs.values()) this._dropOutput(item.turnId);
          for (const item of this._waitingForVoices) this._dropOutput(item.turnId);
        }
        this._queuedOutputs.clear();
        for (const timer of this._utteranceTimers.values()) clearTimeout(timer);
        this._utteranceTimers.clear();
        clearTimeout(this._voiceWaitTimer);
        this._voiceWaitTimer = null;
        this._waitingForVoices.length = 0;

        if (this.audioContext && this.masterGain) {
          try {
            this.masterGain.gain.cancelScheduledValues?.(now);
            this.masterGain.gain.setValueAtTime?.(this.masterGain.gain.value, now);
            this.masterGain.gain.linearRampToValueAtTime?.(0, now + 0.015);
          } catch {}
        }

        const sources = [...this.activeSources];
        this.activeSources.clear();
        for (const src of sources) {
          try { src.onended = null; } catch {}
        }
        const stopAll = () => {
          this._pendingStopFn = null;
          for (const src of sources) {
            try { src.onended = null; src.stop(); } catch {}
            try { src.disconnect(); } catch {}
          }
          if (this.audioContext && this.masterGain) {
            const t = this.audioContext.currentTime;
            try {
              this.masterGain.gain.cancelScheduledValues?.(t);
              this.masterGain.gain.setValueAtTime?.(1, t);
            } catch {}
          }
        };

        if (sources.length > 0 && typeof setTimeout === 'function') {
          this._pendingStopFn = stopAll;
          this.fadeResetTimer = setTimeout(stopAll, 16);
        } else {
          stopAll();
        }

        if (wasUsingSpeech) {
          try { this.env.speechSynthesis?.cancel?.(); } catch {}
        }
        const interruptedTurn = position?.turnId ?? this._lastPlayedTurnId;
        this.nextPlayTime = 0;
        this.clock.reset();
        this.lastDrain = null;
        this._setSpeaking(false, interruptedTurn, { interrupted: true });
        return position;
      }

      /**
       * Gentle 120 ms two-tone Web Audio chime (440 Hz -> 554.37 Hz, -20 dBFS = gain 0.1)
       * when Deep Brain SpokenAmendment arrives.
       */
      playAmendmentChime() {
        const ctx = this.ensureContext();
        if (!ctx || typeof ctx.createOscillator !== 'function') return false;
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(440, now);
        osc.frequency.setValueAtTime(554.37, now + 0.06);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(0.1, now + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.125);
        return true;
      }

      getLevel() {
        if (!this.isSpeaking || !this.analyser || !this.levelBuf) return 0;
        try {
          this.analyser.getFloatTimeDomainData(this.levelBuf);
          return levelFromRms(computeRms(this.levelBuf));
        } catch {
          return 0;
        }
      }

      dispose() {
        this._disposed = true;
        this.stopImmediate();
        this._flushPendingFadeStop();
        if (this._voicesListener && this.env.speechSynthesis && typeof this.env.speechSynthesis.removeEventListener === 'function') {
          try { this.env.speechSynthesis.removeEventListener('voiceschanged', this._voicesListener); } catch {}
        }
        this._voicesListener = null;
        this._speechVoice = null;
        this._speechLang = null;
        try { this.masterGain?.disconnect(); } catch {}
        try { this.analyser?.disconnect(); } catch {}
        if (this._ownsContext && this.audioContext && this.audioContext.state !== 'closed') {
          void this.audioContext.close?.().catch(() => {});
        }
        this._ownsContext = false;
        this.masterGain = null;
        this.analyser = null;
        this.audioContext = null;
      }
    }

    /**
     * Full-Duplex Web Audio Microphone Pipeline with Chromium AEC3, inline-Blob 512-sample
     * AudioWorkletProcessor (plus ScriptProcessor fallback), BargeInVadDetector, and DualHorizonSegmenter.
     */
    class CallAudioPipeline {
      constructor({
        env = globalThis,
        playbackEngine = null,
        onSegment = () => {},
        onBargeIn = () => {},
        onSpeechChange = () => {},
        onMicLevel = () => {},
        onMicrophoneChange = () => {},
        deviceId = readCallMicrophone(env),
      } = {}) {
        this.env = env;
        this.playbackEngine = playbackEngine;
        this.onSegment = onSegment;
        this.onBargeIn = onBargeIn;
        this.onSpeechChange = onSpeechChange;
        this.hasFloor = false;
        this.onMicLevel = onMicLevel;
        this.onMicrophoneChange = onMicrophoneChange;
        this.deviceId = deviceId;
        this.inputs = [];
        this.status = 'idle';
        this._scan = 0;
        this._deviceChange = () => void this.refreshDevices(true);
        this._ended = () => {
          // Keep the utterance briefly, but only the system route may
          // immediately open another device without an explicit selection.
          this._releaseInput({ switching: true });
          this._notify('missing');
          void this.refreshDevices(!this.deviceId);
        };
        this._trackState = () => {
          if (this.context?.state === 'closed') {
            this._detachContext();
            if (this.track) {
              this._releaseInput({ switching: true });
              this._notify('unavailable');
            }
            return;
          }
          if (!this.track) return;
          this._expireInputIfNeeded();
          if (this.track.muted) {
            this._clearAudio();
            this._notify('interrupted');
          } else if (this._graphPaused()) {
            // External audio interruptions can stop graph callbacks while
            // leaving the microphone track live and unmuted.
            if (this.processor) this._armInputTimeout();
            this.onMicLevel(0);
            this._notify('interrupted');
          } else if (this.active && !this.processor && !this.muted && !this.onHold) {
            this._syncInput();
          } else if (this.active) {
            this._cancelInputTimeout();
            this._notify('ready');
          }
        };

        this.vad = new BargeInVadDetector({ speakingMarginDb: 12, speakingMinDb: -33 });
        this.segmenter = new DualHorizonSegmenter({
          // Accept a short "stop" or a quiet headset without accepting a 2-frame click.
          minVoicedFrames: 4, minPeakRms: 0.011, partialHorizonMs: 1200, preRollFrames: 8, probePauses: true,
        });
        this.muted = false;
        this.onHold = false;
        this.isBotSpeaking = false;
        this.botStoppedAtMs = 0;
        this.postSpeechGuardMs = 260;
        this.echoTail = null;
        this.pcmBarge = false;
        this.bargeInActive = false;
        this.active = false;
        this._disposed = false;
        this._startToken = 0;
        this.rate = 16000;
        this.remainder = new Float32Array(0);
        this._resampleWeight = 0;
        this._resampleSum = 0;
      }

      setMuted(flag) {
        if (this.muted === Boolean(flag)) return;
        this.muted = Boolean(flag);
        this._syncInput();
      }

      _setFloor(active) {
        if (active === this.hasFloor) return;
        this.hasFloor = active;
        try { this.onSpeechChange(active); } catch {}
      }

      flushSegment() {
        this._expireInputIfNeeded();
        const seg = this.segmenter.flush();
        this._setFloor(false);
        if (!seg) return null;
        const wavBytes = encodeWave16k(seg.samples, 16000);
        const audioBase64 = bytesToBase64(wavBytes, this.env);
        const payload = {
          turnId: seg.turnId,
          seq: seg.seq,
          isPartial: seg.isPartial,
          audioBase64,
          wavBytes,
        };
        try { this.onSegment(payload); } catch {}
        return payload;
      }

      setHold(flag, { flush = false } = {}) {
        const next = Boolean(flag);
        if (next && flush) {
          this.flushSegment();
        }
        if (next === this.onHold) return;
        this.onHold = next;
        this._syncInput();
      }

      setBotSpeaking(flag, meta = {}) {
        const next = Boolean(flag);
        if (this.isBotSpeaking && !next) {
          if (meta?.interrupted) {
            // Barge-in interrupted playback: do NOT arm 260ms echo-tail suppression or wipe VAD streak,
            // so the user's opening barge-in words are captured cleanly with zero clipping!
            this.botStoppedAtMs = 0;
          } else {
            this.botStoppedAtMs = Date.now();
            this.echoTail = null;
            this.pcmBarge = false;
            this.bargeInActive = false;
            this.vad.resetTurn();
          }
        } else if (!this.isBotSpeaking && next) {
          // Playback can arrive in the middle of input (e.g. a delayed clause).
          // Keep the entire utterance, including its initial consonants.
          this.echoTail = null;
          this.pcmBarge = false;
          this.bargeInActive = false;
          this.vad.resetTurn();
        }
        this.isBotSpeaking = next;
      }

      _notify(status = this.status) {
        this.status = status;
        if (this._disposed) return;
        this.onMicrophoneChange({
          inputs: this.inputs, selected: this.deviceId, activeLabel: this.track?.label || '',
          status: this.muted || this.onHold ? 'paused' : status,
        });
      }

      async refreshDevices(changed = false) {
        // A post-permission refresh can supersede an in-flight devicechange.
        // Transfer the event to the newest scan instead of silently losing it.
        this._deviceChangePending ||= changed;
        const scan = ++this._scan;
        const devices = await listCallMicrophones(this.env.navigator?.mediaDevices);
        if (scan !== this._scan || this._disposed) return;
        if (!devices) return;
        changed = this._deviceChangePending;
        this._deviceChangePending = false;
        const { inputs, systemDefault } = devices;
        const previousDefault = this._systemDefault;
        this._systemDefault = systemDefault;
        let actualId;
        try { actualId = this.track?.getSettings?.().deviceId; } catch {}
        const previousId = this.deviceId || actualId;
        const removed = this.inputs.some(input => input.id === previousId) && !inputs.some(input => input.id === previousId);
        this.inputs = inputs;
        const found = inputs.some(input => input.id === this.deviceId);
        // Never interpret hidden labels before permission as a removal.
        // Only the system route may follow a different physical device.
        const lostRoute = removed || (this.deviceId ? actualId && actualId !== this.deviceId
          : previousDefault && previousDefault !== systemDefault);
        if (changed && lostRoute && (this.stream || this.status === 'pending')) {
          if (!this.stream) {
            // Wait even across unplug/replug. An outstanding request can
            // still be denied, in which case we must not prompt again.
            this._routeChanged = true;
            this._notify();
            return;
          }
          if (!this.deviceId && systemDefault) {
            void this.start({ restart: true }).catch(() => {});
            return;
          }
          // A driver may temporarily enumerate zero inputs between routes.
          this._releaseInput({ switching: true });
          this._notify('missing');
          return;
        }
        if (changed && this.status === 'missing' && (this.deviceId ? found : systemDefault)) {
          void this.start({ restart: true }).catch(() => {});
          return;
        }
        this._notify();
      }

      selectMicrophone(deviceId) {
        if (this._disposed) return Promise.resolve(false);
        this.deviceId = deviceId;
        saveCallMicrophone(deviceId, this.env);
        return this.start({ restart: true });
      }

      _hasReplacement() {
        return this._routeChanged && (this.deviceId
          ? this.inputs.some(input => input.id === this.deviceId) : Boolean(this._systemDefault));
      }

      _graphPaused() {
        return this.context?.state === 'suspended' || this.context?.state === 'interrupted';
      }

      async retryInput() {
        if (!this.track || !this._graphPaused()) return this.start({ restart:true });
        // Resume directly on the user gesture, without a new permission
        // request or replacing the track shared by the current utterance.
        const token = this._startToken;
        try { await this.context.resume(); } catch {}
        if (token !== this._startToken || this._disposed) return false;
        this._trackState();
        return this.active && this.status === 'ready';
      }

      async start({ restart = false } = {}) {
        if (this._disposed) return false;
        if (this.active && !restart) return true;
        this._releaseInput({ switching: restart });
        const token = this._startToken;
        const current = () => !this._disposed && token === this._startToken;
        const media = this.env.navigator?.mediaDevices;
        media?.addEventListener?.('devicechange', this._deviceChange);
        void this.refreshDevices();
        if (this.muted || this.onHold) {
          this._notify('deferred');
          return false;
        }
        this._notify('pending');
        try {
          const AudioCtx = this.env.AudioContext || this.env.webkitAudioContext;
          if (!media?.getUserMedia || !AudioCtx) throw new Error('Microphone capture unavailable');
          const stream = await media.getUserMedia({
            audio: {
              channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
              ...(this.deviceId ? { deviceId: { exact: this.deviceId } } : {}),
            },
            video: false,
          });
          if (!current()) {
            for (const track of stream.getTracks()) {
              try { track.stop(); } catch {}
            }
            return false;
          }
          this.stream = stream;
          if (this._routeChanged) {
            if (this._hasReplacement()) return this.start({ restart: true });
            this._releaseInput({ switching: true });
            this._notify('missing');
            return false;
          }
          this.track = stream.getAudioTracks?.()[0] ?? stream.getTracks()[0];
          const track = this.track;
          const actualId = track?.getSettings?.().deviceId;
          if (!track || track.readyState === 'ended' || (this.deviceId && actualId && actualId !== this.deviceId)) {
            throw Object.assign(new Error('Selected microphone unavailable'), { name: 'NotFoundError' });
          }
          track.enabled = false;
          track.addEventListener?.('ended', this._ended);
          track.addEventListener?.('mute', this._trackState);
          track.addEventListener?.('unmute', this._trackState);

          // Use the playback context at its native rate. Changing an input
          // must never close a playing TTS stream or reset its playback clock.
          if (this.context?.state === 'closed') this._detachContext();
          if (!this.context) {
            const shared = this.playbackEngine?.ensureContext?.({ reopen:true });
            this.context = shared || new AudioCtx();
            this._ownsContext = !shared;
            this.context.addEventListener?.('statechange', this._trackState);
          }
          const ctx = this.context;
          this.rate = ctx.sampleRate || 16000;
          if (!Number.isFinite(this.rate) || this.rate < 8000 || this.rate > 384000) throw new Error('Invalid audio rate');
          this.source = ctx.createMediaStreamSource(stream);
          this.sink = ctx.createGain();
          this.sink.gain.value = 0;
          this.sink.connect(ctx.destination);
          this._workletReady ??= this._loadWorklet(ctx);
          const useWorklet = await this._workletReady;
          if (!current()) return false;
          this._useWorklet = useWorklet;
          if (this._graphPaused()) {
            this._notify('interrupted');
            await ctx.resume();
          }
          if (!current()) return false;
          this.active = true;
          this._syncInput();
          void this.refreshDevices();
          return this.active;
        } catch (error) {
          if (!current()) return false;
          const denied = ['NotAllowedError', 'SecurityError'].includes(error?.name);
          const switching = this._routeChanged || (!this.deviceId && (restart || this._deviceChangePending));
          const missing = ['NotFoundError', 'OverconstrainedError'].includes(error?.name)
            || (switching && ['NotReadableError', 'AbortError'].includes(error?.name));
          // A stale request may fail because its route disappeared. Consume
          // only the newer route observed while that request was outstanding.
          if (missing && this._hasReplacement()) return this.start({ restart: true });
          this._releaseInput({ switching: missing });
          this._notify(denied ? 'denied' : missing ? 'missing' : 'unavailable');
          throw error;
        }
      }

      async _loadWorklet(ctx) {
        const { AudioWorkletNode, Blob, URL } = this.env;
        if (!ctx.audioWorklet || !AudioWorkletNode || !Blob || !URL?.createObjectURL) return false;
        let url;
        try {
          url = URL.createObjectURL(new Blob([CALL_PCM_WORKLET], { type: 'application/javascript' }));
          await ctx.audioWorklet.addModule(url);
          return true;
        } catch {
          return false; // CSP can forbid inline modules.
        } finally {
          if (url) URL.revokeObjectURL?.(url);
        }
      }

      _connectProcessor() {
        const ctx = this.context;
        let node;
        if (this._useWorklet) {
          try {
            node = new this.env.AudioWorkletNode(ctx, 'dots-call-pcm', {
              numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
              channelCount: 1, channelCountMode: 'explicit',
            });
            node.port.onmessage = event => {
              if (this.processor === node) this.ingestSamples(event.data);
            };
          } catch {
            this._useWorklet = false;
          }
        }
        if (!node) {
          node = ctx.createScriptProcessor(512, 1, 1);
          node.onaudioprocess = event => {
            if (this.processor === node) this.ingestSamples(event.inputBuffer.getChannelData(0));
          };
        }
        this.processor = node;
        this.source.connect(node);
        node.connect(this.sink);
      }

      _armInputTimeout() {
        // Share one grace period across device changes and graph pauses.
        // Discard the worklet's unfinished block too, but keep a live track
        // and the shared playback context for the next running state.
        if (this._inputDeadline != null) return;
        const graceMs = 3000;
        this._inputDeadline = callMonotonicMs() + graceMs;
        this._inputTimeout = globalThis.setTimeout?.(() => this._clearAudio(), graceMs);
        this._inputTimeout?.unref?.();
      }

      _cancelInputTimeout() {
        globalThis.clearTimeout?.(this._inputTimeout);
        this._inputTimeout = this._inputDeadline = null;
      }

      _expireInputIfNeeded() {
        // A background tab may deliver resume or PTT release before an overdue timer.
        if (this._inputDeadline != null && callMonotonicMs() >= this._inputDeadline) this._clearAudio();
      }

      _clearAudio({ switching = false } = {}) {
        const node = this.processor;
        this.processor = null;
        if (node?.port) {
          node.port.onmessage = null;
          try { node.port.postMessage('stop'); } catch {}
          try { node.port.close(); } catch {}
        } else if (node) {
          node.onaudioprocess = null;
        }
        try { this.source?.disconnect(); } catch {}
        try { node?.disconnect(); } catch {}
        // A live input switch replaces the device graph and its calibration.
        // Already captured speech, turn ID and partial sequence belong to
        // the conversation. Do not join unrelated phrases after a long gap,
        // or keep the floor indefinitely while a permission dialog is open.
        if (switching && this.segmenter.inUtterance && !this.muted && !this.onHold) {
          this._armInputTimeout();
        } else {
          this._cancelInputTimeout();
          this.segmenter.reset();
          this._setFloor(false);
          this.remainder = new Float32Array(0);
        }
        this.playbackEngine?.echo?.resetPath?.();
        this.vad = new BargeInVadDetector({ speakingMarginDb: 12, speakingMinDb: -33 });
        this.echoTail = null;
        this.pcmBarge = false;
        this.bargeInActive = false;
        this._resampleWeight = 0;
        this._resampleSum = 0;
        this.onMicLevel(0);
      }

      _syncInput() {
        const paused = this.muted || this.onHold;
        if (paused) {
          if (this.track) this.track.enabled = false;
          this._clearAudio();
        } else if (this.status === 'deferred') {
          void this.start().catch(() => {});
          return;
        } else if (this.active && this.track) {
          try {
            if (!this.processor) this._connectProcessor();
            this.track.enabled = true;
            this._trackState();
          } catch {
            this._releaseInput();
            this._notify('unavailable');
          }
          return;
        }
        this._notify();
      }

      _releaseInput({ switching = false } = {}) {
        this._startToken++;
        this._routeChanged = false;
        this.active = false;
        this.track?.removeEventListener?.('ended', this._ended);
        this.track?.removeEventListener?.('mute', this._trackState);
        this.track?.removeEventListener?.('unmute', this._trackState);
        for (const track of this.stream?.getTracks?.() ?? []) {
          try { track.stop(); } catch {}
        }
        this._clearAudio({ switching });
        try { this.sink?.disconnect(); } catch {}
        this.source = this.sink = this.track = this.stream = null;
      }

      // Each native sample spans 16,000 ticks, and each 16 kHz output
      // sample spans "rate" ticks. Carry fractional samples across blocks,
      // including common 44.1/48 kHz devices and Bluetooth headsets.
      _resample(raw) {
        if (this.rate === 16000) return raw;
        const out = new Float32Array(Math.floor((this._resampleWeight + raw.length * 16000) / this.rate));
        let index = 0;
        for (const sample of raw) {
          let remaining = 16000;
          while (remaining > 0) {
            const take = Math.min(remaining, this.rate - this._resampleWeight);
            this._resampleSum += (Number.isFinite(sample) ? sample : 0) * take;
            this._resampleWeight += take;
            remaining -= take;
            if (this._resampleWeight >= this.rate) {
              out[index++] = this._resampleSum / this.rate;
              this._resampleWeight = 0;
              this._resampleSum = 0;
            }
          }
        }
        return out;
      }

      _removeTail(frame) {
        const { samples, offset } = this.echoTail;
        this.echoTail.offset += frame.length;
        if (this.echoTail.offset >= samples.length) this.echoTail = null;
        let dot = 0, power = 0, energy = 0;
        for (let i = 0; i < frame.length; i++) {
          const y = samples[offset + i];
          dot += frame[i] * y;
          power += y * y;
          energy += frame[i] * frame[i];
        }
        // Skip a vanished or mismatched tail. Subtraction must lower energy.
        if (dot <= 0.6 * power || dot * dot < 0.03 * power * energy) return frame;
        const residual = new Float32Array(frame.length);
        for (let i = 0; i < frame.length; i++) residual[i] = frame[i] - samples[offset + i];
        return residual;
      }

      ingestSamples(rawSamples) {
        if (!this.active || this._graphPaused() || !(rawSamples instanceof Float32Array) || !rawSamples.length) return;
        // Audio and statechange use separate task queues. A block from the
        // old processor can arrive first when a suspended tab wakes up.
        if (this._inputDeadline != null) {
          const node = this.processor;
          this._trackState();
          if (this.processor !== node) return;
        }
        if (this.muted || this.onHold) {
          this.onMicLevel(0);
          return;
        }
        const mono16k = this._resample(rawSamples);
        const combined = new Float32Array(this.remainder.length + mono16k.length);
        combined.set(this.remainder, 0);
        combined.set(mono16k, this.remainder.length);

        const nowMs = Date.now();
        if (this.echoTail && nowMs > this.echoTail.expiresAt) this.echoTail = null;
        const inEchoTail = !this.isBotSpeaking && this.botStoppedAtMs > 0 && (nowMs - this.botStoppedAtMs) < this.postSpeechGuardMs;

        let offset = 0;
        while (offset + 512 <= combined.length) {
          let frame = combined.subarray(offset, offset + 512);
          offset += 512;
          const echo = this.playbackEngine?.echo;
          const playback = (this.isBotSpeaking || inEchoTail) && echo?.filter(
            frame, this.playbackEngine.audioContext?.currentTime - (combined.length - offset) / 16000, this.vad.noiseFloorDb,
          );
          if (playback) frame = playback.filtered;
          else if (!this.isBotSpeaking && this.echoTail) frame = this._removeTail(frame);
          // Veto matched playback in VAD only. Keep the residual in the WAV
          // so a quiet consonant can survive under a louder playback frame.
          const res = this.vad.processFrame(playback?.matched ? new Float32Array(512) : frame, {
            isBotSpeaking: this.isBotSpeaking,
            hasReference: playback && !playback.uncertain,
            continuing: this.hasFloor || (this.pcmBarge && this.segmenter.inUtterance),
          });
          this.onMicLevel(inEchoTail ? res.level * 0.45 : res.level);

          if (this.isBotSpeaking && res.bargeIn) {
            this.bargeInActive = true;
            this.echoTail = playback ? echo.predictTail() : null;
            this.pcmBarge = Boolean(playback);
            try { this.onBargeIn(res); } catch {}
          }

          // Suppress speaker bleed / echo tails from creating phantom STT turns
          // without triggering false barge-ins after bot already finished speaking!
          const allowForSegmenter = this.isBotSpeaking
            ? (this.bargeInActive && res.confirmed)
            : (inEchoTail
                ? (res.voiced && res.confirmed && res.rms >= 0.025)
                : (this.segmenter.inUtterance ? res.voiced : res.confirmed));

          // With a playback reference we can keep a soft start up to 512 ms
          // before confirmation. In loud rooms keep the lead through brief
          // gaps in the residual, without exceeding the same memory bound.
          if (this.isBotSpeaking && !this.bargeInActive && !this.segmenter.inUtterance) {
            const softLeadRms = this.playbackEngine?.echo?.pages?.size
              ? 10 ** (Math.max(-48, this.vad.noiseFloorDb - 0.5) / 20) : Infinity;
            this.segmenter.pushFrame(frame, false, false, softLeadRms);
            continue;
          }

          const segments = this.segmenter.pushFrame(frame, allowForSegmenter, res.speechOnset);
          if (!this.segmenter.inUtterance) this.pcmBarge = false;
          this._setFloor(this.segmenter.inUtterance && this.segmenter.voicedFrames >= this.segmenter.minVoicedFrames);
          for (const seg of segments) {
            const wavBytes = encodeWave16k(seg.samples, 16000);
            const audioBase64 = bytesToBase64(wavBytes, this.env);
            try {
              this.onSegment({
                turnId: seg.turnId,
                seq: seg.seq,
                isPartial: seg.isPartial,
                ...(seg.endpointAt != null ? { endpointAt: seg.endpointAt, endpointMs: seg.endpointMs } : {}),
                audioBase64,
                wavBytes,
              });
            } catch {}
          }
        }
        this.remainder = combined.slice(offset);
      }

      _detachContext() {
        this.context?.removeEventListener?.('statechange', this._trackState);
        this.context = null;
        this._workletReady = null;
      }

      async dispose() {
        this._disposed = true;
        this.env.navigator?.mediaDevices?.removeEventListener?.('devicechange', this._deviceChange);
        this._releaseInput();
        this.inputs = [];
        const ctx = this.context;
        this._detachContext();
        if (this._ownsContext && ctx && ctx.state !== 'closed') {
          await ctx.close?.().catch(() => {});
        }
      }
    }

    /**
     * Lightweight, plugin-agnostic Voice Dictation Recorder for the Dots Chat Composer.
     * Captures mono 16 kHz PCM WAV (max 90s) for Host STT (`voice-whisper` / DSH `speechToText`)
     * without ever launching a full-duplex Voice Call!
     */
    class ComposerDictationCapture {
      constructor({ env = globalThis, maxSeconds = 90, onLevel = () => {}, onLimit = () => {}, onInterrupt = () => {} } = {}) {
        this.env = env;
        this.maxSeconds = Math.max(5, Number(maxSeconds) || 90);
        this.onLevel = onLevel;
        this.onLimit = onLimit;
        this._interrupt = () => {
          if (this._disposed) return;
          void this.dispose();
          onInterrupt();
        };
        this._contextChanged = () => {
          if (this.context?.state && this.context.state !== 'running') this._interrupt();
        };
        this.active = false;
        this._disposed = false;
        this._startToken = 0;
        this.startedAt = 0;
        this.rate = 16000;
        this.chunks = [];
        this.totalSamples = 0;
      }

      async start() {
        if (this.active) return true;
        const AudioCtx = this.env.AudioContext || this.env.webkitAudioContext;
        if (!this.env.navigator?.mediaDevices?.getUserMedia || !AudioCtx) {
          throw new Error('Microphone capture unavailable');
        }
        const token = ++this._startToken;
        this._disposed = false;
        const deviceId = readCallMicrophone(this.env);
        const stream = await this.env.navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
            ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          },
          video: false,
        });
        if (this._disposed || token !== this._startToken) {
          for (const track of stream?.getTracks?.() ?? []) {
            try { track.stop(); } catch {}
          }
          return false;
        }
        let ctx = null;
        try {
          this.stream = stream;
          const track = this.track = stream.getAudioTracks?.()[0] ?? stream.getTracks()[0];
          const actualId = track?.getSettings?.().deviceId;
          if (!track || track.readyState === 'ended' || (deviceId && actualId && actualId !== deviceId)) {
            throw Object.assign(new Error('Selected microphone unavailable'), { name:'NotFoundError' });
          }
          // A dictation is a single take. Never switch devices or upload a
          // partial take automatically after an interruption.
          track.addEventListener?.('ended', this._interrupt);
          track.addEventListener?.('mute', this._interrupt);
          if (deviceId) {
            const media = this.env.navigator.mediaDevices;
            this._checkDevice = async () => {
              const devices = await listCallMicrophones(media);
              if (this.track !== track || token !== this._startToken) return;
              const currentId = track.getSettings?.().deviceId;
              if ((currentId && currentId !== deviceId) ||
                  (devices && !devices.inputs.some(input => input.id === deviceId))) this._interrupt();
            };
            media.addEventListener?.('devicechange', this._checkDevice);
          }
          try { ctx = new AudioCtx({ sampleRate: 16000 }); } catch { ctx = new AudioCtx(); }
          this.context = ctx;
          this.rate = ctx.sampleRate || 16000;
          let source;
          try {
            source = ctx.createMediaStreamSource(stream);
          } catch {
            await ctx.close?.().catch(() => {});
            if (this._disposed || token !== this._startToken) return false;
            ctx = new AudioCtx();
            this.context = ctx;
            this.rate = ctx.sampleRate || 48000;
            source = ctx.createMediaStreamSource(stream);
          }
          this.source = source;
          const sink = ctx.createGain();
          sink.gain.value = 0;
          sink.connect(ctx.destination);
          this.sink = sink;
          this.chunks = [];
          this.totalSamples = 0;
          this.startedAt = Date.now();

          const onSamples = (raw) => {
            if (!this.active || !(raw instanceof Float32Array) || !raw.length) return;
            const mono16k = this.rate === 16000 ? new Float32Array(raw) : resampleTo16kMono([raw], this.rate, 16000);
            this.chunks.push(mono16k);
            this.totalSamples += mono16k.length;
            try { this.onLevel(levelFromRms(computeRms(mono16k))); } catch {}
            if (this.totalSamples >= this.maxSeconds * 16000) {
              try { this.onLimit(); } catch {}
            }
          };

          const { AudioWorkletNode, Blob, URL } = this.env;
          let connected = false;
          if (ctx.audioWorklet && AudioWorkletNode && Blob && URL?.createObjectURL) {
            const url = URL.createObjectURL(new Blob([CALL_PCM_WORKLET], { type: 'application/javascript' }));
            try {
              await ctx.audioWorklet.addModule(url);
              if (this._disposed || token !== this._startToken) {
                await this.dispose();
                return false;
              }
              const node = new AudioWorkletNode(ctx, 'dots-call-pcm', {
                numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
              });
              node.port.onmessage = ev => onSamples(ev.data);
              source.connect(node);
              node.connect(sink);
              this.processor = node;
              connected = true;
            } catch {
              // Fall through to ScriptProcessor
            } finally {
              URL.revokeObjectURL?.(url);
            }
          }
          if (this._disposed || token !== this._startToken) {
            await this.dispose();
            return false;
          }
          if (!connected) {
            const node = ctx.createScriptProcessor(2048, 1, 1);
            node.onaudioprocess = ev => onSamples(new Float32Array(ev.inputBuffer.getChannelData(0)));
            source.connect(node);
            node.connect(sink);
            this.processor = node;
          }
          if (ctx.state === 'suspended' || ctx.state === 'interrupted') await ctx.resume?.().catch(() => {});
          if (this._disposed || token !== this._startToken) {
            await this.dispose();
            return false;
          }
          ctx.addEventListener?.('statechange', this._contextChanged);
          if (track.muted || track.readyState === 'ended' || (ctx.state && ctx.state !== 'running')) {
            this._interrupt();
            return false;
          }
          this.active = true;
          return true;
        } catch (err) {
          await this.dispose();
          throw err;
        }
      }

      async stop() {
        this._startToken += 1;
        this._disposed = true;
        this.active = false;
        const merged = new Float32Array(this.totalSamples);
        let off = 0;
        for (const ch of this.chunks) {
          merged.set(ch, off);
          off += ch.length;
        }
        await this.dispose();
        if (merged.length < 1600) return { audioBase64: '', durationSec: 0 };
        const wavBytes = encodeWave16k(merged, 16000);
        return {
          audioBase64: bytesToBase64(wavBytes, this.env),
          durationSec: Math.round((merged.length / 16000) * 10) / 10,
        };
      }

      async dispose() {
        this._startToken += 1;
        this._disposed = true;
        this.active = false;
        this.track?.removeEventListener?.('ended', this._interrupt);
        this.track?.removeEventListener?.('mute', this._interrupt);
        this.track = null;
        if (this._checkDevice) {
          this.env.navigator.mediaDevices.removeEventListener?.('devicechange', this._checkDevice);
          this._checkDevice = null;
        }
        this.context?.removeEventListener?.('statechange', this._contextChanged);
        this.chunks = [];
        this.totalSamples = 0;
        if (this.processor) {
          try {
            if (this.processor.port) this.processor.port.onmessage = null;
            this.processor.onaudioprocess = null;
            this.processor.disconnect();
          } catch {}
          this.processor = null;
        }
        try { this.source?.disconnect(); } catch {}
        try { this.sink?.disconnect(); } catch {}
        for (const track of this.stream?.getTracks?.() ?? []) {
          try { track.stop(); } catch {}
        }
        this.stream = null;
        this.source = null;
        this.sink = null;
        const ctx = this.context;
        this.context = null;
        if (ctx && ctx.state !== 'closed') {
          await ctx.close?.().catch(() => {});
        }
      }
    }

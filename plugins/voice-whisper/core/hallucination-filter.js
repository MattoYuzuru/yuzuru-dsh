/**
 * Post-STT hallucination guard.
 * Catches well-known Whisper/STT phantom outputs produced on silence, ambient room noise,
 * or low-energy short clips BEFORE dictionary normalization, logging, or LLM cleanup.
 */

const NON_SPEECH_ONLY_RE = /^(?:[\s.,!?;:…\-—–()[\]♪♫#*~"'«»„“]+|(?:\[[^\]]{1,32}\]|\([^)]{1,32}\)|♪[^♪]{0,40}♪))+$/u;

// Known Whisper subtitle credit hallucinations (Russian & English YouTube/subtitles training artifacts).
// Note: JS \b is ASCII-only and never matches Cyrillic boundaries; use explicit Unicode boundary lookahead.
const STANDALONE_CREDIT_RE = /^(?:субтитры\s+(?:создавал|делал|сделал|подогнал|подготовил|перевёл|перевел|добавил|написал)(?=$|[^\p{L}\p{N}_]).*|редактор\s+субтитров(?=$|[^\p{L}\p{N}_]).*|перевод\s+и\s+субтитры(?=$|[^\p{L}\p{N}_]).*|субтитры\s*:\s*.*|корректор\s+[а-яёa-z.\s-]{2,40}|dimatorzok|subtitles?\s+by(?=$|[^\p{L}\p{N}_]).*|amara\.org(?=$|[^\p{L}\p{N}_]).*|captions?\s+by(?=$|[^\p{L}\p{N}_]).*|transcribed\s+by(?=$|[^\p{L}\p{N}_]).*)$/iu;

// Trailing phantom credit appended after an explicit sentence boundary.
const TRAILING_CREDIT_RE = /([.!?…\n])\s*(?:субтитры\s+(?:создавал|делал|сделал|подогнал|подготовил|перевёл|перевел|добавил|написал)(?=$|[^\p{L}\p{N}_])[^.!?\n]*|редактор\s+субтитров(?=$|[^\p{L}\p{N}_])[^.!?\n]*|перевод\s+и\s+субтитры(?=$|[^\p{L}\p{N}_])[^.!?\n]*|subtitles?\s+by(?=$|[^\p{L}\p{N}_])[^.!?\n]*|amara\.org(?=$|[^\p{L}\p{N}_])[^.!?\n]*)[.!?\s]*$/iu;

// Known YouTube/broadcast phantom phrases: only suppressed when standalone AND audio is short or low-energy/no-speech.
const STANDALONE_OUTRO_RE = /^(?:продолжение\s+следует|спасибо\s+за\s+просмотр|благодарю\s+за\s+просмотр|спасибо\s+за\s+внимание|подписывайтесь\s+на\s+(?:мой\s+)?канал|ставьте\s+лайк(?:и)?|до\s+новых\s+встреч|thank\s+you\s+for\s+watching|thanks\s+for\s+watching|please\s+subscribe|subscribe\s+to\s+(?:my|the)\s+channel|see\s+you\s+(?:next\s+time|in\s+the\s+next\s+video))$/iu;

// Short Whisper/GigaAM silence-bleed fillers: suppressed ONLY on very low-energy / high-no-speech short audio clips.
const LOW_ENERGY_PHANTOM_FILLER_RE = /^(?:спасибо(?:\s+большое)?|благодарю|пожалуйста|окей|ок|ага|угу|мм+|хм+|ну|да|нет|пока|thank\s+you|thanks|okay|ok|mm-?hmm?|mhm|uh-?huh|hmm+|yeah|yep|bye|you)$/iu;

const stripOuterPunct = value => String(value ?? '').replace(/^[\s.,!?;:…\-—–"'«»„“()[\]♪♫]+|[\s.,!?;:…\-—–"'«»„“()[\]♪♫]+$/gu, '').replace(/\s+/gu, ' ').trim();

function detectRepetitionLoop(text) {
  const words = text.toLocaleLowerCase('und').match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length < 6) return false;
  // Check consecutive n-gram repetitions (1..6 words repeated >= 4 consecutive times).
  for (let n = 1; n <= 6; n++) {
    if (words.length < n * 4) continue;
    let streak = 1;
    let maxStreak = 1;
    for (let i = n; i <= words.length - n; i += n) {
      let same = true;
      for (let j = 0; j < n; j++) {
        if (words[i + j] !== words[i - n + j]) { same = false; break; }
      }
      if (same) {
        streak++;
        if (streak > maxStreak) maxStreak = streak;
      } else {
        streak = 1;
      }
    }
    if (maxStreak >= 4 && (maxStreak * n) / words.length >= 0.65) return true;
  }
  // Sliding check for offset consecutive loops (e.g. 1 leading word + 4 identical repeats).
  for (let n = 1; n <= 5; n++) {
    if (words.length < n * 4) continue;
    for (let start = 0; start <= words.length - n * 4; start++) {
      let repeats = 1;
      for (let pos = start + n; pos <= words.length - n; pos += n) {
        let same = true;
        for (let j = 0; j < n; j++) {
          if (words[pos + j] !== words[start + j]) { same = false; break; }
        }
        if (same) repeats++;
        else break;
      }
      if (repeats >= 4 && (repeats * n) / words.length >= 0.7) return true;
    }
  }
  return false;
}

/**
 * Inspects a raw STT transcript and strips or suppresses known Whisper/STT hallucinations.
 * Preserves legitimate speech (including sentences mentioning subtitles/credits in context).
 */
export function filterSttHallucination(rawText, {
  audioSeconds,
  rmsDb,
  peakDb,
  avgNoSpeechProb,
  avgLogprob
} = {}) {
  const original = String(rawText ?? '').trim();
  if (!original) return { text: '', filtered: false, reason: null };

  // 1. Pure non-speech markers / musical notes / punctuation only.
  if (NON_SPEECH_ONLY_RE.test(original)) {
    return { text: '', filtered: true, reason: 'non-speech-marker' };
  }

  const core = stripOuterPunct(original);
  if (!core) return { text: '', filtered: true, reason: 'non-speech-marker' };

  // 2a. Standalone subtitle credit (never valid standalone voice dictation).
  if (STANDALONE_CREDIT_RE.test(core)) {
    return { text: '', filtered: true, reason: 'subtitle-credit' };
  }

  // 2b. Trailing subtitle credit appended after an explicit sentence boundary.
  let cleaned = original;
  if (TRAILING_CREDIT_RE.test(cleaned)) {
    const stripped = cleaned.replace(TRAILING_CREDIT_RE, '$1').trim();
    if (stripped && stripped !== cleaned) {
      cleaned = stripped;
      return { text: cleaned, filtered: true, reason: 'trailing-subtitle-credit' };
    }
  }

  const words = core.split(/\s+/u).filter(Boolean);
  const lowEnergy = Number.isFinite(rmsDb) && rmsDb < -32;
  const silentAudio = Number.isFinite(rmsDb) && rmsDb < -52 && Number.isFinite(peakDb) && peakDb < -42;
  const shortClip = Number.isFinite(audioSeconds) && audioSeconds <= 6;
  const highNoSpeech = Number.isFinite(avgNoSpeechProb) && avgNoSpeechProb >= 0.45;
  const lowConfidence = Number.isFinite(avgLogprob) && avgLogprob <= -1.1;

  // 3. Standalone YouTube/broadcast outro hallucination on short, low-energy, or uncertain audio.
  if (STANDALONE_OUTRO_RE.test(core) && (shortClip || lowEnergy || highNoSpeech || lowConfidence || (!Number.isFinite(audioSeconds) && !Number.isFinite(rmsDb)))) {
    return { text: '', filtered: true, reason: 'phantom-outro' };
  }

  // 3b. Short standalone filler hallucination ("Спасибо.", "Mm-hmm.", "Окей.") on very low-energy/no-speech short clips.
  const veryLowEnergy = Number.isFinite(rmsDb) && rmsDb < -37;
  const ultraShortClip = Number.isFinite(audioSeconds) && audioSeconds <= 2.2;
  if (LOW_ENERGY_PHANTOM_FILLER_RE.test(core) && ((veryLowEnergy && ultraShortClip) || highNoSpeech || lowConfidence)) {
    return { text: '', filtered: true, reason: 'phantom-filler' };
  }

  // 4. Degenerate Whisper repetition loop (>= 4 consecutive repeats & >= 6 total words).
  if (detectRepetitionLoop(core)) {
    return { text: '', filtered: true, reason: 'repetition-loop' };
  }

  // 5. Ultra-low-energy silent WAV guard (noise floor that bypassed VAD).
  if (silentAudio && words.length <= 8 && core.length <= 80) {
    return { text: '', filtered: true, reason: 'silent-audio' };
  }

  return { text: original, filtered: false, reason: null };
}

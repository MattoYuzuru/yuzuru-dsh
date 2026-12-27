/** Built-in sound catalog, asset resolution, and serialized macOS preview playback. */

import { execFile as nodeExecFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clampVolume, DEFAULT_SOUND } from './config.js';

export const AFPLAY_PATH = '/usr/bin/afplay';
export const DEFAULT_STARTUP_PROBE_MS = 120;
export const DEFAULT_KILL_GRACE_MS = 100;
export const DEFAULT_SOUNDS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../assets/sounds');

/** Every bundled sound is an original synthesized clip; no third-party samples. */
export const BUILTIN_SOUNDS = Object.freeze([
  Object.freeze({ id: 'builtin:neon-bell', file: 'neon-bell.mp3', label: 'Neon Bell', labelRu: 'Неоновый колокол' }),
  Object.freeze({ id: 'builtin:cracked-bell', file: 'cracked-bell.mp3', label: 'Cracked Bell', labelRu: 'Надтреснутый колокол' }),
  Object.freeze({ id: 'builtin:pocket-bell', file: 'pocket-bell.mp3', label: 'Pocket Bell', labelRu: 'Карманный колокол' }),
  Object.freeze({ id: 'builtin:dusty-bell-drop', file: 'dusty-bell-drop.mp3', label: 'Dusty Bell Drop', labelRu: 'Пыльный звон' }),
  Object.freeze({ id: 'builtin:velvet-cowbell', file: 'velvet-cowbell.mp3', label: 'Velvet Cowbell', labelRu: 'Бархатный ковбелл' }),
  Object.freeze({ id: 'builtin:purple-stroll', file: 'purple-stroll.mp3', label: 'Purple Stroll', labelRu: 'Фиолетовая прогулка' }),
  Object.freeze({ id: 'builtin:dusty-tag', file: 'dusty-tag.mp3', label: 'Dusty Tag', labelRu: 'Пыльный тег' }),
  Object.freeze({ id: 'builtin:cloud-cowbell', file: 'cloud-cowbell.mp3', label: 'Cloud Cowbell', labelRu: 'Облачный ковбелл' }),
]);

const SOUND_BY_ID = new Map(BUILTIN_SOUNDS.map((sound) => [sound.id, sound]));
const SOUND_BY_SLUG = new Map(BUILTIN_SOUNDS.map((sound) => [sound.id.replace(/^builtin:/, ''), sound]));
const SOUND_BY_FILE = new Map(BUILTIN_SOUNDS.map((sound) => [sound.file, sound]));
const SAFE_FILE_RE = /^[a-z0-9][a-z0-9_-]{0,80}\.(mp3|wav|m4a)$/;

export function resolveBuiltinSoundEntry(rawId) {
  if (typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null;
  }
  return SOUND_BY_ID.get(trimmed) ?? SOUND_BY_SLUG.get(trimmed) ?? SOUND_BY_FILE.get(trimmed) ?? null;
}

export function soundAssetUrl(soundId) {
  const entry = resolveBuiltinSoundEntry(soundId);
  return entry ? `/api/session-notify/sounds/${entry.file}` : null;
}

export function soundCatalog() {
  return {
    defaultSound: DEFAULT_SOUND,
    sounds: BUILTIN_SOUNDS.map(({ id, file, label, labelRu }) => ({
      id,
      label,
      labelRu,
      url: `/api/session-notify/sounds/${file}`,
    })),
  };
}

/** Resolve a built-in sound id to its verified path; never accepts user paths. */
export function soundFilePath(soundId, { soundsDir = DEFAULT_SOUNDS_DIR } = {}) {
  const entry = SOUND_BY_ID.get(soundId);
  if (!entry || !SAFE_FILE_RE.test(entry.file) || extname(entry.file) !== '.mp3') return null;
  try {
    const realRoot = realpathSync(soundsDir);
    const candidate = resolve(realRoot, entry.file);
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) return null;
    if (!statSync(realCandidate).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

/**
 * Lifecycle-managed afplay player. A new playback preempts the previous one,
 * concurrent callers share the stop promise, and at most one child is alive.
 */
export function createSoundPlayer(options = {}) {
  const platform = options.platform ?? process.platform;
  const execFile = options.execFile ?? nodeExecFile;
  const afplayPath = options.afplayPath ?? AFPLAY_PATH;
  const startupProbeMs = Number.isFinite(options.startupProbeMs) && options.startupProbeMs >= 0
    ? options.startupProbeMs : DEFAULT_STARTUP_PROBE_MS;
  const killGraceMs = Number.isFinite(options.killGraceMs) && options.killGraceMs >= 0
    ? options.killGraceMs : DEFAULT_KILL_GRACE_MS;

  let activeEntry = null;
  let stoppingPromise = null;
  let playGeneration = 0;
  let disposed = false;

  function terminateChild(child) {
    if (!child || child.killed) return Promise.resolve();
    if (child.exitCode !== null && child.exitCode !== undefined) return Promise.resolve();
    if (child.signalCode !== null && child.signalCode !== undefined) return Promise.resolve();
    if (typeof child.once !== 'function') {
      try { child.kill?.('SIGTERM'); } catch { /* exited */ }
      return Promise.resolve();
    }
    return new Promise((resolveExit) => {
      let done = false;
      let graceTimer = null;
      let hardTimer = null;
      const onDone = () => {
        if (done) return;
        done = true;
        if (graceTimer !== null) clearTimeout(graceTimer);
        if (hardTimer !== null) clearTimeout(hardTimer);
        child.off?.('exit', onDone);
        child.off?.('close', onDone);
        child.off?.('error', onDone);
        resolveExit();
      };
      child.once('exit', onDone);
      child.once('close', onDone);
      child.once('error', onDone);
      try { child.kill?.('SIGTERM'); } catch { onDone(); return; }
      graceTimer = setTimeout(() => {
        if (done) return;
        try { child.kill?.('SIGKILL'); } catch { onDone(); return; }
        hardTimer = setTimeout(onDone, 50);
        hardTimer.unref?.();
      }, killGraceMs);
      graceTimer.unref?.();
    });
  }

  function stopActiveChild(reason) {
    const entry = activeEntry;
    if (entry) {
      activeEntry = null;
      entry.stop(reason);
      const prev = stoppingPromise;
      const currentStop = (async () => {
        if (prev) await prev;
        await terminateChild(entry.child);
      })().finally(() => {
        if (stoppingPromise === currentStop) stoppingPromise = null;
      });
      stoppingPromise = currentStop;
      return currentStop;
    }
    if (stoppingPromise) return stoppingPromise;
    return Promise.resolve();
  }

  async function playFile(filePath, { volume = 0.5, waitForExit = false } = {}) {
    if (disposed) return { played: false, reason: 'disposed' };
    if (platform !== 'darwin') return { played: false, reason: 'unsupported-platform' };
    if (typeof filePath !== 'string' || !filePath) return { played: false, reason: 'invalid-path' };
    const vol = clampVolume(volume, 0.5);
    if (vol <= 0) return { played: false, reason: 'muted' };

    const gen = ++playGeneration;
    if (activeEntry !== null || stoppingPromise !== null) await stopActiveChild('preempted');
    if (disposed) return { played: false, reason: 'disposed' };
    if (gen !== playGeneration) return { played: false, reason: 'preempted' };

    return new Promise((resolvePlay) => {
      let settled = false;
      let probeTimer = null;
      let entry = null;
      const clearProbe = () => {
        if (probeTimer !== null) { clearTimeout(probeTimer); probeTimer = null; }
      };
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearProbe();
        resolvePlay(outcome);
      };
      entry = { child: null, stop(reason) { finish({ played: false, reason }); } };
      try {
        const child = execFile(
          afplayPath,
          ['-v', String(vol), filePath],
          { timeout: 10000, windowsHide: true },
          (error) => {
            if (activeEntry === entry) activeEntry = null;
            if (settled) return;
            if (!error) finish({ played: true });
            else finish({ played: false, reason: error.code === 'ENOENT' || error.code === 'EACCES' ? 'spawn-failed' : 'playback-failed' });
          },
        );
        entry.child = child ?? null;
        if (settled) return;
        if (child) {
          activeEntry = entry;
          child.on?.('error', () => {
            if (activeEntry === entry) activeEntry = null;
            finish({ played: false, reason: 'spawn-failed' });
          });
        }
        if (waitForExit) {
          // The preview waits for afplay's real exit status.
        } else if (startupProbeMs === 0) finish({ played: true });
        else {
          probeTimer = setTimeout(() => { probeTimer = null; finish({ played: true }); }, startupProbeMs);
          probeTimer.unref?.();
        }
      } catch {
        if (activeEntry === entry) activeEntry = null;
        finish({ played: false, reason: 'spawn-failed' });
      }
    });
  }

  function dispose() {
    disposed = true;
    playGeneration += 1;
    void stopActiveChild('disposed');
  }

  return { playFile, dispose };
}

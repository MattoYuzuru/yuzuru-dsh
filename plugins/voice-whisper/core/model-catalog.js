import * as nodeFs from 'node:fs/promises';
import { homedir as nodeHomedir } from 'node:os';
import { join, isAbsolute } from 'node:path';

/**
 * Declarative local STT model catalog.
 * Adding another checkpoint of an existing family (Whisper GGML, Parakeet MLX, GigaAM)
 * only requires adding an entry here (or passing it via config.extraModels) — no adapter changes.
 */
export function defaultModelCatalog({ home = nodeHomedir(), config = {} } = {}) {
  const customWhisperPath = typeof config.modelPath === 'string' && isAbsolute(config.modelPath) ? [config.modelPath] : [];
  const whisperCli = typeof config.cliPath === 'string' && isAbsolute(config.cliPath) ? config.cliPath : '/opt/homebrew/bin/whisper-cli';
  const whisperServer = typeof config.serverPath === 'string' && isAbsolute(config.serverPath) ? config.serverPath : '/opt/homebrew/bin/whisper-server';

  return [
    {
      id: 'whisper-turbo',
      name: 'Whisper large-v3-turbo',
      family: 'whisper',
      adapter: 'whisper-server',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: true, boost: false, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '1.6 GB',
      ramEstimateMb: 2018,
      speedLabel: '~36.6× (Apple Silicon, carry on)',
      recommendedFor: 'Russian & English technical terms with dictionary prompting',
      recommendedForKey: 'recWhisperTurbo',
      artifact: {
        kind: 'ggml',
        cliPath: whisperCli,
        serverPath: whisperServer,
        paths: [...new Set([
          ...customWhisperPath,
          join(home, '.dsh/speech-to-text/models/ggml-large-v3-turbo.bin')
        ])]
      }
    },
    {
      id: 'whisper-turbo-q5',
      name: 'Whisper large-v3-turbo (q5_0)',
      family: 'whisper',
      adapter: 'whisper-server',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: true, boost: false, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '574 MB',
      ramEstimateMb: 956,
      speedLabel: '~41.7× (Apple Silicon, carry on)',
      recommendedFor: 'Lightweight fast Whisper for lower RAM usage',
      recommendedForKey: 'recWhisperTurboQ5',
      artifact: {
        kind: 'ggml',
        cliPath: whisperCli,
        serverPath: whisperServer,
        paths: [
          join(home, '.dsh/speech-to-text/models/ggml-large-v3-turbo-q5_0.bin')
        ]
      }
    },
    {
      id: 'whisper-large-v3',
      name: 'Whisper large-v3',
      family: 'whisper',
      adapter: 'whisper-server',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: true, boost: false, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '3.1 GB',
      ramEstimateMb: 3946,
      speedLabel: '~12.2× (Apple Silicon, carry on)',
      recommendedFor: 'Full Whisper model with dictionary prompting',
      recommendedForKey: 'recWhisperLargeV3',
      artifact: {
        kind: 'ggml',
        cliPath: whisperCli,
        serverPath: whisperServer,
        paths: [
          join(home, '.dsh/speech-to-text/models/ggml-large-v3.bin')
        ]
      }
    },
    {
      id: 'parakeet-ultra',
      name: 'Parakeet Ultra (MLX)',
      family: 'parakeet',
      adapter: 'mlx-sidecar',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: false, boost: true, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '1.2 GB',
      ramEstimateMb: 1362,
      speedLabel: '~54.4× (Apple Silicon, greedy)',
      recommendedFor: '25-language dictation with optional boost vocabulary',
      recommendedForKey: 'recParakeetUltra',
      artifact: {
        kind: 'mlx-hf',
        hfRepo: 'moondream/parakeet-ultra',
        backend: 'mlx-audio',
        boostBackend: 'parakeet-mlx-ultra',
        pythonPaths: [
          join(home, '.dsh/speech-to-text/venvs/parakeet/bin/python'),
          join(home, '.local/share/uv/tools/parakeet-mlx/bin/python')
        ],
        boostPythonPaths: [
          join(home, '.local/share/uv/tools/parakeet-mlx/bin/python'),
          join(home, '.dsh/speech-to-text/venvs/parakeet/bin/python')
        ],
        cacheDirs: [join(home, '.cache/huggingface/hub/models--moondream--parakeet-ultra')]
      }
    },
    {
      id: 'parakeet-v3',
      name: 'Parakeet TDT 0.6B v3 (MLX)',
      family: 'parakeet',
      adapter: 'mlx-sidecar',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: false, boost: true, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '1.2 GB',
      ramEstimateMb: 592,
      speedLabel: '~24.7× (Apple Silicon, greedy)',
      recommendedFor: 'Stable Parakeet v3 with native parakeet-mlx boost',
      recommendedForKey: 'recParakeetV3',
      artifact: {
        kind: 'mlx-hf',
        hfRepo: 'mlx-community/parakeet-tdt-0.6b-v3',
        backend: 'parakeet-mlx',
        boostBackend: 'parakeet-mlx',
        pythonPaths: [
          join(home, '.local/share/uv/tools/parakeet-mlx/bin/python'),
          join(home, '.dsh/speech-to-text/venvs/parakeet/bin/python')
        ],
        boostPythonPaths: [
          join(home, '.local/share/uv/tools/parakeet-mlx/bin/python')
        ],
        cacheDirs: [join(home, '.cache/huggingface/hub/models--mlx-community--parakeet-tdt-0.6b-v3')]
      }
    },
    {
      id: 'fluid-speech-pro',
      name: 'Fluid Speech Pro (MLX)',
      family: 'parakeet',
      adapter: 'mlx-sidecar',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: false, boost: false, warmServer: true, cleanMode: true, punctuation: true },
      sizeLabel: '3.3 GB',
      ramEstimateMb: 2591,
      speedLabel: '~47.9× (Apple Silicon, verbatim)',
      recommendedFor: 'Parakeet with built-in filler removal (clean_mode)',
      recommendedForKey: 'recFluidSpeechPro',
      artifact: {
        kind: 'mlx-hf',
        hfRepo: 'FluidVoice-Labs/fluid-speech-pro-mlx',
        backend: 'mlx-audio',
        pythonPaths: [join(home, '.dsh/speech-to-text/venvs/parakeet/bin/python')],
        cacheDirs: [join(home, '.cache/huggingface/hub/models--FluidVoice-Labs--fluid-speech-pro-mlx')]
      }
    },
    {
      id: 'gigaam-v2',
      name: 'GigaAM Multilingual-v2 (MPS)',
      family: 'gigaam',
      adapter: 'gigaam-sidecar',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: false, boost: false, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '1.5 GB',
      ramEstimateMb: 1592,
      speedLabel: '~36.3× (Apple Silicon, auto)',
      recommendedFor: 'Automatic language detection on Apple Silicon MPS',
      recommendedForKey: 'recGigaamV2',
      artifact: {
        kind: 'gigaam-hf',
        hfRepo: 'ai-sage/GigaAM-Multilingual-v2',
        revision: 'rnnt',
        multilingual: true,
        pythonPaths: [join(home, '.dsh/speech-to-text/venvs/gigaam/bin/python')],
        cacheDirs: [join(home, '.cache/huggingface/hub/models--ai-sage--GigaAM-Multilingual-v2')]
      }
    },
    {
      id: 'gigaam-v4',
      name: 'GigaAM-v4 (MPS)',
      family: 'gigaam',
      adapter: 'gigaam-sidecar',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: false, boost: false, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '469 MB',
      ramEstimateMb: 1497,
      speedLabel: '~98.6× (Apple Silicon, MPS)',
      recommendedFor: 'Compact and fast RU+EN model (469 MB)',
      recommendedForKey: 'recGigaamV4',
      artifact: {
        kind: 'gigaam-hf',
        hfRepo: 'ai-sage/GigaAM-v4',
        revision: 'rnnt',
        multilingual: false,
        pythonPaths: [join(home, '.dsh/speech-to-text/venvs/gigaam/bin/python')],
        cacheDirs: [join(home, '.cache/huggingface/hub/models--ai-sage--GigaAM-v4')]
      }
    },
    // Community IT-terminology fine-tunes of GigaAM-v4 (alesha-pro/GigaAM-Dev-GGUF, MIT).
    // Upstream ships GGUF for transcribe.cpp; tools/gigaam_dev_convert.py transplants the 8 changed
    // e2e head tensors into a local PyTorch snapshot, so they run on the same MPS sidecar as gigaam-v4.
    // hfRepo points at the GGUF repo on purpose: without a local snapshot, loading fails closed
    // instead of silently falling back to stock v4 weights.
    {
      id: 'gigaam-dev',
      name: 'GigaAM-Dev (MPS, IT terms)',
      family: 'gigaam',
      adapter: 'gigaam-sidecar',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: false, boost: false, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '469 MB',
      ramEstimateMb: 1497,
      speedLabel: '≈ GigaAM-v4 (Apple Silicon, MPS)',
      recommendedFor: 'GigaAM-v4 fine-tuned on IT/AI terminology (Claude Code, vLLM, GitHub Actions)',
      recommendedForKey: 'recGigaamDev',
      artifact: {
        kind: 'gigaam-hf',
        hfRepo: 'alesha-pro/GigaAM-Dev-GGUF',
        revision: 'rnnt',
        multilingual: false,
        pythonPaths: [join(home, '.dsh/speech-to-text/venvs/gigaam/bin/python')],
        cacheDirs: [join(home, '.dsh/speech-to-text/models/gigaam-dev')]
      }
    },
    {
      id: 'gigaam-dev-10k',
      name: 'GigaAM-Dev 10K (MPS, experimental)',
      family: 'gigaam',
      adapter: 'gigaam-sidecar',
      languages: ['auto', 'ru', 'en'],
      capabilities: { prompt: false, boost: false, warmServer: true, cleanMode: false, punctuation: true },
      sizeLabel: '469 MB',
      ramEstimateMb: 1497,
      speedLabel: '≈ GigaAM-v4 (Apple Silicon, MPS)',
      recommendedFor: '+10,000 rare technical terms; may occasionally Latinize common words',
      recommendedForKey: 'recGigaamDev10k',
      artifact: {
        kind: 'gigaam-hf',
        hfRepo: 'alesha-pro/GigaAM-Dev-GGUF',
        revision: 'rnnt',
        multilingual: false,
        pythonPaths: [join(home, '.dsh/speech-to-text/venvs/gigaam/bin/python')],
        cacheDirs: [join(home, '.dsh/speech-to-text/models/gigaam-dev-10k')]
      }
    }
  ];
}

async function firstExisting(paths, fs, { executable = false, directory = false } = {}) {
  for (const candidate of paths ?? []) {
    if (typeof candidate !== 'string' || !isAbsolute(candidate) || candidate.includes('\0')) continue;
    try {
      const stat = await fs.stat(candidate);
      if (directory ? stat.isDirectory() : (stat.isFile() && stat.size > 0 && (!executable || (stat.mode & 0o111) !== 0))) {
        return { path: candidate, size: stat.size };
      }
    } catch { /* try next candidate */ }
  }
  return null;
}

const COMMIT_HASH_RE = /^[a-f0-9]{7,64}$/i;
const WEIGHT_FILE_RE = /\.(?:safetensors|bin|pt|ckpt|pth|npz)$/i;

async function verifySnapshotDir(dir, fs) {
  try {
    const dirStat = await fs.stat(dir);
    if (!dirStat.isDirectory()) return false;
    const configStat = await fs.stat(join(dir, 'config.json'));
    if (!configStat.isFile() || configStat.size <= 0) return false;
    if (typeof fs.readdir !== 'function') return true;
    const names = await fs.readdir(dir);
    const weightCandidates = names.filter(name => typeof name === 'string' && WEIGHT_FILE_RE.test(name));
    if (!weightCandidates.length) return false;
    // Always use fs.stat() (never dirent.isFile()) because HF Hub snapshots store weights as symlinks into ../../blobs/.
    for (const name of weightCandidates) {
      try {
        const wStat = await fs.stat(join(dir, name));
        if (wStat.isFile() && wStat.size > 0) return true;
      } catch { /* broken symlink; keep checking */ }
    }
    return false;
  } catch {
    return false;
  }
}

async function inspectHfCache(cacheDir, revision, fs) {
  if (!cacheDir) return null;
  const rev = typeof revision === 'string' && /^[\w.-]{1,64}$/.test(revision) ? revision : 'main';
  // 1. Prefer pinned ref commit hash from refs/<revision>
  if (typeof fs.readFile === 'function') {
    try {
      const rawHash = (await fs.readFile(join(cacheDir, 'refs', rev), 'utf8')).trim();
      if (COMMIT_HASH_RE.test(rawHash)) {
        const candidate = join(cacheDir, 'snapshots', rawHash);
        if (await verifySnapshotDir(candidate, fs)) {
          return { snapshotDir: candidate, commitHash: rawHash };
        }
      }
    } catch { /* fall through to snapshots scan */ }
  }
  // 2. Fall back to scanning snapshots/ for a valid snapshot directory
  if (typeof fs.readdir === 'function') {
    try {
      const snapshotsRoot = join(cacheDir, 'snapshots');
      const entries = await fs.readdir(snapshotsRoot);
      for (const name of entries) {
        if (typeof name !== 'string' || !name || name.includes('/') || name.includes('..')) continue;
        const candidate = join(snapshotsRoot, name);
        if (await verifySnapshotDir(candidate, fs)) {
          return { snapshotDir: candidate, commitHash: COMMIT_HASH_RE.test(name) ? name : null };
        }
      }
    } catch { /* no valid snapshot */ }
  }
  return null;
}

/** Stat-only discovery. Never spawns processes or loads weights. */
export async function inspectModelEntry(entry, { fs = nodeFs } = {}) {
  if (entry.artifact?.kind === 'ggml') {
    const [model, cli, server] = await Promise.all([
      firstExisting(entry.artifact.paths, fs),
      firstExisting([entry.artifact.cliPath], fs, { executable: true }),
      firstExisting([entry.artifact.serverPath], fs, { executable: true })
    ]);
    const installed = Boolean(model && (server || cli));
    return {
      ...entry,
      installed,
      runtimeReady: Boolean(server || cli),
      warmAvailable: Boolean(server),
      resolved: {
        modelPath: model?.path ?? entry.artifact.paths?.[0] ?? null,
        modelSize: model?.size ?? 0,
        cliPath: cli?.path ?? null,
        serverPath: server?.path ?? null
      }
    };
  }

  if (entry.artifact?.kind === 'mlx-hf' || entry.artifact?.kind === 'gigaam-hf') {
    const [python, boostPython, cache] = await Promise.all([
      firstExisting(entry.artifact.pythonPaths, fs, { executable: true }),
      firstExisting(entry.artifact.boostPythonPaths ?? [], fs, { executable: true }),
      firstExisting(entry.artifact.cacheDirs, fs, { directory: true })
    ]);
    const snap = cache ? await inspectHfCache(cache.path, entry.artifact.revision, fs) : null;
    return {
      ...entry,
      installed: Boolean(python && snap?.snapshotDir),
      runtimeReady: Boolean(python),
      warmAvailable: Boolean(python && snap?.snapshotDir),
      boostReady: Boolean(entry.capabilities?.boost && boostPython),
      resolved: {
        pythonPath: python?.path ?? null,
        boostPythonPath: boostPython?.path ?? null,
        cacheDir: cache?.path ?? null,
        snapshotDir: snap?.snapshotDir ?? null,
        commitHash: snap?.commitHash ?? null
      }
    };
  }

  return { ...entry, installed: false, runtimeReady: false, warmAvailable: false, resolved: {} };
}

export async function discoverCatalog(entries, options = {}) {
  return Promise.all(entries.map(entry => inspectModelEntry(entry, options)));
}

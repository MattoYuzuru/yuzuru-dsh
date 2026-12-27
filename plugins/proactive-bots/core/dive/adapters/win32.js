import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const WIN32_HELPER_SCRIPT = fileURLToPath(new URL('./win32-helper.ps1', import.meta.url));
const MAX_PROBE_BUFFER = 256 * 1024;
const MAX_STDOUT_CAP = 1_048_576;

export function buildWin32Env(rawEnv = process.env) {
  const sysRoot = String(rawEnv.SystemRoot || rawEnv.WINDIR || 'C:\\Windows');
  return {
    SystemRoot: sysRoot,
    WINDIR: sysRoot,
    TEMP: String(rawEnv.TEMP || os.tmpdir()),
    TMP: String(rawEnv.TMP || os.tmpdir()),
    ...(rawEnv.LOCALAPPDATA ? { LOCALAPPDATA: String(rawEnv.LOCALAPPDATA) } : {}),
    ...(rawEnv.APPDATA ? { APPDATA: String(rawEnv.APPDATA) } : {}),
    PATH: `${sysRoot}\\System32;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`,
  };
}

export function win32HelperArgv(mode = 'bridge') {
  const flag = mode === 'probe' ? '-Probe' : (mode === 'computer' ? '-Computer' : '-Bridge');
  return ['-NoProfile', '-NonInteractive', '-File', WIN32_HELPER_SCRIPT, flag];
}

function defaultExecProbe(binary, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { ...opts, shell: false, maxBuffer: MAX_PROBE_BUFFER, timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

export function createWin32Adapter(overrides = {}) {
  const env = overrides.env ?? process.env;
  const arch = overrides.arch ?? os.arch();
  const isWin32 = (overrides.platform ?? process.platform) === 'win32';
  const probeData = overrides.win32Probe ?? null;

  function resolveProbeSnapshot() {
    if (probeData && typeof probeData === 'object') {
      const hasPs = probeData.powershell !== false;
      const hasDisplay = probeData.display !== false;
      const hasCapture = hasPs && Boolean(probeData.capture ?? hasDisplay);
      const hasOcr = hasPs && Boolean(probeData.ocr ?? true);
      const hasOverlay = hasPs && hasDisplay && Boolean(probeData.winforms ?? true) && Boolean(probeData.overlay ?? true);
      const hasUia = hasPs && Boolean(probeData.uia ?? true);
      return {
        supported: hasCapture && hasOcr,
        hasPs,
        hasDisplay,
        hasCapture,
        hasOcr,
        hasOverlay,
        hasUia,
        backend: probeData.backend || (hasCapture && hasOcr ? 'windows_graphics_capture_ocr' : 'unavailable'),
      };
    }
    if (!isWin32) {
      return {
        supported: false, hasPs: false, hasDisplay: false,
        hasCapture: false, hasOcr: false, hasOverlay: false, hasUia: false,
        backend: 'unavailable',
      };
    }
    const sysRoot = String(env.SystemRoot || env.WINDIR || 'C:\\Windows');
    const psExe = existsSync(`${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`) && existsSync(WIN32_HELPER_SCRIPT);
    const hasDisplay = Boolean(env.SESSIONNAME ? env.SESSIONNAME !== 'Services' : true);
    return {
      supported: psExe && hasDisplay,
      hasPs: psExe,
      hasDisplay,
      hasCapture: psExe && hasDisplay,
      hasOcr: psExe,
      hasOverlay: psExe && hasDisplay,
      hasUia: psExe,
      backend: psExe && hasDisplay ? 'windows_graphics_capture_ocr' : 'unavailable',
    };
  }

  function capabilities() {
    const p = resolveProbeSnapshot();
    const supported = overrides.supported !== undefined ? Boolean(overrides.supported) : p.supported;
    const overlay = supported && p.hasOverlay;
    return {
      supported,
      platform: 'win32',
      arch,
      backend: p.backend,
      features: {
        capture: supported && p.hasCapture,
        ocr: supported && p.hasOcr,
        overlay,
        drawing: overlay,
        clickThrough: overlay,
        autonomous: supported && p.hasUia,
        activeWindow: supported && p.hasUia,
        onDeviceLlm: false,
      },
    };
  }

  async function probeRuntime(signal) {
    if (overrides.execProbe) {
      const res = await overrides.execProbe('powershell.exe', win32HelperArgv('probe'), {
        shell: false, env: buildWin32Env(env), signal,
      });
      return typeof res === 'string' ? JSON.parse(res) : res;
    }
    if (!isWin32) return { ok: false };
    const stdout = await defaultExecProbe('powershell.exe', win32HelperArgv('probe'), {
      env: buildWin32Env(env), signal,
    });
    return JSON.parse(stdout);
  }

  async function launch({ dataDir, signal, onMessage, onClose, redactor = null, exclusions = [], privateText = null }) {
    const caps = capabilities();
    if (!caps.supported) throw new Error('dive_platform');
    signal?.throwIfAborted();
    const argv = win32HelperArgv('bridge');
    const cleanEnv = buildWin32Env(env);
    const child = overrides.spawnHelper
      ? await overrides.spawnHelper({ command: 'powershell.exe', args: argv, shell: false, env: cleanEnv, dataDir, signal })
      : spawn('powershell.exe', argv, {
          shell: false,
          env: cleanEnv,
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        });
    const scrubbedOnMessage = (msg) => {
      const clean = overrides.scrubBridgeMessage
        ? overrides.scrubBridgeMessage(msg, { redactor, exclusions, privateText })
        : msg;
      if (clean) onMessage?.(clean);
    };
    return overrides.connectNative(child, {
      signal,
      onMessage: scrubbedOnMessage,
      onClose,
      maxBufferBytes: MAX_STDOUT_CAP,
    });
  }

  return {
    platform: 'win32',
    capabilities,
    available: () => capabilities().supported,
    probeRuntime,
    launch,
    helperArgv: win32HelperArgv,
    buildEnv: () => buildWin32Env(env),
  };
}

export async function invokeWin32Computer(input, signal, overrides = {}) {
  const env = buildWin32Env(overrides.env ?? process.env);
  const argv = win32HelperArgv('computer');
  if (overrides.execProbe) {
    const res = await overrides.execProbe('powershell.exe', argv, {
      shell: false, env, input: JSON.stringify(input), signal, maxBuffer: 64 * 1024,
    });
    return typeof res === 'string' ? JSON.parse(res) : res;
  }
  return new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', argv, {
      shell: false, env, timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true, signal,
    }, (error, stdout) => {
      if (error || signal?.aborted) return reject(error || new Error('aborted'));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(input));
  });
}

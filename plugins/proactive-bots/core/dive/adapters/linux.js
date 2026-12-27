import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const LINUX_HELPER_SCRIPT = fileURLToPath(new URL('./linux-helper.py', import.meta.url));
const MAX_PROBE_BUFFER = 256 * 1024;
const MAX_STDOUT_CAP = 1_048_576;

export function detectLinuxSession(env = process.env) {
  const xdg = String(env.XDG_SESSION_TYPE || '').trim().toLowerCase();
  if (xdg === 'wayland' || env.WAYLAND_DISPLAY) return 'wayland';
  if (xdg === 'x11' || env.DISPLAY) return 'x11';
  return 'headless';
}

export function buildLinuxEnv(rawEnv = process.env) {
  const out = {
    PATH: String(rawEnv.PATH || '/usr/local/bin:/usr/bin:/bin'),
    HOME: String(rawEnv.HOME || os.homedir()),
    TMPDIR: String(rawEnv.TMPDIR || os.tmpdir()),
    LANG: String(rawEnv.LANG || 'en_US.UTF-8'),
  };
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (rawEnv[key]) out[key] = String(rawEnv[key]);
  }
  return out;
}

export function linuxHelperArgv(mode = 'bridge', sessionType = 'x11') {
  const safeSession = sessionType === 'wayland' ? 'wayland' : 'x11';
  if (mode === 'probe') return ['-I', LINUX_HELPER_SCRIPT, '--probe', '--session', safeSession];
  if (mode === 'computer') return ['-I', LINUX_HELPER_SCRIPT, '--computer', '--session', safeSession];
  return ['-I', LINUX_HELPER_SCRIPT, '--bridge', '--session', safeSession];
}

function commandExists(bin, pathStr) {
  for (const dir of String(pathStr || '/usr/bin:/bin').split(':').filter(Boolean)) {
    if (existsSync(`${dir}/${bin}`)) return true;
  }
  return false;
}

function hasAnyFile(paths) {
  return paths.some(p => existsSync(p));
}

function hasWaylandOverlayLib() {
  return hasAnyFile([
    '/usr/lib/girepository-1.0/GtkLayerShell-0.1.typelib',
    '/usr/lib/x86_64-linux-gnu/girepository-1.0/GtkLayerShell-0.1.typelib',
    '/usr/lib/aarch64-linux-gnu/girepository-1.0/GtkLayerShell-0.1.typelib',
    '/usr/local/lib/girepository-1.0/GtkLayerShell-0.1.typelib',
    '/usr/lib64/girepository-1.0/GtkLayerShell-0.1.typelib',
  ]);
}

function hasX11OverlayLib() {
  return hasAnyFile([
    '/usr/lib/girepository-1.0/Gtk-3.0.typelib',
    '/usr/lib/x86_64-linux-gnu/girepository-1.0/Gtk-3.0.typelib',
    '/usr/lib/aarch64-linux-gnu/girepository-1.0/Gtk-3.0.typelib',
    '/usr/lib64/girepository-1.0/Gtk-3.0.typelib',
    '/usr/lib/x86_64-linux-gnu/libXext.so.6',
    '/usr/lib/aarch64-linux-gnu/libXext.so.6',
    '/usr/lib/libXext.so.6',
    '/usr/lib64/libXext.so.6',
  ]);
}

function defaultExecProbe(binary, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { ...opts, shell: false, maxBuffer: MAX_PROBE_BUFFER, timeout: 5000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

export function createLinuxAdapter(overrides = {}) {
  const env = overrides.env ?? process.env;
  const arch = overrides.arch ?? os.arch();
  const isLinux = (overrides.platform ?? process.platform) === 'linux';
  const sessionType = overrides.sessionType ?? detectLinuxSession(env);
  const probeData = overrides.linuxProbe ?? null;

  function resolveProbeSnapshot() {
    if (probeData && typeof probeData === 'object') {
      const st = probeData.sessionType ?? sessionType;
      const hasSession = st === 'wayland' || st === 'x11';
      const hasOcr = Boolean(probeData.tesseract ?? true);
      const hasCapture = hasSession && Boolean(
        st === 'wayland'
          ? (probeData.grim || probeData.portal || probeData.pipewire || probeData.capture)
          : (probeData.import || probeData.xwd || probeData.capture),
      );
      const hasOverlay = hasSession && Boolean(
        st === 'wayland'
          ? (probeData.gtk && (probeData.layerShell || probeData.wlrLayerShell))
          : (probeData.gtk || probeData.xshape),
      );
      const hasActuation = hasSession && Boolean(
        st === 'wayland'
          ? (probeData.ydotool || probeData.libei || probeData.atspi)
          : (probeData.xdotool || probeData.atspi),
      );
      const backend = st === 'wayland'
        ? (probeData.portal ? 'xdg_portal_pipewire_tesseract' : 'wayland_grim_tesseract')
        : (st === 'x11' ? 'x11_tesseract' : 'headless');
      return {
        sessionType: st,
        supported: hasCapture && hasOcr,
        hasCapture,
        hasOcr,
        hasOverlay,
        hasActuation,
        blockOutFromScreencast: st === 'wayland' && Boolean(probeData.blockOutFromScreencast),
        backend,
      };
    }
    if (!isLinux || sessionType === 'headless') {
      return {
        sessionType,
        supported: false,
        hasCapture: false,
        hasOcr: false,
        hasOverlay: false,
        hasActuation: false,
        blockOutFromScreencast: false,
        backend: 'headless',
      };
    }
    const pathStr = env.PATH || '/usr/local/bin:/usr/bin:/bin';
    const hasOcr = commandExists('tesseract', pathStr);
    const hasWaylandCap = commandExists('grim', pathStr) || commandExists('pw-cat', pathStr);
    const hasX11Cap = commandExists('import', pathStr) || commandExists('xwd', pathStr);
    const hasCapture = sessionType === 'wayland' ? hasWaylandCap : hasX11Cap;
    const hasPy = commandExists('python3', pathStr);
    const hasOverlay = hasPy && hasCapture && (
      sessionType === 'wayland' ? hasWaylandOverlayLib() : hasX11OverlayLib()
    );
    const hasActuation = sessionType === 'wayland'
      ? (commandExists('ydotool', pathStr) || commandExists('gdbus', pathStr))
      : (commandExists('xdotool', pathStr) || commandExists('xprop', pathStr));
    return {
      sessionType,
      supported: hasCapture && hasOcr,
      hasCapture,
      hasOcr,
      hasOverlay,
      hasActuation,
      blockOutFromScreencast: false,
      backend: sessionType === 'wayland' ? 'wayland_grim_tesseract' : 'x11_tesseract',
    };
  }

  function capabilities() {
    const p = resolveProbeSnapshot();
    const supported = overrides.supported !== undefined ? Boolean(overrides.supported) : p.supported;
    const overlay = supported && p.hasOverlay;
    return {
      supported,
      platform: 'linux',
      arch,
      sessionType: p.sessionType,
      backend: p.backend,
      features: {
        capture: supported && p.hasCapture,
        ocr: supported && p.hasOcr,
        overlay,
        drawing: overlay,
        clickThrough: overlay,
        autonomous: supported && p.hasActuation,
        activeWindow: supported && p.hasActuation,
        onDeviceLlm: false,
      },
    };
  }

  async function probeRuntime(signal) {
    const p = resolveProbeSnapshot();
    const argv = linuxHelperArgv('probe', p.sessionType);
    const cleanEnv = buildLinuxEnv(env);
    if (overrides.execProbe) {
      const res = await overrides.execProbe('python3', argv, { shell: false, env: cleanEnv, signal });
      return typeof res === 'string' ? JSON.parse(res) : res;
    }
    if (!isLinux) return { ok: false, sessionType: p.sessionType };
    const stdout = await defaultExecProbe('python3', argv, { env: cleanEnv, signal });
    return JSON.parse(stdout);
  }

  // Mask out overlay bounding boxes from OCR/capture coordinates when compositor
  // lacks `block-out-from "screencast"` to avoid self-capture feedback loops.
  function applyOverlayBboxMask(msg, overlayBboxes = []) {
    if (!Array.isArray(overlayBboxes) || !overlayBboxes.length || msg?.kind !== 'reading' || !Array.isArray(msg.rows)) {
      return msg;
    }
    const insideOverlay = (x, y) => overlayBboxes.some(b =>
      x >= b.x && x <= (b.x + b.w) && y >= b.y && y <= (b.y + b.h));
    const rows = msg.rows.filter(r => !insideOverlay(r.x, r.y));
    return { ...msg, rows };
  }

  async function launch({ dataDir, signal, onMessage, onClose, redactor = null, exclusions = [], privateText = null }) {
    const caps = capabilities();
    if (!caps.supported) throw new Error('dive_platform');
    signal?.throwIfAborted();
    const p = resolveProbeSnapshot();
    const argv = linuxHelperArgv('bridge', p.sessionType);
    const cleanEnv = buildLinuxEnv(env);
    let overlayBboxes = [];
    const child = overrides.spawnHelper
      ? await overrides.spawnHelper({ command: 'python3', args: argv, shell: false, env: cleanEnv, dataDir, signal })
      : spawn('python3', argv, {
          shell: false,
          env: cleanEnv,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
    const scrubbedOnMessage = (msg) => {
      const masked = p.blockOutFromScreencast ? msg : applyOverlayBboxMask(msg, overlayBboxes);
      const clean = overrides.scrubBridgeMessage
        ? overrides.scrubBridgeMessage(masked, { redactor, exclusions, privateText })
        : masked;
      if (clean) onMessage?.(clean);
    };
    const bridge = await overrides.connectNative(child, {
      signal,
      onMessage: scrubbedOnMessage,
      onClose,
      maxBufferBytes: MAX_STDOUT_CAP,
    });
    const origSend = bridge.send.bind(bridge);
    bridge.send = (msg) => {
      if (msg?.cmd === 'overlay.render' && Array.isArray(msg.primitives)) {
        overlayBboxes = msg.primitives
          .map(pr => pr?.anchor)
          .filter(a => a && Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.w) && Number.isFinite(a.h));
      }
      return origSend(msg);
    };
    return bridge;
  }

  return {
    platform: 'linux',
    capabilities,
    available: () => capabilities().supported,
    probeRuntime,
    launch,
    helperArgv: mode => linuxHelperArgv(mode, resolveProbeSnapshot().sessionType),
    buildEnv: () => buildLinuxEnv(env),
  };
}

export async function invokeLinuxComputer(input, signal, overrides = {}) {
  const env = buildLinuxEnv(overrides.env ?? process.env);
  const sessionType = overrides.sessionType ?? detectLinuxSession(env);
  const argv = linuxHelperArgv('computer', sessionType);
  if (overrides.execProbe) {
    const res = await overrides.execProbe('python3', argv, {
      shell: false, env, input: JSON.stringify(input), signal, maxBuffer: 64 * 1024,
    });
    return typeof res === 'string' ? JSON.parse(res) : res;
  }
  return new Promise((resolve, reject) => {
    const child = execFile('python3', argv, {
      shell: false, env, timeout: 15_000, maxBuffer: 64 * 1024, signal,
    }, (error, stdout) => {
      if (error || signal?.aborted) return reject(error || new Error('aborted'));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(input));
  });
}

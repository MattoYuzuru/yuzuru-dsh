import { spawn as nodeSpawn } from 'node:child_process';

const WATCHDOG_SCRIPT = [
  'const [ppid, cpid] = process.argv.slice(1).map(Number);',
  'const alive = p => { try { process.kill(p, 0); return true; } catch (e) { return e?.code === "EPERM"; } };',
  'const killGroup = p => { try { if (process.platform !== "win32") process.kill(-p, "SIGKILL"); } catch {} try { process.kill(p, "SIGKILL"); } catch {} };',
  'const timer = setInterval(() => {',
  '  if (!alive(cpid)) { clearInterval(timer); process.exit(0); }',
  '  if (!alive(ppid)) { killGroup(cpid); clearInterval(timer); process.exit(0); }',
  '}, 1500);'
].join('\n');

export function killProcessGroup(child, sig = 'SIGTERM') {
  if (!child) return false;
  let signaled = false;
  const pid = child.pid;
  if (process.platform !== 'win32' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, sig);
      signaled = true;
    } catch { /* fallback to direct child.kill below */ }
  }
  try {
    if (child.kill(sig)) signaled = true;
  } catch { /* ignore ESRCH */ }
  return signaled;
}

/**
 * Registers synchronous process exit/signal cleanup + an optional detached parent-PID
 * watchdog for long-lived native child servers (whisper-server, llama-server) that
 * do not implement --parent-pid natively.
 */
export function registerChildGuard(child, { isRealProcess = false, spawnWatchdog = null } = {}) {
  let cleaned = false;
  let watchdog = null;

  const killSync = () => {
    killProcessGroup(child, 'SIGKILL');
  };

  const onExit = () => {
    killSync();
  };

  const makeSignalHandler = sig => () => {
    killSync();
    cleanup();
    // If we are the only listener for this signal, restore default termination.
    if (process.listenerCount(sig) === 0) {
      try { process.kill(process.pid, sig); } catch {}
    }
  };

  const onSigInt = makeSignalHandler('SIGINT');
  const onSigTerm = makeSignalHandler('SIGTERM');

  process.on('exit', onExit);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const pid = child?.pid;
  if (Number.isSafeInteger(pid) && pid > 0 && (isRealProcess || typeof spawnWatchdog === 'function')) {
    try {
      const launcher = typeof spawnWatchdog === 'function' ? spawnWatchdog : nodeSpawn;
      watchdog = launcher(
        process.execPath,
        ['-e', WATCHDOG_SCRIPT, String(process.pid), String(pid)],
        { detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true }
      );
      watchdog?.unref?.();
    } catch {
      watchdog = null;
    }
  }

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    process.removeListener('exit', onExit);
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    if (watchdog) {
      try { watchdog.kill('SIGKILL'); } catch {}
      watchdog = null;
    }
  }

  child?.once?.('close', cleanup);
  child?.once?.('exit', cleanup);

  return cleanup;
}

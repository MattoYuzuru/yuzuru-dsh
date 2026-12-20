/**
 * Native macOS window activation / un-hide helper for `@local/dsh-session-notify`.
 *
 * Security & lifecycle guarantees:
 *  - Zero shell execution: invokes `/usr/bin/open` directly via `execFile`
 *    with hardcoded constant arguments only (never accepts request-supplied
 *    URLs, bundle IDs, or application names).
 *  - Platform-guarded: gracefully returns `{ focused: false, reason: 'unsupported-platform' }`
 *    on non-macOS hosts.
 *  - Single-flight and debounced: prevents overlapping `open` spawns and coalesces
 *    rapid repeat clicks while allowing immediate retries after failures.
 *  - Disposal-safe: kills any in-flight child process and never cascades into
 *    fallback strategies after `dispose()`.
 */

import { execFile as nodeExecFile } from 'node:child_process';

export const OPEN_PATH = '/usr/bin/open';
export const DEFAULT_DEBOUNCE_MS = 350;
export const DEFAULT_TIMEOUT_MS = 5000;

/** Hardcoded, ordered macOS activation strategies for DeepSeek Harness. */
export const FOCUS_STRATEGIES = Object.freeze([
  Object.freeze({ name: 'url', args: Object.freeze(['dsh://open']) }),
  Object.freeze({ name: 'bundle', args: Object.freeze(['-b', 'com.deepseek.dsh']) }),
  Object.freeze({ name: 'app', args: Object.freeze(['-a', 'DeepSeek Harness']) }),
]);

/**
 * Create a lifecycle-managed macOS window focuser for DeepSeek Harness.
 * @param {{
 *   platform?: string,
 *   openPath?: string,
 *   execFile?: typeof nodeExecFile,
 *   debounceMs?: number,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createWindowFocuser(options = {}) {
  const platform = options.platform ?? process.platform;
  const openPath = options.openPath ?? OPEN_PATH;
  const execFile = options.execFile ?? nodeExecFile;
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0
    ? options.debounceMs
    : DEFAULT_DEBOUNCE_MS;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  let disposed = false;
  let inFlight = false;
  let lastFocusAt = -Infinity;
  let activeChild = null;

  function killActiveChild() {
    const child = activeChild;
    activeChild = null;
    if (!child || child.killed) return;
    try {
      child.kill?.('SIGTERM');
    } catch {
      // Child already exited.
    }
  }

  function runStrategy(args) {
    return new Promise((resolve) => {
      if (disposed) {
        resolve({ ok: false, disposed: true });
        return;
      }
      let settled = false;
      let child = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (activeChild === child) activeChild = null;
        resolve({ ok, disposed });
      };

      try {
        child = execFile(
          openPath,
          [...args],
          { timeout: timeoutMs, windowsHide: true },
          (error) => {
            finish(!error);
          },
        );
        if (child) {
          activeChild = child;
          child.on?.('error', () => {
            finish(false);
          });
        }
      } catch {
        finish(false);
      }
    });
  }

  /**
   * Focus / un-hide the DeepSeek Harness window on macOS.
   * @returns {Promise<{ focused: boolean, strategy?: string, reason?: string }>}
   */
  async function focusWindow() {
    if (disposed) return { focused: false, reason: 'disposed' };
    if (platform !== 'darwin') return { focused: false, reason: 'unsupported-platform' };
    if (inFlight) return { focused: false, reason: 'in-flight' };

    const elapsed = now() - lastFocusAt;
    if (elapsed >= 0 && elapsed < debounceMs) {
      return { focused: false, reason: 'debounced' };
    }

    inFlight = true;
    try {
      for (const strategy of FOCUS_STRATEGIES) {
        if (disposed) return { focused: false, reason: 'disposed' };
        const result = await runStrategy(strategy.args);
        if (disposed || result.disposed) return { focused: false, reason: 'disposed' };
        if (result.ok) {
          lastFocusAt = now();
          return { focused: true, strategy: strategy.name };
        }
      }
      return { focused: false, reason: 'focus-failed' };
    } finally {
      inFlight = false;
    }
  }

  function dispose() {
    disposed = true;
    killActiveChild();
  }

  return { focusWindow, dispose };
}

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { DEFAULT_DENIED_BUNDLE_IDS } from '../domain/defaults.js';
import { PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { createPrefixedId } from '../shared/ids.js';
import { createWin32Adapter, invokeWin32Computer } from '../dive/adapters/win32.js';
import { createLinuxAdapter, invokeLinuxComputer } from '../dive/adapters/linux.js';

const swift = fileURLToPath(new URL('./Computer.swift', import.meta.url));
const safeFailures = new Set(['APP_NOT_UNIQUE_OR_CLOSED', 'FOCUS_FAILED', 'ACCESSIBILITY_REQUIRED',
  'WINDOW_REQUIRED', 'BUTTON_CHANGED', 'PRESS_UNCONFIRMED', 'WINDOW_TOO_COMPLEX']);
const blocked = /(?:1password|onepassword|bitwarden|keychain|keypass|keepass|passwords|authenticator|loginwindow|securityagent|systemsettings|systempreferences|assistantd|securityui|systemevents|terminal|iterm|scripteditor|deepseek|codex|safari|chrom(?:e|ium)|firefox|brave|edgemac|msedge|arc\.browser|thebrowser\.browser|netnewswire\.browser|microsoft\.edg|torbrowser|(?:^|[._-])opera(?:$|[._-])|orion\.|vivaldi|waterfox|duckduckgo|yandex\.browser|google\.chrom|deepdive|gnome-keyring|kwallet|seahorse|konsole|gnome-terminal|alacritty|kitty|wezterm|xterm|\bfoot\b|tilix|terminator|urxvt|powershell|pwsh|cmd\.exe|wt\.exe|windowsterminal)/i;
export const unsafeTitle = /(?:password|passkey|sign.?in|log.?in|secret|token|keychain|api.?key|unlock|grant|approve|authorize|access|allow|permission|install|pay|buy|transfer|delete|erase|send|confirm|парол|секрет|токен|подтверд|разреш|доступ|войти|отправ|установ|удал|разблок|оплат|купить|перевести)|(?:\d[ -]?){6,}|[A-Za-z0-9_-]{24,}/iu;
export const validTitle = (label, redactor) => typeof label === 'string' && label.length <= 80 && label.trim() === label
  && /^[\p{L}\p{M}\p{N}., …!?()'’+\-]+$/u.test(label) && !unsafeTitle.test(label)
  && (redactor?.scrubString ? redactor.scrubString(label) === label : true);

const DARWIN_BUNDLE_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const WIN32_BUNDLE_RE = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+|[a-z0-9_ .-]{1,120}\.exe|[a-z0-9._-]+![a-z0-9._-]+)$/i;
const LINUX_BUNDLE_RE = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+|[a-z0-9][a-z0-9._-]{0,120}\.desktop|[a-z0-9][a-z0-9._-]{0,80})$/i;

export function eligibleBundle(bundle, deny = [], platform = process.platform) {
  if (typeof bundle !== 'string' || !bundle || bundle.length > 160 || /[\p{Cc}\p{Cf}]/u.test(bundle)) return false;
  const formatOk = platform === 'win32'
    ? WIN32_BUNDLE_RE.test(bundle)
    : platform === 'linux'
      ? LINUX_BUNDLE_RE.test(bundle)
      : (DARWIN_BUNDLE_RE.test(bundle) && !/\.(?:exe|desktop)$/i.test(bundle));
  if (!formatOk) return false;
  if (blocked.test(bundle)) return false;
  return ![...DEFAULT_DENIED_BUNDLE_IDS, ...deny].some(name => name.toLowerCase() === bundle.toLowerCase());
}

function nativeComputer(input, signal) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new PolicyDeniedError('COMPUTER_UNAVAILABLE'));
    const child = execFile('/usr/bin/swift', [swift], {
      signal, timeout: 15_000, maxBuffer: 48 * 1024, cwd: '/',
      env: { PATH: '/usr/bin:/bin', HOME: homedir(), TMPDIR: tmpdir() },
    }, (error, stdout) => {
      if (error || signal?.aborted) return fail();
      try { resolve(JSON.parse(stdout)); } catch { fail(); }
    });
    child.stdin.on('error', fail);
    child.stdin.end(JSON.stringify(input));
  });
}

export function createComputer(services, overrides = {}) {
  const platform = overrides.platform ?? process.platform;
  const platformAvailable = platform === 'darwin'
    ? (existsSync('/usr/bin/swift') && existsSync(swift)
      && (existsSync('/Library/Developer/CommandLineTools/usr/bin/swift') || existsSync('/Applications/Xcode.app/Contents/Developer')))
    : platform === 'win32'
      ? createWin32Adapter(overrides).capabilities().features.autonomous
      : platform === 'linux'
        ? createLinuxAdapter(overrides).capabilities().features.autonomous
        : false;
  const available = Boolean(overrides.invoke) || platformAvailable;
  const invoke = overrides.invoke ?? (
    platform === 'win32'
      ? (input, signal) => invokeWin32Computer(input, signal, overrides)
      : platform === 'linux'
        ? (input, signal) => invokeLinuxComputer(input, signal, overrides)
        : nativeComputer
  );
  const guard = services.actuationGateway?.computerUse;
  let inspected = null;
  // Only accept titles recently observed for this exact bot and app. Never store them on disk.
  const seen = new Map();
  const keyOf = (bot, bundle) => JSON.stringify([bot.id, bot.createdAt, bot.revision, bundle]);
  const forget = key => {
    clearTimeout(seen.get(key)?.timer);
    seen.delete(key);
  };
  const remember = (bot, bundle, buttons) => {
    const key = keyOf(bot, bundle);
    forget(key);
    while (seen.size >= 24) forget(seen.keys().next().value);
    const timer = setTimeout(() => forget(key), 180_000);
    timer.unref?.();
    seen.set(key, { timer, botId: bot.id, buttons: [...buttons], until: Date.now() + 180_000 });
  };

  const validate = (bot, input) => {
    const caps = bot.capabilities?.computerUse;
    if (!available || !guard) throw new PolicyDeniedError('COMPUTER_UNAVAILABLE');
    if (!caps?.enabled || !eligibleBundle(input.bundleId, caps.deniedBundleIds, platform)
        || !caps.allowedBundleIds?.includes(input.bundleId)) throw new PolicyDeniedError('APP_NOT_GRANTED');
    if (!['focus', 'controls', 'press'].includes(input.operation)
      || (input.operation === 'press' ? !validTitle(input.label, services.redactor) : input.label !== undefined)) {
      throw new ValidationError('APP_ACTION_INVALID');
    }
    if (input.operation === 'press') {
      const row = seen.get(keyOf(bot, input.bundleId));
      if (!row || row.until <= Date.now() || row.buttons.filter(name => name === input.label).length !== 1) {
        throw new PolicyDeniedError('APP_READ_CONTROLS_FIRST');
      }
    }
    return { operation: input.operation, bundleId: input.bundleId, ...(input.label ? { label: input.label } : {}) };
  };

  return {
    validate,
    status: () => ({ available: available && Boolean(guard), accessibility: inspected, busy: Boolean(guard?.activeHolder), platform }),
    clear(botId) {
      if (!botId) inspected = null;
      for (const [key, row] of seen) if (!botId || row.botId === botId) forget(key);
    },
    async inspect(signal) {
      if (!available) throw new PolicyDeniedError('COMPUTER_UNAVAILABLE');
      const result = await invoke({ operation: 'inspect' }, signal);
      signal?.throwIfAborted();
      if (!result?.ok || !Array.isArray(result.apps)) throw new PolicyDeniedError('COMPUTER_UNAVAILABLE');
      inspected = result.accessibility === true;
      return { accessibility: inspected, apps: result.apps.filter(b => eligibleBundle(b, [], platform)).slice(0, 100) };
    },
    async perform(bot, input, signal, opts = {}) {
      const action = validate(bot, input);
      const ownerRunId = opts?.ownerRunId || null;
      const runId = ownerRunId || createPrefixedId('computer');
      const caps = bot.capabilities.computerUse;
      signal?.throwIfAborted();
      if (ownerRunId) {
        if (!guard.activeHolder || guard.activeHolder.runId !== ownerRunId || guard.activeHolder.yielded) {
          throw new PolicyDeniedError('COMPUTER_RELEASED');
        }
      } else {
        if (guard.activeHolder) throw new PolicyDeniedError('COMPUTER_BUSY');
        guard.acquireInputMutex({ runId, botId: bot.id });
      }
      try {
        guard.executeAction({ runId, targetBundleId: action.bundleId, actionKind: action.operation,
          botAllowedBundleIds: caps.allowedBundleIds, botDeniedBundleIds: caps.deniedBundleIds });
        forget(keyOf(bot, action.bundleId));
        const result = await invoke(action, signal).catch(() => null);
        signal?.throwIfAborted();
        if (guard.activeHolder?.runId !== runId || guard.activeHolder?.yielded) throw new PolicyDeniedError('COMPUTER_RELEASED');
        if (result?.code === 'ACCESSIBILITY_REQUIRED') inspected = false;
        if (result?.ok !== true) throw new PolicyDeniedError(safeFailures.has(result?.code) ? result.code : 'COMPUTER_UNAVAILABLE');
        if (action.operation !== 'controls') return { executed: true, operation: action.operation };
        if (!Array.isArray(result.buttons)) throw new PolicyDeniedError('COMPUTER_UNAVAILABLE');
        inspected = true;
        const buttons = result.buttons.filter(v => validTitle(v, services.redactor)).slice(0, 60);
        remember(bot, action.bundleId, buttons);
        return { buttons, trustTier: 'T3_EXTERNAL_UNTRUSTED', operation: action.operation };
      } finally { if (!ownerRunId) guard.releaseInputMutex(runId); }
    },
  };
}

import os from 'node:os';
import { createDarwinAdapter } from './adapters/darwin.js';
import { createWin32Adapter } from './adapters/win32.js';
import { createLinuxAdapter } from './adapters/linux.js';

const SENSITIVE_PATTERN = /incognito|inprivate|private (window|browsing|tab|key)|приватн|инкогнито|частный доступ|банковск|banking|onepassword|1password|bitwarden|keepass|keychain|связка ключей|sign[ -]?in|войти в|log[ -]?in|password|passkey|парол|секрет|номер карты|CVV|CVC|OTP|2FA|PIN|seed phrase|recovery phrase|api[ _-]?key|access[ _-]?token|bearer\s+|[\u200b-\u200f]/iu;

export const MAX_BRIDGE_STDOUT_BYTES = 900_000;
export const BRIDGE_STDOUT_HARD_CAP = 1_048_576;

export function connectNative(child, { signal, onMessage, onClose, maxBufferBytes = MAX_BRIDGE_STDOUT_BYTES }) {
  const cap = Math.min(BRIDGE_STDOUT_HARD_CAP, Math.max(16_384, Number(maxBufferBytes) || MAX_BRIDGE_STDOUT_BYTES));
  return new Promise((resolve, reject) => {
    let ready = false, closed = false, carry = '';
    const timeout = setTimeout(() => close(true), 12000);
    timeout.unref?.();
    function close(failed = false) {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', abort);
      clearTimeout(timeout);
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      if (child.exitCode == null && child.signalCode == null) {
        try { child.kill('SIGTERM'); } catch {}
      }
      if (!ready) reject(new Error('dive_start'));
      else onClose?.(failed);
    }
    function abort() { close(false); }
    const bridge = {
      close: abort,
      send(msg) {
        if (closed || !child.stdin?.writable) throw new Error('dive_closed');
        if (!child.stdin.write(JSON.stringify(msg) + '\n')) close(true);
      },
    };
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => close(true));
    child.on('exit', code => close(code !== 0));
    child.stdin?.on('error', () => close(true));
    child.stdout?.on('error', () => close(true));
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', data => {
      if (closed) return;
      carry += data;
      if (Buffer.byteLength(carry, 'utf8') > cap) return close(true);
      try {
        let at;
        while (!closed && (at = carry.indexOf('\n')) >= 0) {
          const line = carry.slice(0, at);
          carry = carry.slice(at + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line);
          if (!ready) {
            if (message?.kind !== 'ready' || message.protocol !== 1) return close(true);
            clearTimeout(timeout);
            ready = true;
            resolve(bridge);
          } else {
            onMessage?.(message);
          }
        }
      } catch {
        close(true);
      }
    });
    if (signal?.aborted) close(false);
  });
}

export function defaultPrivateText(text, exclusions = []) {
  if (typeof text !== 'string') return true;
  const clean = text.normalize('NFKC').replace(/\s+/gu, ' ');
  return SENSITIVE_PATTERN.test(clean)
    || exclusions.some(word => word && clean.toLowerCase().includes(String(word).normalize('NFKC').toLowerCase()));
}

export function scrubBridgeMessage(message, { redactor = null, exclusions = [], privateText = null } = {}) {
  if (!message || typeof message !== 'object') return null;
  const isPrivate = (value) => {
    if (typeof value !== 'string') return false;
    if (privateText?.(value, exclusions)) return true;
    if (defaultPrivateText(value, exclusions)) return true;
    if (redactor?.scrubString && redactor.scrubString(value) !== value) return true;
    return false;
  };
  const scrub = (value, max = 512) => {
    if (typeof value !== 'string') return '';
    const cleaned = redactor?.scrubString ? redactor.scrubString(value) : value;
    return cleaned.slice(0, max);
  };

  if (message.kind === 'frame') {
    const app = String(message.app ?? '');
    const labels = Array.isArray(message.labels) ? message.labels : [];
    const audit = typeof message.audit === 'string' ? message.audit : '';
    if (isPrivate(app) || labels.some(isPrivate) || (audit && isPrivate(audit))) {
      return { kind: 'state', phase: 'blocked', source: message.source || 'window', reason: 'private' };
    }
    return {
      ...message,
      app: scrub(app, 64),
      labels: labels.map(l => scrub(l, 96)).filter(Boolean),
      ...(message.audit ? { audit: scrub(audit, 16_000) } : {}),
    };
  }

  if (message.kind === 'reading') {
    const audit = typeof message.audit === 'string' ? message.audit : '';
    const rows = Array.isArray(message.rows) ? message.rows : [];
    if (isPrivate(audit) || rows.some(r => isPrivate(r?.text))) {
      return { kind: 'state', phase: 'blocked', source: 'call', reason: 'private' };
    }
    return {
      ...message,
      audit: scrub(audit, 16_000),
      rows: rows.map(r => ({
        x: Number(r.x),
        y: Number(r.y),
        text: scrub(r.text, 180),
      })).filter(r => Number.isFinite(r.x) && Number.isFinite(r.y) && r.text),
    };
  }

  if (message.kind === 'state' && typeof message.app === 'string' && message.app) {
    if (isPrivate(message.app)) {
      return { kind: 'state', phase: 'blocked', source: message.source || 'window', reason: 'private' };
    }
    return { ...message, app: scrub(message.app, 64) };
  }

  return message;
}

export function normalizeCapabilities(raw = {}) {
  const platform = ['darwin', 'win32', 'linux'].includes(raw.platform) ? raw.platform : process.platform;
  const f = raw.features ?? {};
  const features = {
    capture: Boolean(f.capture),
    ocr: Boolean(f.ocr),
    overlay: Boolean(f.overlay),
    drawing: Boolean(f.drawing),
    clickThrough: Boolean(f.clickThrough),
    autonomous: Boolean(f.autonomous),
    activeWindow: Boolean(f.activeWindow),
    onDeviceLlm: Boolean(f.onDeviceLlm),
  };
  const supported = raw.supported !== undefined
    ? Boolean(raw.supported)
    : (features.capture && features.ocr);
  return {
    supported,
    platform,
    arch: String(raw.arch || os.arch()),
    backend: String(raw.backend || 'none'),
    features,
    ...(raw.sessionType ? { sessionType: raw.sessionType } : {}),
  };
}

export function createPlatformAdapter(overrides = {}) {
  const platform = overrides.platform ?? process.platform;
  if (platform === 'darwin') return createDarwinAdapter({ ...overrides, connectNative, scrubBridgeMessage });
  if (platform === 'win32') return createWin32Adapter({ ...overrides, connectNative, scrubBridgeMessage });
  if (platform === 'linux') return createLinuxAdapter({ ...overrides, connectNative, scrubBridgeMessage });
  return {
    platform,
    capabilities: () => normalizeCapabilities({
      supported: false,
      platform,
      arch: overrides.arch ?? os.arch(),
      backend: 'unsupported',
      features: {},
    }),
    available: () => false,
    async launch() { throw new Error('dive_platform'); },
  };
}

export function capabilities(overrides = {}) {
  return normalizeCapabilities(createPlatformAdapter(overrides).capabilities());
}

export function available(overrides = {}) {
  return capabilities(overrides).supported;
}

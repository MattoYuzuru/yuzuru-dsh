/** Signed public reads and independent cloud-side sessions. Never send the profile, site vault, raw bridge key or browser state. */
import { constants, openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { PolicyDeniedError } from '../shared/errors.js';

const publicRoute = '/v1/browser/read';
const sessionRoute = '/v1/browser/session';

function readKey(file) {
  let fd;
  try {
    if (!isAbsolute(file)) throw new Error();
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536 || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw new Error();
    const key = JSON.parse(readFileSync(fd, 'utf8'))?.dsh_dots_hmac_secret;
    if (typeof key === 'string' && key.trim().length >= 32) return key.trim();
  } catch {} finally { if (fd !== undefined) closeSync(fd); }
  throw new PolicyDeniedError('BROWSER_CLOUD_AUTH_FILE_REQUIRED');
}

function daemonOrigin(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch {}
  if (!parsed || parsed.origin !== raw.replace(/\/$/, '')
    || !(parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(parsed.hostname)))) {
    throw new PolicyDeniedError('BROWSER_CLOUD_ORIGIN_REQUIRED');
  }
  return parsed.origin;
}

export function cloudReaderOrigin(env) { return daemonOrigin(env?.DSH_DOTS_BROWSER_CLOUD_URL); }

export async function readCloudPage(options) {
  return requestPage(options, publicRoute);
}

export async function readCloudSession(options) {
  return requestPage(options, sessionRoute);
}

async function requestPage({ env, fetchImpl, botId, url, signal, binding, interaction, discover = false }, route) {
  const origin = cloudReaderOrigin(env);
  const key = readKey(env.DSH_DOTS_AUTH_FILE);
  const request = route === publicRoute ? { botId, url }
    : discover ? { botId, action: 'discover' }
    : interaction ? { botId, url, action: 'control', binding, approvalId: interaction.approvalId,
      expiresAt: interaction.expiresAt, control: interaction.control }
    : binding ? { botId, url, action: 'read', binding } : { botId, url, action: 'probe' };
  const body = JSON.stringify(request);
  const timestamp = String(Date.now());
  const hash = createHash('sha256').update(body).digest('hex');
  const signature = createHmac('sha256', key).update(['POST', route, timestamp, hash].join('\n')).digest('hex');
  try {
    const response = await (fetchImpl || globalThis.fetch)(origin + route, {
      method: 'POST', redirect: 'error', credentials: 'omit', signal,
      body, headers: {
        'content-type': 'application/json',
        'x-dots-timestamp': timestamp,
        'x-dots-signature': 'hmac-sha256=' + signature,
      },
    });
    if (!response.ok) {
      await response.body?.cancel?.();
      if (route === sessionRoute && response.status === 409) return { ok: false, code: 'AUTH_REQUIRED' };
      if ([401, 403].includes(response.status)) return { ok: false, code: 'CLOUD_DENIED' };
      return { ok: false, code: 'BROWSER_UNAVAILABLE' };
    }
    const parts = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 96 * 1024) throw new Error();
      parts.push(chunk);
    }
    const raw = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (route === sessionRoute) {
      if (discover) {
        if (raw?.ok !== true || !Array.isArray(raw.pages) || raw.pages.length > 64 ||
          !raw.pages.every(v => typeof v === 'string' && v.length <= 1024)) return { ok: false, code: 'CLOUD_DENIED' };
        return { ok: true, pages: raw.pages };
      }
      if (raw?.ok !== true || raw.origin !== new URL(url).origin || !/^[a-f0-9]{64}$/.test(raw.binding)
          || (binding && binding !== raw.binding)) return { ok: false, code: 'CLOUD_DENIED' };
      if (!binding) return { ok: true, binding: raw.binding };
    }
    if (raw?.ok === true && raw.trustTier === 'T3_EXTERNAL_UNTRUSTED' && typeof raw.text === 'string') {
      return { ok: true, origin: raw.origin, text: raw.text, truncated: raw.truncated === true,
        ...(route === sessionRoute ? { actionsTaken: raw.actionsTaken, controls: raw.controls } : {}) };
    }
  } catch {}
  return { ok: false, code: 'BROWSER_UNAVAILABLE' };
}

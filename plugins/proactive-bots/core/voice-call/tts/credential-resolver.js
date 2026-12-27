/**
 * Host-Only TTS Credential Resolver (`credential-resolver.js`).
 *
 * Strictly resolves Cloud TTS API keys on Host from `ctx.credentials`, `vaultBroker`,
 * or `process.env`, registers resolved secrets in `RedactionEngine`, and exposes
 * stat-only `isEngineConfigured()` boolean checks that NEVER leak key values.
 */

import { getOptionalService } from '../../shared/cordis-utils.js';

async function tryReadCredential(creds, key) {
  if (!creds || !key) return null;
  try {
    let raw = null;
    if (typeof creds.resolve === 'function') {
      raw = await creds.resolve(key);
    } else if (typeof creds.readRecord === 'function') {
      raw = await creds.readRecord(key);
    } else if (typeof creds.get === 'function') {
      raw = await creds.get(key);
    }
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    const val = raw?.secret ?? raw?.apiKey ?? raw?.value ?? raw?.token ?? null;
    if (typeof val === 'string' && val.trim()) return val.trim();
  } catch {
    // Missing record or permission error -> treat as unconfigured
  }
  return null;
}

// Credential services may not accept an AbortSignal. Stop waiting for the
// current lookup and never try another alias or dispatch late audio on abort.
async function lookup(creds, key, signal) {
  if (!signal) return tryReadCredential(creds, key);
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const stop = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([tryReadCredential(creds, key), cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/**
 * Resolve raw API key strictly on Host boundary. Registers resolved value with `redactor`
 * so it can never leak in error strings or event telemetry.
 */
export async function resolveTtsApiKey(engineMeta, {
  ctx = null,
  credentials = null,
  vaultBroker = null,
  redactor = null,
  env = process.env,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (!engineMeta || engineMeta.location !== 'cloud') return null;

  const creds = credentials ?? vaultBroker?._getCredentialsService?.() ?? getOptionalService(ctx, 'credentials') ?? null;

  for (const key of engineMeta.credentialKeys ?? []) {
    const val = await lookup(creds, key, signal);
    signal?.throwIfAborted();
    if (val) {
      redactor?.registerSecret?.(`tts:${engineMeta.id}`, val);
      return val;
    }
  }

  // Fallback to explicit environment variables on Host (e.g. GEMINI_API_KEY)
  for (const envName of engineMeta.envVars ?? []) {
    const val = env?.[envName];
    if (typeof val === 'string' && val.trim()) {
      const cleaned = val.trim();
      redactor?.registerSecret?.(`tts:${engineMeta.id}`, cleaned);
      return cleaned;
    }
  }

  return null;
}

/**
 * Stat-only boolean availability check for `/api/proactive-bots/call/engines`.
 * NEVER returns raw secrets or secret substrings!
 */
export async function isCloudEngineConfigured(engineMeta, deps = {}) {
  if (!engineMeta || engineMeta.location !== 'cloud') return true;
  const key = await resolveTtsApiKey(engineMeta, deps);
  return Boolean(key);
}

/**
 * Typed error utilities compatible with `@deepseek-ai/dsh-web` (`WebError`).
 * Uses pure Node.js ESM with zero hard external dependencies: dynamically
 * extends DSH `WebError` (a `HarnessError` subclass) when running inside
 * DeepSeek Harness Host, and falls back cleanly to `Error` in standalone MCP mode.
 */

let BaseWebError = Error;
let isHarnessWebError = false;
try {
  const mod = await import('@deepseek-ai/dsh-web');
  if (typeof mod?.WebError === 'function') {
    BaseWebError = mod.WebError;
    isHarnessWebError = true;
  }
} catch {
  // Standalone MCP / unit test mode without DSH Host packages.
}

export class SmartWebError extends BaseWebError {
  /**
   * @param {string} message
   * @param {string} [code='WEB_PROVIDER_ERROR']
   * @param {{ cause?: unknown }} [options={}]
   */
  constructor(message, code = 'WEB_PROVIDER_ERROR', options = {}) {
    const resolvedCode = typeof code === 'string' && code.length > 0 ? code : 'WEB_PROVIDER_ERROR';
    const hasCause = Boolean(options && options.cause !== undefined);
    const errorOptions = hasCause ? { cause: options.cause } : undefined;
    if (isHarnessWebError) {
      super(message, resolvedCode, errorOptions);
    } else {
      super(message, errorOptions);
    }
    this.name = 'WebError';
    this.code = resolvedCode;
    if (!hasCause && 'cause' in this && this.cause === undefined) {
      delete this.cause;
    }
  }
}

/**
 * Normalize an arbitrary error into a `SmartWebError` (with a `WEB_*` code).
 *
 * @param {unknown} error
 * @param {string} [fallbackCode='WEB_PROVIDER_ERROR']
 * @param {string} [messagePrefix='']
 * @returns {Error & { code: string }}
 */
export function toWebError(error, fallbackCode = 'WEB_PROVIDER_ERROR', messagePrefix = '') {
  if (
    error &&
    typeof error === 'object' &&
    typeof error.code === 'string' &&
    error.code.startsWith('WEB_')
  ) {
    return /** @type {Error & { code: string }} */ (error);
  }

  const isAbort =
    Boolean(error && typeof error === 'object' && (error.name === 'AbortError' || error.code === 'ABORT_ERR'));

  const code = isAbort ? 'WEB_ABORTED' : fallbackCode;
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error && typeof error === 'object' && typeof error.message === 'string'
          ? error.message
          : '';

  const prefix = typeof messagePrefix === 'string' ? messagePrefix.trim() : '';
  let message;
  if (prefix && rawMessage) {
    message = `${prefix}: ${rawMessage}`;
  } else if (prefix) {
    message = prefix;
  } else if (rawMessage) {
    message = rawMessage;
  } else {
    message = isAbort ? 'Web operation aborted' : 'Web operation failed';
  }

  return new SmartWebError(message, code, error !== undefined ? { cause: error } : {});
}

/**
 * Cordis 4.1.0 safe optional service lookup.
 * On a Cordis context (`typeof ctx.get === 'function'`), NEVER fall back to
 * property access `ctx[name]` because accessing an uninjected service throws
 * `cannot get property "<name>" without inject`.
 *
 * @param {any} ctx
 * @param {string} name
 * @returns {any}
 */
export function getOptionalService(ctx, name) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
}

/**
 * Safely retrieve a logger from a Cordis context or plain test double without
 * risking a proxy `inject` trap.
 *
 * @param {any} ctx
 * @param {any} [overrideLogger]
 * @returns {any}
 */
export function getSafeLogger(ctx, overrideLogger) {
  if (overrideLogger !== undefined && overrideLogger !== null) return overrideLogger;
  if (!ctx || typeof ctx !== 'object') return null;
  try {
    return ctx.logger ?? null;
  } catch {
    return null;
  }
}

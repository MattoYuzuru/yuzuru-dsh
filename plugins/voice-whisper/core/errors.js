export class CoreError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'CoreError';
    this.code = code;
  }
}

export function fail(code, message) {
  throw new CoreError(code, message);
}

export function checkAbort(signal) {
  if (signal?.aborted) throw new CoreError('ABORTED', 'Operation cancelled');
}

export function clone(value) {
  return structuredClone(value);
}

export function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

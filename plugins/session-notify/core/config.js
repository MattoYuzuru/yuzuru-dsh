export const PACKAGE_NAME = '@local/dsh-session-notify';
export const ENTRY_ID = 'session-notify';
export const DEFAULT_SOUND = 'builtin:neon-bell';

/** Complete defaults; the same object is served to the Client by /sounds. */
export const DEFAULTS = Object.freeze({
  notify: true,
  sound: DEFAULT_SOUND,
  attentionSound: 'inherit',
  errorSound: 'inherit',
  volume: 0.5,
  attention: true,
  onlyWhenAway: true,
  showWorkspace: true,
  showPreview: true,
  showDuration: true,
});

function createFallbackSchemastery() {
  function makeRef(initial, validate) {
    let current = validate(initial);
    return {
      get() {
        return current;
      },
      set(next) {
        current = validate(next);
      },
    };
  }

  function createFieldSchema(kind, opts = {}) {
    const state = {
      kind,
      hasDefault: Object.hasOwn(opts, 'defaultValue'),
      defaultValue: opts.defaultValue,
      minValue: opts.minValue,
      maxValue: opts.maxValue,
      isVolatile: opts.isVolatile === true,
    };

    const validate = (raw, fieldName) => {
      const value = raw === undefined ? state.defaultValue : raw;
      if (state.kind === 'boolean') {
        if (typeof value !== 'boolean') {
          throw new TypeError(`Invalid ${fieldName}: expected boolean`);
        }
        return value;
      }
      if (state.kind === 'string') {
        if (typeof value !== 'string') {
          throw new TypeError(`Invalid ${fieldName}: expected string`);
        }
        return value;
      }
      if (state.kind === 'number') {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new TypeError(`Invalid ${fieldName}: expected finite number`);
        }
        if (state.minValue !== undefined && value < state.minValue) {
          throw new RangeError(`Invalid ${fieldName}: must be >= ${state.minValue}`);
        }
        if (state.maxValue !== undefined && value > state.maxValue) {
          throw new RangeError(`Invalid ${fieldName}: must be <= ${state.maxValue}`);
        }
        return value;
      }
      return value;
    };

    return {
      default(val) {
        return createFieldSchema(kind, { ...state, defaultValue: val });
      },
      min(val) {
        return createFieldSchema(kind, { ...state, minValue: val });
      },
      max(val) {
        return createFieldSchema(kind, { ...state, maxValue: val });
      },
      volatile() {
        return createFieldSchema(kind, { ...state, isVolatile: true });
      },
      _parseField(raw, fieldName) {
        const validated = validate(raw, fieldName);
        return state.isVolatile ? makeRef(validated, (next) => validate(next, fieldName)) : validated;
      },
    };
  }

  return {
    boolean: () => createFieldSchema('boolean'),
    string: () => createFieldSchema('string'),
    number: () => createFieldSchema('number'),
    object(shape) {
      const schema = (raw = {}) => {
        if (raw !== null && typeof raw !== 'object') {
          throw new TypeError('Invalid config: expected object');
        }
        const source = raw ?? {};
        const out = {};
        for (const [key, fieldSchema] of Object.entries(shape)) {
          out[key] = fieldSchema._parseField(source[key], key);
        }
        return out;
      };
      schema.dict = shape;
      schema.type = 'object';
      return schema;
    },
  };
}

let S = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  if (mod?.default && typeof mod.default.object === 'function') {
    S = mod.default;
  } else if (typeof mod?.object === 'function') {
    S = mod;
  }
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
    throw error;
  }
}
if (!S) {
  S = createFallbackSchemastery();
}

const flag = (fallback) => S.boolean().default(fallback);

/** Volatile settings: editable in Settings and Plugins without restarting the Host. */
export const Config = S.object({
  notify: flag(true).volatile(),
  sound: S.string().default(DEFAULT_SOUND).volatile(),
  attentionSound: S.string().default('inherit').volatile(),
  errorSound: S.string().default('inherit').volatile(),
  volume: S.number().min(0).max(1).default(0.5).volatile(),
  attention: flag(true).volatile(),
  onlyWhenAway: flag(true).volatile(),
  showWorkspace: flag(true).volatile(),
  showPreview: flag(true).volatile(),
  showDuration: flag(true).volatile(),
});

/** Read one validated Config field; volatile references expose get(). */
export function readValue(field, fallback) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
    const value = field.get();
    return value === undefined || value === null ? fallback : value;
  }
  return field === undefined || field === null ? fallback : field;
}

export function clampVolume(value, fallback = DEFAULTS.volume) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100));
}

/** Snapshot a volatile Config without changing its semantics. */
export function readConfig(config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {};
  return {
    notify: readValue(source.notify, DEFAULTS.notify) === true,
    sound: readValue(source.sound, DEFAULTS.sound),
    attentionSound: readValue(source.attentionSound, DEFAULTS.attentionSound),
    errorSound: readValue(source.errorSound, DEFAULTS.errorSound),
    volume: clampVolume(readValue(source.volume, DEFAULTS.volume), DEFAULTS.volume),
    attention: readValue(source.attention, DEFAULTS.attention) === true,
    onlyWhenAway: readValue(source.onlyWhenAway, DEFAULTS.onlyWhenAway) === true,
    showWorkspace: readValue(source.showWorkspace, DEFAULTS.showWorkspace) === true,
    showPreview: readValue(source.showPreview, DEFAULTS.showPreview) === true,
    showDuration: readValue(source.showDuration, DEFAULTS.showDuration) === true,
  };
}

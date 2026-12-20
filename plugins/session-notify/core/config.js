import S from '@deepseek-ai/schemastery';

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

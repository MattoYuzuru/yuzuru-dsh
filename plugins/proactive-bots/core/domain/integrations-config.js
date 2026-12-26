/**
 * Portable integration configuration contract for `@local/dsh-proactive-bots`.
 *
 * All deployment-specific values (instance identity, local bridge / cloud endpoint,
 * LMS helper, CDP browser automation, MCP scope service, Ollama URL, session CLI)
 * live here with neutral, loopback-only or disabled defaults.
 *
 * Sources (lowest to highest precedence):
 *   1. Built-in defaults below
 *   2. Saved plugin settings (`settings.integrations`, edited in Dots Settings UI)
 *   3. Host/plugin config (`cordis.patch.yml` -> `config.integrations`)
 *   4. Environment variables (`DSH_DOTS_*`, see ENV_FIELDS)
 *
 * Every value is validated; invalid configuration fails with a clear
 * `ValidationError` naming the exact field instead of silently falling back
 * to a personal default.
 */

import { ValidationError } from '../shared/errors.js';

export const DEFAULT_INTEGRATIONS = Object.freeze({
  identity: Object.freeze({
    instanceName: '',
    nodeId: '',
    cloudBridgeUrl: '',
    cloudEndpoint: '',
    workspaceRoots: Object.freeze([]),
    shellAllowlist: Object.freeze([]),
  }),
  browser: Object.freeze({
    // Browser automation is opt-in: no endpoint is contacted or launched by default.
    cdpUrl: '',
    agentChromeBin: '',
  }),
  lms: Object.freeze({
    enabled: false,
    domain: '',
    label: '',
    loginUrl: '',
    scriptPath: '',
    pythonBin: 'python3',
    storageStatePath: '',
    cdpUrl: '',
    ssoAllowedHosts: Object.freeze([]),
  }),
  mcp: Object.freeze({
    scopeServiceName: 'localMcpScope',
    routerConfigPath: '',
    defaultServers: Object.freeze([]),
    excludedServers: Object.freeze([]),
  }),
  models: Object.freeze({
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    catalog: Object.freeze([]),
  }),
  tts: Object.freeze({
    pythonPath: '',
  }),
  sessions: Object.freeze({
    cliPath: '',
  }),
});

/** Environment variable -> dotted integration field. CLI-provided values always win. */
export const ENV_FIELDS = Object.freeze({
  DSH_DOTS_INSTANCE_NAME: 'identity.instanceName',
  DSH_DOTS_NODE_ID: 'identity.nodeId',
  DSH_DOTS_CLOUD_BRIDGE_URL: 'identity.cloudBridgeUrl',
  DSH_DOTS_CLOUD_ENDPOINT: 'identity.cloudEndpoint',
  DSH_DOTS_WORKSPACE_ROOTS: 'identity.workspaceRoots',
  DSH_DOTS_SHELL_ALLOWLIST: 'identity.shellAllowlist',
  DSH_DOTS_CDP_URL: 'browser.cdpUrl',
  DSH_DOTS_AGENT_CHROME_BIN: 'browser.agentChromeBin',
  DSH_DOTS_LMS_ENABLED: 'lms.enabled',
  DSH_DOTS_LMS_DOMAIN: 'lms.domain',
  DSH_DOTS_LMS_LABEL: 'lms.label',
  DSH_DOTS_LMS_LOGIN_URL: 'lms.loginUrl',
  DSH_DOTS_LMS_SCRIPT: 'lms.scriptPath',
  DSH_DOTS_LMS_PYTHON: 'lms.pythonBin',
  DSH_DOTS_LMS_STORAGE_STATE: 'lms.storageStatePath',
  DSH_DOTS_LMS_CDP_URL: 'lms.cdpUrl',
  DSH_DOTS_LMS_SSO_HOSTS: 'lms.ssoAllowedHosts',
  DSH_DOTS_MCP_SCOPE_SERVICE: 'mcp.scopeServiceName',
  DSH_DOTS_MCP_ROUTER_CONFIG: 'mcp.routerConfigPath',
  DSH_DOTS_MCP_DEFAULT_SERVERS: 'mcp.defaultServers',
  DSH_DOTS_MCP_EXCLUDED_SERVERS: 'mcp.excludedServers',
  DSH_DOTS_OLLAMA_URL: 'models.ollamaBaseUrl',
  DSH_DOTS_TTS_PYTHON: 'tts.pythonPath',
  DSH_DOTS_AGENT_SESSIONS_CLI: 'sessions.cliPath',
  DSH_DOTS_TIMEZONE: 'defaultTimezone',
  DSH_DOTS_DATA_DIR: 'dataDir',
});

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function stringField(value, field, { max = 500, allowEmpty = true, trim = true } = {}) {
  if (value === undefined || value === null) {
    if (allowEmpty) return '';
    throw new ValidationError(`Configuration field "${field}" is required`);
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new ValidationError(`Configuration field "${field}" must be a string`);
  }
  let out = String(value);
  if (trim) out = out.trim();
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(out)) {
    throw new ValidationError(`Configuration field "${field}" contains control characters`);
  }
  if (out.length > max) {
    throw new ValidationError(`Configuration field "${field}" is too long (max ${max} characters)`);
  }
  if (!allowEmpty && !out) {
    throw new ValidationError(`Configuration field "${field}" must not be empty`);
  }
  return out;
}

export function validateUrlField(value, field, { allowEmpty = true, protocols = ['http:', 'https:'] } = {}) {
  const raw = stringField(value, field, { max: 2048, allowEmpty });
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ValidationError(`Configuration field "${field}" must be a valid absolute URL (got ${JSON.stringify(raw)})`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new ValidationError(`Configuration field "${field}" must use ${protocols.join(' or ')} (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError(`Configuration field "${field}" must not embed credentials; use the Secret Vault instead`);
  }
  if (!parsed.hostname) {
    throw new ValidationError(`Configuration field "${field}" must include a hostname`);
  }
  return parsed.toString().replace(/\/$/, '');
}

export function validateDomainField(value, field, { allowEmpty = true } = {}) {
  const raw = stringField(value, field, { max: 253, allowEmpty }).toLowerCase().replace(/\.+$/, '');
  if (!raw) return '';
  if (raw.includes('/') || raw.includes('://') || raw.includes('@')) {
    throw new ValidationError(`Configuration field "${field}" must be a bare hostname (no scheme, path, or credentials)`);
  }
  if (!HOSTNAME_RE.test(raw)) {
    throw new ValidationError(`Configuration field "${field}" is not a valid hostname: ${JSON.stringify(raw)}`);
  }
  return raw;
}

function hostListField(value, field, { maxItems = 32 } = {}) {
  const items = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(',') : []);
  const out = [];
  for (const item of items) {
    const host = validateDomainField(item, `${field}[]`, { allowEmpty: true });
    if (host && !out.includes(host)) out.push(host);
    if (out.length > maxItems) throw new ValidationError(`Configuration field "${field}" accepts at most ${maxItems} entries`);
  }
  return out;
}

function stringListField(value, field, { maxItems = 64, maxLen = 80 } = {}) {
  const items = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(',') : []);
  const out = [];
  for (const item of items) {
    const s = stringField(item, `${field}[]`, { max: maxLen, allowEmpty: true });
    if (s && !out.includes(s)) out.push(s);
    if (out.length > maxItems) throw new ValidationError(`Configuration field "${field}" accepts at most ${maxItems} entries`);
  }
  return out;
}

function commandField(value, field, { allowEmpty = true } = {}) {
  const raw = stringField(value, field, { max: 500, allowEmpty });
  if (!raw) return '';
  if (/[\r\n]/.test(raw)) {
    throw new ValidationError(`Configuration field "${field}" must be a single-line executable path or command name`);
  }
  return raw;
}

function booleanField(value, field) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(v)) return false;
  }
  throw new ValidationError(`Configuration field "${field}" must be a boolean`);
}

const VALID_EFFORTS = Object.freeze(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'auto']);

function validateCustomCatalogEntry(raw, idx) {
  const field = `integrations.models.catalog[${idx}]`;
  if (!isPlainObject(raw)) throw new ValidationError(`${field} must be an object`);
  const allowedKeys = new Set(['provider', 'id', 'model', 'name', 'billingTier', 'capabilityTiers', 'contextWindow', 'maxTokens', 'efforts', 'aliases', 'benchmarks', 'inputModalities']);
  const unknownKeys = Object.keys(raw).filter(k => !allowedKeys.has(k));
  if (unknownKeys.length > 0) {
    throw new ValidationError(`Configuration field "${field}" has unknown field(s): ${unknownKeys.join(', ')}`);
  }
  const provider = stringField(raw.provider, `${field}.provider`, { max: 120, allowEmpty: false });
  const id = stringField(raw.id ?? raw.model, `${field}.id`, { max: 200, allowEmpty: false });
  const out = {
    provider,
    id,
    capabilityTiers: Array.isArray(raw.capabilityTiers)
      ? stringListField(raw.capabilityTiers, `${field}.capabilityTiers`, { maxItems: 8, maxLen: 40 })
      : [],
    contextWindow: Number.isFinite(Number(raw.contextWindow)) && Number(raw.contextWindow) > 0 ? Math.round(Number(raw.contextWindow)) : 128_000,
    maxTokens: Number.isFinite(Number(raw.maxTokens)) && Number(raw.maxTokens) > 0 ? Math.round(Number(raw.maxTokens)) : 16_384,
    efforts: Array.isArray(raw.efforts)
      ? stringListField(raw.efforts, `${field}.efforts`, { maxItems: 12, maxLen: 16 }).filter(e => VALID_EFFORTS.includes(e))
      : ['off', 'low', 'medium', 'high'],
  };
  if (raw.inputModalities !== undefined) {
    out.inputModalities = stringListField(raw.inputModalities, `${field}.inputModalities`, { maxItems: 8, maxLen: 32 });
  }
  if (raw.billingTier !== undefined) {
    const tier = String(raw.billingTier).trim();
    if (!['free_local', 'flat_subscription', 'cash_api'].includes(tier)) {
      throw new ValidationError(`Configuration field "${field}.billingTier" must be free_local, flat_subscription, or cash_api`);
    }
    out.billingTier = tier;
  }
  if (Array.isArray(raw.aliases)) out.aliases = stringListField(raw.aliases, `${field}.aliases`, { maxItems: 16, maxLen: 120 });
  if (isPlainObject(raw.benchmarks)) {
    const b = {};
    for (const key of ['coding', 'research', 'reasoning', 'review', 'writing', 'speed']) {
      const n = Number(raw.benchmarks[key]);
      b[key] = Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 75;
    }
    out.benchmarks = b;
  }
  return out;
}

function sectionOf(src, key) {
  if (src[key] === undefined || src[key] === null) return {};
  if (!isPlainObject(src[key])) throw new ValidationError(`Configuration section "integrations.${key}" must be an object`);
  return src[key];
}

/**
 * Validate a partial integrations override object and return only explicitly
 * present, canonicalized fields. Unknown keys are ignored for forward compatibility.
 */
export function parseIntegrationsOverrides(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw new ValidationError('Configuration "integrations" must be an object');
  const out = {};

  const identity = sectionOf(raw, 'identity');
  if (Object.keys(identity).length) {
    const sec = {};
    if (identity.instanceName !== undefined) sec.instanceName = stringField(identity.instanceName, 'integrations.identity.instanceName', { max: 120 });
    if (identity.nodeId !== undefined) sec.nodeId = stringField(identity.nodeId, 'integrations.identity.nodeId', { max: 120 });
    if (identity.cloudBridgeUrl !== undefined) sec.cloudBridgeUrl = validateUrlField(identity.cloudBridgeUrl, 'integrations.identity.cloudBridgeUrl');
    if (identity.cloudEndpoint !== undefined) sec.cloudEndpoint = stringField(identity.cloudEndpoint, 'integrations.identity.cloudEndpoint', { max: 300 });
    if (identity.workspaceRoots !== undefined) {
      const list = Array.isArray(identity.workspaceRoots) ? identity.workspaceRoots : String(identity.workspaceRoots).split(',');
      sec.workspaceRoots = list
        .map(item => stringField(item, 'integrations.identity.workspaceRoots[]', { max: 500 }))
        .filter(Boolean)
        .slice(0, 32);
    }
    if (identity.shellAllowlist !== undefined) sec.shellAllowlist = stringListField(identity.shellAllowlist, 'integrations.identity.shellAllowlist');
    if (Object.keys(sec).length) out.identity = sec;
  }

  const browser = sectionOf(raw, 'browser');
  if (Object.keys(browser).length) {
    const sec = {};
    if (browser.cdpUrl !== undefined) {
      const url = validateUrlField(browser.cdpUrl, 'integrations.browser.cdpUrl', { allowEmpty: true });
      if (!url) {
        sec.cdpUrl = '';
      } else {
        const parsed = new URL(url);
        if (parsed.pathname && parsed.pathname !== '/') {
          throw new ValidationError('Configuration field "integrations.browser.cdpUrl" must be an origin URL without a path');
        }
        sec.cdpUrl = parsed.origin;
      }
    }
    if (browser.agentChromeBin !== undefined) sec.agentChromeBin = commandField(browser.agentChromeBin, 'integrations.browser.agentChromeBin');
    if (Object.keys(sec).length) out.browser = sec;
  }

  const lms = sectionOf(raw, 'lms');
  if (Object.keys(lms).length) {
    const sec = {};
    if (lms.enabled !== undefined) sec.enabled = booleanField(lms.enabled, 'integrations.lms.enabled');
    if (lms.domain !== undefined) sec.domain = validateDomainField(lms.domain, 'integrations.lms.domain');
    if (lms.label !== undefined) sec.label = stringField(lms.label, 'integrations.lms.label', { max: 100 });
    if (lms.loginUrl !== undefined) {
      sec.loginUrl = validateUrlField(lms.loginUrl, 'integrations.lms.loginUrl');
      if (sec.loginUrl) {
        const u = new URL(sec.loginUrl);
        if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
          throw new ValidationError('Configuration field "integrations.lms.loginUrl" must use https (http is allowed only for loopback)');
        }
        if (sec.domain && u.hostname.toLowerCase().replace(/\.+$/, '') !== sec.domain) {
          throw new ValidationError(`Configuration field "integrations.lms.loginUrl" host (${u.hostname}) must match integrations.lms.domain (${sec.domain})`);
        }
      }
    }
    if (lms.scriptPath !== undefined) sec.scriptPath = commandField(lms.scriptPath, 'integrations.lms.scriptPath');
    if (lms.pythonBin !== undefined) sec.pythonBin = commandField(lms.pythonBin, 'integrations.lms.pythonBin', { allowEmpty: false });
    if (lms.storageStatePath !== undefined) sec.storageStatePath = commandField(lms.storageStatePath, 'integrations.lms.storageStatePath');
    if (lms.cdpUrl !== undefined && lms.cdpUrl !== '') sec.cdpUrl = validateUrlField(lms.cdpUrl, 'integrations.lms.cdpUrl');
    else if (lms.cdpUrl !== undefined) sec.cdpUrl = '';
    if (lms.ssoAllowedHosts !== undefined) sec.ssoAllowedHosts = hostListField(lms.ssoAllowedHosts, 'integrations.lms.ssoAllowedHosts');
    if (Object.keys(sec).length) out.lms = sec;
  }

  const mcp = sectionOf(raw, 'mcp');
  if (Object.keys(mcp).length) {
    const sec = {};
    if (mcp.scopeServiceName !== undefined) {
      const svc = stringField(mcp.scopeServiceName, 'integrations.mcp.scopeServiceName', { max: 80, allowEmpty: false });
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(svc)) {
        throw new ValidationError('Configuration field "integrations.mcp.scopeServiceName" must be a valid Cordis service identifier');
      }
      sec.scopeServiceName = svc;
    }
    if (mcp.routerConfigPath !== undefined) sec.routerConfigPath = commandField(mcp.routerConfigPath, 'integrations.mcp.routerConfigPath');
    if (mcp.defaultServers !== undefined) sec.defaultServers = stringListField(mcp.defaultServers, 'integrations.mcp.defaultServers');
    if (mcp.excludedServers !== undefined) sec.excludedServers = stringListField(mcp.excludedServers, 'integrations.mcp.excludedServers');
    if (Object.keys(sec).length) out.mcp = sec;
  }

  const models = sectionOf(raw, 'models');
  if (Object.keys(models).length) {
    const sec = {};
    if (models.ollamaBaseUrl !== undefined) sec.ollamaBaseUrl = validateUrlField(models.ollamaBaseUrl, 'integrations.models.ollamaBaseUrl', { allowEmpty: false });
    if (models.catalog !== undefined) {
      if (!Array.isArray(models.catalog)) throw new ValidationError('Configuration field "integrations.models.catalog" must be an array');
      if (models.catalog.length > 200) throw new ValidationError('Configuration field "integrations.models.catalog" accepts at most 200 entries');
      sec.catalog = models.catalog.map(validateCustomCatalogEntry);
    }
    if (Object.keys(sec).length) out.models = sec;
  }

  const tts = sectionOf(raw, 'tts');
  if (Object.keys(tts).length) {
    const sec = {};
    if (tts.pythonPath !== undefined) sec.pythonPath = commandField(tts.pythonPath, 'integrations.tts.pythonPath');
    if (Object.keys(sec).length) out.tts = sec;
  }

  const sessions = sectionOf(raw, 'sessions');
  if (Object.keys(sessions).length) {
    const sec = {};
    if (sessions.cliPath !== undefined) sec.cliPath = commandField(sessions.cliPath, 'integrations.sessions.cliPath');
    if (Object.keys(sec).length) out.sessions = sec;
  }

  return out;
}

/** Convert `DSH_DOTS_*` environment variables into a validated partial override object. */
export function parseIntegrationsEnv(env = {}) {
  const raw = {};
  const setPath = (path, value) => {
    const [section, key] = path.split('.');
    if (!section || !key) return;
    if (!raw[section]) raw[section] = {};
    raw[section][key] = value;
  };
  for (const [envName, path] of Object.entries(ENV_FIELDS)) {
    if (path === 'defaultTimezone' || path === 'dataDir') continue;
    const value = env?.[envName];
    if (value === undefined || value === null || value === '') continue;
    if (path === 'lms.enabled') setPath(path, booleanField(value, envName));
    else if (['mcp.defaultServers', 'mcp.excludedServers', 'lms.ssoAllowedHosts', 'identity.workspaceRoots', 'identity.shellAllowlist'].includes(path)) {
      setPath(path, String(value).split(',').map(s => s.trim()).filter(Boolean));
    } else setPath(path, String(value));
  }
  return parseIntegrationsOverrides(raw);
}

function deepMerge(defaults, ...overrides) {
  const out = {};
  for (const [section, value] of Object.entries(defaults)) {
    out[section] = isPlainObject(value) ? structuredClone(value) : value;
  }
  for (const override of overrides) {
    if (!isPlainObject(override)) continue;
    for (const [section, value] of Object.entries(override)) {
      if (value === undefined) continue;
      if (isPlainObject(value) && isPlainObject(out[section])) {
        out[section] = { ...out[section], ...structuredClone(value) };
      } else {
        out[section] = structuredClone(value);
      }
    }
  }
  return out;
}

/**
 * Resolve the effective integration config from all sources.
 * Precedence: defaults < saved settings < host config < environment.
 */
export function resolveIntegrationsConfig({ hostConfig = {}, env = {}, settings = {} } = {}) {
  const fromSettings = parseIntegrationsOverrides(isPlainObject(settings) ? settings.integrations : undefined);
  const fromHost = parseIntegrationsOverrides(isPlainObject(hostConfig) ? hostConfig.integrations : undefined);
  const fromEnv = parseIntegrationsEnv(env);
  const merged = deepMerge(DEFAULT_INTEGRATIONS, fromSettings, fromHost, fromEnv);
  // Re-validate the complete effective object so every field is canonical.
  const canonical = deepMerge(DEFAULT_INTEGRATIONS, parseIntegrationsOverrides(merged));
  for (const key of [...Object.keys(DEFAULT_INTEGRATIONS)]) {
    if (!canonical[key] || typeof canonical[key] !== 'object') canonical[key] = structuredClone(DEFAULT_INTEGRATIONS[key]);
  }
  return canonical;
}

export function isValidTimeZone(value) {
  const tz = String(value ?? '').trim();
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function validateTimeZone(value, field = 'settings.defaultTimezone', fallback = 'UTC') {
  const raw = value === undefined || value === null || String(value).trim() === '' ? fallback : String(value).trim();
  if (raw.length > 80 || !isValidTimeZone(raw)) {
    throw new ValidationError(`Configuration field "${field}" is not a valid IANA timezone: ${JSON.stringify(raw)}`);
  }
  return raw;
}

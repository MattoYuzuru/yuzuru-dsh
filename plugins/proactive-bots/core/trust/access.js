import path from 'node:path';
import { homedir } from 'node:os';
import { exactSite } from '../security/browser-boundary.js';
import { FORBIDDEN_FS_ROOTS } from '../domain/defaults.js';
import { discoverConnectedMcpServers } from '../prime/self-runtime.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import { ValidationError } from '../shared/errors.js';
import { READ_COMMANDS } from './terminal-access.js';
import { eligibleBundle } from './computer.js';

const serverId = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const serverNames = list => [...new Set((list ?? []).filter(v => typeof v === 'string' && serverId.test(v)))];
const protection = ['~/.dsh', '~/.codex', '~/.claude', '~/.config', '~/.local/share/keyrings', '~/Library/Keychains',
  '~/Library/Application Support/Google/Chrome', '~/Library/Application Support/Firefox', '~/Library/Safari',
  '~/.mozilla', '~/.ssh', '~/.gnupg', '~/.aws', '~/.netrc', '~/.npmrc'];
const unique = vals => [...new Set(vals)];
const reject = () => { throw new ValidationError('ACCESS_INVALID_SCOPE'); };
function list(raw, valid) {
  if (!Array.isArray(raw) || raw.length > 100 || !raw.every(v => typeof v === 'string'
      && v === v.trim() && v && !/[\p{Cc}\p{Cf}]/u.test(v) && valid(v))) reject();
  return unique(raw);
}
function choice(item, choices) {
  if (!choices.includes(item)) reject();
  return item;
}

export function onlyKeys(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('ACCESS_INVALID_FIELDS');
}

function rootAllowed(root) {
  if (root.length > 512 || (!root.startsWith('/') && !root.startsWith('~/')) || root.includes('\\')
      || root.split('/').some(p => p === '.' || p === '..') || /[\n\r]/.test(root)) return false;
  const absolute = path.resolve(root.startsWith('~/') ? path.join(homedir(), root.slice(2)) : root);
  return absolute !== homedir() && !FORBIDDEN_FS_ROOTS.some(base => absolute === base || absolute.startsWith(base + '/'));
}

export function capabilitiesForOwner(bot) {
  const { filesystem = {}, shell = {}, browser = {}, computerUse = {}, mcpServers } = bot.capabilities ?? {};
  return {
    filesystem: { mode: filesystem.mode ?? 'none', allowedRoots: filesystem.allowedRoots ?? [] },
    shell: { enabled: shell.enabled === true, mode: shell.mode ?? 'read_only', commandAllowlist: shell.commandAllowlist ?? [] },
    browser: { mode: browser.mode ?? 'none', allowedDomains: browser.allowedDomains ?? [], maxConcurrentTabs: browser.maxConcurrentTabs ?? 2 },
    computerUse: { enabled: computerUse.enabled === true, allowedBundleIds: computerUse.allowedBundleIds ?? [] },
    mcpServers: serverNames(mcpServers),
  };
}

// Every changed section is a closed object. An absent section cannot alter any existing rule.
export function validateScopePatch(services, bot, input, host) {
  onlyKeys(input, ['filesystem', 'shell', 'browser', 'computerUse', 'mcpServers']);
  const patch = {};
  if (Object.hasOwn(input, 'filesystem')) {
    const fs = input.filesystem;
    onlyKeys(fs, ['mode', 'allowedRoots']);
    const mode = choice(fs.mode, ['none', 'read_only', 'workspace_write', 'full_home']);
    const allowedRoots = list(fs.allowedRoots, rootAllowed);
    if (['read_only','workspace_write'].includes(mode) && !allowedRoots.length) reject();
    if (['none','full_home'].includes(mode) && allowedRoots.length) reject();
    patch.filesystem = { mode, allowedRoots };
  }
  if (Object.hasOwn(input, 'shell')) {
    const shell = input.shell;
    onlyKeys(shell, ['enabled', 'mode', 'commandAllowlist']);
    const enabled = choice(shell.enabled, [true, false]);
    const mode = choice(shell.mode, ['read_only', 'workspace_write', 'unrestricted']);
    const commandAllowlist = list(shell.commandAllowlist, raw => /^[a-z0-9][a-z0-9+_.-]{0,79}$/i.test(raw));
    if (enabled && mode === 'read_only' && commandAllowlist.some(v => !READ_COMMANDS.includes(v))) reject();
    if (enabled && mode !== 'unrestricted' && !commandAllowlist.length) reject();
    if (mode === 'unrestricted' && commandAllowlist.length) reject();
    patch.shell = { enabled, mode, commandAllowlist };
  }
  if (Object.hasOwn(input, 'browser')) {
    const browser = input.browser;
    onlyKeys(browser, ['mode', 'allowedDomains', 'maxConcurrentTabs']);
    const mode = choice(browser.mode, ['none', 'local_agent_chrome', 'cloud_browser', 'hybrid']);
    const allowedDomains = list(browser.allowedDomains, host => exactSite(host) === host);
    const maxConcurrentTabs = choice(browser.maxConcurrentTabs, [1,2,3,4,5,6,7,8]);
    if (['hybrid','cloud_browser'].includes(mode) && (!allowedDomains.length || bot.locality === 'LocalBound')) reject();
    patch.browser = { mode, allowedDomains, maxConcurrentTabs };
  }
  if (Object.hasOwn(input, 'computerUse')) {
    const cu = input.computerUse;
    onlyKeys(cu, ['enabled', 'allowedBundleIds']);
    const enabled = choice(cu.enabled, [true, false]);
    const allowedBundleIds = list(cu.allowedBundleIds, b => eligibleBundle(b, bot.capabilities?.computerUse?.deniedBundleIds, host?.computer?.platform));
    if (enabled && !allowedBundleIds.length) reject();
    patch.computerUse = { enabled, allowedBundleIds };
  }
  if (Object.hasOwn(input, 'mcpServers')) {
    patch.mcpServers = list(input.mcpServers, v => serverId.test(v) && !host.excluded.includes(v));
  }
  const serialized = JSON.stringify(patch);
  if (!Object.keys(patch).length || serialized.length > 1900 || services.redactor?.scrubString?.(serialized) !== serialized) reject();
  return patch;
}

export function mergeScopePatch(services, bot, patch) {
  const caps = { ...bot.capabilities };
  for (const [k,v] of Object.entries(patch)) {
    caps[k] = Array.isArray(v) ? v : { ...caps[k], ...v };
    if (k === 'filesystem') {
      const deny = [...(caps[k].deniedPaths ?? []), ...protection];
      for (const extra of [services.dataDir, services.env?.DSH_DOTS_AUTH_FILE, services.integrations?.lms?.storageStatePath,
          services.integrations?.mcp?.routerConfigPath]) {
        if (typeof extra === 'string' && path.isAbsolute(extra) && extra.length <= 512) deny.push(extra);
      }
      caps[k].deniedPaths = unique(deny);
    }
    if (k === 'computerUse') caps[k].requireHudConfirmation = true;
  }
  // An explicit choice supersedes defaults from onboarding so future changes cannot restore a revoked scope.
  const defaults = { ...caps.integrationDefaults };
  if (patch.filesystem) defaults.workspaceRoots = [];
  if (patch.shell) defaults.shellAllowlist = [];
  if (patch.mcpServers) defaults.mcpServers = [];
  if (caps.integrationDefaults) caps.integrationDefaults = defaults;
  return { ...bot, capabilities: caps };
}

export function revocation(scope) {
  const empty = capabilitiesForOwner({});
  if (scope === 'all') return empty;
  if (!Object.hasOwn(empty, scope)) reject();
  return { [scope]: empty[scope] };
}

export function hostAccess(services, computer, force = false) {
  const { integrations = {}, env = {} } = services;
  const mcp = integrations.mcp || {};
  const excluded = serverNames(mcp.excludedServers);
  const scope = getOptionalService(services.ctx, mcp.scopeServiceName || 'localMcpScope');
  const managed = services.browserAuth?.managedStatus?.();
  const bound = typeof scope?.setAgentPolicy === 'function' || typeof scope?.runWithPolicy === 'function';
  const configured = serverNames(discoverConnectedMcpServers({ integrations, force }));
  const candidates = serverNames([...configured, ...(mcp.defaultServers ?? [])]).filter(v => !excluded.includes(v));
  return {
    mcp: { bound, configured, candidates }, excluded,
    computer: computer.status(),
    workspace: (integrations.identity?.workspaceRoots ?? []).filter(rootAllowed),
    commands: (integrations.identity?.shellAllowlist ?? []).filter(v => READ_COMMANDS.includes(v)),
    browser: { cloudConfigured: Boolean(env.DSH_DOTS_BROWSER_CLOUD_URL && env.DSH_DOTS_AUTH_FILE),
      localConfigured: Boolean(services.browserAuth?.activeEndpoint || services.browserAuth?.cdpUrl),
      managed: Boolean(managed?.available), cooldownSeconds: managed?.resources?.cooldownSeconds || 0 },
    lms: { configured: Boolean(services.lmsConnector?.isConfigured?.()),
      domain: services.lmsConnector?.domain || integrations.lms?.domain || '',
      enabled: services.lmsConnector?.enabled === true, helper: Boolean(services.lmsConnector?.scriptPath),
      persistent: Boolean(managed?.persistent) },
  };
}

export function effectiveAccess(services, bot, host, sites, cloudPages) {
  const caps = capabilitiesForOwner(bot);
  const paused = bot.status !== 'active' || Boolean(services.killSwitch?.isBotPaused?.(bot.id));
  const dryRun = bot.governance?.defaultMode === 'dry_run';
  const restricted = dryRun || bot.governance?.riskOverrides?.L4 === 'dry_run';
  const servers = caps.mcpServers.filter(v => !host.excluded.includes(v));
  const activeMcp = !paused && host.mcp.bound ? servers : [];
  const local = ['local_agent_chrome','hybrid'].includes(caps.browser.mode);
  const cloud = ['cloud_browser','hybrid'].includes(caps.browser.mode) && bot.locality !== 'LocalBound';
  const hasApp = caps.computerUse.enabled && host.computer.available;
  const commands = caps.shell.commandAllowlist.filter(v => caps.shell.mode === 'read_only'
    ? READ_COMMANDS.includes(v) : /^[a-z0-9][a-z0-9+_.-]{0,79}$/i.test(v));
  const shell = caps.shell.enabled && (caps.shell.mode === 'unrestricted' || commands.length > 0);
  const allowedApps = hasApp ? caps.computerUse.allowedBundleIds.filter(b => eligibleBundle(b, bot.capabilities?.computerUse?.deniedBundleIds, host?.computer?.platform)) : [];
  const lms = host.lms.enabled && host.lms.domain && local && (!caps.browser.allowedDomains.length || caps.browser.allowedDomains.includes(host.lms.domain));
  const alert = [];
  if (paused) alert.push('paused');
  if (dryRun) alert.push('dry_run');
  else if (restricted) alert.push('actions_simulated');
  if (!services.sealedVault?.listApiEntries) alert.push('api_unavailable');
  if (servers.length && !host.mcp.bound) alert.push('mcp_scope_missing');
  if (servers.length !== caps.mcpServers.length) alert.push('excluded_servers');
  if (caps.shell.enabled && !shell) alert.push('command_list_missing');
  if (local && host.browser.cooldownSeconds && !host.browser.localConfigured) alert.push('browser_cooling');
  if (cloud && !host.browser.cloudConfigured) alert.push('cloud_missing');
  if (cloud && !caps.browser.allowedDomains.length) alert.push('cloud_domains_missing');
  if (caps.computerUse.enabled && !hasApp) {
    alert.push((host.computer?.platform ?? process.platform) === 'darwin' ? 'mac_helper_missing' : 'helper_missing');
  }
  if (hasApp && !allowedApps.length) alert.push('apps_missing');
  if (hasApp && host.computer.accessibility === false) alert.push('accessibility_missing');
  const helper = host.lms.helper && !host.lms.persistent && (bot.role === 'chief_meta' || bot.id === 'bot_prime');
  if (lms && !host.lms.configured) alert.push('lms_profile_missing');
  else if (lms && !helper && !sites.some(s => s.domain === host.lms.domain && s.state !== 'renew')) alert.push('lms_grant_unverified');
  return {
    paused, dryRun, restricted, issues: alert,
    filesystem: paused ? 'none' : dryRun && caps.filesystem.mode !== 'none' ? 'read_only' : caps.filesystem.mode,
    roots: !paused && ['read_only', 'workspace_write'].includes(caps.filesystem.mode)
      ? caps.filesystem.allowedRoots.filter(v => typeof v === 'string' && services.redactor?.scrubString?.(v) === v) : [],
    shell: shell && !paused && !dryRun ? caps.shell.mode : 'none',
    commands: shell && !paused && !dryRun && caps.shell.mode !== 'unrestricted'
      ? commands : [],
    computer: { apps: paused || restricted ? [] : allowedApps, accessibility: host.computer.accessibility },
    mcp: { allowed: activeMcp, configured: activeMcp.filter(v => host.mcp.configured.includes(v)),
      telegram: activeMcp.some(v => /telegram/i.test(v)) },
    browser: {
      local: local && !paused, cloud: cloud && host.browser.cloudConfigured && caps.browser.allowedDomains.length > 0 && !paused,
      domains: caps.browser.allowedDomains, dedicated: host.browser.localConfigured || host.browser.managed,
      sites: local && !paused ? sites : [], cloudPages: cloud && !paused && !restricted && host.browser.cloudConfigured ? cloudPages : [],
    },
    lms: lms && !paused ? host.lms.domain : null,
  };
}

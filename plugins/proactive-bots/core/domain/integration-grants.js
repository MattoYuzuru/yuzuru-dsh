import { isDeepStrictEqual } from 'node:util';
import { discoverDefaultPrimeMcpServers } from './prime-bootstrap.js';

const list = values => Array.isArray(values) ? [...new Set(values.filter(Boolean))] : [];
const domains = [
  ['workspaceRoots', 'filesystem', 'allowedRoots', 'filesystem roots', c => c.filesystem?.mode === 'workspace_write'],
  ['shellAllowlist', 'shell', 'commandAllowlist', 'shell allowlist', c => c.shell?.enabled === true && c.shell?.mode !== 'unrestricted'],
  ['mcpServers', null, 'mcpServers', 'mcp servers', () => true],
];

export function integrationDefaults(config) {
  return {
    workspaceRoots: list(config?.identity?.workspaceRoots),
    shellAllowlist: list(config?.identity?.shellAllowlist),
    mcpServers: discoverDefaultPrimeMcpServers(config),
  };
}

// Removing an inherited scope never waits on the decision to add another one.
// Keep explicit grants independent, including ones later listed as a default.
export function planIntegrationGrants(bot, defaults) {
  const caps = bot.capabilities ?? {};
  const old = caps.integrationDefaults ?? {};
  const keep = {}, requested = {}, narrowing = {}, expansion = {}, reasons = [];
  for (const [domain, section, field, label, active] of domains) {
    const source = section ? caps[section] : caps;
    const existing = list(source?.[field]);
    const inherited = list(old[domain]);
    const desired = active(caps) ? defaults[domain] : [];
    const retained = existing.filter(item => !inherited.includes(item) || desired.includes(item));
    const extra = desired.filter(item => !existing.includes(item));
    const write = (target, values) => {
      if (section) target[section] = { [field]: values };
      else target[field] = values;
    };
    keep[domain] = retained.filter(item => inherited.includes(item));
    requested[domain] = [...keep[domain], ...extra];
    if (retained.length !== existing.length) {
      write(narrowing, retained);
      // An empty list means unlimited execution only in this legacy mode.
      if (section === 'shell' && !retained.length && source.mode === 'unrestricted') narrowing.shell.enabled = false;
    }
    if (extra.length) {
      write(expansion, [...retained, ...extra]);
      reasons.push(label + ' +' + extra.join(', '));
    }
  }
  if (Object.keys(narrowing).length || (caps.integrationDefaults && !isDeepStrictEqual(keep, old))) {
    narrowing.integrationDefaults = keep;
  }
  if (reasons.length) expansion.integrationDefaults = requested;
  return { narrowing, expansion, preview: reasons.join('; ') };
}

export function narrowIntegrationGrants(bot, patch) {
  const capabilities = { ...bot.capabilities };
  for (const [k,v] of Object.entries(patch)) {
    capabilities[k] = (k === 'filesystem' || k === 'shell') ? { ...capabilities[k], ...v } : v;
  }
  return { ...bot, capabilities };
}

export function matchesIntegrationPlan(op, bot, config) {
  if (!bot || (bot.role !== 'chief_meta' && bot.id !== 'bot_prime') || bot.status === 'archived') return false;
  const { narrowing, expansion, preview } = planIntegrationGrants(bot, integrationDefaults(config));
  return !!preview && !Object.keys(narrowing).length && isDeepStrictEqual(expansion, op.capabilitiesPatch);
}

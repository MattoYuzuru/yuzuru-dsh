/**
 * Pure, zero-dependency task-scoped MCP tool isolation helpers for Agent Factory.
 * Shared between `isolate-tools.js` (Cordis runtime plugin) and `core/execution/node-executor.js`
 * so unit tests can import `node-executor.js` without requiring `@deepseek-ai/schemastery`.
 *
 * SECURITY: `inferRelevantMcpServers` is a *pre-flight hint* helper only (used to warn that a
 * task mentions an MCP connector which is not active). It must NEVER be used to grant tools.
 * Research tool grants come exclusively from explicit user configuration
 * (`settings.researchMcpServers`) via `withResearchToolScope`.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

// DSH creates the scoped Agent in the activation's async call tree. A missing
// context means no MCP grant. Siblings never share a mutable cwd cache.
const activationServers = new AsyncLocalStorage();
export function withResearchToolScope(servers, activate) {
  return activationServers.run(new Set(servers), activate);
}

const WEB_TOOL_RE = /^(?:web_smart|web_search|web_fetch|google_search|search_web|web_)/i;
const MCP_TOOL_SERVER_RE = /^mcp__([a-z0-9][a-z0-9._-]*?)__|^mcp_([^_]+)_/i;

// Some MCP servers expose flat prefixed tool names without `mcp__<server>__`.
const DIRECT_MCP_PREFIX_RULES = Object.freeze([]);

const KEYWORD_TO_MCP_SERVERS = Object.freeze([
  [/\b(?:telegram|telethon|tdlib|tg)\b|телеграм|тг\b/i, ['telegram', 'telegram-mcp']],
  [/\b(?:chrome|devtools|cdp|browser|playwright|yandex\s*mail|webmail)\b|хром|браузер|яндекс(?:\s*почт|\s*диск)?|веб-почт/i, ['chrome-devtools', 'playwright']],
  [/\b(?:gmail|email|e-mail|inbox|mailbox)\b|почт[ауые]|письм/i, ['gmail']],
  [/\b(?:gcalendar|google\s*calendar|calendar\s*event)\b|календар/i, ['gcalendar']],
  [/\b(?:gdocs|google\s*docs?)\b|гугл\s*док/i, ['gdocs']],
  [/\b(?:gdrive|google\s*drive)\b|гугл\s*диск/i, ['gdrive']],
  [/\b(?:gsheets|google\s*sheets?|spreadsheet)\b|таблиц/i, ['gsheets']],
  [/\b(?:gslides|google\s*slides?)\b|презентац/i, ['gslides']],
  [/\b(?:context7|library\s*docs|sdk\s*docs)\b/i, ['context7']],
  [/\b(?:gemini[\s_-]*api|genai)\b/i, ['gemini-api', 'gemini-api_gemini-api-docs']],
  [/\b(?:github|pull\s+request|gh\s+pr)\b|гитхаб/i, ['github']],
  [/\b(?:gitlab|merge\s+request)\b|гитлаб/i, ['gitlab']],
  [/\b(?:jira|jql)\b|джира/i, ['jira']],
  [/\b(?:figma|figjam)\b|фигма/i, ['figma', 'figma_figma']],
  [/\b(?:docker|container)\b|докер/i, ['docker']],
  [/\b(?:kubernetes|kubectl|k8s|helm)\b|кубер/i, ['kubernetes']],
]);

function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordMatch(text, token) {
  if (!token) return false;
  const re = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(token)}(?:$|[^a-z0-9_])`, 'i');
  return re.test(text);
}

function extractMcpServerNames(toolName) {
  const name = String(toolName ?? '');
  const m = MCP_TOOL_SERVER_RE.exec(name);
  if (m) {
    const srv = (m[1] || m[2] || '').toLowerCase();
    return srv ? [srv] : [];
  }
  for (const [re, servers] of DIRECT_MCP_PREFIX_RULES) {
    if (re.test(name)) return servers;
  }
  return [];
}

/**
 * Pre-flight hint helper: extract MCP server names mentioned in a user objective so the UI
 * can warn when a mentioned connector is not active. Never pass its return value to
 * `withResearchToolScope` — tool grants must be an explicit user-approved allowlist.
 */
export function inferRelevantMcpServers(text = '', knownToolNames = null) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const matched = new Set();

  for (const [re, servers] of KEYWORD_TO_MCP_SERVERS) {
    if (re.test(raw)) {
      for (const s of servers) matched.add(s.toLowerCase());
    }
  }

  // Also dynamically match any installed MCP server name explicitly mentioned as a standalone token
  if (knownToolNames) {
    const seenServers = new Set();
    for (const toolName of knownToolNames) {
      for (const srv of extractMcpServerNames(toolName)) {
        if (srv && srv.length >= 3 && !seenServers.has(srv)) {
          seenServers.add(srv);
          if (hasWordMatch(raw, srv)) {
            matched.add(srv);
          }
        }
      }
    }
  }

  return [...matched];
}

/**
 * Resolve the scoped tool allowlist for `mode: 'scoped-research'` from the explicit
 * AsyncLocalStorage grant established by the trusted worker invocation.
 */
export function buildScopedResearchAllowList({ knownNames, baseAllow = [], deny = [] } = {}) {
  const known = knownNames instanceof Set ? [...knownNames] : (Array.isArray(knownNames) ? knownNames : []);
  const denySet = new Set(['run_code', ...(Array.isArray(deny) ? deny : [])]);
  const baseSet = new Set(Array.isArray(baseAllow) ? baseAllow : []);

  const allowedServers = activationServers.getStore() ?? new Set();

  const out = [];
  for (const rawName of known) {
    const toolName = String(rawName ?? '');
    if (!toolName || denySet.has(toolName)) continue;
    if (baseSet.has(toolName) || WEB_TOOL_RE.test(toolName)) {
      out.push(toolName);
      continue;
    }
    const serverNames = extractMcpServerNames(toolName);
    if (serverNames.some(s => allowedServers.has(s))) {
      out.push(toolName);
    }
  }
  return out;
}

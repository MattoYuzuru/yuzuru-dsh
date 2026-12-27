/**
 * Subagent type discovery & session-scoped transient `define_subagent` registry.
 *
 * Built-in types:
 * - `self`     — inherits parent tools & workspace
 * - `research` — read-only codebase/web inspection (`read`, `glob`, `grep`, `web_search`, `web_fetch`, `session_search`, `session_event_search`)
 * - `browser`  — CUA/web inspection if available (`cua_*`, `web_search`, `web_fetch`, `read`, `glob`, `grep`)
 *
 * Custom `.md` files discovered from:
 * - `<cwd>/.agents/agents/<name>.md`
 * - `<cwd>/.agents/agents/<name>/agent.md`
 * - `<home>/.dsh/agents/<name>.md`
 * - `<home>/.dsh/agents/<name>/agent.md`
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export const RESEARCH_ALLOW_TOOLS = Object.freeze([
  'read',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'web_extract',
  'session_search',
  'session_event_search',
]);

export const BROWSER_ALLOW_TOOLS = Object.freeze([
  'cua_run_code',
  'cua',
  'web_search',
  'web_fetch',
  'web_extract',
  'read',
  'glob',
  'grep',
]);

export const BUILTIN_AGENT_TYPES = Object.freeze({
  self: Object.freeze({
    name: 'self',
    source: 'builtin',
    description: 'Inherits the parent agent\'s tools and instructions in a clean child context.',
    systemPrompt: '',
    tools: null,
    model: 'inherit',
    workspace: 'inherit',
    allowCua: false,
    readOnly: false,
  }),
  research: Object.freeze({
    name: 'research',
    source: 'builtin',
    description: 'Read-only codebase and web exploration specialist. Cannot modify files or run arbitrary shell commands.',
    systemPrompt: [
      'You are a read-only research subagent. Inspect files, searches, and web sources accurately.',
      'Do not attempt to edit files or run destructive commands. Cite exact file paths and line numbers.',
    ].join('\n'),
    tools: [...RESEARCH_ALLOW_TOOLS],
    model: 'inherit',
    workspace: 'inherit',
    allowCua: false,
    readOnly: true,
  }),
  browser: Object.freeze({
    name: 'browser',
    source: 'builtin',
    description: 'Browser / CUA and web research subagent (uses CUA and web tools when enabled).',
    systemPrompt: [
      'You are a browser & web inspection subagent.',
      'Use browser/CUA or web tools to gather verified observations and return a concise factual answer.',
    ].join('\n'),
    tools: [...BROWSER_ALLOW_TOOLS],
    model: 'inherit',
    workspace: 'inherit',
    allowCua: true,
    readOnly: true,
  }),
});

export function normalizeAgentName(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

export function isValidAgentTypeName(name) {
  return /^[a-z][a-z0-9_-]{0,63}$/.test(name);
}

/**
 * Parse YAML-like frontmatter (`--- ... ---`) + Markdown body.
 */
export function parseAgentMarkdown(rawText, fallbackName) {
  const text = String(rawText ?? '').replace(/\r\n/g, '\n');
  let meta = {};
  let body = text.trim();

  if (text.startsWith('---\n')) {
    const endIdx = text.indexOf('\n---', 4);
    if (endIdx !== -1) {
      const yamlBlock = text.slice(4, endIdx);
      body = text.slice(endIdx + 4).replace(/^\s*\n/, '').trim();
      meta = parseSimpleFrontmatter(yamlBlock);
    }
  }

  const name = normalizeAgentName(meta.name || fallbackName);
  const description = typeof meta.description === 'string' && meta.description.trim()
    ? meta.description.trim()
    : `Custom agent "${name}"`;

  let tools = null;
  if (Array.isArray(meta.tools)) {
    tools = meta.tools.map(t => String(t).trim()).filter(Boolean);
  } else if (typeof meta.tools === 'string' && meta.tools.trim()) {
    tools = meta.tools.split(/[,\s]+/).map(t => t.trim()).filter(Boolean);
  }

  const model = typeof meta.model === 'string' && meta.model.trim() ? meta.model.trim() : 'inherit';
  const rawWs = typeof meta.workspace === 'string' ? meta.workspace.trim().toLowerCase() : 'inherit';
  const workspace = ['inherit', 'branch', 'share'].includes(rawWs) ? rawWs : 'inherit';
  const readOnly = meta.readOnly === true || meta.read_only === true;
  const allowCua = Boolean(tools?.some(t => t === 'cua' || t.startsWith('cua_')));

  return {
    name,
    description,
    systemPrompt: body,
    tools,
    model,
    workspace,
    readOnly,
    allowCua,
  };
}

function parseSimpleFrontmatter(yamlBlock) {
  const out = {};
  const lines = yamlBlock.split('\n');
  let currentListKey = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;

    if (currentListKey && /^\s*-\s+(.+)$/.test(line)) {
      const m = /^\s*-\s+(.+)$/.exec(line);
      if (m) {
        if (!Array.isArray(out[currentListKey])) out[currentListKey] = [];
        out[currentListKey].push(stripQuotes(m[1].trim()));
      }
      continue;
    }

    currentListKey = null;
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].trim();
    const rawVal = kv[2].trim();

    if (!rawVal) {
      currentListKey = key;
      out[key] = [];
      continue;
    }
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      const inner = rawVal.slice(1, -1).trim();
      out[key] = inner
        ? inner.split(',').map(v => stripQuotes(v.trim())).filter(Boolean)
        : [];
      continue;
    }
    if (rawVal === 'true') out[key] = true;
    else if (rawVal === 'false') out[key] = false;
    else out[key] = stripQuotes(rawVal);
  }
  return out;
}

function stripQuotes(s) {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

async function scanAgentsDir(dir, sourceLabel, outMap) {
  if (!dir || !existsSync(dir)) return;
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isFile() && entry.name.endsWith('.md')) {
      const filePath = join(dir, entry.name);
      const fallbackName = basename(entry.name, '.md');
      try {
        const parsed = parseAgentMarkdown(await readFile(filePath, 'utf8'), fallbackName);
        if (parsed.name && isValidAgentTypeName(parsed.name) && !outMap.has(parsed.name)) {
          outMap.set(parsed.name, { ...parsed, source: sourceLabel, filePath });
        }
      } catch {
        // Ignore unreadable custom agent definition.
      }
    } else if (entry.isDirectory()) {
      const nestedPath = join(dir, entry.name, 'agent.md');
      if (existsSync(nestedPath)) {
        try {
          const parsed = parseAgentMarkdown(await readFile(nestedPath, 'utf8'), entry.name);
          if (parsed.name && isValidAgentTypeName(parsed.name) && !outMap.has(parsed.name)) {
            outMap.set(parsed.name, { ...parsed, source: sourceLabel, filePath: nestedPath });
          }
        } catch {
          // Ignore unreadable custom agent definition.
        }
      }
    }
  }
}

export async function discoverFileAgents(cwd, options = {}) {
  const discovered = new Map();
  const userHome = options.homeDir || process.env.DSH_HOME || join(homedir(), '.dsh');

  // Workspace `.agents/agents` takes precedence over user-global `~/.dsh/agents`.
  if (cwd) {
    await scanAgentsDir(resolve(cwd, '.agents', 'agents'), 'workspace', discovered);
  }
  await scanAgentsDir(resolve(userHome, 'agents'), 'global', discovered);
  return discovered;
}

export class AgentTypeCatalog {
  constructor() {
    /** @type {Map<string, Map<string, object>>} */
    this.transientBySession = new Map();
  }

  defineTransient(sessionKey, def) {
    const scopeKey = String(sessionKey || '__global__');
    const name = normalizeAgentName(def.Name ?? def.name);
    if (!isValidAgentTypeName(name)) {
      throw new Error(`Invalid subagent type name "${name}": use lowercase letters, digits, '-' or '_' starting with a letter`);
    }
    if (Object.hasOwn(BUILTIN_AGENT_TYPES, name)) {
      throw new Error(`Cannot redefine built-in subagent type "${name}"`);
    }
    const description = String(def.Description ?? def.description ?? '').trim();
    const systemPrompt = String(def.SystemPrompt ?? def.systemPrompt ?? '').trim();
    if (!description || !systemPrompt) {
      throw new Error('define_subagent requires non-empty Description and SystemPrompt');
    }
    const rawTools = def.Tools ?? def.tools;
    const tools = Array.isArray(rawTools)
      ? rawTools.map(t => String(t).trim()).filter(Boolean)
      : null;
    const model = typeof (def.Model ?? def.model) === 'string' && (def.Model ?? def.model).trim()
      ? (def.Model ?? def.model).trim()
      : 'inherit';
    const rawWs = String(def.Workspace ?? def.workspace ?? 'inherit').trim().toLowerCase();
    const workspace = ['inherit', 'branch', 'share'].includes(rawWs) ? rawWs : 'inherit';

    const entry = {
      name,
      source: 'transient',
      description,
      systemPrompt,
      tools,
      model,
      workspace,
      readOnly: false,
      allowCua: Boolean(tools?.some(t => t === 'cua' || t.startsWith('cua_'))),
      createdAt: Date.now(),
    };
    let map = this.transientBySession.get(scopeKey);
    if (!map) {
      map = new Map();
      this.transientBySession.set(scopeKey, map);
    }
    map.set(name, entry);
    return entry;
  }

  clearSession(sessionKey) {
    if (!sessionKey) return;
    this.transientBySession.delete(String(sessionKey));
  }

  async listAll(cwd, sessionKey, options = {}) {
    const fileAgents = await discoverFileAgents(cwd, options);
    const scopeKey = String(sessionKey || '__global__');
    const transient = this.transientBySession.get(scopeKey);
    const merged = new Map();

    for (const [k, v] of Object.entries(BUILTIN_AGENT_TYPES)) merged.set(k, v);
    for (const [k, v] of fileAgents.entries()) merged.set(k, v);
    if (transient) {
      for (const [k, v] of transient.entries()) merged.set(k, v);
    }
    return [...merged.values()];
  }

  async resolveType(typeName, cwd, sessionKey, options = {}) {
    const normalized = normalizeAgentName(typeName || 'self') || 'self';
    if (Object.hasOwn(BUILTIN_AGENT_TYPES, normalized)) {
      return BUILTIN_AGENT_TYPES[normalized];
    }
    const scopeKey = String(sessionKey || '__global__');
    const transient = this.transientBySession.get(scopeKey)?.get(normalized);
    if (transient) return transient;

    const fileAgents = await discoverFileAgents(cwd, options);
    const fromFile = fileAgents.get(normalized);
    if (fromFile) return fromFile;

    throw new Error(`Unknown subagent TypeName "${typeName}". Built-ins: self, research, browser. Or define one via define_subagent or .agents/agents/<name>.md`);
  }
}

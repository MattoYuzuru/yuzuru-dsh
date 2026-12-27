/**
 * Lightweight, KV-cache-friendly system prompt section for `@local/dsh-mode-subagents`.
 *
 * - Order `2580` (collision-free across all plugins & DOTS anchors).
 * - Strictly `<= 120` tokens at baseline ("Start light" guard).
 * - Checks BOTH native `toolStep.declarations` AND `ptc` (`run_code` + `tools.names(agent).known`).
 */

import { getOptionalService } from '../shared/cordis-utils.js';

export const PROMPT_SECTION_NAME = 'local-mode-subagents:guidance';
export const PROMPT_SECTION_ORDER = 2580;

export const PROMPT_SECTION_TEXT = [
  '## Subagents (`invoke_subagent`, `define_subagent`)',
  '- Start light: handle quick local reads directly; use `invoke_subagent` when isolating noisy research or parallel clean-context subtasks (`TypeName`: `self` | `research` | `browser` | custom `.md`).',
  '- Pass `Workspace: "branch"` or `"share"` for isolated Git edits, and `Model` (`inherit` | `flash_lite` | `flash` | `pro` | `<provider>/<model>`).',
].join('\n');

function extractAvailableToolNames(ctx, assemblyCtx) {
  const names = new Set();
  const decls = assemblyCtx?.toolStep?.declarations;
  if (decls !== undefined && decls !== null) {
    const list = Array.isArray(decls)
      ? decls
      : (typeof decls[Symbol.iterator] === 'function' ? [...decls] : []);
    let hasRunCode = false;
    for (const entry of list) {
      const n = typeof entry === 'string' ? entry.trim() : String(entry?.name ?? '').trim();
      if (!n) continue;
      names.add(n);
      if (n === 'run_code') hasRunCode = true;
    }
    if (hasRunCode) {
      const tools = getOptionalService(ctx, 'tools');
      const agent = assemblyCtx?.agent ?? assemblyCtx?.scope;
      if (agent && typeof tools?.names === 'function') {
        try {
          const info = tools.names(agent);
          for (const k of info?.known ?? []) names.add(k);
        } catch {}
      }
      if (agent && typeof tools?.getAll === 'function') {
        try {
          for (const t of tools.getAll(agent) ?? []) {
            if (t?.name) names.add(t.name);
          }
        } catch {}
      }
    }
    return names;
  }

  const tools = getOptionalService(ctx, 'tools');
  const agent = assemblyCtx?.agent ?? assemblyCtx?.scope;
  if (agent && typeof tools?.getAll === 'function') {
    try {
      for (const t of tools.getAll(agent) ?? []) {
        if (t?.name) names.add(t.name);
      }
    } catch {}
  }
  return names;
}

export function registerPromptSection(ctx) {
  const sp = getOptionalService(ctx, 'systemPrompt');
  if (!sp || typeof sp.section !== 'function') return () => {};
  return sp.section({
    name: PROMPT_SECTION_NAME,
    order: PROMPT_SECTION_ORDER,
    interpolate: false,
    text: (assemblyCtx = {}) => {
      const available = extractAvailableToolNames(ctx, assemblyCtx);
      if (!available.has('invoke_subagent') && !available.has('define_subagent')) {
        return '';
      }
      return PROMPT_SECTION_TEXT;
    },
  });
}

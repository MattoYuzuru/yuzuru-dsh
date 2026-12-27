/**
 * Lightweight, KV-cache-friendly system prompt section for `@local/dsh-boost`.
 *
 * - Order `2585` (collision-free across all plugins & DOTS anchors).
 * - Strictly `<= 120` tokens at baseline ("Start light" guard).
 * - Admits BOTH native `toolStep.declarations` AND `ptc` (`run_code` + `tools.names(agent).known`).
 */

import { getOptionalService } from '../shared/cordis-utils.js';

export const PROMPT_SECTION_NAME = 'local-boost:guidance';
export const PROMPT_SECTION_ORDER = 2585;

export const PROMPT_SECTION_TEXT = [
  '## Boost (`boost_run` / `/boost`)',
  '- Reserve `boost_run` for one hard bug, race, tricky refactor, or root-cause analysis needing an adversarial Break-It Challenger and check-gated verification; handle routine edits directly.',
  '- Use `mode: "investigator"` for read-only analysis without workspace edits.',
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
          for (const k of tools.names(agent)?.known ?? []) names.add(k);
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
      return available.has('boost_run') ? PROMPT_SECTION_TEXT : '';
    },
  });
}

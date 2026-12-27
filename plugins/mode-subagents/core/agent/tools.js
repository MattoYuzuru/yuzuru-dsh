/**
 * Host-plane scoped tools for `@local/dsh-mode-subagents`:
 * - `invoke_subagent({ Prompt, Role?, TypeName?, Model?, Workspace? })`
 * - `define_subagent({ Name, Description, SystemPrompt, Tools?, Model?, Workspace? })`
 *
 * Registered via `ctx.tools.include(...)` gated on root & non-restricted agents
 * (`!isRestrictedPreset(ctx, scope)`), hiding them from `chat`, `minimal`, and child workers.
 * Both tools omit `timeoutMs` and declare `output: { schema, render, presentationMeta }`
 * passing `assertSupportedJsonSchema` for Native + PTC compatibility.
 */

import { getOptionalService } from '../shared/cordis-utils.js';
import { isRootEligibleAgent } from '../isolation/worker-guard.js';

export const MODE_SUBAGENT_TOOL_NAMES = Object.freeze([
  'invoke_subagent',
  'define_subagent',
]);

function renderInvokeOutput(_args, value) {
  if (!value || typeof value !== 'object') {
    return [{ type: 'text', text: String(value ?? '') }];
  }
  const lines = [
    `Subagent (${value.typeName || 'self'}${value.role ? ` · ${value.role}` : ''}) [${value.status || 'completed'}] — conversationId: ${value.conversationId || 'n/a'}`,
  ];
  if (value.workspace && value.workspace !== 'inherit') {
    lines.push(`Workspace: ${value.workspace}${value.branch ? ` (branch: ${value.branch})` : ''}`);
  }
  if (value.diffSummary && value.diffSummary.changedFiles > 0) {
    lines.push(`Worktree delta: ${value.diffSummary.changedFiles} file(s) changed\n${value.diffSummary.diffStat || ''}`.trim());
  }
  lines.push('', value.answer || '');
  return [{ type: 'text', text: lines.join('\n').trim() }];
}

function renderDefineOutput(_args, value) {
  if (!value || typeof value !== 'object') {
    return [{ type: 'text', text: String(value ?? '') }];
  }
  return [{
    type: 'text',
    text: `Defined subagent "${value.name}" (${value.source || 'transient'}, model=${value.model || 'inherit'}, workspace=${value.workspace || 'inherit'}): ${value.description}`,
  }];
}

export function createModeSubagentTools(service) {
  const invokeTool = {
    name: 'invoke_subagent',
    description: 'Run a focused task in a clean child subagent context and return only its distilled answer. Supports TypeName ("self", "research", "browser", custom .agents/agents/*.md, or define_subagent), Workspace ("inherit", "branch", "share"), and Model ("inherit", "flash_lite", "flash", "pro", "<provider>/<model>", or "agent-hub:<id>").',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['Prompt'],
      properties: {
        Prompt: { type: 'string', description: 'Self-contained instructions and context for the subagent.' },
        Role: { type: 'string', description: 'Short descriptive role title (e.g. "Codebase Researcher").' },
        TypeName: { type: 'string', description: 'Agent type: "self" (default), "research" (read-only), "browser", or a custom/defined agent name.' },
        Model: { type: 'string', description: 'Model tier or route: "inherit" (default), "flash_lite", "flash", "pro", "<provider>/<model>", or "agent-hub:<id>".' },
        Workspace: { type: 'string', enum: ['inherit', 'branch', 'share'], description: 'Workspace isolation: "inherit" (default), "branch" (isolated git branch worktree), or "share" (shared-object worktree).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['answer', 'conversationId', 'typeName', 'role', 'provider', 'model', 'workspace', 'status', 'stopReason'],
        properties: {
          answer: { type: 'string' },
          conversationId: { type: 'string' },
          typeName: { type: 'string' },
          role: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          workspace: { type: 'string' },
          branch: { type: 'string' },
          diffSummary: {
            type: 'object',
            additionalProperties: false,
            required: ['changedFiles', 'status', 'diffStat', 'patch'],
            properties: {
              changedFiles: { type: 'integer' },
              status: { type: 'array', items: { type: 'string' } },
              diffStat: { type: 'string' },
              patch: { type: 'string' },
            },
          },
          status: { type: 'string' },
          stopReason: { type: 'string' },
          diagnostic: { type: 'string' },
        },
      },
      render: renderInvokeOutput,
      presentationMeta: (_args, value) => ({
        conversationId: value?.conversationId ?? '',
        typeName: value?.typeName ?? 'self',
        role: value?.role ?? '',
        workspace: value?.workspace ?? 'inherit',
        status: value?.status ?? 'completed',
      }),
    },
    isConcurrencySafe: () => true,
    presentCall: (args = {}) => ({
      card: 'generic',
      title: `Subagent (${args.TypeName || 'self'}${args.Role ? `: ${args.Role}` : ''})`,
      kind: 'delegate',
      rawInput: args,
    }),
    async execute(args, exec) {
      return service.invokeSubagent(args, exec);
    },
  };

  const defineToolDef = {
    name: 'define_subagent',
    description: 'Register a session-scoped custom subagent TypeName for subsequent invoke_subagent calls.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['Name', 'Description', 'SystemPrompt'],
      properties: {
        Name: { type: 'string', description: 'Lowercase type identifier (letters, digits, "-", "_").' },
        Description: { type: 'string', description: 'Short summary of when to use this subagent type.' },
        SystemPrompt: { type: 'string', description: 'System instructions injected for this subagent type.' },
        Tools: { type: 'array', items: { type: 'string' }, description: 'Optional allowlist of tool names.' },
        Model: { type: 'string', description: 'Default model tier or <provider>/<model>.' },
        Workspace: { type: 'string', enum: ['inherit', 'branch', 'share'], description: 'Default workspace mode.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'name', 'description', 'model', 'workspace', 'source'],
        properties: {
          ok: { type: 'boolean' },
          name: { type: 'string' },
          description: { type: 'string' },
          model: { type: 'string' },
          workspace: { type: 'string' },
          tools: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
          source: { type: 'string' },
        },
      },
      render: renderDefineOutput,
      presentationMeta: (_args, value) => ({
        name: value?.name ?? '',
        source: value?.source ?? 'transient',
      }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      return service.defineSubagent(args, exec);
    },
  };

  return [invokeTool, defineToolDef];
}

export function registerModeSubagentTools(ctx, service) {
  const tools = getOptionalService(ctx, 'tools');
  if (!tools || typeof tools.include !== 'function') return () => {};
  const defs = createModeSubagentTools(service);
  const byName = new Map(defs.map(d => [d.name, d]));

  return tools.include({
    get(name, scope) {
      const tool = byName.get(name);
      if (!tool) return undefined;
      return isRootEligibleAgent(ctx, scope) ? tool : undefined;
    },
    getAll(scope) {
      return isRootEligibleAgent(ctx, scope) ? defs : [];
    },
  });
}

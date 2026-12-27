import { getOptionalService } from '../shared/cordis-utils.js';
import { PolicyDeniedError } from '../shared/errors.js';

// Route only standalone public lookups. Keep compound actions, accounts,
// personal sources and explicitly selected browser / MCP tools on their
// existing path. The caller separately verifies the original owner intent.
export function isPublicLookup(text) {
  if (typeof text !== 'string' || text.length > 720) return false;
  const input = text.normalize('NFKC').trim()
    .replace(/(?<!\p{L})не\s+меняй\s+(?:никаких\s+)?файл(?:ов|ы)\s*(?=[.!?]|$)/giu, ' ');
  if (!/^(?:(?:пожалуйста|please)[ ,]+)?(?:найди|поищи|сверь|проверь|загугли|открой|прочитай|узнай|посмотри|сравни|search|open|read|fetch|verify|look up|check|compare|find)(?!\p{L})/iu.test(input)) return false;
  if (!/(?:https?:\/\/|официальн|в\s+интернете|на\s+сайте|в\s+сети|web_(?:search|fetch)|\b(?:official|online|the web)\b)/iu.test(input)) return false;
  return !/(?:mcp|computer[-_ ]?use|telegram|телеграм|браузер|хром|(?<!\p{L})личн|почт|авториз|аккаунт|кабинет|войти|залогин|входа|(?<!\p{L})мо(?:й|я|и(?:м|х|ми)?|ё|его|ему|ей|[её]м|ю)(?!\p{L})|файл|папк|проект|переписк|истори(?:ю|и)|памят|экран|календар|парол|сохрани|сохранить|запиши|записать|добавь|исправь|создай|поставь|поменяй|обнови|отправь|напомни|скачай|купи|забронируй|закажи|удали|редактируй|установи|\b(?:my|account|private|log ?in|user|password|browser|chrome|screen|chat|history|memory|local|file|folder|send|mail|save|create|add|publish|book|buy|edit|delete|update|change|set|download|schedule|install|write|remind)\b|bot_\w+|@|[?&#][^\s]*=)/iu.test(input);
}

export function nativeResearchAvailable(ctx) {
  const registry = getOptionalService(ctx, 'agentPresets');
  const tools = getOptionalService(ctx, 'tools');
  return typeof ctx?.on === 'function' && typeof tools?.guard === 'function' && typeof tools.checkGuards === 'function'
    && typeof registry?.inspectCompositions === 'function' && typeof registry.resolve === 'function';
}

const preset = 'proactive-web-research';
const allowed = Object.freeze(['web_search', 'web_fetch']);
const modules = ['@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-tool-web'];
const unavailable = () => new PolicyDeniedError('mcp_policy_enforcement_unavailable');
const deny = () => ({
  reason: 'research_web_only',
  info: { name: 'PolicyDeniedError', code: 'PROACTIVE_POLICY_DENIED' },
});
const usable = callback => typeof callback === 'function' || typeof callback?.dispose === 'function';

function link(value) {
  if (typeof value !== 'string' || value.length > 8192) return false;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

// The result is a scoped, typed tool event. Never use a model's prose,
// a requested tool name, or an optimistic progress indicator as evidence.
function observed(name, result) {
  if (result?.isError !== false || typeof result.meta?.truncated !== 'boolean') return false;
  const { sources, url, statusCode } = result.meta;
  return name === 'web_search'
    ? Array.isArray(sources) && sources.some(item => link(item?.url))
    : name === 'web_fetch' && link(url) && Number.isInteger(statusCode) && statusCode >= 200 && statusCode < 300;
}

// DSH 0.4 waits for agent/created after mounting the actual preset and
// before processing input. An activation is eligible only inside this
// exact two-tool composition. A missing hook never selects the general
// worker. This path neither installs nor invokes any MCP capability.
export async function restrictResearch({ ctx, childId, signal, disabled, authorize, record: noteOutcome }) {
  const registry = getOptionalService(ctx, 'agentPresets');
  if (!nativeResearchAvailable(ctx)) throw unavailable();
  const resolved = await registry.resolve(preset);
  signal.throwIfAborted();
  if (resolved?.id !== preset || resolved.broken || disabled?.()) throw unavailable();
  let joined = false, closed = false, evidence = false;
  const dispose = ctx.on('agent/created', ({ agent }) => {
    if (agent?.id !== childId) return;
    if (closed || joined || signal.aborted || disabled?.() || !agent.ctx) throw unavailable();
    const actual = registry.inspectCompositions(agent.ctx);
    const record = actual?.[0];
    if (actual?.length !== 1 || record?.id !== preset || record.leakedServices?.length !== 0
      || record.modules?.length !== modules.length || !modules.every((name, i) =>
        record.modules[i]?.moduleName === name && record.modules[i].useHostBase === true)) throw unavailable();
    const scoped = getOptionalService(agent.ctx, 'tools');
    if (!scoped || typeof scoped.getAll !== 'function' || typeof scoped.guard !== 'function'
      || typeof agent.ctx.on !== 'function') throw unavailable();
    // The registry limits current AND future tool names, including
    // contributions to the child itself. An unready web provider can
    // legitimately have no currently visible tools.
    const visible = scoped.getAll(agent);
    if (!Array.isArray(visible) || !visible.every(t => allowed.includes(t?.name))) throw unavailable();
    const admitted = new WeakMap();
    // The child owns these effects. They stay in force through cancellation
    // and teardown, including a late handle after the caller has gone away.
    const guard = scoped.guard(exec => {
      if (closed || signal.aborted || disabled?.() || exec?.agent?.id !== childId || !allowed.includes(exec.name)
        || !authorize(exec.name, exec.arguments ?? exec.args ?? exec.input ?? {})) return deny();
      if (!admitted.has(exec)) admitted.set(exec, { name: exec.name, at: performance.now() });
    });
    if (!usable(guard)) throw unavailable();
    const result = agent.ctx.on('tools/result', (exec, value) => {
      if (closed || signal.aborted || disabled?.() || exec?.agent?.id !== childId || !admitted.has(exec)) return;
      const { name, at } = admitted.get(exec);
      admitted.delete(exec);
      const ok = exec.name === name && observed(name, value);
      evidence ||= ok;
      noteOutcome?.(name, performance.now() - at, ok);
    });
    if (!usable(result)) throw unavailable();
    // Suppress only optional runtime context in this verified child's
    // Cordis scope. Required sections, permissions and tools are unchanged.
    getOptionalService(agent.ctx, 'systemPrompt')?.suppressRuntimeContext?.();
    joined = true;
  });
  if (!usable(dispose)) throw unavailable();
  return {
    verified: () => joined && !closed && !signal.aborted && !disabled?.() && evidence,
    close() {
      closed = true;
      if (typeof dispose === 'function') dispose();
      else dispose.dispose();
    },
  };
}

// Unknown destinations are external. Keep this policy shared by cue and recall paths.
const LOCAL_PROVIDERS = new Set([
  'ollama', 'mlx', 'local', 'lmstudio', 'llamacpp', 'vllm-local', 'llama-server', 'llama.cpp',
]);

export function isLocalFreeRoute(route) {
  const provider = String(route?.provider ?? '').trim().toLowerCase().replace(/^(?:agent-hub:|hub-)/, '');
  return LOCAL_PROVIDERS.has(provider);
}

// Only for the owner's excerpt picker and manual note lookup. Never pass this
// requester to the graph, cross-bot protocol, agent tools or background jobs.
export function ownMemoryRequester(bot, base = memoryRequester(bot)) {
  if (!bot?.ownMemoryGrant || bot.role !== 'specialist' || bot.immutableSystemBot || bot.status !== 'active' ||
      base.allowedCompartments.includes('PERSONAL_PRIVATE')) return base;
  return { ...base, allowedCompartments: [...base.allowedCompartments, 'PERSONAL_PRIVATE'], scopedPersonal: true };
}

export async function currentOwnMemoryGrant(repository, bot) {
  if (!bot?.ownMemoryGrant) return false;
  const live = await repository.getBot(bot.id);
  return live?.id === bot.id && live.createdAt === bot.createdAt && live.status === 'active' &&
    live.role === 'specialist' && !live.immutableSystemBot && live.governance?.defaultMode !== 'dry_run' &&
    live.ownMemoryGrant === bot.ownMemoryGrant;
}

export function memoryRequester(bot) {
  const scope = bot?.memoryScope ?? {};
  const allowed = Array.isArray(scope.allowedCompartments) ? scope.allowedCompartments : ['PUBLIC', 'INTERNAL'];
  const slices = Array.isArray(scope.lifeGraphReadSlices) ? scope.lifeGraphReadSlices : undefined;
  // Older built-in Prime profiles predate the study/personal slices, and used '*'.
  // Do not widen arbitrary custom scopes or empty grant lists.
  const legacyPrime = bot?.role === 'chief_meta' && bot?.id === 'bot_prime'
    && slices?.join(',') === 'goal,preference,project,habit,commitment,person';
  return {
    botId: bot?.id || 'system',
    allowedCompartments: allowed.filter(c => c !== 'SECRET_NO_MEMORY'),
    lifeGraphReadSlices: legacyPrime ? [...slices, 'personal', 'study'] : slices,
  };
}

// Unknown destinations are external. Keep this policy shared by cue and recall paths.
const LOCAL_PROVIDERS = new Set([
  'ollama', 'mlx', 'local', 'lmstudio', 'llamacpp', 'vllm-local', 'llama-server', 'llama.cpp',
]);

export function isLocalFreeRoute(route) {
  const provider = String(route?.provider ?? '').trim().toLowerCase().replace(/^(?:agent-hub:|hub-)/, '');
  return LOCAL_PROVIDERS.has(provider);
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

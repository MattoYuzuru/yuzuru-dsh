import { createSelectedChat } from '../autonomy/selected-chat.js';
import { createHistoryReceipts } from '../autonomy/history-receipts.js';
import { createAssignments } from '../autonomy/assignments.js';
import { createInitiative } from '../autonomy/initiative.js';
import { createSources } from '../autonomy/sources.js';
import { createDreams } from '../autonomy/dreams.js';
import { ValidationError } from '../shared/errors.js';

export function createFeature(services, overrides = {}) {
  const assignments = createAssignments(services, overrides);
  const history = createHistoryReceipts(services);
  const areas = new Map([
    ['history', history],
    ['selection', createSelectedChat(services)],
    ['assignments', assignments],
    ['dreams', createDreams(services, overrides)],
    ['sources', createSources(services)],
    ['initiative', createInitiative(services, overrides)],
  ]);
  const lifecycle = async name => {
    await Promise.all([...areas.values()].map(area => area[name]?.()));
  };
  return {
    assignments, history,
    manageMission: assignments.manageMission,
    start: () => lifecycle('start'),
    reset: () => lifecycle('reset'),
    dispose: () => lifecycle('dispose'),
    async handle(request) {
      const area = request.method === 'GET' ? request.query?.get('area') : request.body?.area;
      const feature = areas.get(area ?? 'assignments');
      if (!feature) throw new ValidationError('Unknown autonomy area');
      return feature.handle(request);
    },
  };
}

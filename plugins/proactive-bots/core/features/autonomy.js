import { createAssignments } from '../autonomy/assignments.js';
import { createInitiative } from '../autonomy/initiative.js';
import { createSources } from '../autonomy/sources.js';
import { createDreams } from '../autonomy/dreams.js';
import { ValidationError } from '../shared/errors.js';

export function createFeature(services, overrides = {}) {
  const assignments = createAssignments(services, overrides);
  const areas = new Map([
    ['assignments', assignments],
    ['dreams', createDreams(services, overrides)],
    ['sources', createSources(services)],
    ['initiative', createInitiative(services, overrides)],
  ]);
  const lifecycle = async name => {
    await Promise.all([...areas.values()].map(area => area[name]?.()));
  };
  return {
    assignments,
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

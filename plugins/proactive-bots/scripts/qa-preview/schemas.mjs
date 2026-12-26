// Optional offline compatibility check. Point argv[2] at local copies of
// the four official A2UI 1.0 schema files and an Ajv 8 installation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { buildSurfaceFence, localSurface, parseSurface, resolveSurfaceAction } from '../../core/surfaces/protocol.js';

if (!process.argv[2]) throw Error('Provide the directory with the official A2UI 1.0 schemas and Ajv');
const directory = resolve(process.argv[2]);
const require = createRequire(resolve(directory, 'package.json'));
const Ajv = require('ajv/dist/2020.js');
const read = name => JSON.parse(readFileSync(resolve(directory, name + '.json'), 'utf8'));
const basic = read('catalog'), common = read('common_types');
assert.equal(basic.protocolVersion, '1.0');
const ajv = new Ajv({ strict: false, ownProperties: true });
require('ajv-formats')(ajv);
// No external references are fetched or inferred. The catalog uses a local
// common_types.json alias. The protocol base and catalog have distinct IDs.
ajv.addSchema(common);
ajv.addSchema(common, new URL('common_types.json', basic.$id).href);
ajv.addSchema(basic);
const inbound = ajv.compile(read('agent_to_renderer')), outbound = ajv.compile(read('renderer_to_agent'));
const stats = { frames: 0, basicComponents: 0, actions: 0 };
const decode = fence => JSON.parse(fence.split('\n')[1]);
function validate(frames, answers) {
  for (const frame of frames) {
    assert.ok(inbound(frame), ajv.errorsText(inbound.errors));
    stats.frames++;
    const components = frame.createSurface?.components ?? frame.updateComponents?.components ?? [];
    for (const node of components) {
      // The protocol checks the common shape. Each component's payload
      // also has to pass its own negotiated Basic catalog entry.
      const check = ajv.getSchema(basic.$id + '#/components/' + node.component);
      assert.ok(check, node.component);
      assert.ok(check(node), node.component + ' ' + ajv.errorsText(check.errors));
      stats.basicComponents++;
    }
  }
  const { event } = resolveSurfaceAction(parseSurface(frames), answers, new Date().toISOString());
  assert.ok(outbound(event), ajv.errorsText(outbound.errors));
  stats.actions++;
}
const range = decode(localSurface('/dates'));
assert.equal(range.createSurface.catalogId, basic.$id);
validate([range,
  { version: '1.0', updateComponents: { surfaceId: 'pick', components: [{ ...range.createSurface.components[2], max: { '@path': '/lastDay' } }] } },
  { version: '1.0', updateDataModel: { surfaceId: 'pick', value: { q1: '2028-02-28', q2: '', lastDay: '2028-03-01', q3: '' } } },
  { version: '1.0', updateDataModel: { surfaceId: 'pick', path: '/q2', value: '2028-02-29' } },
], { q1: '2028-02-28', q2: '2028-02-29', q3: '09:45' });
validate([decode(buildSurfaceFence({ fields: [
  { type: 'datetime', label: 'Meeting', min: '2028-02-29T13:00' }, { label: 'Subject' },
  { label: 'Format', options: ['Call', 'Chat'] }, { label: 'Days', options: ['Tue', 'Thu'], multiple: true },
] }))], { q1: '2028-02-29T14:00', q2: 'Planning', q3: ['o1'], q4: ['o1', 'o2'] });
console.log(JSON.stringify(stats));

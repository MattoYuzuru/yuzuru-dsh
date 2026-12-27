import test from 'node:test'
import assert from 'node:assert/strict'
import { compactSchema, compactTool, measureSchemaCompression } from '../core/schema-compactor.js'

function buildBloatedDiagramBpmnSchema() {
  const nullableString = (title, desc) => ({
    title,
    description: `${desc}\n\n   Defaults to None. Optional. Defaults: null.   `,
    anyOf: [{ type: 'string', title: `${title} Value` }, { type: 'null', title: 'Null Value' }],
    default: null,
    examples: [`example_${title.toLowerCase()}`, `sample_${title.toLowerCase()}`],
  })

  const nullableNumber = (title, desc) => ({
    title,
    description: `${desc}\n   Defaults to None.`,
    anyOf: [{ type: 'number', title: `${title} Num` }, { type: 'null', title: 'Null Value' }],
    default: null,
    examples: [100, 200],
  })

  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://diagram-mock.local/schemas/create_bpmn_diagram.json',
    title: 'CreateBpmnDiagramArguments',
    type: 'object',
    additionalProperties: true,
    required: ['board_id', 'lanes', 'nodes', 'edges'],
    properties: {
      board_id: {
        title: 'Board Id',
        type: 'string',
        description: 'Target diagram board identifier.   Must be a valid UUID string.',
        examples: ['board-1234567890'],
      },
      title: nullableString('Diagram Title', 'Optional top-level diagram heading shown above the pool.'),
      pool_name: nullableString('Pool Name', 'Optional BPMN pool container label.'),
      direction: {
        title: 'Layout Direction',
        description: 'Flow direction for automatic layout. Defaults to None.',
        anyOf: [
          { type: 'string', enum: ['LR', 'TB', 'RL', 'BT'], title: 'Direction Enum' },
          { type: 'null', title: 'Null' },
        ],
        default: null,
      },
      lane_width: nullableNumber('Lane Width', 'Swimlane width in pixels.'),
      lane_height: nullableNumber('Lane Height', 'Swimlane height in pixels.'),
      origin_x: nullableNumber('Origin X', 'Horizontal canvas origin offset in pixels.'),
      origin_y: nullableNumber('Origin Y', 'Vertical canvas origin offset in pixels.'),
      spacing_x: nullableNumber('Spacing X', 'Horizontal gap between adjacent nodes.'),
      spacing_y: nullableNumber('Spacing Y', 'Vertical gap between adjacent nodes.'),
      theme: nullableString('Theme Name', 'Visual palette preset name.'),
      font_family: nullableString('Font Family', 'Font family override for diagram labels.'),
      dry_run: {
        title: 'Dry Run Flag',
        description: 'Validate layout geometry without mutating the board. Defaults to None.',
        anyOf: [{ type: 'boolean', title: 'DryRunBool' }, { type: 'null' }],
        default: null,
      },
      lanes: {
        title: 'Swimlanes List',
        type: 'array',
        description: 'Ordered BPMN swimlanes defining roles or systems.',
        items: { $ref: '#/$defs/BpmnLane' },
      },
      nodes: {
        title: 'Nodes List',
        type: 'array',
        description: 'BPMN nodes (events, tasks, gateways) placed inside lanes.',
        items: { $ref: '#/$defs/BpmnNode' },
      },
      edges: {
        title: 'Edges List',
        type: 'array',
        description: 'Directed sequence and message flow connectors.',
        items: { $ref: '#/$defs/BpmnEdge' },
      },
    },
    $defs: {
      BpmnLane: {
        title: 'BpmnLaneDefinition',
        type: 'object',
        additionalProperties: true,
        required: ['id', 'label'],
        properties: {
          id: { title: 'Lane Id', type: 'string', description: 'Unique lane identifier.' },
          label: { title: 'Lane Label', type: 'string', description: 'Visible swimlane title.' },
          color: nullableString('Lane Color', 'Hex background tint for the lane header.'),
          height: nullableNumber('Lane Custom Height', 'Optional explicit height override.'),
        },
      },
      BpmnNode: {
        title: 'BpmnNodeDefinition',
        type: 'object',
        additionalProperties: true,
        required: ['id', 'kind', 'label', 'lane_id'],
        properties: {
          id: { title: 'Node Id', type: 'string', description: 'Unique node identifier.' },
          kind: {
            title: 'Node Kind',
            type: 'string',
            enum: ['start', 'end', 'task', 'gateway_xor', 'gateway_and', 'subprocess'],
            description: 'BPMN element type.',
          },
          label: { title: 'Node Label', type: 'string', description: 'Concise element caption.' },
          lane_id: { title: 'Lane Reference Id', type: 'string', description: 'Parent lane id.' },
          subtitle: nullableString('Node Subtitle', 'Optional secondary caption.'),
          fill: nullableString('Node Fill Color', 'Optional hex fill color.'),
          stroke: nullableString('Node Stroke Color', 'Optional hex border color.'),
          width: nullableNumber('Node Width', 'Optional explicit node width.'),
          height: nullableNumber('Node Height', 'Optional explicit node height.'),
          metadata: {
            title: 'Node Metadata',
            anyOf: [{ type: 'object', title: 'MetaObj', additionalProperties: true }, { type: 'null' }],
            default: null,
          },
        },
      },
      BpmnEdge: {
        title: 'BpmnEdgeDefinition',
        type: 'object',
        additionalProperties: true,
        required: ['from', 'to'],
        properties: {
          from: { title: 'Source Node Id', type: 'string', description: 'Source node identifier.' },
          to: { title: 'Target Node Id', type: 'string', description: 'Target node identifier.' },
          label: nullableString('Edge Label', 'Optional branch condition caption.'),
          style: {
            title: 'Edge Style',
            anyOf: [
              { type: 'string', enum: ['sequence', 'message', 'dashed'], title: 'StyleEnum' },
              { type: 'null' },
            ],
            default: null,
          },
          routing: nullableString('Routing Mode', 'Connector routing style override.'),
        },
      },
      UnusedLegacyArtifact: {
        title: 'UnusedLegacyArtifactDefinition',
        type: 'object',
        description: 'Dead unreferenced Pydantic helper model left over in $defs.',
        properties: {
          legacy_a: nullableString('Legacy A', 'Unused field A.'),
          legacy_b: nullableString('Legacy B', 'Unused field B.'),
          legacy_c: nullableNumber('Legacy C', 'Unused field C.'),
          legacy_d: nullableString('Legacy D', 'Unused field D.'),
        },
      },
    },
  }
}

test('schema-compactor achieves >50% reduction on bloated polymorphic schema while preserving all fields/enums/required', () => {
  const raw = buildBloatedDiagramBpmnSchema()
  const compacted = compactSchema(raw, { detail: 'compact' })
  const stats = measureSchemaCompression(raw, compacted)

  assert.ok(
    stats.reductionPercent > 50,
    `Expected >50% byte reduction, got ${stats.reductionPercent}% (${stats.rawBytes} -> ${stats.compactBytes} bytes)`,
  )

  // Stripped noise
  assert.equal(compacted.title, undefined)
  assert.equal(compacted.$schema, undefined)
  assert.equal(compacted.$id, undefined)
  assert.equal(compacted.additionalProperties, undefined)
  assert.equal(compacted.$defs.UnusedLegacyArtifact, undefined, 'unreferenced $defs entry should be pruned')

  // Every top-level required field and property is preserved
  assert.deepEqual(compacted.required, raw.required)
  assert.deepEqual(Object.keys(compacted.properties).sort(), Object.keys(raw.properties).sort())

  // Pydantic anyOf nullable collapsed cleanly
  assert.equal(compacted.properties.title.type, 'string')
  assert.equal(compacted.properties.title.nullable, true)
  assert.equal(compacted.properties.title.anyOf, undefined)
  assert.equal(compacted.properties.title.default, undefined)

  // Enum inside nullable anyOf preserved
  assert.equal(compacted.properties.direction.type, 'string')
  assert.deepEqual(compacted.properties.direction.enum, ['LR', 'TB', 'RL', 'BT'])
  assert.equal(compacted.properties.direction.nullable, true)

  // Referenced $defs preserved with required & enum intact
  assert.deepEqual(compacted.$defs.BpmnNode.required, ['id', 'kind', 'label', 'lane_id'])
  assert.deepEqual(compacted.$defs.BpmnNode.properties.kind.enum, [
    'start',
    'end',
    'task',
    'gateway_xor',
    'gateway_and',
    'subprocess',
  ])
  assert.equal(compacted.$defs.BpmnEdge.properties.style.nullable, true)
  assert.deepEqual(compacted.$defs.BpmnEdge.properties.style.enum, ['sequence', 'message', 'dashed'])
})

test('schema-compactor supports detail="full" without mutation and collapses type arrays with null', () => {
  const raw = {
    title: 'Sample',
    type: 'object',
    properties: {
      tag: { type: ['string', 'null'], default: null, title: 'Tag Title' },
      value: { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
      strictObj: { type: 'object', additionalProperties: false, properties: { x: { type: 'integer' } } },
    },
    required: ['strictObj'],
  }

  const full = compactSchema(raw, { detail: 'full' })
  assert.deepEqual(full, raw)
  assert.notEqual(full, raw)

  const compact = compactSchema(raw, { detail: 'compact' })
  assert.equal(compact.properties.tag.type, 'string')
  assert.equal(compact.properties.tag.nullable, true)
  assert.deepEqual(compact.properties.value.type, ['string', 'integer'])
  assert.equal(compact.properties.value.nullable, true)
  assert.equal(compact.properties.strictObj.additionalProperties, false)

  const tool = compactTool(
    {
      name: 'demo_tool',
      description: 'Line 1.\n\n   Line 2. Defaults to None.',
      inputSchema: raw,
    },
    { detail: 'compact' },
  )
  assert.equal(tool.name, 'demo_tool')
  assert.equal(tool.description, 'Line 1. Line 2.')
  assert.equal(tool.inputSchema.properties.tag.nullable, true)
})

test('schema-compactor preserves const/enum/default literals intact and keeps input $defs immutable', () => {
  const raw = {
    type: 'object',
    properties: {
      literalConst: {
        const: { title: 'DataTitle', $schema: 'literal-value', type: 'keep-me' },
      },
      literalEnum: {
        enum: [{ title: 'OptA', examples: ['keep'] }, { title: 'OptB', default: null }],
      },
      literalDefault: {
        type: 'object',
        default: { title: 'DefaultTitle', $id: 'keep-default-id' },
      },
      usedRef: { $ref: '#/$defs/UsedDef' },
    },
    $defs: {
      UsedDef: { title: 'StripSchemaTitle', type: 'string' },
      DeadDef: { title: 'Unused', type: 'number' },
    },
  }
  const snapshotBefore = JSON.stringify(raw)
  const compacted = compactSchema(raw, { detail: 'compact' })

  assert.equal(JSON.stringify(raw), snapshotBefore, 'input schema and $defs must not be mutated')
  assert.deepEqual(compacted.properties.literalConst.const, {
    title: 'DataTitle',
    $schema: 'literal-value',
    type: 'keep-me',
  })
  assert.deepEqual(compacted.properties.literalEnum.enum, [
    { title: 'OptA', examples: ['keep'] },
    { title: 'OptB', default: null },
  ])
  assert.deepEqual(compacted.properties.literalDefault.default, {
    title: 'DefaultTitle',
    $id: 'keep-default-id',
  })
  assert.equal(compacted.$defs.UsedDef.title, undefined)
  assert.equal(compacted.$defs.DeadDef, undefined)
  assert.notEqual(compacted.$defs, raw.$defs)
})

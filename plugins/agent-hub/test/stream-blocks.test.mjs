import test from 'node:test'
import assert from 'node:assert/strict'
import { StreamBlockWriter } from '../core/stream-blocks.js'

test('StreamBlockWriter interleaves reasoning and text in strictly chronological closed blocks', () => {
  const chunks = []
  const w = new StreamBlockWriter(c => chunks.push(c))

  w.thought('Checking workspace.')
  w.traceLine('▶ read_file {"path":"a.js"}')
  w.traceLine('✔ read_file')
  w.text('Found issue in a.js.')
  w.thought('Now verifying fix.')
  w.traceLine('▶ run_command {"cmd":"npm test"}')
  w.traceLine('✔ run_command')
  w.text('All tests pass.')
  w.closeAll()

  const summary = chunks.map(c => (c.type === 'block-start' ? `start:${c.index}:${c.blockType}` : c.type === 'block-end' ? `end:${c.index}:${c.block.type}` : `${c.type}:${c.index}`))
  assert.deepEqual(summary, [
    'start:0:reasoning',
    'reasoning-delta:0',
    'reasoning-delta:0',
    'reasoning-delta:0',
    'end:0:reasoning',
    'start:1:text',
    'text-delta:1',
    'end:1:text',
    'start:2:reasoning',
    'reasoning-delta:2',
    'reasoning-delta:2',
    'reasoning-delta:2',
    'end:2:reasoning',
    'start:3:text',
    'text-delta:3',
    'end:3:text',
  ])

  const ended = chunks.filter(c => c.type === 'block-end').map(c => c.block)
  assert.equal(ended.length, 4)
  assert.equal(ended[0].text, 'Checking workspace.\n\n▶ read_file {"path":"a.js"}\n✔ read_file\n')
  assert.equal(ended[1].text, 'Found issue in a.js.')
  assert.equal(ended[2].text, 'Now verifying fix.\n\n▶ run_command {"cmd":"npm test"}\n✔ run_command\n')
  assert.equal(ended[3].text, 'All tests pass.')
  assert.equal(w.hasText, true)
})

test('StreamBlockWriter separates resumed thought prose from prior tool trace and ignores empty leading thoughts', () => {
  const chunks = []
  const w = new StreamBlockWriter(c => chunks.push(c))

  w.thought('   \n  ')
  assert.equal(chunks.length, 0)

  w.thought('Step 1')
  w.traceLine('▶ grep foo')
  w.traceLine('✔ grep')
  w.thought('Step 2')
  w.closeAll()

  const ended = chunks.filter(c => c.type === 'block-end').map(c => c.block)
  assert.equal(ended.length, 1)
  assert.equal(ended[0].text, 'Step 1\n\n▶ grep foo\n✔ grep\n\nStep 2')
  assert.equal(w.hasText, false)
})

test('StreamBlockWriter supports concurrent interleaved parallel OpenAI tool_calls and atomic Gemini emitToolCall', () => {
  const chunks = []
  const w = new StreamBlockWriter(c => chunks.push(c))

  // Reasoning closes before tool calls open
  w.delta('reasoning', 'Need two tools.')
  // Interleaved parallel slots 0 -> 1 -> 0 -> 1 must NOT prematurely close slot 0!
  w.toolCallDelta(0, { id: 'call_a', name: 'read_file', argumentsDelta: '{"path":' })
  w.toolCallDelta(1, { id: 'call_b', name: 'grep', argumentsDelta: '{"q":' })
  w.toolCallDelta(0, { id: 'call_a', argumentsDelta: '"a.js"}' })
  w.toolCallDelta(1, { id: 'call_b', argumentsDelta: '"foo"}' })
  // Transitioning back to text closes open tool-calls in ascending index order
  w.text('Summary')
  // Atomic Gemini tool call with thoughtSignature
  w.emitToolCall({ id: 'gem_1', name: 'web_fetch', argumentsJson: '{"url":"https://x.test"}', thoughtSignature: 'sig-1' })
  w.closeAll()

  const ended = chunks.filter(c => c.type === 'block-end').map(c => ({ index: c.index, ...c.block }))
  assert.deepEqual(ended, [
    { index: 0, type: 'reasoning', text: 'Need two tools.' },
    { index: 1, type: 'tool-call', id: 'call_a', name: 'read_file', arguments: '{"path":"a.js"}' },
    { index: 2, type: 'tool-call', id: 'call_b', name: 'grep', arguments: '{"q":"foo"}' },
    { index: 3, type: 'text', text: 'Summary' },
    { index: 4, type: 'tool-call', id: 'gem_1', name: 'web_fetch', arguments: '{"url":"https://x.test"}', thoughtSignature: 'sig-1' },
  ])
  assert.equal(w.hasToolCalls, true)
})

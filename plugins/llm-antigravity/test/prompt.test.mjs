import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  followUpText,
  humanMessages,
  oneShotText,
  promptBlocks,
  summarizeArgs,
  transcript,
  workingDirectoryFrom,
} from '../prompt.js'

const user = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const notice = (id, text) => ({ id, role: 'user', source: { kind: 'working-directory' }, content: [{ type: 'text', text }] })
const assistant = (id, text) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] })

test('humanMessages keeps human prompts only', () => {
  const messages = [notice('n1', 'Current working directory: "/tmp".'), user('u1', 'hi'), assistant('a1', 'hello'), notice('n2', 'time')]
  assert.deepEqual(humanMessages(messages).map(message => message.id), ['u1'])
})

test('workingDirectoryFrom reads the latest directory notice', () => {
  const messages = [notice('n1', 'Current working directory: "/a".'), user('u1', 'hi'), notice('n2', 'Current working directory: "/b/c".')]
  assert.equal(workingDirectoryFrom(messages), '/b/c')
  assert.equal(workingDirectoryFrom([user('u1', 'nothing')]), undefined)
})

test('transcript covers turns before the latest message and bounds each entry', () => {
  const long = 'x'.repeat(5000)
  const messages = [
    user('u1', 'first'),
    assistant('a1', long),
    user('u2', 'second'),
    notice('n1', 'noise'),
    assistant('a2', ''),
    user('u3', 'latest'),
    assistant('a3', 'after'),
  ]
  const text = transcript(messages, 'u3')
  assert.match(text, /^\[Context from DeepSeek Harness\]/)
  assert.match(text, /User: first\nAssistant: x{2000}… \[truncated\]\nUser: second$/)
  assert.equal(text.includes('latest'), false)
  assert.equal(text.includes('noise'), false)
  assert.equal(transcript([user('u1', 'only')], 'u1'), '')
})

test('promptBlocks forwards text and images, marking unreadable or offloaded images', async () => {
  const ref = { attachmentId: 'a', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'shot.png' }
  const message = {
    id: 'u1', role: 'user', source: { kind: 'user' },
    content: [
      { type: 'text', text: 'look' },
      { type: 'text', text: '   ' },
      { type: 'image', attachment: ref },
      { type: 'image', attachment: { ...ref, attachmentId: 'b' }, offloaded: true },
      { type: 'image', attachment: { ...ref, attachmentId: 'c' } },
    ],
  }
  const readImage = async (image) => image.attachmentId === 'a' ? { ref, data: new Uint8Array([1, 2, 3]) } : undefined
  const blocks = await promptBlocks(message, readImage)
  assert.deepEqual(blocks, [
    { type: 'text', text: 'look' },
    { type: 'image', data: 'AQID', mimeType: 'image/png' },
    { type: 'text', text: '[image shot.png could not be forwarded]' },
    { type: 'text', text: '[image shot.png could not be forwarded]' },
  ])
  assert.deepEqual(await promptBlocks(user('u', ' '), async () => { throw new Error('boom') }), [{ type: 'text', text: '(empty message)' }])
})

test('followUpText carries the notices queued after the answered message', () => {
  const messages = [user('u1', 'q'), assistant('a1', 'ans'), notice('n1', 'remember this'), user('u2', 'later')]
  assert.equal(followUpText(messages, 'u2'), '[Follow-up from DeepSeek Harness] Continue the task if anything remains; otherwise reply briefly.')
  assert.equal(followUpText(messages, 'u1'), '[Follow-up from DeepSeek Harness] New context since your last answer:\n\nremember this')
})

test('oneShotText flattens system and messages into a text prompt', () => {
  const text = oneShotText({ system: 'Summarize.', purpose: 'compaction', messages: [user('u1', 'a'), assistant('a1', 'b')] })
  assert.equal(text, '[System instructions]\nSummarize.\n\nUser:\na\n\nAssistant:\nb\n\n[Instruction] Complete the task above with a plain text answer; do not use tools or modify files.')
})

test('summarizeArgs clips long arguments', () => {
  assert.equal(summarizeArgs({ a: 1 }), '{"a":1}')
  assert.equal(summarizeArgs(undefined), '')
  assert.ok(summarizeArgs('y'.repeat(1000)).endsWith('… [truncated]'))
})

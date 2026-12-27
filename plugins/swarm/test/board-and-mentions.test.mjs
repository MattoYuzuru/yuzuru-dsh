import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildMentionGraph,
  parsePostMentions,
  shouldWakeMember,
} from '../core/domain/board.js'
import { InMemorySwarmRepository } from '../core/storage/repository.js'
import { SwarmService } from '../core/service/swarm-service.js'

test('board posts increment #seq monotonically and parse @name/@group/@all/@#channel mentions cleanly', async () => {
  const repo = new InMemorySwarmRepository()
  const service = new SwarmService({}, repo)

  const swarm = await service.createSwarm({
    rootSessionId: 'root-1',
    title: 'Polyglot Build',
    cwd: process.cwd(),
    monitorEnabled: false,
  })

  await service.addMembers({
    swarmId: swarm.id,
    name: 'parser',
    brief: 'Build parser module',
    groups: ['backend'],
    channels: ['general', 'api'],
  })

  await service.addMembers({
    swarmId: swarm.id,
    name: 'tests',
    brief: 'Write integration tests',
    groups: ['qa'],
    channels: ['general'],
  })

  await service.addMembers({
    swarmId: swarm.id,
    name: 'verifier',
    brief: 'Verify diffs',
    role: 'verifier',
    channels: ['general', 'api'],
  })

  // Note: addMembers posted #1 (@parser), #2 (@tests), #3 (@verifier)
  const board0 = service.readBoard({ swarmId: swarm.id })
  assert.equal(board0.latestSeq, 3)

  // Email addresses must NOT count as @mentions; @backend group wakes @parser only
  const res4 = await service.postMessage({
    swarmId: swarm.id,
    author: 'coordinator',
    text: 'Ping @backend (contact dev@example.com for docs) #1',
  })
  assert.equal(res4.post.seq, 4)
  assert.deepEqual(res4.post.targets, ['parser'])
  assert.deepEqual(res4.post.citedSeqs, [1])
  assert.deepEqual(res4.woken, ['parser'])

  // @#api wakes channel subscribers (@parser and @verifier, NOT @tests)
  const res5 = await service.postMessage({
    swarmId: swarm.id,
    author: 'coordinator',
    text: 'Schema frozen @#api',
    channel: 'api',
  })
  assert.equal(res5.post.seq, 5)
  assert.deepEqual(res5.post.targets.sort(), ['parser', 'verifier'])
  assert.deepEqual(res5.woken.sort(), ['parser', 'verifier'])

  // @all wakes every active member except author
  const res6 = await service.postMessage({
    swarmId: swarm.id,
    author: 'parser',
    text: 'Ready for review @all',
  })
  assert.equal(res6.post.seq, 6)
  assert.equal(res6.post.targets.includes('parser'), false)
  assert.deepEqual(res6.post.targets.sort(), ['coordinator', 'tests', 'verifier'])

  await service.dispose()
})

test('selective wakeup: unmentioned waiting members are not woken unless mentionsOnly is false', () => {
  const members = [
    { name: 'alpha', role: 'worker', status: 'waiting', channels: ['general'], groups: [], mentionsOnly: true },
    { name: 'beta', role: 'worker', status: 'waiting', channels: ['general'], groups: [], mentionsOnly: true },
    { name: 'watcher', role: 'worker', status: 'waiting', channels: ['general'], groups: [], mentionsOnly: false },
    { name: 'dead', role: 'worker', status: 'killed', channels: ['general'], groups: [], mentionsOnly: false },
  ]
  const parsed = parsePostMentions('@alpha check #1', members, {}, 'general', 'coordinator')
  const post = {
    swarmId: 's1',
    seq: 2,
    author: 'coordinator',
    channel: 'general',
    text: '@alpha check #1',
    targets: parsed.targets,
  }
  assert.equal(shouldWakeMember(members[0], post), true)
  assert.equal(shouldWakeMember(members[1], post), false)
  assert.equal(shouldWakeMember(members[2], post), true)
  assert.equal(shouldWakeMember(members[3], post), false)
})

test('channels support create, subscribe, unsubscribe, list, archive and block posts to archived channels', async () => {
  const repo = new InMemorySwarmRepository()
  const service = new SwarmService({}, repo)
  const swarm = await service.createSwarm({ title: 'Channels Test', monitorEnabled: false })
  await service.addMembers({ swarmId: swarm.id, name: 'alice', brief: 'work' })

  const created = await service.manageChannel({
    swarmId: swarm.id,
    channelAction: 'create',
    channel: 'frontend',
    members: ['alice'],
    description: 'UI work',
  })
  assert.ok(created.channels.some(c => c.name === 'frontend' && c.members.includes('alice')))

  await service.manageChannel({
    swarmId: swarm.id,
    channelAction: 'unsubscribe',
    channel: 'frontend',
    members: ['alice'],
  })
  const afterUnsub = await service.manageChannel({ swarmId: swarm.id, channelAction: 'list' })
  const fe = afterUnsub.channels.find(c => c.name === 'frontend')
  assert.equal(fe.members.includes('alice'), false)

  await service.manageChannel({ swarmId: swarm.id, channelAction: 'subscribe', channel: 'frontend', members: ['alice'] })
  await service.manageChannel({ swarmId: swarm.id, channelAction: 'archive', channel: 'frontend' })

  await assert.rejects(
    () => service.postMessage({ swarmId: swarm.id, author: 'coordinator', channel: 'frontend', text: 'hello' }),
    /archived/i,
  )

  await service.dispose()
})

test('mention graph builds directed edges and supports replay slicing by uptoSeq', () => {
  const members = [
    { name: 'coordinator', role: 'coordinator', status: 'working', modelSelection: { provider: 'openai', model: 'gpt-6.3-astra' } },
    { name: 'worker-a', role: 'worker', status: 'waiting', modelSelection: { provider: 'google', model: 'gemini-4-neon' } },
  ]
  const posts = [
    { seq: 1, author: 'coordinator', channel: 'general', targets: ['worker-a'] },
    { seq: 2, author: 'worker-a', channel: 'general', targets: ['coordinator'] },
    { seq: 3, author: 'coordinator', channel: 'general', targets: ['worker-a'] },
  ]

  const g1 = buildMentionGraph(posts, members, 1)
  assert.equal(g1.uptoSeq, 1)
  assert.equal(g1.edges.length, 1)
  assert.equal(g1.edges[0].count, 1)

  const g3 = buildMentionGraph(posts, members)
  assert.equal(g3.uptoSeq, 3)
  assert.equal(g3.edges.length, 2)
  const edgeToWorker = g3.edges.find(e => e.from === 'coordinator' && e.to === 'worker-a')
  assert.equal(edgeToWorker.count, 2)
})

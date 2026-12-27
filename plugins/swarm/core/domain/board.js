/**
 * Pure domain primitives for Swarm:
 *  - Member lifecycle states (`working`, `waiting`, `stopped`, `killed`)
 *  - `#seq` message board posts, `@name`, `@group`, `@all`, `@#channel` mention parsing
 *  - Channel management (`create`, `subscribe`, `unsubscribe`, `archive`)
 *  - `plan.json` & `view.json` overview normalization
 *  - Directed `@mention` graph & replay projection
 */

import { SwarmValidationError } from './errors.js'

export const MEMBER_STATUSES = Object.freeze(['working', 'waiting', 'stopped', 'killed'])
export const ACTIVE_MEMBER_STATUSES = new Set(['working', 'waiting'])
export const WORKSPACE_MODES = Object.freeze(['inherit', 'share', 'branch'])
export const SWARM_STATUSES = Object.freeze(['active', 'done', 'stopped'])

const VALID_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const MENTION_TOKEN_RE = /(?:^|[\s(\[{,:;])@(#[A-Za-z0-9][A-Za-z0-9_.-]{0,63}|[A-Za-z0-9][A-Za-z0-9_.-]{0,63})/g

export function normalizeIdentifier(raw, label = 'name') {
  const clean = String(raw ?? '').trim().replace(/^[@#]+/, '')
  if (!clean || !VALID_IDENTIFIER_RE.test(clean)) {
    throw new SwarmValidationError(`Invalid ${label}: "${String(raw ?? '')}". Use letters, numbers, '.', '_', '-' (1-64 chars).`)
  }
  return clean
}

export function normalizeChannelName(raw) {
  return normalizeIdentifier(raw, 'channel').toLowerCase()
}

export function normalizeMemberName(raw) {
  return normalizeIdentifier(raw, 'member name')
}

export function normalizeSwarmRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new SwarmValidationError('Swarm record must be an object')
  }
  const id = String(raw.id ?? '').trim()
  if (!id) throw new SwarmValidationError('Swarm record missing id')
  const channels = {}
  if (raw.channels && typeof raw.channels === 'object') {
    for (const [k, v] of Object.entries(raw.channels)) {
      if (!v || typeof v !== 'object') continue
      const cname = normalizeChannelName(k)
      channels[cname] = {
        name: cname,
        description: String(v.description ?? ''),
        archived: Boolean(v.archived),
        members: Array.isArray(v.members) ? [...new Set(v.members.map(String))] : [],
        createdAt: String(v.createdAt ?? raw.createdAt ?? new Date().toISOString()),
        updatedAt: String(v.updatedAt ?? raw.updatedAt ?? new Date().toISOString()),
      }
    }
  }
  if (!channels.general) {
    const now = String(raw.createdAt ?? new Date().toISOString())
    channels.general = {
      name: 'general',
      description: 'Default swarm board channel',
      archived: false,
      members: [],
      createdAt: now,
      updatedAt: now,
    }
  }
  return {
    id,
    title: String(raw.title ?? 'Swarm Session'),
    objective: String(raw.objective ?? ''),
    rootSessionId: raw.rootSessionId ? String(raw.rootSessionId) : null,
    coordinatorName: String(raw.coordinatorName ?? 'coordinator'),
    cwd: raw.cwd ? String(raw.cwd) : process.cwd(),
    status: SWARM_STATUSES.includes(raw.status) ? raw.status : 'active',
    nextSeq: Number.isSafeInteger(raw.nextSeq) && raw.nextSeq >= 1 ? raw.nextSeq : 1,
    channels,
    plan: raw.plan && typeof raw.plan === 'object' ? raw.plan : null,
    view: raw.view && typeof raw.view === 'object' ? raw.view : null,
    monitor: {
      enabled: raw.monitor?.enabled !== false,
      dormant: Boolean(raw.monitor?.dormant),
      lastAlertSeq: Number.isSafeInteger(raw.monitor?.lastAlertSeq) ? raw.monitor.lastAlertSeq : 0,
      lastCheckAt: raw.monitor?.lastCheckAt ?? null,
    },
    createdAt: String(raw.createdAt ?? new Date().toISOString()),
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
  }
}

export function normalizeMemberRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new SwarmValidationError('Member record must be an object')
  }
  const swarmId = String(raw.swarmId ?? '').trim()
  const name = normalizeMemberName(raw.name)
  if (!swarmId) throw new SwarmValidationError('Member record missing swarmId')
  return {
    swarmId,
    name,
    role: String(raw.role ?? (name === 'coordinator' ? 'coordinator' : name === 'verifier' ? 'verifier' : 'worker')),
    status: MEMBER_STATUSES.includes(raw.status) ? raw.status : 'waiting',
    sessionId: raw.sessionId ? String(raw.sessionId) : null,
    brief: String(raw.brief ?? ''),
    modelSelection: raw.modelSelection && typeof raw.modelSelection === 'object'
      ? {
          provider: String(raw.modelSelection.provider ?? 'default'),
          model: String(raw.modelSelection.model ?? 'inherit'),
          ...(raw.modelSelection.reasoningEffort ? { reasoningEffort: String(raw.modelSelection.reasoningEffort) } : {}),
          ...(Number.isSafeInteger(raw.modelSelection.maxTokens) ? { maxTokens: raw.modelSelection.maxTokens } : {}),
        }
      : { provider: 'default', model: 'inherit' },
    workspaceMode: WORKSPACE_MODES.includes(raw.workspaceMode) ? raw.workspaceMode : 'inherit',
    worktreePath: raw.worktreePath ? String(raw.worktreePath) : null,
    branchName: raw.branchName ? String(raw.branchName) : null,
    sourceRepoRoot: raw.sourceRepoRoot ? String(raw.sourceRepoRoot) : null,
    channels: Array.isArray(raw.channels) ? [...new Set(raw.channels.map(normalizeChannelName))] : ['general'],
    groups: Array.isArray(raw.groups) ? [...new Set(raw.groups.map(g => normalizeIdentifier(g, 'group').toLowerCase()))] : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks.map(String) : [],
    lastReadSeq: Number.isSafeInteger(raw.lastReadSeq) && raw.lastReadSeq >= 0 ? raw.lastReadSeq : 0,
    lastActiveSeq: Number.isSafeInteger(raw.lastActiveSeq) && raw.lastActiveSeq >= 0 ? raw.lastActiveSeq : 0,
    waitingSinceSeq: Number.isSafeInteger(raw.waitingSinceSeq) ? raw.waitingSinceSeq : null,
    mentionsOnly: raw.mentionsOnly !== false,
    allowCua: Boolean(raw.allowCua),
    tokensUsed: Number.isFinite(raw.tokensUsed) ? raw.tokensUsed : 0,
    turnsCompleted: Number.isSafeInteger(raw.turnsCompleted) ? raw.turnsCompleted : 0,
    lastError: raw.lastError ? String(raw.lastError) : null,
    createdAt: String(raw.createdAt ?? new Date().toISOString()),
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
  }
}

export function normalizePostRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new SwarmValidationError('Post record must be an object')
  }
  const swarmId = String(raw.swarmId ?? '').trim()
  const seq = Number(raw.seq)
  if (!swarmId || !Number.isSafeInteger(seq) || seq < 1) {
    throw new SwarmValidationError('Post record missing valid swarmId or seq')
  }
  return {
    swarmId,
    seq,
    author: String(raw.author ?? 'coordinator'),
    channel: raw.channel ? normalizeChannelName(raw.channel) : 'general',
    text: String(raw.text ?? ''),
    mentions: Array.isArray(raw.mentions) ? raw.mentions.map(String) : [],
    targets: Array.isArray(raw.targets) ? raw.targets.map(String) : [],
    flags: {
      done: Boolean(raw.flags?.done),
      stall: Boolean(raw.flags?.stall),
      blocked: Boolean(raw.flags?.blocked),
    },
    citedSeqs: Array.isArray(raw.citedSeqs) ? raw.citedSeqs.filter(n => Number.isSafeInteger(n) && n > 0) : [],
    timestamp: String(raw.timestamp ?? new Date().toISOString()),
  }
}

/**
 * Parse `@name`, `@group`, `@all`, `@#channel` mentions and `#seq` citations from a post body.
 * Resolves exact active member targets without waking unmentioned members.
 */
export function parsePostMentions(text, members = [], channels = {}, postChannel = 'general', author = '') {
  const rawText = String(text ?? '')
  const normalizedChannel = postChannel ? normalizeChannelName(postChannel) : 'general'
  const activeMembers = members.filter(m => ACTIVE_MEMBER_STATUSES.has(m.status))
  const byLowerName = new Map(activeMembers.map(m => [m.name.toLowerCase(), m]))

  const rawMentions = []
  const targets = new Set()
  let hasAll = false

  for (const match of rawText.matchAll(MENTION_TOKEN_RE)) {
    const token = match[1]
    if (!token) continue
    rawMentions.push(token)
    if (token.startsWith('#')) {
      const chName = normalizeChannelName(token.slice(1))
      const ch = channels[chName]
      if (ch && !ch.archived) {
        for (const mName of ch.members ?? []) {
          const hit = byLowerName.get(String(mName).toLowerCase())
          if (hit) targets.add(hit.name)
        }
      }
      for (const m of activeMembers) {
        if (Array.isArray(m.channels) && m.channels.includes(chName)) {
          targets.add(m.name)
        }
      }
      continue
    }

    const lower = token.toLowerCase()
    if (lower === 'all' || lower === 'everyone') {
      hasAll = true
      for (const m of activeMembers) {
        targets.add(m.name)
      }
      continue
    }

    const direct = byLowerName.get(lower)
    if (direct) {
      targets.add(direct.name)
      continue
    }

    // Group match (e.g. `@workers`, `@verifiers`, or member's custom `groups`)
    for (const m of activeMembers) {
      const groups = new Set((m.groups ?? []).map(g => g.toLowerCase()))
      if (m.role && (lower === m.role.toLowerCase() || lower === `${m.role.toLowerCase()}s`)) {
        groups.add(lower)
      }
      if (groups.has(lower)) {
        targets.add(m.name)
      }
    }
  }

  // Channel-scoped post without explicit @mentions notifies explicit channel subscribers if posted in a non-general channel?
  // Per Antigravity Swarm semantics: "wakes ONLY mentioned/waiting-on-anything members".
  // Explicit `@#channel` wakes channel subscribers; `channel` tag alone scopes visibility & `read_board({ channel })`.
  if (author) {
    // Author does not wake themselves on their own message unless they explicitly @all or @themselves?
    // Even if they wrote `@all`, waking the author from their own post is redundant.
    if (hasAll) targets.delete(author)
  }

  const citedSeqs = []
  for (const m of rawText.matchAll(/(?:^|[\s(\[{,:;])#(\d{1,7})\b/g)) {
    const n = Number.parseInt(m[1], 10)
    if (Number.isSafeInteger(n) && n > 0 && !citedSeqs.includes(n)) citedSeqs.push(n)
  }

  const lowerText = rawText.toLowerCase()
  const flags = {
    done: /(?:^|\s)\[done\](?:\s|$|[.,!?;:])/i.test(lowerText),
    stall: /(?:^|\s)\[stall\](?:\s|$|[.,!?;:])/i.test(lowerText),
    blocked: /(?:^|\s)\[(?:block|blocked|bug|error)\](?:\s|$|[.,!?;:])/i.test(lowerText),
  }

  return {
    channel: normalizedChannel,
    mentions: [...new Set(rawMentions)],
    targets: [...targets],
    citedSeqs,
    flags,
  }
}

/**
 * Determine whether a post should wake a given member.
 */
export function shouldWakeMember(member, post) {
  if (!member || !post) return false
  if (!ACTIVE_MEMBER_STATUSES.has(member.status)) return false
  if (member.name === post.author) return false

  // If member explicitly subscribed to `mentionsOnly === false` (waiting on anything),
  // wake on any post in their subscribed channels (or general).
  const memberChannels = new Set(Array.isArray(member.channels) && member.channels.length > 0 ? member.channels : ['general'])
  if (member.mentionsOnly === false) {
    return post.channel === 'general' || memberChannels.has(post.channel) || post.targets.includes(member.name)
  }
  return post.targets.includes(member.name)
}

/**
 * Build a directed `@mention` graph + replay slice up to `uptoSeq`.
 */
export function buildMentionGraph(posts = [], members = [], uptoSeq = Infinity) {
  const filteredPosts = posts.filter(p => p.seq <= uptoSeq)
  const nodesMap = new Map()
  for (const m of members) {
    nodesMap.set(m.name, {
      id: m.name,
      role: m.role,
      status: m.status,
      model: m.modelSelection?.model ?? 'inherit',
      provider: m.modelSelection?.provider ?? 'default',
      sentCount: 0,
      receivedCount: 0,
    })
  }

  const ensureNode = (name) => {
    if (!nodesMap.has(name)) {
      nodesMap.set(name, {
        id: name,
        role: name === 'monitor' ? 'monitor' : name === 'narrator' ? 'narrator' : 'external',
        status: 'waiting',
        model: 'system',
        provider: 'system',
        sentCount: 0,
        receivedCount: 0,
      })
    }
    return nodesMap.get(name)
  }

  const edgesMap = new Map()
  for (const post of filteredPosts) {
    const srcNode = ensureNode(post.author)
    srcNode.sentCount += 1
    const recipients = post.targets.length > 0 ? post.targets : []
    for (const target of recipients) {
      if (target === post.author) continue
      const dstNode = ensureNode(target)
      dstNode.receivedCount += 1
      const key = `${post.author}=>${target}`
      const existing = edgesMap.get(key)
      if (existing) {
        existing.count += 1
        existing.lastSeq = post.seq
        existing.channels.add(post.channel)
      } else {
        edgesMap.set(key, {
          from: post.author,
          to: target,
          count: 1,
          lastSeq: post.seq,
          channels: new Set([post.channel]),
        })
      }
    }
  }

  return {
    uptoSeq: filteredPosts.length > 0 ? filteredPosts[filteredPosts.length - 1].seq : 0,
    maxSeq: posts.length > 0 ? posts[posts.length - 1].seq : 0,
    nodes: [...nodesMap.values()],
    edges: [...edgesMap.values()].map(e => ({
      from: e.from,
      to: e.to,
      count: e.count,
      lastSeq: e.lastSeq,
      channels: [...e.channels],
    })),
  }
}

export function normalizePlanDocument(raw) {
  if (!raw || typeof raw !== 'object') return null
  const threads = Array.isArray(raw.threads)
    ? raw.threads.map((t, i) => ({
        id: String(t?.id ?? `thread-${i + 1}`),
        title: String(t?.title ?? t?.name ?? `Thread ${i + 1}`),
        owner: t?.owner ? String(t.owner) : null,
        status: String(t?.status ?? 'pending'),
        progress: Number.isFinite(t?.progress) ? Math.max(0, Math.min(100, t.progress)) : null,
        notes: t?.notes ? String(t.notes) : '',
      }))
    : []
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.map((t, i) => ({
        id: String(t?.id ?? `task-${i + 1}`),
        title: String(t?.title ?? t?.subject ?? `Task ${i + 1}`),
        owner: t?.owner ? String(t.owner) : null,
        status: String(t?.status ?? 'pending'),
      }))
    : []
  return {
    title: raw.title ? String(raw.title) : null,
    summary: raw.summary ? String(raw.summary) : '',
    threads,
    tasks,
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
  }
}

export function normalizeViewDocument(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    headline: raw.headline ? String(raw.headline) : '',
    summary: raw.summary ? String(raw.summary) : '',
    narrator: raw.narrator ? String(raw.narrator) : '@narrator',
    threads: Array.isArray(raw.threads) ? raw.threads : [],
    highlights: Array.isArray(raw.highlights) ? raw.highlights.map(String) : [],
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
  }
}

/**
 * Durable `@deepseek-ai/dsh-storage-domain` repository (`local_swarm`).
 *
 * Uses `layout: 'per-record'` with 4 tables (`swarms`, `members`, `posts`, `settings`)
 * so board posts, member states, and channel subscriptions persist safely across
 * restarts and worker 0-token park/resume cycles.
 */

import {
  normalizeMemberRecord,
  normalizePostRecord,
  normalizeSwarmRecord,
} from '../domain/board.js'
import { SwarmRepository, normalizeSettings } from './repository.js'

export const STORAGE_DOMAIN_NAME = 'local_swarm'
export const STORAGE_DOMAIN_VERSION = 1

function createFallbackSchema(validate) {
  return {
    parse(value) { return validate(value) },
    safeParse(value) {
      try {
        return { success: true, data: validate(value) }
      } catch (error) {
        return { success: false, error }
      }
    },
  }
}

let cachedDomainSpecPromise = null

export async function createSwarmDomainSpec() {
  if (!cachedDomainSpecPromise) {
    cachedDomainSpecPromise = buildSwarmDomainSpec()
  }
  return cachedDomainSpecPromise
}

async function buildSwarmDomainSpec() {
  let defineDomain
  let domainTable
  let z
  try {
    ;([{ defineDomain, domainTable }, { z }] = await Promise.all([
      import('@deepseek-ai/dsh-storage-domain'),
      import('zod'),
    ]))
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error
    }
    return {
      name: STORAGE_DOMAIN_NAME,
      version: STORAGE_DOMAIN_VERSION,
      layout: 'per-record',
      tables: {
        swarms: { valueSchema: createFallbackSchema(normalizeSwarmRecord) },
        members: { valueSchema: createFallbackSchema(normalizeMemberRecord) },
        posts: { valueSchema: createFallbackSchema(normalizePostRecord) },
        settings: {
          valueSchema: createFallbackSchema((raw) => {
            if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) {
              throw new Error('Invalid swarm settings record')
            }
            return { schemaVersion: 1, payload: normalizeSettings(raw.payload) }
          }),
        },
      },
    }
  }

  const swarmSchema = z.any().transform(raw => normalizeSwarmRecord(raw))
  const memberSchema = z.any().transform(raw => normalizeMemberRecord(raw))
  const postSchema = z.any().transform(raw => normalizePostRecord(raw))
  const settingsSchema = z.object({
    schemaVersion: z.literal(1),
    payload: z.any().transform(raw => normalizeSettings(raw)),
  })

  return defineDomain({
    name: STORAGE_DOMAIN_NAME,
    version: STORAGE_DOMAIN_VERSION,
    layout: 'per-record',
    tables: {
      swarms: domainTable({ valueSchema: swarmSchema }),
      members: domainTable({ valueSchema: memberSchema }),
      posts: domainTable({ valueSchema: postSchema }),
      settings: domainTable({ valueSchema: settingsSchema }),
    },
  })
}

export class DomainSwarmRepository extends SwarmRepository {
  constructor(domain, initialSettings = {}) {
    super()
    this.domain = domain
    this.swarmsTable = domain.table('swarms')
    this.membersTable = domain.table('members')
    this.postsTable = domain.table('posts')
    this.settingsTable = domain.table('settings')
    this.settings = normalizeSettings(initialSettings)
    const saved = this.settingsTable.get('default')
    if (saved?.payload) {
      this.settings = normalizeSettings({ ...this.settings, ...saved.payload })
    }
  }

  static async open(storageDomain, initialSettings = {}) {
    const spec = await createSwarmDomainSpec()
    const domain = await storageDomain.open(spec)
    return new DomainSwarmRepository(domain, initialSettings)
  }

  async close() {
    await this.domain.close?.()
  }

  getSettings() {
    return { ...this.settings }
  }

  async saveSettings(next) {
    const normalized = normalizeSettings(next)
    await this.settingsTable.put('default', { schemaVersion: 1, payload: normalized })
    this.settings = normalized
    return this.getSettings()
  }

  listSwarms() {
    const out = []
    for (const [, v] of this.swarmsTable.entries()) {
      out.push(v)
    }
    return out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
  }

  getSwarm(id) {
    return this.swarmsTable.get(id) ?? null
  }

  async putSwarm(raw) {
    const record = normalizeSwarmRecord(raw)
    await this.swarmsTable.put(record.id, record)
    return record
  }

  async deleteSwarm(id) {
    const existed = await this.swarmsTable.delete(id)
    const memberKeys = []
    for (const [k, m] of this.membersTable.entries()) {
      if (m.swarmId === id || k.startsWith(`${id}::`)) memberKeys.push(k)
    }
    if (memberKeys.length > 0) await this.membersTable.deleteMany(memberKeys)

    const postKeys = []
    for (const [k, p] of this.postsTable.entries()) {
      if (p.swarmId === id || k.startsWith(`${id}::`)) postKeys.push(k)
    }
    if (postKeys.length > 0) await this.postsTable.deleteMany(postKeys)
    return existed
  }

  listMembers(swarmId) {
    const out = []
    for (const [, m] of this.membersTable.entries()) {
      if (m.swarmId === swarmId) out.push(m)
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
  }

  getMember(swarmId, name) {
    return this.membersTable.get(`${swarmId}::${name}`) ?? null
  }

  async putMember(raw) {
    const record = normalizeMemberRecord(raw)
    await this.membersTable.put(`${record.swarmId}::${record.name}`, record)
    return record
  }

  async deleteMember(swarmId, name) {
    return this.membersTable.delete(`${swarmId}::${name}`)
  }

  listPosts(swarmId) {
    const out = []
    for (const [, p] of this.postsTable.entries()) {
      if (p.swarmId === swarmId) out.push(p)
    }
    return out.sort((a, b) => a.seq - b.seq)
  }

  async putPost(raw) {
    const record = normalizePostRecord(raw)
    const seqPad = String(record.seq).padStart(8, '0')
    await this.postsTable.put(`${record.swarmId}::${seqPad}`, record)
    return record
  }
}

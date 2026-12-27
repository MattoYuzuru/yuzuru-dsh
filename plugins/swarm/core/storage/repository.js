/**
 * Swarm storage repository abstraction + InMemory implementation.
 */

import {
  normalizeMemberRecord,
  normalizePostRecord,
  normalizeSwarmRecord,
} from '../domain/board.js'

export const DEFAULT_SWARM_SETTINGS = Object.freeze({
  monitorEnabled: true,
  monitorIntervalMs: 30_000,
  defaultWorkspace: 'inherit',
  maxWorkers: 16,
  autoDisposeWaiting: true,
  autoDetectPlanFiles: true,
  allowCuaInWorkers: false,
})

export function normalizeSettings(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const defaultWorkspace = ['inherit', 'share', 'branch'].includes(input.defaultWorkspace)
    ? input.defaultWorkspace
    : DEFAULT_SWARM_SETTINGS.defaultWorkspace
  const monitorIntervalMs = Number.isSafeInteger(input.monitorIntervalMs) && input.monitorIntervalMs >= 1000
    ? Math.min(input.monitorIntervalMs, 600_000)
    : DEFAULT_SWARM_SETTINGS.monitorIntervalMs
  const maxWorkers = Number.isSafeInteger(input.maxWorkers) && input.maxWorkers >= 1
    ? Math.min(input.maxWorkers, 64)
    : DEFAULT_SWARM_SETTINGS.maxWorkers

  return {
    monitorEnabled: input.monitorEnabled !== undefined ? Boolean(input.monitorEnabled) : DEFAULT_SWARM_SETTINGS.monitorEnabled,
    monitorIntervalMs,
    defaultWorkspace,
    maxWorkers,
    autoDisposeWaiting: input.autoDisposeWaiting !== undefined ? Boolean(input.autoDisposeWaiting) : DEFAULT_SWARM_SETTINGS.autoDisposeWaiting,
    autoDetectPlanFiles: input.autoDetectPlanFiles !== undefined ? Boolean(input.autoDetectPlanFiles) : DEFAULT_SWARM_SETTINGS.autoDetectPlanFiles,
    allowCuaInWorkers: input.allowCuaInWorkers !== undefined ? Boolean(input.allowCuaInWorkers) : DEFAULT_SWARM_SETTINGS.allowCuaInWorkers,
  }
}

export class SwarmRepository {
  async close() {}
  getSettings() { return { ...DEFAULT_SWARM_SETTINGS } }
  async saveSettings(settings) { return normalizeSettings(settings) }
  listSwarms() { return [] }
  getSwarm(_id) { return null }
  async putSwarm(swarm) { return swarm }
  async deleteSwarm(_id) { return false }
  listMembers(_swarmId) { return [] }
  getMember(_swarmId, _name) { return null }
  async putMember(member) { return member }
  async deleteMember(_swarmId, _name) { return false }
  listPosts(_swarmId) { return [] }
  async putPost(post) { return post }
}

export class InMemorySwarmRepository extends SwarmRepository {
  constructor({ initialSettings = {} } = {}) {
    super()
    this.settings = normalizeSettings(initialSettings)
    this.swarms = new Map()
    this.members = new Map()
    this.posts = new Map()
  }

  getSettings() {
    return { ...this.settings }
  }

  async saveSettings(next) {
    this.settings = normalizeSettings(next)
    return this.getSettings()
  }

  listSwarms() {
    return [...this.swarms.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
  }

  getSwarm(id) {
    return this.swarms.get(id) ?? null
  }

  async putSwarm(raw) {
    const record = normalizeSwarmRecord(raw)
    this.swarms.set(record.id, record)
    return record
  }

  async deleteSwarm(id) {
    const existed = this.swarms.delete(id)
    for (const key of [...this.members.keys()]) {
      if (key.startsWith(`${id}::`)) this.members.delete(key)
    }
    for (const key of [...this.posts.keys()]) {
      if (key.startsWith(`${id}::`)) this.posts.delete(key)
    }
    return existed
  }

  listMembers(swarmId) {
    const out = []
    for (const m of this.members.values()) {
      if (m.swarmId === swarmId) out.push(m)
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
  }

  getMember(swarmId, name) {
    return this.members.get(`${swarmId}::${name}`) ?? null
  }

  async putMember(raw) {
    const record = normalizeMemberRecord(raw)
    this.members.set(`${record.swarmId}::${record.name}`, record)
    return record
  }

  async deleteMember(swarmId, name) {
    return this.members.delete(`${swarmId}::${name}`)
  }

  listPosts(swarmId) {
    const out = []
    for (const p of this.posts.values()) {
      if (p.swarmId === swarmId) out.push(p)
    }
    return out.sort((a, b) => a.seq - b.seq)
  }

  async putPost(raw) {
    const record = normalizePostRecord(raw)
    const seqPad = String(record.seq).padStart(8, '0')
    this.posts.set(`${record.swarmId}::${seqPad}`, record)
    return record
  }
}

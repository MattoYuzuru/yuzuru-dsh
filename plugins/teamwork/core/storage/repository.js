/**
 * In-memory & interface repository for `@local/dsh-teamwork`.
 */

import { normalizeSettings } from '../domain/types.js'

export class TeamworkRepository {
  getProject(_projectId) { throw new Error('Not implemented') }
  listProjects() { throw new Error('Not implemented') }
  async saveProject(_project) { throw new Error('Not implemented') }
  async deleteProject(_projectId) { throw new Error('Not implemented') }
  getSettings() { throw new Error('Not implemented') }
  async saveSettings(_settings) { throw new Error('Not implemented') }
  async close() {}
}

export class InMemoryTeamworkRepository extends TeamworkRepository {
  constructor({ initialSettings = {} } = {}) {
    super()
    this.projects = new Map()
    this.settings = normalizeSettings(initialSettings)
  }

  getProject(projectId) {
    const p = this.projects.get(projectId)
    return p ? structuredClone(p) : null
  }

  listProjects() {
    return [...this.projects.values()]
      .map(p => structuredClone(p))
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  }

  async saveProject(project) {
    const copy = structuredClone(project)
    this.projects.set(copy.id, copy)
    return structuredClone(copy)
  }

  async deleteProject(projectId) {
    return this.projects.delete(projectId)
  }

  getSettings() {
    return { ...this.settings }
  }

  async saveSettings(nextSettings) {
    this.settings = normalizeSettings({ ...this.settings, ...nextSettings })
    return { ...this.settings }
  }
}

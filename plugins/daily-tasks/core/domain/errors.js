/**
 * Domain error hierarchy for `@local/dsh-daily-tasks`.
 */

export class DailyTasksError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ status?: number, details?: Record<string, unknown> }} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = this.constructor.name
    this.code = code
    this.status = options.status ?? 400
    this.details = options.details ?? {}
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
    }
  }
}

export class ValidationError extends DailyTasksError {
  constructor(message, details = {}) {
    super('daily_tasks/validation_error', message, { status: 400, details })
  }
}

export class TaskNotFoundError extends DailyTasksError {
  constructor(target, dateKey) {
    super(
      'daily_tasks/not_found',
      `Task ${JSON.stringify(target)} was not found on ${dateKey}`,
      { status: 404, details: { target, dateKey } },
    )
  }
}

export class AmbiguousTargetError extends DailyTasksError {
  constructor(target, dateKey, matches) {
    const preview = matches.map(m => `#${m.index} "${m.title}"`).join(', ')
    super(
      'daily_tasks/ambiguous_target',
      `Target ${JSON.stringify(target)} on ${dateKey} matches multiple tasks: ${preview}`,
      { status: 409, details: { target, dateKey, matches } },
    )
  }
}

export class RevisionConflictError extends DailyTasksError {
  constructor(dateKey, expectedRevision, actualRevision) {
    super(
      'daily_tasks/revision_conflict',
      `Checklist for ${dateKey} changed concurrently (expected revision ${expectedRevision}, actual ${actualRevision})`,
      { status: 409, details: { dateKey, expectedRevision, actualRevision } },
    )
  }
}

export class ExportError extends DailyTasksError {
  constructor(message, details = {}, status = 400) {
    super('daily_tasks/export_error', message, { status, details })
  }
}

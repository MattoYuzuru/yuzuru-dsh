export class SwarmError extends Error {
  constructor(message, { code = 'swarm/error', status = 400, details = {} } = {}) {
    super(message)
    this.name = 'SwarmError'
    this.code = code
    this.status = status
    this.details = details
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
    }
  }
}

export class SwarmValidationError extends SwarmError {
  constructor(message, details = {}) {
    super(message, { code: 'swarm/validation', status: 400, details })
    this.name = 'SwarmValidationError'
  }
}

export class SwarmNotFoundError extends SwarmError {
  constructor(message, details = {}) {
    super(message, { code: 'swarm/not-found', status: 404, details })
    this.name = 'SwarmNotFoundError'
  }
}

export class SwarmStateError extends SwarmError {
  constructor(message, details = {}) {
    super(message, { code: 'swarm/invalid-state', status: 409, details })
    this.name = 'SwarmStateError'
  }
}

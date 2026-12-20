export class FactoryError extends Error {
  constructor(code, message, { status = 400, details = {} } = {}) {
    super(message);
    this.name = 'FactoryError';
    this.code = code;
    this.status = status;
    this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

export class FactoryUnavailableError extends FactoryError {
  constructor() {
    super('agent_factory/unavailable', 'Agent Factory is shutting down', { status: 503 });
  }
}

export class ValidationError extends FactoryError {
  constructor(message, details = {}) {
    super('agent_factory/validation', message, { status: 400, details });
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends FactoryError {
  constructor(message, details = {}) {
    super('agent_factory/not_found', message, { status: 404, details });
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends FactoryError {
  constructor(message, details = {}) {
    super('agent_factory/conflict', message, { status: 409, details });
    this.name = 'ConflictError';
  }
}

export class BudgetExceededError extends FactoryError {
  constructor(message, details = {}) {
    super('agent_factory/budget_exceeded', message, { status: 402, details });
    this.name = 'BudgetExceededError';
  }
}

export class RunAbortedError extends FactoryError {
  constructor(message = 'Factory run was aborted', details = {}) {
    super('agent_factory/aborted', message, { status: 499, details });
    this.name = 'RunAbortedError';
  }
}

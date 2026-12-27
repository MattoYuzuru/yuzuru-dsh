export class WorkflowError extends Error {
  constructor(message, { code = 'WORKFLOW_ERROR', status = 400, details = {} } = {}) {
    super(message)
    this.name = 'WorkflowError'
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

export class WorkflowValidationError extends WorkflowError {
  constructor(message, details = {}) {
    super(message, { code: 'WORKFLOW_VALIDATION_ERROR', status: 400, details })
    this.name = 'WorkflowValidationError'
  }
}

export class WorkflowApprovalError extends WorkflowError {
  constructor(message, { code = 'WORKFLOW_APPROVAL_REQUIRED', details = {} } = {}) {
    super(message, { code, status: 403, details })
    this.name = 'WorkflowApprovalError'
  }
}

export class WorkflowNotFoundError extends WorkflowError {
  constructor(message, details = {}) {
    super(message, { code: 'WORKFLOW_NOT_FOUND', status: 404, details })
    this.name = 'WorkflowNotFoundError'
  }
}

export class WorkflowExecutionError extends WorkflowError {
  constructor(message, { code = 'WORKFLOW_EXECUTION_ERROR', status = 500, details = {} } = {}) {
    super(message, { code, status, details })
    this.name = 'WorkflowExecutionError'
  }
}

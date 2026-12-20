/**
 * Typed, disposal-fenced error hierarchy for `@local/dsh-proactive-bots`.
 */

export class ProactiveBotsError extends Error {
  constructor(message, { code = 'proactive_bots/internal', status = 500, details = {} } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.status = status;
    this.details = details && typeof details === 'object' ? details : {};
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

export class ValidationError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/validation', status: 400, details });
  }
}

export class SecurityInvariantError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/security_invariant', status: 403, details });
  }
}

export class PolicyDeniedError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/policy_denied', status: 403, details });
  }
}

export class SecretVaultError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/secret_vault', status: 403, details });
  }
}

export class NotFoundError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/not_found', status: 404, details });
  }
}

export class ConflictError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/conflict', status: 409, details });
  }
}

export class ApprovalRequiredError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/approval_required', status: 202, details });
  }
}

export class BudgetExceededError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/budget_exceeded', status: 429, details });
  }
}

export class QuotaExhaustedError extends ProactiveBotsError {
  constructor(message, details = {}) {
    super(message, { code: 'proactive_bots/quota_exhausted', status: 429, details });
  }
}

export class KillSwitchError extends ProactiveBotsError {
  constructor(message = 'Global kill switch is active', details = {}) {
    super(message, { code: 'proactive_bots/kill_switch', status: 503, details });
  }
}

export class DisposedError extends ProactiveBotsError {
  constructor(message = 'Proactive bots runtime has been disposed', details = {}) {
    super(message, { code: 'proactive_bots/disposed', status: 503, details });
  }
}

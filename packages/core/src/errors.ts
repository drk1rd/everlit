/** Base error with a stable machine-readable code. */
export class EverlitError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
    this.name = 'EverlitError';
  }
}

export class ConfigError extends EverlitError {
  constructor(message: string) {
    super('config_invalid', message, 500);
    this.name = 'ConfigError';
  }
}

export class NotFoundError extends EverlitError {
  constructor(what: string) {
    super('not_found', `${what} not found`, 404);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends EverlitError {
  constructor(message: string) {
    super('conflict', message, 409);
    this.name = 'ConflictError';
  }
}

export class AuthError extends EverlitError {
  constructor(message = 'not signed in') {
    super('unauthorized', message, 401);
    this.name = 'AuthError';
  }
}

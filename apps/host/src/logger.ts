import { pino, type Logger } from 'pino';

export type { Logger } from 'pino';

/** Structured JSON logs. Fields that could carry secrets are redacted at the source. */
export function createLogger(level: string = process.env.EVERLIT_LOG_LEVEL ?? 'info'): Logger {
  return pino({
    level,
    base: { svc: 'everlit-host' },
    redact: {
      paths: [
        'token',
        '*.token',
        'authorization',
        '*.authorization',
        'req.headers.authorization',
        'req.headers.cookie',
        'password',
        '*.password',
        'secret',
        '*.secret',
        'value',
        '*.value_enc',
        'privateKey',
        '*.private_key',
      ],
      censor: '[redacted]',
    },
  });
}

/** A logger that discards everything (tests). */
export function silentLogger(): Logger {
  return pino({ level: 'silent' });
}

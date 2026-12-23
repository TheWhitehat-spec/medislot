import 'server-only';
import pino from 'pino';

// Logs as JSON. Anything under these names is blanked out, so no patient detail or secret is written.
export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  redact: {
    paths: [
      'password',
      'pin',
      'code',
      'token',
      'email',
      'phone',
      'fullName',
      'dob',
      'reason',
      'notes',
      'text',
      '*.password',
      '*.pin',
      '*.code',
      '*.token',
      '*.email',
      '*.phone',
      '*.fullName',
      '*.dob',
      'req.headers.cookie',
      'req.headers.authorization',
    ],
    censor: '[redacted]',
  },
});

import 'server-only';
import pino from 'pino';

// Structured logs with a redaction list: no PHI, tokens or secrets in logs (DESIGN §3.5).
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

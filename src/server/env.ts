import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { z } from 'zod';

// Central, validated configuration. Secrets are read only here.
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().url(),
  APP_ORIGIN: z.string().url(),
  MEDISLOT_DEV_MODE: z.string().optional(),
  MAIL_TRANSPORT: z.enum(['outbox', 'smtp', 'disabled']).default('disabled'),
  /** Required when MAIL_TRANSPORT=smtp, e.g. smtps://user:app-password@smtp.example.com:465 */
  SMTP_URL: z.string().url().optional(),
  MAIL_FROM: z.string().min(3).optional(),
  PAYMENT_PROVIDER: z.string().optional(),
  /** Path to a file outside the project holding RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET. */
  RAZORPAY_KEYS_FILE: z.string().optional(),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  ALLOW_MOCK_PAYMENTS: z.string().optional(),
  /** Demo only: patients may choose a short password such as 12345 at first sign-in. */
  DEMO_SIMPLE_PASSWORDS: z.string().optional(),
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  CLINIC_TZ: z.string().default('Asia/Kolkata'),
  CURRENCY: z.string().length(3).default('INR'),
  FIELD_ENC_KEY_V1: z.string().min(1),
  MOCK_WEBHOOK_SECRET: z.string().optional(),
  CHALLENGE_SECRET: z.string().min(32),
  MEDISLOT_EDGE_TOKEN: z.string().optional(),
  /** The staff side (Django), e.g. http://127.0.0.1:8000. Leave both out to run Medimo alone. */
  STAFF_ORIGIN: z.string().url().optional(),
  /** The same value as MEDIMO_SECRET on the staff side. */
  STAFF_SHARED_SECRET: z.string().min(32).optional(),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | null = null;

/** Adds the two Razorpay keys from RAZORPAY_KEYS_FILE. A missing file is reported by assertStartupSafety. */
function withKeysFile(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (source.PAYMENT_PROVIDER !== 'razorpay' || !source.RAZORPAY_KEYS_FILE) return source;
  try {
    const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = parseEnv(readFileSync(/* turbopackIgnore: true */ source.RAZORPAY_KEYS_FILE, 'utf8'));
    return { ...source, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET };
  } catch {
    return source;
  }
}

export function env(): Env {
  if (!cached) {
    const parsed = EnvSchema.safeParse(withKeysFile(process.env));
    if (!parsed.success) {
      // Never print values — only which keys are wrong.
      const keys = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
      throw new Error(`Invalid MediSlot configuration: ${keys}`);
    }
    cached = parsed.data;
  }
  return cached;
}

/** Test hook: forget cached env after mutating process.env. */
export function resetEnvCache() {
  cached = null;
}

export const isProduction = () => env().NODE_ENV === 'production';

export function isLocalhostOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || u.hostname.endsWith('.localhost');
  } catch {
    return false;
  }
}

/**
 * Three-condition dev gate (DESIGN §17 M5): explicit flag AND NODE_ENV != production AND
 * localhost APP_ORIGIN. Used for the dev outbox, DEV_INSPECTOR, seed script and mock payments.
 */
export function devGateOpen(flag: 'MEDISLOT_DEV_MODE' | 'ALLOW_MOCK_PAYMENTS' | 'DEMO_SIMPLE_PASSWORDS' = 'MEDISLOT_DEV_MODE'): boolean {
  const e = env();
  return e[flag] === 'true' && e.NODE_ENV !== 'production' && isLocalhostOrigin(e.APP_ORIGIN);
}

/** Razorpay's test mode: real checkout, pretend money. Same gate as the mock gateway, and never live keys. */
export function razorpayEnabled(): boolean {
  const e = env();
  return e.PAYMENT_PROVIDER === 'razorpay' && !!e.RAZORPAY_KEY_ID?.startsWith('rzp_test_') && !!e.RAZORPAY_KEY_SECRET && devGateOpen('ALLOW_MOCK_PAYMENTS');
}

export function razorpayKeys(): { keyId: string; keySecret: string } {
  if (!razorpayEnabled()) throw new Error('Razorpay is not configured');
  return { keyId: env().RAZORPAY_KEY_ID!, keySecret: env().RAZORPAY_KEY_SECRET! };
}

/** Shortest password a patient may choose at first sign-in. Staff rules never change. */
export const patientPasswordMin = () => (devGateOpen('DEMO_SIMPLE_PASSWORDS') ? 5 : 12);

export function outboxEnabled(): boolean {
  return devGateOpen('MEDISLOT_DEV_MODE') && env().MAIL_TRANSPORT === 'outbox';
}

const PLACEHOLDER_SECRETS = new Set(['change-me', 'changeme', 'replace-me', 'REPLACE_WITH_32+_RANDOM_BYTES']);

/** Refuse to boot with unsafe production configuration (called from instrumentation.ts). */
export function assertStartupSafety(): void {
  const e = env();
  const problems: string[] = [];
  const key = Buffer.from(e.FIELD_ENC_KEY_V1, 'base64');
  if (key.length !== 32) problems.push('FIELD_ENC_KEY_V1 must be 32 bytes (base64)');
  if (PLACEHOLDER_SECRETS.has(e.CHALLENGE_SECRET)) problems.push('CHALLENGE_SECRET is a placeholder');
  if (e.MOCK_WEBHOOK_SECRET !== undefined) {
    if (Buffer.byteLength(e.MOCK_WEBHOOK_SECRET) < 32 || PLACEHOLDER_SECRETS.has(e.MOCK_WEBHOOK_SECRET)) {
      problems.push('MOCK_WEBHOOK_SECRET must be >= 32 bytes and not a placeholder');
    }
  }
  if (e.MAIL_TRANSPORT === 'smtp' && (!e.SMTP_URL || !e.MAIL_FROM)) problems.push('MAIL_TRANSPORT=smtp needs SMTP_URL and MAIL_FROM');
  if (e.PAYMENT_PROVIDER === 'razorpay') {
    if (!e.RAZORPAY_KEY_ID || !e.RAZORPAY_KEY_SECRET) problems.push('PAYMENT_PROVIDER=razorpay needs RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (check RAZORPAY_KEYS_FILE)');
    // Refunds and webhooks are not built, so real money must not come in yet.
    else if (!e.RAZORPAY_KEY_ID.startsWith('rzp_test_')) problems.push('only Razorpay test keys (rzp_test_) are supported');
  }
  if (!!e.STAFF_ORIGIN !== !!e.STAFF_SHARED_SECRET) problems.push('set both STAFF_ORIGIN and STAFF_SHARED_SECRET, or neither');
  // Patient details travel over it unencrypted, so it must not leave this computer.
  if (e.STAFF_ORIGIN && !(isLocalhostOrigin(e.STAFF_ORIGIN) && e.STAFF_ORIGIN.startsWith('http://') && !e.STAFF_ORIGIN.endsWith('/'))) problems.push('STAFF_ORIGIN must be http:// on this computer, with no slash at the end');
  if (e.NODE_ENV === 'production') {
    if (e.MEDISLOT_DEV_MODE === 'true') problems.push('MEDISLOT_DEV_MODE=true is forbidden in production');
    if (e.DEMO_SIMPLE_PASSWORDS === 'true') problems.push('DEMO_SIMPLE_PASSWORDS=true is forbidden in production');
    if (e.MAIL_TRANSPORT === 'outbox') problems.push('MAIL_TRANSPORT=outbox is forbidden in production');
    if (e.PAYMENT_PROVIDER === 'razorpay') problems.push('Razorpay test keys are forbidden in production');
    if (e.PAYMENT_PROVIDER === 'mock' || e.ALLOW_MOCK_PAYMENTS === 'true') {
      problems.push('mock payments are forbidden in production');
    }
    if (!e.APP_ORIGIN.startsWith('https://')) problems.push('APP_ORIGIN must be https in production');
    if (!e.MEDISLOT_EDGE_TOKEN) problems.push('must be started through server.mjs (client-IP derivation)');
  }
  if (problems.length) throw new Error(`Unsafe MediSlot configuration:\n - ${problems.join('\n - ')}`);
}

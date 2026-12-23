import 'server-only';
import { hash, verify } from '@node-rs/argon2';
import { BusyError, Semaphore } from './semaphore';
import { COMMON_PASSWORDS } from './common-passwords';

// OWASP baseline for argon2id: m=19 MiB, t=2, p=1. algorithm 2 = Argon2id.
const ARGON_OPTS = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

// M3: at most 4 concurrent argon2 operations; wait up to 1 s, then BusyError (-> 503).
export const argonGate = new Semaphore(4, 1000);
export { BusyError };

export async function hashSecret(secret: string): Promise<string> {
  return argonGate.run(() => hash(secret, ARGON_OPTS));
}

export async function verifySecret(storedHash: string, secret: string): Promise<boolean> {
  return argonGate.run(async () => {
    try {
      return await verify(storedHash, secret);
    } catch {
      return false;
    }
  });
}

let dummyHash: Promise<string> | null = null;

/** Equal-work verify for unknown/disabled accounts so timing does not reveal account existence (M3). */
export async function dummyVerify(secret: string): Promise<false> {
  dummyHash ??= hash('medislot-dummy-password-for-timing', ARGON_OPTS);
  await verifySecret(await dummyHash, secret);
  return false;
}

export type PasswordProblem = 'TOO_SHORT' | 'TOO_SHORT_DEMO' | 'TOO_LONG' | 'TOO_COMMON' | 'CONTAINS_EMAIL';

/** NIST 800-63B style: length + blocklist, no composition rules (DESIGN §3.2). */
export function checkPasswordPolicy(password: string, email?: string): PasswordProblem | null {
  if (password.length < 12) return 'TOO_SHORT';
  if (password.length > 128) return 'TOO_LONG';
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return 'TOO_COMMON';
  const local = email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) return 'CONTAINS_EMAIL';
  return null;
}

export const PASSWORD_PROBLEM_TEXT: Record<PasswordProblem, string> = {
  TOO_SHORT: 'Use at least 12 characters.',
  TOO_SHORT_DEMO: 'Use at least 5 characters.',
  TOO_LONG: 'Use at most 128 characters.',
  TOO_COMMON: 'That password is too common. Choose something less predictable.',
  CONTAINS_EMAIL: 'Your password must not contain your email name.',
};

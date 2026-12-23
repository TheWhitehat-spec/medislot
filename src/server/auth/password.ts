import 'server-only';
import { hash, verify } from '@node-rs/argon2';
import { Semaphore } from './semaphore';
import { COMMON_PASSWORDS } from './common-passwords';

// The OWASP baseline for Argon2id (algorithm 2): 19 MiB of memory, 2 passes, 1 thread.
const ARGON_OPTS = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

// At most 4 password checks at once; others wait up to a second, then the server says it is busy.
const argonGate = new Semaphore(4, 1000);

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

/** The same work for an account that does not exist, so the response time does not give that away. */
export async function dummyVerify(secret: string): Promise<false> {
  dummyHash ??= hash('medislot-dummy-password-for-timing', ARGON_OPTS);
  await verifySecret(await dummyHash, secret);
  return false;
}

export type PasswordProblem = 'TOO_SHORT' | 'TOO_SHORT_DEMO' | 'TOO_LONG' | 'TOO_COMMON' | 'CONTAINS_EMAIL' | 'SAME_AS_TEMPORARY';

/** Length and a list of common passwords. No rules about symbols or capitals. */
export function checkPasswordPolicy(password: string, email: string): PasswordProblem | null {
  if (password.length < 12) return 'TOO_SHORT';
  if (password.length > 128) return 'TOO_LONG';
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return 'TOO_COMMON';
  const local = email.split('@')[0]!.toLowerCase();
  if (local.length >= 4 && lower.includes(local)) return 'CONTAINS_EMAIL';
  return null;
}

export const PASSWORD_PROBLEM_TEXT: Record<PasswordProblem, string> = {
  TOO_SHORT: 'Use at least 12 characters.',
  TOO_SHORT_DEMO: 'Use at least 5 characters.',
  TOO_LONG: 'Use at most 128 characters.',
  TOO_COMMON: 'That password is too common. Choose something less predictable.',
  CONTAINS_EMAIL: 'Your password must not contain your email name.',
  SAME_AS_TEMPORARY: 'Choose a different password.',
};

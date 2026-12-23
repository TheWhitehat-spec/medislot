import 'server-only';
import { db } from '../db';
import { env } from '../env';
import { hmacSha256, randomToken, safeEqual, sha256Hex } from '../crypto/tokens';

// Bot challenge (DESIGN §3.6 H3). Testing phase: self-hosted honeypot + signed, single-use,
// session-bound timing token. Turnstile/hCaptcha can replace SelfHostedChallenge in production.

export const HONEYPOT_FIELD = 'website';
export const TOKEN_FIELD = 'ms_challenge';
const MIN_AGE_MS = 3_000;
const MAX_AGE_MS = 30 * 60_000;

export interface ChallengeFields {
  token: string;
  honeypotField: string;
}

export type ChallengeFailure = 'HONEYPOT' | 'MALFORMED' | 'BAD_SIGNATURE' | 'WRONG_FORM' | 'WRONG_SESSION' | 'TOO_FAST' | 'EXPIRED' | 'REPLAY';

export interface ChallengeProvider {
  issue(formId: string, binding: string, nowMs?: number): ChallengeFields;
  verify(input: {
    formId: string;
    binding: string;
    token: string | null | undefined;
    honeypot: string | null | undefined;
    nowMs?: number;
  }): Promise<{ ok: true } | { ok: false; reason: ChallengeFailure }>;
}

interface Payload {
  f: string; // form id
  b: string; // hash of session / pre-session cookie
  t: number; // issued at (ms)
  n: string; // nonce
}

export class SelfHostedChallenge implements ChallengeProvider {
  private secret() {
    return env().CHALLENGE_SECRET;
  }

  issue(formId: string, binding: string, nowMs = Date.now()): ChallengeFields {
    const payload: Payload = { f: formId, b: sha256Hex(binding).slice(0, 32), t: nowMs, n: randomToken(16) };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return { token: `${body}.${hmacSha256(this.secret(), body)}`, honeypotField: HONEYPOT_FIELD };
  }

  async verify(input: {
    formId: string;
    binding: string;
    token: string | null | undefined;
    honeypot: string | null | undefined;
    nowMs?: number;
  }): Promise<{ ok: true } | { ok: false; reason: ChallengeFailure }> {
    const now = input.nowMs ?? Date.now();
    if (input.honeypot) return { ok: false, reason: 'HONEYPOT' };
    const [body, sig] = (input.token ?? '').split('.');
    if (!body || !sig) return { ok: false, reason: 'MALFORMED' };
    if (!safeEqual(sig, hmacSha256(this.secret(), body))) return { ok: false, reason: 'BAD_SIGNATURE' };
    let p: Payload;
    try {
      p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Payload;
    } catch {
      return { ok: false, reason: 'MALFORMED' };
    }
    if (p.f !== input.formId) return { ok: false, reason: 'WRONG_FORM' };
    if (!safeEqual(p.b, sha256Hex(input.binding).slice(0, 32))) return { ok: false, reason: 'WRONG_SESSION' };
    const age = now - p.t;
    if (age < MIN_AGE_MS) return { ok: false, reason: 'TOO_FAST' };
    if (age > MAX_AGE_MS) return { ok: false, reason: 'EXPIRED' };
    // Single use: the nonce primary key makes a second redemption fail atomically.
    const inserted = await db.$executeRaw`
      INSERT INTO challenge_nonce ("nonce", "expiresAt")
      VALUES (${p.n}, to_timestamp(${(p.t + MAX_AGE_MS) / 1000}))
      ON CONFLICT ("nonce") DO NOTHING`;
    if (inserted === 0) return { ok: false, reason: 'REPLAY' };
    return { ok: true };
  }
}

export const challenge: ChallengeProvider = new SelfHostedChallenge();

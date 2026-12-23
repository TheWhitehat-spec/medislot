import 'server-only';
import { cookies } from 'next/headers';
import { PRE_SESSION_COOKIE } from '@/lib/constants';
import { db } from '../db';
import { env } from '../env';
import { hmacSha256, randomToken, safeEqual, sha256Hex } from '../crypto/tokens';

// Bot check without a third party: a box only bots fill in, and a signed token that works once, for one
// form, in the browser that opened it, and not within three seconds.
const MIN_AGE_MS = 3_000;
const MAX_AGE_MS = 30 * 60_000;

interface Payload {
  f: string; // which form
  b: string; // hash of the browser's cookie
  t: number; // issued at (ms)
  n: string; // random, makes it single-use
}

const browserHash = async () => sha256Hex((await cookies()).get(PRE_SESSION_COOKIE)?.value ?? '').slice(0, 32);
const sign = (body: string) => hmacSha256(env().CHALLENGE_SECRET, body);

export async function issueChallenge(form: string): Promise<string> {
  const payload: Payload = { f: form, b: await browserHash(), t: Date.now(), n: randomToken(16) };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** What is wrong with the answer, or null when it is fine. */
export async function challengeProblem(form: string, answer: { challengeToken: string; honeypot: string }): Promise<string | null> {
  if (answer.honeypot) return 'HONEYPOT';
  const [body, signature] = answer.challengeToken.split('.');
  if (!body || !signature) return 'MALFORMED';
  if (!safeEqual(signature, sign(body))) return 'BAD_SIGNATURE';
  const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Payload;
  if (p.f !== form) return 'WRONG_FORM';
  if (!safeEqual(p.b, await browserHash())) return 'WRONG_SESSION';
  const age = Date.now() - p.t;
  if (age < MIN_AGE_MS) return 'TOO_FAST';
  if (age > MAX_AGE_MS) return 'EXPIRED';
  // The random part is the table's key, so using the same token again adds nothing.
  const inserted = await db.$executeRaw`
    INSERT INTO challenge_nonce ("nonce", "expiresAt")
    VALUES (${p.n}, to_timestamp(${(p.t + MAX_AGE_MS) / 1000}))
    ON CONFLICT ("nonce") DO NOTHING`;
  return inserted ? null : 'REPLAY';
}

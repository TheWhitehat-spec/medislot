import 'server-only';
import type { AuthTokenPurpose } from '@/generated/prisma/enums';
import { db, type DbOrTx } from '../db';
import { randomToken, sha256Hex } from '../crypto/tokens';
import { TOKEN_TTL_MS } from './policy';

/** Single-use, hashed, expiring tokens for email links (verify, reset, staff setup, MFA re-enrol). */
export async function issueAuthToken(userId: string, purpose: AuthTokenPurpose, client: DbOrTx = db): Promise<string> {
  const token = randomToken(32);
  // A new token of the same purpose invalidates older unused ones.
  await client.authToken.updateMany({
    where: { userId, purpose, usedAt: null },
    data: { usedAt: new Date() },
  });
  await client.authToken.create({
    data: {
      userId,
      purpose,
      tokenHash: sha256Hex(token),
      expiresAt: new Date(Date.now() + TOKEN_TTL_MS[purpose]),
    },
  });
  return token;
}

/** Look up a valid token without consuming it. */
export async function peekAuthToken(token: string, purpose: AuthTokenPurpose, client: DbOrTx = db) {
  if (!token || token.length > 128) return null;
  return client.authToken.findFirst({
    where: { tokenHash: sha256Hex(token), purpose, usedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true, userId: true },
  });
}

/** Atomically consume a token. Returns the userId, or null if invalid/expired/already used. */
export async function consumeAuthToken(token: string, purpose: AuthTokenPurpose, client: DbOrTx = db): Promise<string | null> {
  const t = await peekAuthToken(token, purpose, client);
  if (!t) return null;
  const r = await client.authToken.updateMany({
    where: { id: t.id, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  return r.count === 1 ? t.userId : null;
}

import 'server-only';
import { db, type DbOrTx, type Tx } from '../db';
import { randomToken, sha256Hex } from '../crypto/tokens';
import { EMAIL_LINK_MS } from './policy';

// The single-use link that proves a patient owns their email address. Only its hash is stored.
const purpose = 'EMAIL_VERIFY';

export async function issueEmailToken(userId: string, client: DbOrTx = db): Promise<string> {
  const token = randomToken();
  // A new link replaces older unused ones.
  await client.authToken.updateMany({ where: { userId, purpose, usedAt: null }, data: { usedAt: new Date() } });
  await client.authToken.create({ data: { userId, purpose, tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + EMAIL_LINK_MS) } });
  return token;
}

/** Uses the link up. Returns whose it is, or null if it is wrong, expired or already used. */
export async function redeemEmailToken(token: string, tx: Tx): Promise<string | null> {
  const valid = { purpose, usedAt: null, expiresAt: { gt: new Date() } } as const;
  const t = await tx.authToken.findFirst({ where: { tokenHash: sha256Hex(token), ...valid }, select: { id: true, userId: true } });
  if (!t) return null;
  const used = await tx.authToken.updateMany({ where: { id: t.id, ...valid }, data: { usedAt: new Date() } });
  return used.count === 1 ? t.userId : null;
}

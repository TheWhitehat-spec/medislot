import 'server-only';
import { cookies } from 'next/headers';
import { db, type DbOrTx } from '../db';
import { randomToken, sha256Hex } from '../crypto/tokens';
import type { RequestMeta } from '../http/requestMeta';
import { sessionLimits, SETUP_SESSION_MS } from './policy';

export const SESSION_COOKIE = '__Host-ms_session';
/** Browsers treat localhost as secure, so `secure` works in development too. */
const COOKIE = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' } as const;

/** The account status that goes with each kind of session. SETUP_REQUIRED opens the welcome page and nothing else. */
const STATUS_FOR = { ACTIVE: 'ACTIVE', SETUP_REQUIRED: 'PENDING_SETUP' } as const;
type State = keyof typeof STATUS_FOR;

/** A signed-in patient. Staff sign in on the staff side, never here. */
export interface SessionContext {
  sessionId: string;
  state: State;
  user: { id: string; email: string; emailVerifiedAt: Date | null };
}

export interface NewSession {
  token: string;
  sessionId: string;
  expiresAt: Date;
}

export async function createSession(input: { userId: string; state: State; rememberDevice?: boolean }, meta: RequestMeta, client: DbOrTx = db): Promise<NewSession> {
  const token = randomToken();
  const { userId, state, rememberDevice = false } = input;
  const expiresAt = new Date(Date.now() + (state === 'ACTIVE' ? sessionLimits(rememberDevice).absoluteMs : SETUP_SESSION_MS));
  const s = await client.session.create({
    data: { tokenHash: sha256Hex(token), userId, state, rememberDevice, absoluteExpiresAt: expiresAt, ip: meta.ip, userAgent: meta.userAgent },
    select: { id: true },
  });
  return { token, sessionId: s.id, expiresAt };
}

/** The signed-in patient, or null if there is no valid session. */
export async function currentSession(): Promise<SessionContext | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token || token.length > 128) return null;
  const s = await db.session.findUnique({
    where: { tokenHash: sha256Hex(token) },
    select: {
      id: true,
      state: true,
      rememberDevice: true,
      lastSeenAt: true,
      absoluteExpiresAt: true,
      revokedAt: true,
      user: { select: { id: true, email: true, role: true, status: true, emailVerifiedAt: true } },
    },
  });
  const now = Date.now();
  if (!s || s.revokedAt || s.absoluteExpiresAt.getTime() <= now) return null;
  const { state, user } = s;
  if (state !== 'ACTIVE' && state !== 'SETUP_REQUIRED') return null;
  if (user.role !== 'PATIENT' || user.status !== STATUS_FOR[state]) return null;

  const idleMs = now - s.lastSeenAt.getTime();
  if (idleMs > (state === 'ACTIVE' ? sessionLimits(s.rememberDevice).idleMs : SETUP_SESSION_MS)) {
    await revokeSession(s.id, 'IDLE_TIMEOUT');
    return null;
  }
  if (idleMs > 60_000) await db.session.update({ where: { id: s.id }, data: { lastSeenAt: new Date(now) } });
  return { sessionId: s.id, state, user: { id: user.id, email: user.email, emailVerifiedAt: user.emailVerifiedAt } };
}

export async function revokeSession(sessionId: string, reason: string): Promise<void> {
  await db.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date(), revokeReason: reason } });
}

export async function revokeAllSessions(userId: string, reason: string, client: DbOrTx): Promise<void> {
  await client.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date(), revokeReason: reason } });
}

export async function setSessionCookie({ token, expiresAt }: NewSession): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, { ...COOKIE, expires: expiresAt });
}

export async function clearSessionCookie(): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, '', { ...COOKIE, maxAge: 0 });
}

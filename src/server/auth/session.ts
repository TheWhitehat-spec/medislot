import 'server-only';
import type { Role, SessionState, UserStatus } from '@/generated/prisma/enums';
import { db, type DbOrTx } from '../db';
import { devGateOpen } from '../env';
import { randomToken, sha256Hex } from '../crypto/tokens';
import type { RequestMeta } from '../http/requestMeta';
import { CLINICAL_REAUTH_IDLE_MS, PENDING_SESSION_MS, sessionPolicy } from './policy';

export const SESSION_COOKIE = '__Host-ms_session';

export interface SessionContext {
  sessionId: string;
  state: SessionState;
  rememberDevice: boolean;
  mfaVerifiedAt: Date | null;
  clinicalReauthAt: Date | null;
  passwordVerifiedAt: Date | null;
  user: {
    id: string;
    email: string;
    role: Role;
    status: UserStatus;
    emailVerifiedAt: Date | null;
    totpEnabled: boolean;
    createdAt: Date;
    setupCompletedAt: Date | null;
  };
}

export async function createSession(
  input: {
    userId: string;
    role: Role;
    state: SessionState;
    rememberDevice?: boolean;
    mfaVerified?: boolean;
    /** Set when this session was created right after a password check. */
    passwordVerified?: boolean;
  },
  meta: RequestMeta | null,
  client: DbOrTx = db,
): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
  const token = randomToken(32);
  const remember = input.role === 'PATIENT' && !!input.rememberDevice;
  const now = Date.now();
  const absoluteMs = input.state === 'ACTIVE' ? sessionPolicy(input.role, remember).absoluteMs : PENDING_SESSION_MS;
  const expiresAt = new Date(now + absoluteMs);
  const s = await client.session.create({
    data: {
      tokenHash: sha256Hex(token),
      userId: input.userId,
      state: input.state,
      rememberDevice: remember,
      absoluteExpiresAt: expiresAt,
      mfaVerifiedAt: input.mfaVerified ? new Date(now) : null,
      clinicalReauthAt: input.state === 'ACTIVE' ? new Date(now) : null,
      passwordVerifiedAt: input.passwordVerified ? new Date(now) : null,
      ip: meta?.ip ?? null,
      userAgent: meta?.userAgent ?? null,
    },
    select: { id: true },
  });
  return { token, sessionId: s.id, expiresAt };
}

/** Load and validate a session from its raw cookie token. Returns null if invalid in any way. */
export async function validateSession(token: string | undefined | null, nowMs = Date.now()): Promise<SessionContext | null> {
  if (!token || token.length > 128) return null;
  const s = await db.session.findUnique({
    where: { tokenHash: sha256Hex(token) },
    select: {
      id: true,
      state: true,
      rememberDevice: true,
      lastSeenAt: true,
      absoluteExpiresAt: true,
      mfaVerifiedAt: true,
      clinicalReauthAt: true,
      passwordVerifiedAt: true,
      revokedAt: true,
      user: {
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          emailVerifiedAt: true,
          totpEnabled: true,
          createdAt: true,
          setupCompletedAt: true,
        },
      },
    },
  });
  if (!s || s.revokedAt) return null;
  if (s.absoluteExpiresAt.getTime() <= nowMs) return null;
  const { idleMs } = s.state === 'ACTIVE' ? sessionPolicy(s.user.role, s.rememberDevice) : { idleMs: PENDING_SESSION_MS };
  const idleGap = nowMs - s.lastSeenAt.getTime();
  if (idleGap > idleMs) {
    await revokeSession(s.id, 'IDLE_TIMEOUT');
    return null;
  }
  // A half-registered patient may hold a SETUP_REQUIRED session and nothing else (DESIGN §20).
  const setupOnly = s.state === 'SETUP_REQUIRED';
  if (setupOnly ? s.user.status !== 'PENDING_SETUP' || s.user.role !== 'PATIENT' : s.user.status !== 'ACTIVE') return null;
  if (s.user.role === 'DEV_INSPECTOR' && !devGateOpen()) return null;
  // Staff sessions are only ACTIVE after MFA (DESIGN §3.1).
  if (s.state === 'ACTIVE' && s.user.role !== 'PATIENT' && !s.mfaVerifiedAt) return null;

  let clinicalReauthAt = s.clinicalReauthAt;
  const updates: { lastSeenAt?: Date; clinicalReauthAt?: null } = {};
  if (s.rememberDevice && idleGap > CLINICAL_REAUTH_IDLE_MS && clinicalReauthAt) {
    updates.clinicalReauthAt = null; // M11: clinical content needs the password again
    clinicalReauthAt = null;
  }
  if (idleGap > 60_000) updates.lastSeenAt = new Date(nowMs);
  if (Object.keys(updates).length) await db.session.update({ where: { id: s.id }, data: updates });

  return {
    sessionId: s.id,
    state: s.state,
    rememberDevice: s.rememberDevice,
    mfaVerifiedAt: s.mfaVerifiedAt,
    clinicalReauthAt,
    passwordVerifiedAt: s.passwordVerifiedAt,
    user: s.user,
  };
}

export async function revokeSession(sessionId: string, reason: string, client: DbOrTx = db): Promise<void> {
  await client.session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date(), revokeReason: reason },
  });
}

export async function revokeAllSessions(userId: string, reason: string, client: DbOrTx = db): Promise<number> {
  const r = await client.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date(), revokeReason: reason },
  });
  return r.count;
}

export function cookieOptions(expiresAt: Date) {
  return {
    httpOnly: true,
    secure: true, // L4: localhost is a secure context; no non-Secure fallback
    sameSite: 'lax' as const,
    path: '/',
    expires: expiresAt,
  };
}

import 'server-only';
import type { Sex } from '@/generated/prisma/enums';
import { db, type Tx } from '../db';
import { env } from '../env';
import { audit } from '../audit/audit';
import { raiseAlert } from '../audit/alerts';
import { sha256Hex } from '../crypto/tokens';
import type { RequestMeta } from '../http/requestMeta';
import { deliverMail, reserveMail } from '../mail/mailer';
import { enforce, hit, ipPrefix, LIMITS, RateLimitedError, rateKeyIp, reset } from '../security/rateLimit';
import { challenge } from '../security/challenge';
import { verifyDeviceCookie } from './device';
import { checkPasswordPolicy, dummyVerify, hashSecret, verifySecret } from './password';
import { isStaff, mfaMandatory } from './policy';
import { createSession, revokeAllSessions, revokeSession } from './session';
import { consumeAuthToken, issueAuthToken } from './tokens';

export const CONSENT_VERSION = '2026-11-v1';

export type ServiceResult<T = object> = ({ ok: true } & T) | { ok: false; code: string; retryAfterSec?: number };

/** Patient IDs double as a sign-in name (Medimo emails them), e.g. MS0000123. */
const PATIENT_ID = /^MS\d{7}$/i;
const accountKey = (email: string) => sha256Hex(email.trim().toLowerCase()).slice(0, 40);
const link = (path: string, token: string) => `${env().APP_ORIGIN}${path}#token=${encodeURIComponent(token)}`;
const ipKey = (prefix: string, meta: RequestMeta) => `${prefix}:ip:${rateKeyIp(meta.ip)}`;

// ---------------------------------------------------------------------------- registration
export interface RegisterInput {
  email: string;
  password: string;
  fullName: string;
  dob: string; // YYYY-MM-DD
  sex: Sex;
  phone: string;
  consent: { treatment: boolean; billing: boolean; notifications: boolean };
  challengeToken: string | null;
  honeypot: string | null;
  binding: string;
}

/** Public patient self-registration (staff accounts are admin-created only). Generic response. */
export async function registerPatient(input: RegisterInput, meta: RequestMeta): Promise<ServiceResult> {
  try {
    await enforce(ipKey('reg', meta), LIMITS.registerPerIp.limit, LIMITS.registerPerIp.windowSec);
    await enforce(`reg:pfx:${ipPrefix(meta.ip)}`, LIMITS.registerPerPrefix.limit, LIMITS.registerPerPrefix.windowSec);
  } catch (e) {
    if (e instanceof RateLimitedError) return { ok: false, code: 'RATE_LIMITED', retryAfterSec: e.retryAfterSec };
    throw e;
  }
  const ch = await challenge.verify({
    formId: 'register',
    binding: input.binding,
    token: input.challengeToken,
    honeypot: input.honeypot,
  });
  if (!ch.ok) {
    await audit({ action: 'CHALLENGE_FAILED', entityType: 'form', entityId: 'register', details: { reason: ch.reason } }, meta);
    return { ok: false, code: 'CHALLENGE_FAILED' };
  }
  if (!input.consent.treatment || !input.consent.billing) return { ok: false, code: 'CONSENT_REQUIRED' };
  const problem = checkPasswordPolicy(input.password, input.email);
  if (problem) return { ok: false, code: `PASSWORD_${problem}` };

  const email = input.email.trim().toLowerCase();
  const existing = await db.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) {
    // M3(2): equal work so timing doesn't reveal the account; notify the real owner (1/day, own bucket).
    await hashSecret(input.password);
    if (await reserveMail(email, 'ACCOUNT_EXISTS')) {
      await deliverMail({
        to: email,
        kind: 'ACCOUNT_EXISTS',
        subject: 'MediSlot: someone tried to register with your email',
        text: 'Someone tried to create a MediSlot account with this email address. If it was you, sign in or reset your password instead. If not, you can ignore this message.',
      });
    }
    await audit({ action: 'REGISTER_DUPLICATE', entityType: 'user', entityId: existing.id }, meta);
    return { ok: true };
  }

  const passwordHash = await hashSecret(input.password);
  const mayMail = await reserveMail(email, 'EMAIL_VERIFY');
  const token = await db.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: { email, passwordHash, role: 'PATIENT', status: 'ACTIVE' },
      select: { id: true },
    });
    const mrn = await nextMrn(tx);
    const patient = await tx.patientProfile.create({
      data: {
        userId: user.id,
        mrn,
        fullName: input.fullName.trim(),
        dob: new Date(`${input.dob}T00:00:00Z`),
        sex: input.sex,
        phone: input.phone.trim(),
        email,
        createdByUserId: user.id,
      },
      select: { id: true },
    });
    await tx.consentRecord.create({
      data: { patientId: patient.id, version: CONSENT_VERSION, purposes: input.consent, grantedVia: 'SELF' },
    });
    await audit(
      { action: 'PATIENT_REGISTERED', entityType: 'user', entityId: user.id, actorUserId: user.id, actorRole: 'PATIENT', patientId: patient.id },
      meta,
      tx,
    );
    return mayMail ? issueAuthToken(user.id, 'EMAIL_VERIFY', tx) : null;
  });
  if (token) await deliverVerificationMail(email, token);
  return { ok: true };
}

export async function nextMrn(tx: Tx): Promise<string> {
  const rows = await tx.$queryRaw<{ v: bigint }[]>`
    INSERT INTO counter ("key", "nextValue") VALUES ('mrn', 2)
    ON CONFLICT ("key") DO UPDATE SET "nextValue" = counter."nextValue" + 1
    RETURNING "nextValue" - 1 AS v`;
  return `MS${String(rows[0]!.v).padStart(7, '0')}`;
}

async function deliverVerificationMail(email: string, token: string) {
  await deliverMail({
    to: email,
    kind: 'EMAIL_VERIFY',
    subject: 'MediSlot: verify your email',
    text: `Verify your email to start booking appointments:\n\n${link('/verify-email', token)}\n\nThis link expires in 24 hours.`,
  });
}

export async function verifyEmail(token: string, meta: RequestMeta): Promise<ServiceResult> {
  const r = await hit(ipKey('redeem', meta), LIMITS.tokenRedeemPerIp.limit, LIMITS.tokenRedeemPerIp.windowSec);
  if (!r.allowed) return { ok: false, code: 'RATE_LIMITED', retryAfterSec: r.retryAfterSec };
  return db.$transaction(async (tx) => {
    const userId = await consumeAuthToken(token, 'EMAIL_VERIFY', tx);
    if (!userId) return { ok: false as const, code: 'INVALID_TOKEN' };
    await tx.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
    await audit({ action: 'EMAIL_VERIFIED', entityType: 'user', entityId: userId, actorUserId: userId }, meta, tx);
    return { ok: true as const };
  });
}

/**
 * Always returns ok (no enumeration). CP1-M2: the per-address cap is reserved BEFORE a new token
 * is minted, so requests past the cap never invalidate the link the user already received.
 */
export async function resendVerification(emailRaw: string, meta: RequestMeta): Promise<ServiceResult> {
  const ipHit = await hit(ipKey('resend', meta), LIMITS.resendVerificationPerIp.limit, LIMITS.resendVerificationPerIp.windowSec);
  if (!ipHit.allowed) return { ok: false, code: 'RATE_LIMITED', retryAfterSec: ipHit.retryAfterSec };
  const email = emailRaw.trim().toLowerCase();
  const user = await db.user.findUnique({ where: { email }, select: { id: true, emailVerifiedAt: true, status: true, role: true } });
  if (user && !user.emailVerifiedAt && user.status === 'ACTIVE' && user.role === 'PATIENT') {
    if (await reserveMail(email, 'EMAIL_VERIFY')) {
      const token = await issueAuthToken(user.id, 'EMAIL_VERIFY');
      await deliverVerificationMail(email, token);
      await audit({ action: 'EMAIL_VERIFY_RESENT', entityType: 'user', entityId: user.id }, meta);
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------- login
export type LoginOutcome =
  | { ok: true; next: 'HOME' | 'MFA' | 'SETUP'; token: string; expiresAt: Date; userId: string }
  | { ok: false; code: 'INVALID_CREDENTIALS' | 'RATE_LIMITED' | 'CONTACT_ADMIN' | 'TEMP_PASSWORD_EXPIRED'; retryAfterSec?: number };

/** The sign-in box takes an email or a Patient ID; resolve the latter to its account. */
async function userIdForPatientId(mrn: string): Promise<string | null> {
  const p = await db.patientProfile.findUnique({ where: { mrn }, select: { userId: true } });
  if (p) return p.userId;
  return (await db.patientIntake.findUnique({ where: { mrn }, select: { userId: true } }))?.userId ?? null;
}

export async function login(
  input: { email: string; password: string; rememberDevice: boolean; deviceCookie?: string | null },
  meta: RequestMeta,
): Promise<LoginOutcome> {
  const email = input.email.trim().toLowerCase();
  // M3(1): limits are checked BEFORE any argon2 work; 429 + Retry-After, never a sleep.
  const ipHit = await hit(ipKey('login', meta), LIMITS.loginPerIp.limit, LIMITS.loginPerIp.windowSec);
  // Patient IDs are sequential, so they get their own per-account bucket (the raw identifier is the
  // key): someone counting through IDs cannot lock the owner out of signing in by email.
  const byId = PATIENT_ID.test(email);
  const resolvedId = byId ? await userIdForPatientId(email.toUpperCase()) : null;
  const user = byId && !resolvedId
    ? null
    : await db.user.findUnique({
        where: resolvedId ? { id: resolvedId } : { email },
        select: { id: true, role: true, status: true, passwordHash: true, totpEnabled: true, tempPasswordExpiresAt: true },
      });
  // CP1-M3: a valid known-device cookie for THIS account gets its own (account, device) bucket, so
  // attackers tripping the shared per-account bucket cannot lock the user out of their devices.
  const deviceId = user ? verifyDeviceCookie(input.deviceCookie, user.id) : null;
  const acctHit = deviceId
    ? await hit(`login:dev:${user!.id}:${deviceId}`, LIMITS.loginPerKnownDevice.limit, LIMITS.loginPerKnownDevice.windowSec)
    : await hit(`login:acct:${accountKey(email)}`, LIMITS.loginPerAccount.limit, LIMITS.loginPerAccount.windowSec);
  if (!ipHit.allowed || !acctHit.allowed) {
    await audit({ action: 'LOGIN_RATE_LIMITED', entityType: 'auth', details: { acct: accountKey(email).slice(0, 12), knownDevice: !!deviceId } }, meta);
    if (!deviceId && !acctHit.allowed && acctHit.count === LIMITS.loginPerAccount.limit + 1 && user && isStaff(user.role)) {
      await raiseAlert({ type: 'LOGIN_ACCOUNT_THROTTLED', severity: 'MEDIUM', subjectUserId: user.id });
    }
    const retry = Math.max(ipHit.allowed ? 0 : ipHit.retryAfterSec, acctHit.allowed ? 0 : acctHit.retryAfterSec);
    return { ok: false, code: 'RATE_LIMITED', retryAfterSec: retry };
  }

  // A patient registered by Medimo signs in once with the emailed temporary password (DESIGN §20).
  const tempExpiry = user?.status === 'PENDING_SETUP' && user.role === 'PATIENT' ? user.tempPasswordExpiresAt : null;
  if (!user || (user.status !== 'ACTIVE' && !tempExpiry) || !user.passwordHash) {
    await dummyVerify(input.password); // M3(2): equal work for unknown/disabled accounts
    await audit({ action: 'LOGIN_FAILED', entityType: 'auth', details: { reason: 'UNKNOWN_OR_INACTIVE' } }, meta);
    return { ok: false, code: 'INVALID_CREDENTIALS' };
  }
  if (!(await verifySecret(user.passwordHash, input.password))) {
    await audit({ action: 'LOGIN_FAILED', entityType: 'user', entityId: user.id, details: { reason: 'BAD_PASSWORD', knownDevice: !!deviceId } }, meta);
    return { ok: false, code: 'INVALID_CREDENTIALS' };
  }
  if (tempExpiry && tempExpiry.getTime() <= Date.now()) {
    // Only reachable with the correct password, so saying "expired" reveals nothing to a guesser.
    await audit({ action: 'LOGIN_TEMP_PASSWORD_EXPIRED', entityType: 'user', entityId: user.id }, meta);
    return { ok: false, code: 'TEMP_PASSWORD_EXPIRED' };
  }
  if (!deviceId) await reset(`login:acct:${accountKey(email)}`);

  if (tempExpiry) {
    const s = await createSession({ userId: user.id, role: user.role, state: 'SETUP_REQUIRED', passwordVerified: true }, meta);
    await audit({ action: 'LOGIN_TEMP_PASSWORD_OK', entityType: 'user', entityId: user.id, actorUserId: user.id, actorRole: user.role, sessionId: s.sessionId }, meta);
    return { ok: true, next: 'SETUP', token: s.token, expiresAt: s.expiresAt, userId: user.id };
  }

  if (user.totpEnabled) {
    const s = await createSession(
      { userId: user.id, role: user.role, state: 'MFA_PENDING', rememberDevice: input.rememberDevice, passwordVerified: true },
      meta,
    );
    await audit({ action: 'LOGIN_PASSWORD_OK', entityType: 'user', entityId: user.id, actorUserId: user.id, actorRole: user.role, sessionId: s.sessionId }, meta);
    return { ok: true, next: 'MFA', token: s.token, expiresAt: s.expiresAt, userId: user.id };
  }
  if (mfaMandatory(user.role)) {
    // M6(c): a password alone can never enrol a staff authenticator; enrolment needs a setup/re-enrol link.
    await audit({ action: 'LOGIN_BLOCKED_NO_MFA', entityType: 'user', entityId: user.id, actorUserId: user.id, actorRole: user.role }, meta);
    return { ok: false, code: 'CONTACT_ADMIN' };
  }
  const s = await createSession(
    { userId: user.id, role: user.role, state: 'ACTIVE', rememberDevice: input.rememberDevice, passwordVerified: true },
    meta,
  );
  await db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await audit({ action: 'LOGIN_SUCCESS', entityType: 'user', entityId: user.id, actorUserId: user.id, actorRole: user.role, sessionId: s.sessionId }, meta);
  return { ok: true, next: 'HOME', token: s.token, expiresAt: s.expiresAt, userId: user.id };
}

export async function logout(sessionId: string, userId: string, meta: RequestMeta): Promise<void> {
  await revokeSession(sessionId, 'LOGOUT');
  await audit({ action: 'LOGOUT', entityType: 'session', actorUserId: userId, sessionId }, meta);
}

export async function logoutAll(userId: string, meta: RequestMeta): Promise<number> {
  const n = await revokeAllSessions(userId, 'LOGOUT_ALL');
  await audit({ action: 'LOGOUT_ALL', entityType: 'user', entityId: userId, actorUserId: userId, details: { sessions: n } }, meta);
  return n;
}

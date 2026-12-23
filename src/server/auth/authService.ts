import 'server-only';
import { CONSENT_VERSION } from '@/lib/constants';
import type { Consent, PatientDetails } from '@/lib/patientFields';
import { db, type Tx } from '../db';
import { env } from '../env';
import { audit } from '../audit/audit';
import { sha256Hex } from '../crypto/tokens';
import type { RequestMeta } from '../http/requestMeta';
import { deliverMail, reserveMail } from '../mail/mailer';
import { challengeProblem } from '../security/challenge';
import { ipPrefix, LIMITS, overLimit, rateKeyIp, resetLimit, type RateLimited } from '../security/rateLimit';
import { knownDevice, rememberDevice } from './device';
import { checkPasswordPolicy, dummyVerify, hashSecret, verifySecret } from './password';
import { createSession, revokeSession, setSessionCookie, type SessionContext } from './session';
import { issueEmailToken, redeemEmailToken } from './tokens';

export type Failure = { ok: false; code: string; retryAfterSec?: number };
export type ServiceResult<T = object> = ({ ok: true } & T) | Failure;

// ---------------------------------------------------------------------------- registration
export interface Registration {
  email: string;
  consent: Consent;
  challengeToken: string;
  honeypot: string;
}

/** The checks before any registration. The form and Medimo share them, so neither is a way round the other. */
export async function registrationProblem(form: string, input: Registration, meta: RequestMeta): Promise<Failure | null> {
  const limited = (await overLimit(`reg:ip:${rateKeyIp(meta.ip)}`, LIMITS.registerPerIp)) ?? (await overLimit(`reg:pfx:${ipPrefix(meta.ip)}`, LIMITS.registerPerPrefix));
  if (limited) return limited;
  const reason = await challengeProblem(form, input);
  if (reason) {
    await audit({ action: 'CHALLENGE_FAILED', entityType: 'form', entityId: form, details: { reason } }, meta);
    return { ok: false, code: 'CHALLENGE_FAILED' };
  }
  return input.consent.treatment && input.consent.billing ? null : { ok: false, code: 'CONSENT_REQUIRED' };
}

export const REGISTER_FORM = 'register';

/** The create-account form. The answer is the same whether or not the email already has an account. */
export async function registerPatient(input: Registration & PatientDetails & { password: string }, meta: RequestMeta): Promise<ServiceResult> {
  const refused = await registrationProblem(REGISTER_FORM, input, meta);
  if (refused) return refused;
  const problem = checkPasswordPolicy(input.password, input.email);
  if (problem) return { ok: false, code: `PASSWORD_${problem}` };

  const { email } = input;
  // Hashed on both paths, so the response time does not give an existing account away either.
  const passwordHash = await hashSecret(input.password);
  const existing = await db.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) {
    if (await reserveMail(email, 'ACCOUNT_EXISTS')) {
      await deliverMail({
        to: email,
        subject: 'MediSlot: someone tried to register with your email',
        text: 'Someone tried to create a MediSlot account with this email address. If it was you, sign in instead. If not, you can ignore this message.',
      });
    }
    await audit({ action: 'REGISTER_DUPLICATE', entityType: 'user', entityId: existing.id }, meta);
    return { ok: true };
  }

  const mayMail = await reserveMail(email, 'EMAIL_VERIFY');
  const token = await db.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email, passwordHash, role: 'PATIENT', status: 'ACTIVE' }, select: { id: true } });
    const patientId = await createPatient(tx, user.id, email, await nextPatientId(tx), input, { version: CONSENT_VERSION, purposes: input.consent });
    await audit({ action: 'PATIENT_REGISTERED', entityType: 'user', entityId: user.id, actorUserId: user.id, patientId }, meta, tx);
    return mayMail ? issueEmailToken(user.id, tx) : null;
  });
  if (token) await sendVerification(email, token);
  return { ok: true };
}

/** The patient's record and the consent they gave. Returns the record's ID. */
export async function createPatient(tx: Tx, userId: string, email: string, mrn: string, d: PatientDetails, consent: { version: string; purposes: object; grantedAt?: Date }): Promise<string> {
  const { id } = await tx.patientProfile.create({
    data: { userId, mrn, fullName: d.fullName, dob: new Date(`${d.dob}T00:00:00Z`), sex: d.sex, phone: d.phone, email, createdByUserId: userId },
    select: { id: true },
  });
  await tx.consentRecord.create({ data: { patientId: id, grantedVia: 'SELF', ...consent } });
  return id;
}

/** The next patient ID, e.g. MS0000123. The counter row is locked until the transaction ends. */
export async function nextPatientId(tx: Tx): Promise<string> {
  const rows = await tx.$queryRaw<{ v: bigint }[]>`
    INSERT INTO counter ("key", "nextValue") VALUES ('mrn', 2)
    ON CONFLICT ("key") DO UPDATE SET "nextValue" = counter."nextValue" + 1
    RETURNING "nextValue" - 1 AS v`;
  return `MS${String(rows[0]!.v).padStart(7, '0')}`;
}

// ---------------------------------------------------------------------------- email link
async function sendVerification(email: string, token: string) {
  // After the #, so the browser never sends the token in an address that could be logged.
  const link = `${env().APP_ORIGIN}/verify-email#token=${token}`;
  await deliverMail({
    to: email,
    subject: 'MediSlot: verify your email',
    text: `Verify your email to start booking appointments:\n\n${link}\n\nThis link expires in 24 hours.`,
  });
}

export async function verifyEmail(token: string, meta: RequestMeta): Promise<ServiceResult> {
  const limited = await overLimit(`redeem:ip:${rateKeyIp(meta.ip)}`, LIMITS.verifyEmailPerIp);
  if (limited) return limited;
  return db.$transaction(async (tx) => {
    const userId = await redeemEmailToken(token, tx);
    if (!userId) return { ok: false, code: 'INVALID_TOKEN' };
    await tx.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
    await audit({ action: 'EMAIL_VERIFIED', entityType: 'user', entityId: userId, actorUserId: userId }, meta, tx);
    return { ok: true };
  });
}

/** Never says whether the account exists. */
export async function resendVerification(email: string, meta: RequestMeta): Promise<void> {
  if (await overLimit(`resend:ip:${rateKeyIp(meta.ip)}`, LIMITS.resendVerificationPerIp)) return;
  const user = await db.user.findUnique({ where: { email, role: 'PATIENT', status: 'ACTIVE', emailVerifiedAt: null }, select: { id: true } });
  // Reserved before the new link is made: past the limit, the link already in the inbox keeps working.
  if (!user || !(await reserveMail(email, 'EMAIL_VERIFY'))) return;
  await sendVerification(email, await issueEmailToken(user.id));
  await audit({ action: 'EMAIL_VERIFY_RESENT', entityType: 'user', entityId: user.id }, meta);
}

// ---------------------------------------------------------------------------- sign-in
/** The sign-in box takes an email or a patient ID. */
const PATIENT_ID = /^MS\d{7}$/i;

function findPatient(name: string) {
  const mrn = name.toUpperCase();
  return db.user.findFirst({
    // Until the first sign-in is finished, the patient ID is only on the intake Medimo made.
    where: { role: 'PATIENT', ...(PATIENT_ID.test(name) ? { OR: [{ patientProfile: { mrn } }, { patientIntake: { mrn } }] } : { email: name }) },
    select: { id: true, status: true, passwordHash: true, tempPasswordExpiresAt: true },
  });
}

/** Signs a patient in on this browser. `next` is the page to open. */
export async function login(input: { name: string; password: string; rememberDevice: boolean }, meta: RequestMeta): Promise<{ ok: true; next: string } | RateLimited | { ok: false; code: 'INVALID_CREDENTIALS' | 'TEMP_PASSWORD_EXPIRED' }> {
  const name = input.name.trim().toLowerCase();
  const user = await findPatient(name);
  // Counted by what was typed. Patient IDs run in order, so someone counting through them cannot lock
  // the owner out of signing in by email, or on a device they already use.
  const deviceId = user && (await knownDevice(user.id));
  const account = sha256Hex(name).slice(0, 40);
  // Both limits come before any password work.
  const byIp = await overLimit(`login:ip:${rateKeyIp(meta.ip)}`, LIMITS.loginPerIp);
  const byAccount = deviceId ? await overLimit(`login:dev:${user.id}:${deviceId}`, LIMITS.loginPerKnownDevice) : await overLimit(`login:acct:${account}`, LIMITS.loginPerAccount);
  const limited = byIp && byAccount ? (byIp.retryAfterSec > byAccount.retryAfterSec ? byIp : byAccount) : (byIp ?? byAccount);
  if (limited) {
    await audit({ action: 'LOGIN_RATE_LIMITED', entityType: 'auth', details: { acct: account.slice(0, 12), knownDevice: !!deviceId } }, meta);
    return limited;
  }

  // A patient registered by Medimo signs in once with the emailed temporary password.
  const tempExpiry = user?.status === 'PENDING_SETUP' ? user.tempPasswordExpiresAt : null;
  if (!user?.passwordHash || (user.status !== 'ACTIVE' && !tempExpiry)) {
    await dummyVerify(input.password);
    await audit({ action: 'LOGIN_FAILED', entityType: 'auth', details: { reason: 'UNKNOWN_OR_INACTIVE' } }, meta);
    return { ok: false, code: 'INVALID_CREDENTIALS' };
  }
  const about = { entityType: 'user', entityId: user.id };
  if (!(await verifySecret(user.passwordHash, input.password))) {
    await audit({ action: 'LOGIN_FAILED', ...about, details: { reason: 'BAD_PASSWORD', knownDevice: !!deviceId } }, meta);
    return { ok: false, code: 'INVALID_CREDENTIALS' };
  }
  if (tempExpiry && tempExpiry.getTime() <= Date.now()) {
    // Only reached with the right password, so this tells a guesser nothing.
    await audit({ action: 'LOGIN_TEMP_PASSWORD_EXPIRED', ...about }, meta);
    return { ok: false, code: 'TEMP_PASSWORD_EXPIRED' };
  }
  if (!deviceId) await resetLimit(`login:acct:${account}`);

  const session = await createSession({ userId: user.id, state: tempExpiry ? 'SETUP_REQUIRED' : 'ACTIVE', rememberDevice: !tempExpiry && input.rememberDevice }, meta);
  await setSessionCookie(session);
  await audit({ action: tempExpiry ? 'LOGIN_TEMP_PASSWORD_OK' : 'LOGIN_SUCCESS', ...about, actorUserId: user.id, sessionId: session.sessionId }, meta);
  if (tempExpiry) return { ok: true, next: '/welcome' };
  await rememberDevice(user.id);
  await db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  return { ok: true, next: '/patient' };
}

export async function logout(ctx: SessionContext, meta: RequestMeta): Promise<void> {
  await revokeSession(ctx.sessionId, 'LOGOUT');
  await audit({ action: 'LOGOUT', entityType: 'session', actorUserId: ctx.user.id, sessionId: ctx.sessionId }, meta);
}

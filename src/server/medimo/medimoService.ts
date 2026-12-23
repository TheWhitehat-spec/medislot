import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Sex } from '@/generated/prisma/enums';
import { db, type Tx } from '../db';
import { devGateOpen, env, patientPasswordMin } from '../env';
import { audit } from '../audit/audit';
import { randomCode } from '../crypto/tokens';
import { decryptField, encryptField } from '../crypto/fieldEncryption';
import type { RequestMeta } from '../http/requestMeta';
import { deliverMail, reserveMail } from '../mail/mailer';
import { holdSlot, requireOpenSlot, SlotUnavailableError } from '../booking/bookingService';
import { formatTime, formatWhen } from '@/lib/format';
import { enforce, ipPrefix, LIMITS, RateLimitedError, rateKeyIp } from '../security/rateLimit';
import { challenge } from '../security/challenge';
import { CONSENT_VERSION, nextMrn, type ServiceResult } from '../auth/authService';
import { checkPasswordPolicy, hashSecret, verifySecret } from '../auth/password';
import { TEMP_PASSWORD_MS } from '../auth/policy';
import { createSession, revokeAllSessions } from '../auth/session';
import { loginDetailsMail } from './loginDetailsMail';

// Medimo registers a new patient from a short conversation (DESIGN §20):
//   intake + PENDING_SETUP account + 30-minute hold on the chosen time -> temporary password by
//   email -> patient signs in (mailbox proven) -> chooses a password and adds dob/sex/phone ->
//   PatientProfile is created -> the held time becomes a visit when they go to pay.

export const MEDIMO_FORM = 'medimo';
const REASON = { table: 'patient_intake', column: 'reasonEnc' } as const;

export interface MedimoInput {
  fullName: string;
  email: string;
  doctorId: string;
  /** ISO start of the chosen time; null when the patient will pick one later. */
  slotStart: string | null;
  reason: string;
  consent: { treatment: boolean; billing: boolean; notifications: boolean };
  challengeToken: string | null;
  honeypot: string | null;
  binding: string;
}

/** 12 characters from the unambiguous alphabet (~59 bits), grouped so it is easy to copy by hand. */
const temporaryPassword = () => randomCode(12).replace(/(.{4})(?=.)/g, '$1-');

/**
 * Register whoever is talking to Medimo. The result never says whether the email already has an
 * account: the owner of the mailbox finds out by email, nobody else does (DESIGN §3.2). That is
 * also why the time is held for existing accounts: a time that stayed free would give them away.
 */
export async function registerWithMedimo(input: MedimoInput, meta: RequestMeta): Promise<ServiceResult<{ heldUntil: string | null }>> {
  try {
    return await register(input, meta);
  } catch (e) {
    if (e instanceof SlotUnavailableError) return { ok: false, code: e.code };
    throw e;
  }
}

async function register(input: MedimoInput, meta: RequestMeta): Promise<ServiceResult<{ heldUntil: string | null }>> {
  try {
    // Same buckets as /register: Medimo is a second door to the same room, not a way round the limit.
    await enforce(`reg:ip:${rateKeyIp(meta.ip)}`, LIMITS.registerPerIp.limit, LIMITS.registerPerIp.windowSec);
    await enforce(`reg:pfx:${ipPrefix(meta.ip)}`, LIMITS.registerPerPrefix.limit, LIMITS.registerPerPrefix.windowSec);
  } catch (e) {
    if (e instanceof RateLimitedError) return { ok: false, code: 'RATE_LIMITED', retryAfterSec: e.retryAfterSec };
    throw e;
  }
  const ch = await challenge.verify({ formId: MEDIMO_FORM, binding: input.binding, token: input.challengeToken, honeypot: input.honeypot });
  if (!ch.ok) {
    await audit({ action: 'CHALLENGE_FAILED', entityType: 'form', entityId: MEDIMO_FORM, details: { reason: ch.reason } }, meta);
    return { ok: false, code: 'CHALLENGE_FAILED' };
  }
  if (!input.consent.treatment || !input.consent.billing) return { ok: false, code: 'CONSENT_REQUIRED' };
  const doctor = await db.doctorProfile.findFirst({ where: { id: input.doctorId, active: true }, select: { id: true } });
  if (!doctor) return { ok: false, code: 'DOCTOR_UNAVAILABLE' };

  const email = input.email.trim().toLowerCase();
  const password = temporaryPassword();
  // Hashed on every path, so response time does not reveal whether the account exists.
  const passwordHash = await hashSecret(password);
  const existing = await db.user.findUnique({
    where: { email },
    select: { id: true, role: true, status: true, patientIntake: { select: { id: true, mrn: true } } },
  });

  // Before any email is reserved: a time that has just gone must not use up the address's daily emails.
  const { slotStart } = input;
  if (slotStart) await db.$transaction((tx) => requireOpenSlot(tx, existing?.id ?? null, input.doctorId, slotStart));
  const hold = async (tx: Tx, userId: string) => (slotStart ? holdSlot(tx, userId, input.doctorId, slotStart) : null);
  const done = (until: Date | null) => ({ ok: true as const, heldUntil: until?.toISOString() ?? null });
  const heldText = (until: Date | null) => (until && slotStart ? { when: formatWhen(slotStart, env().CLINIC_TZ), until: formatTime(until, env().CLINIC_TZ) } : null);

  const unfinished = existing?.role === 'PATIENT' && existing.status === 'PENDING_SETUP' ? existing.patientIntake : null;
  if (existing && !unfinished) {
    const until = await db.$transaction((tx) => hold(tx, existing.id));
    const held = heldText(until);
    const sent = (await reserveMail(email, 'ACCOUNT_EXISTS'))
      ? await deliverMail({
          to: email,
          kind: 'ACCOUNT_EXISTS',
          subject: 'You already have a MediSlot account',
          text: `Someone, probably you, asked Medimo to register this email address. It already has a MediSlot account, so your details were not changed.${held ? `\n\nThe time chosen was ${held.when}. It is held until ${held.until}: sign in and pay before then to confirm it.` : ''}\n\nSign in: ${env().APP_ORIGIN}/login\n\nIf this was not you, you can ignore this email.`,
        })
      : true;
    await audit({ action: 'REGISTER_DUPLICATE', entityType: 'user', entityId: existing.id, details: { via: 'MEDIMO' } }, meta);
    return sent ? done(until) : { ok: false, code: 'MAIL_FAILED' };
  }

  // Reserve before issuing (CP1-M2): past the cap, the password already in the inbox keeps working.
  if (!(await reserveMail(email, 'LOGIN_DETAILS'))) return done(existing ? await db.$transaction((tx) => hold(tx, existing.id)) : null);

  const tempPasswordExpiresAt = new Date(Date.now() + TEMP_PASSWORD_MS);
  let mrn: string;
  let until: Date | null;
  try {
    [mrn, until] = await db.$transaction(async (tx) => {
      if (existing && unfinished) {
        await tx.user.update({ where: { id: existing.id }, data: { passwordHash, tempPasswordExpiresAt } });
        await revokeAllSessions(existing.id, 'TEMP_PASSWORD_REISSUED', tx);
        await tx.patientIntake.update({ where: { id: unfinished.id }, data: intakeData(unfinished.id, input) });
        await audit({ action: 'MEDIMO_LOGIN_REISSUED', entityType: 'user', entityId: existing.id }, meta, tx);
        return [unfinished.mrn, await hold(tx, existing.id)] as const;
      }
      const user = await tx.user.create({
        data: { email, passwordHash, role: 'PATIENT', status: 'PENDING_SETUP', tempPasswordExpiresAt },
        select: { id: true },
      });
      const id = randomUUID();
      const newMrn = await nextMrn(tx);
      await tx.patientIntake.create({ data: { id, userId: user.id, mrn: newMrn, ...intakeData(id, input) } });
      await audit({ action: 'MEDIMO_REGISTERED', entityType: 'user', entityId: user.id, actorUserId: user.id, actorRole: 'PATIENT' }, meta, tx);
      return [newMrn, await hold(tx, user.id)] as const;
    });
  } catch (e) {
    // Two tabs registering the same address at once: the first one's email is already on its way.
    if ((e as { code?: string }).code !== 'P2002') throw e;
    const first = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return done(await db.$transaction((tx) => hold(tx, first.id)));
  }
  const sent = await deliverMail(loginDetailsMail({ to: email, fullName: input.fullName.trim(), patientId: mrn, password, origin: env().APP_ORIGIN, held: heldText(until) }));
  return sent ? done(until) : { ok: false, code: 'MAIL_FAILED' };
}

function intakeData(id: string, input: MedimoInput) {
  return {
    fullName: input.fullName.trim(),
    doctorId: input.doctorId,
    reasonEnc: encryptField(input.reason.trim(), { ...REASON, rowId: id }),
    consentVersion: CONSENT_VERSION,
    consentPurposes: input.consent,
    consentedAt: new Date(),
  };
}

// ---------------------------------------------------------------------------- first sign-in
export interface SetupDTO {
  patientId: string;
  fullName: string;
  doctorName: string;
}

export async function getSetup(userId: string): Promise<SetupDTO | null> {
  const i = await db.patientIntake.findUnique({ where: { userId }, select: { mrn: true, fullName: true, doctor: { select: { displayName: true } } } });
  return i && { patientId: i.mrn, fullName: i.fullName, doctorName: i.doctor.displayName };
}

/** The patient signed in with the emailed password: swap it for their own and create the record. */
export async function completeSetup(
  ctx: { userId: string; sessionId: string; email: string },
  input: { password: string; fullName: string; dob: string; sex: Sex; phone: string },
  meta: RequestMeta,
): Promise<ServiceResult<{ token: string; expiresAt: Date }>> {
  const demo = devGateOpen('DEMO_SIMPLE_PASSWORDS');
  const problem = demo ? (input.password.length < patientPasswordMin() ? 'TOO_SHORT_DEMO' : null) : checkPasswordPolicy(input.password, ctx.email);
  if (problem) return { ok: false, code: `PASSWORD_${problem}` };
  const user = await db.user.findUnique({ where: { id: ctx.userId }, select: { passwordHash: true } });
  if (!demo && user?.passwordHash && (await verifySecret(user.passwordHash, input.password))) return { ok: false, code: 'PASSWORD_SAME_AS_TEMPORARY' };
  const passwordHash = await hashSecret(input.password);

  return db.$transaction(async (tx) => {
    const now = new Date();
    // Conditional update: a double submit creates one record, not two.
    const r = await tx.user.updateMany({
      where: { id: ctx.userId, role: 'PATIENT', status: 'PENDING_SETUP', tempPasswordExpiresAt: { not: null } },
      data: { status: 'ACTIVE', passwordHash, tempPasswordExpiresAt: null, emailVerifiedAt: now, setupCompletedAt: now, lastLoginAt: now },
    });
    if (r.count !== 1) return { ok: false as const, code: 'BAD_SESSION' };
    const intake = await tx.patientIntake.update({
      where: { userId: ctx.userId },
      data: { completedAt: now },
      select: { mrn: true, consentVersion: true, consentPurposes: true, consentedAt: true },
    });
    const patient = await tx.patientProfile.create({
      data: {
        userId: ctx.userId,
        mrn: intake.mrn,
        fullName: input.fullName.trim(),
        dob: new Date(`${input.dob}T00:00:00Z`),
        sex: input.sex,
        phone: input.phone.trim(),
        email: ctx.email,
        createdByUserId: ctx.userId,
      },
      select: { id: true },
    });
    await tx.consentRecord.create({
      data: { patientId: patient.id, version: intake.consentVersion, purposes: intake.consentPurposes ?? {}, grantedAt: intake.consentedAt, grantedVia: 'SELF' },
    });
    await revokeAllSessions(ctx.userId, 'SETUP_COMPLETED', tx);
    const s = await createSession({ userId: ctx.userId, role: 'PATIENT', state: 'ACTIVE', passwordVerified: true }, meta, tx);
    await audit({ action: 'PATIENT_REGISTERED', entityType: 'user', entityId: ctx.userId, actorUserId: ctx.userId, actorRole: 'PATIENT', patientId: patient.id, sessionId: s.sessionId, details: { via: 'MEDIMO' } }, meta, tx);
    return { ok: true as const, token: s.token, expiresAt: s.expiresAt };
  });
}

// ---------------------------------------------------------------------------- hand-over to booking
/** What the patient asked Medimo for and has not booked yet. Own record only (keyed by the session user). */
export async function pendingRequest(userId: string): Promise<{ doctorId: string; doctorName: string; reason: string } | null> {
  const i = await db.patientIntake.findUnique({
    where: { userId },
    select: { id: true, doctorId: true, reasonEnc: true, completedAt: true, doctor: { select: { displayName: true, active: true } } },
  });
  if (!i?.completedAt || !i.reasonEnc || !i.doctor.active) return null;
  return { doctorId: i.doctorId, doctorName: i.doctor.displayName, reason: decryptField(i.reasonEnc, { ...REASON, rowId: i.id }) };
}

/** Once the visit is paid for it holds the reason; do not keep a second copy of health information. */
export async function clearPendingRequest(userId: string, tx: Tx): Promise<void> {
  await tx.patientIntake.updateMany({ where: { userId, completedAt: { not: null } }, data: { reasonEnc: null } });
}

import 'server-only';
import { randomUUID } from 'node:crypto';
import { CONSENT_VERSION } from '@/lib/constants';
import { formatTime, formatWhen } from '@/lib/format';
import type { Concern } from '@/lib/medimo';
import type { PatientDetails } from '@/lib/patientFields';
import { db, type Tx } from '../db';
import { devGateOpen, env, patientPasswordMin } from '../env';
import { audit } from '../audit/audit';
import { createPatient, nextPatientId, registrationProblem, type Registration, type ServiceResult } from '../auth/authService';
import { checkPasswordPolicy, hashSecret, verifySecret } from '../auth/password';
import { TEMP_PASSWORD_MS } from '../auth/policy';
import { createSession, revokeAllSessions, type NewSession, type SessionContext } from '../auth/session';
import { choiceProblem, holdSlot, myHeldSlot, NEW_PATIENT, requireOpenSlot, SlotUnavailableError, type HeldSlot } from '../booking/bookingService';
import { randomCode } from '../crypto/tokens';
import { decryptField, encryptField } from '../crypto/fieldEncryption';
import type { RequestMeta } from '../http/requestMeta';
import { deliverMail, reserveMail } from '../mail/mailer';
import { loginDetailsMail } from './loginDetailsMail';

// Medimo registers a new patient from a short conversation:
//   an unfinished account + a 30-minute hold on the chosen time -> temporary password by email ->
//   the patient signs in (so the mailbox is theirs) -> chooses a password and adds date of birth, gender
//   and phone -> their patient record is created -> the held time becomes a visit when they go to pay.

export const MEDIMO_FORM = 'medimo';
const REASON = { table: 'patient_intake', column: 'reasonEnc' } as const;

interface MedimoInput extends Registration {
  fullName: string;
  doctorId: string;
  /** ISO start of the chosen time; null when the patient will pick one later. */
  slotStart: string | null;
  concern: Concern;
  reason: string;
}

/** `kept`: this address was already holding a time, so that one stands and not the one just chosen. */
type Registered = ServiceResult<{ heldUntil: string | null; kept: boolean }>;

/** 12 random characters in groups of four, easy to copy by hand. */
const temporaryPassword = () => randomCode(12).replace(/(.{4})(?=.)/g, '$1-');

/**
 * Register whoever is talking to Medimo. The result never says whether the email already has an
 * account: the owner of the mailbox finds out by email, nobody else does. That is
 * also why the time is held for existing accounts: a time that stayed free would give them away.
 */
export async function registerWithMedimo(input: MedimoInput, meta: RequestMeta): Promise<Registered> {
  try {
    return await register(input, meta);
  } catch (e) {
    if (e instanceof SlotUnavailableError) return { ok: false, code: e.code };
    throw e;
  }
}

async function register(input: MedimoInput, meta: RequestMeta): Promise<Registered> {
  const refused = await registrationProblem(MEDIMO_FORM, input, meta);
  if (refused) return refused;
  const doctor = await db.doctorProfile.findFirst({ where: { id: input.doctorId, active: true }, select: { id: true } });
  if (!doctor) return { ok: false, code: 'DOCTOR_UNAVAILABLE' };

  const { email, slotStart } = input;
  const password = temporaryPassword();
  // Hashed on every path, so response time does not reveal whether the account exists.
  const passwordHash = await hashSecret(password);
  const existing = await db.user.findUnique({
    where: { email },
    select: { id: true, role: true, status: true, patientIntake: { select: { id: true, mrn: true } } },
  });

  // Before any email is reserved: a time that has just gone must not use up the address's daily emails.
  const running = existing && (await myHeldSlot(existing.id));
  if (slotStart && !running) {
    const problem = await choiceProblem({ ...input, slotStart }, NEW_PATIENT);
    if (problem) return { ok: false, code: problem };
    await db.$transaction((tx) => requireOpenSlot(tx, existing?.id ?? null, input.doctorId, slotStart));
  }
  const hold = (tx: Tx, userId: string) => (slotStart ? holdSlot(tx, userId, input.doctorId, slotStart) : myHeldSlot(userId, tx));
  const done = (held: HeldSlot | null) => ({
    ok: true as const,
    heldUntil: held?.expiresAt ?? null,
    kept: !!held && (held.doctorId !== input.doctorId || held.slotStart !== slotStart),
  });
  const heldText = (held: HeldSlot | null) => held && { when: formatWhen(held.slotStart, env().CLINIC_TZ), until: formatTime(held.expiresAt, env().CLINIC_TZ) };

  const unfinished = existing?.role === 'PATIENT' && existing.status === 'PENDING_SETUP' ? existing.patientIntake : null;
  if (existing && !unfinished) {
    const slot = await db.$transaction((tx) => hold(tx, existing.id));
    const held = heldText(slot);
    const sent = (await reserveMail(email, 'ACCOUNT_EXISTS'))
      ? await deliverMail({
          to: email,
          subject: 'You already have a MediSlot account',
          text: `Someone, probably you, asked Medimo to register this email address. It already has a MediSlot account, so your details were not changed.${held ? `\n\nYour time is ${held.when} and can't be changed. It is held until ${held.until}: sign in and pay before then to confirm it.` : ''}\n\nSign in: ${env().APP_ORIGIN}/login\n\nIf this was not you, you can ignore this email.`,
        })
      : true;
    await audit({ action: 'REGISTER_DUPLICATE', entityType: 'user', entityId: existing.id, details: { via: 'MEDIMO' } }, meta);
    return sent ? done(slot) : { ok: false, code: 'MAIL_FAILED' };
  }

  // Reserved before the new password is saved: past the limit, the one already in the inbox keeps working.
  if (!(await reserveMail(email, 'LOGIN_DETAILS'))) return done(existing ? await db.$transaction((tx) => hold(tx, existing.id)) : null);

  const tempPasswordExpiresAt = new Date(Date.now() + TEMP_PASSWORD_MS);
  let mrn: string;
  let held: HeldSlot | null;
  try {
    [mrn, held] = await db.$transaction(async (tx) => {
      if (existing && unfinished) {
        await tx.user.update({ where: { id: existing.id }, data: { passwordHash, tempPasswordExpiresAt } });
        await revokeAllSessions(existing.id, 'TEMP_PASSWORD_REISSUED', tx);
        if (!running) await tx.patientIntake.update({ where: { id: unfinished.id }, data: intakeData(unfinished.id, input) });
        await audit({ action: 'MEDIMO_LOGIN_REISSUED', entityType: 'user', entityId: existing.id }, meta, tx);
        return [unfinished.mrn, await hold(tx, existing.id)] as const;
      }
      const user = await tx.user.create({
        data: { email, passwordHash, role: 'PATIENT', status: 'PENDING_SETUP', tempPasswordExpiresAt },
        select: { id: true },
      });
      const id = randomUUID();
      const newMrn = await nextPatientId(tx);
      await tx.patientIntake.create({ data: { id, userId: user.id, mrn: newMrn, ...intakeData(id, input) } });
      await audit({ action: 'MEDIMO_REGISTERED', entityType: 'user', entityId: user.id, actorUserId: user.id }, meta, tx);
      return [newMrn, await hold(tx, user.id)] as const;
    });
  } catch (e) {
    // Two tabs registering the same address at once: the first one's email is already on its way.
    if ((e as { code?: string }).code !== 'P2002') throw e;
    const first = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return done(await db.$transaction((tx) => hold(tx, first.id)));
  }
  const sent = await deliverMail(loginDetailsMail({ to: email, fullName: input.fullName, patientId: mrn, password, origin: env().APP_ORIGIN, held: heldText(held) }));
  return sent ? done(held) : { ok: false, code: 'MAIL_FAILED' };
}

function intakeData(id: string, input: MedimoInput) {
  return {
    fullName: input.fullName,
    doctorId: input.doctorId,
    reasonEnc: encryptField(input.reason, { ...REASON, rowId: id }),
    consentVersion: CONSENT_VERSION,
    consentPurposes: input.consent,
    consentedAt: new Date(),
  };
}

// ---------------------------------------------------------------------------- first sign-in
/** What Medimo already knows, for the welcome page. */
export async function getSetup(userId: string): Promise<{ patientId: string; fullName: string; doctorName: string } | null> {
  const i = await db.patientIntake.findUnique({ where: { userId }, select: { mrn: true, fullName: true, doctor: { select: { displayName: true } } } });
  return i && { patientId: i.mrn, fullName: i.fullName, doctorName: i.doctor.displayName };
}

/** The patient signed in with the emailed password: swap it for their own and create the record. */
export async function completeSetup(
  { user: { id: userId, email } }: SessionContext,
  input: PatientDetails & { password: string },
  meta: RequestMeta,
): Promise<ServiceResult<{ session: NewSession }>> {
  const demo = devGateOpen('DEMO_SIMPLE_PASSWORDS');
  const problem = demo ? (input.password.length < patientPasswordMin() ? 'TOO_SHORT_DEMO' : null) : checkPasswordPolicy(input.password, email);
  if (problem) return { ok: false, code: `PASSWORD_${problem}` };
  const user = await db.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
  if (!demo && user?.passwordHash && (await verifySecret(user.passwordHash, input.password))) return { ok: false, code: 'PASSWORD_SAME_AS_TEMPORARY' };
  const passwordHash = await hashSecret(input.password);

  return db.$transaction(async (tx) => {
    const now = new Date();
    // Only from PENDING_SETUP, so sending the form twice creates one record, not two.
    const r = await tx.user.updateMany({
      where: { id: userId, role: 'PATIENT', status: 'PENDING_SETUP', tempPasswordExpiresAt: { not: null } },
      data: { status: 'ACTIVE', passwordHash, tempPasswordExpiresAt: null, emailVerifiedAt: now, setupCompletedAt: now, lastLoginAt: now },
    });
    if (r.count !== 1) return { ok: false, code: 'BAD_SESSION' };
    const intake = await tx.patientIntake.update({
      where: { userId },
      data: { completedAt: now },
      select: { mrn: true, consentVersion: true, consentPurposes: true, consentedAt: true },
    });
    const patientId = await createPatient(tx, userId, email, intake.mrn, input, { version: intake.consentVersion, purposes: intake.consentPurposes as object, grantedAt: intake.consentedAt });
    await revokeAllSessions(userId, 'SETUP_COMPLETED', tx);
    const session = await createSession({ userId, state: 'ACTIVE' }, meta, tx);
    await audit({ action: 'PATIENT_REGISTERED', entityType: 'user', entityId: userId, actorUserId: userId, patientId, sessionId: session.sessionId, details: { via: 'MEDIMO' } }, meta, tx);
    return { ok: true, session };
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

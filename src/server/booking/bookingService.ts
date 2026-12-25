import 'server-only';
import { randomUUID } from 'node:crypto';
import type { VisitStatus } from '@/generated/prisma/enums';
import { hasTimes, type Concern, type OpenDoctor, type SlotsByDay } from '@/lib/medimo';
import { db, type DbOrTx, type Tx } from '../db';
import { env, razorpayEnabled } from '../env';
import { audit } from '../audit/audit';
import { decryptField, encryptField } from '../crypto/fieldEncryption';
import type { RequestMeta } from '../http/requestMeta';
import type { SessionContext } from '../auth/session';
import type { ServiceResult } from '../auth/authService';
import { clinicDate, daySlots, maxUnpaidHolds, onlineWeeks, type Slot } from '../domain/slots';
import { LIMITS, overLimit } from '../security/rateLimit';
import { challengeProblem } from '../security/challenge';
import { NO_ORDER_YET } from '../payments/razorpay';
import { staffBusy, staffReferrals } from '../staff/client';

// Online booking. A time can be kept in two ways:
//   SlotHold (30 min): Medimo keeps it while a new patient opens the email and signs in;
//   Visit PENDING_PAYMENT (10 min, or what is left of Medimo's hold if longer): the patient is at the checkout.
// Both block the time for everyone else and share the unpaid cap. Neither can be swapped for another time.
export const BOOKING_FORM = 'book';
const HOLD_MINUTES = 10;
const MEDIMO_HOLD_MINUTES = 30;
const MAX_UPCOMING = 2;

/** Whose problems each specialist sees. Every other doctor sees everyone. */
const SPECIALISTS: Record<string, Concern> = { Cardiologist: 'heart', Pulmonologist: 'lungs' };

export async function consultationFee(): Promise<{ id: string; name: string; amountMinor: number; currency: string } | null> {
  const s = await db.serviceCatalog.findFirst({ where: { code: 'CONSULT', active: true }, select: { id: true, name: true, priceMinor: true, currency: true } });
  return s && { id: s.id, name: s.name, amountMinor: s.priceMinor, currency: s.currency };
}

const overlaps = (s: Slot, v: { slotStart: Date; slotEnd: Date }) => v.slotStart < s.end && v.slotEnd > s.start;

/** Visits that still take up their time. */
export const LIVE = { notIn: ['CANCELLED', 'EXPIRED', 'NO_SHOW'] as VisitStatus[] };

interface DoctorRow {
  id: string;
  displayName: string;
  specialty: string;
  slotMinutes: number;
}
interface Asking {
  userId?: string;
  leadMinutes?: number;
}

/** One doctor's free, future times on these days, or `null` if they take no bookings. `userId`'s own hold counts as free. */
async function freeTimes(doctor: DoctorRow, days: string[], { userId, leadMinutes = 0 }: Asking): Promise<SlotsByDay | null> {
  const now = new Date();
  const earliest = new Date(now.getTime() + leadMinutes * 60_000);
  const doctorId = doctor.id;
  const select = { slotStart: true, slotEnd: true } as const;
  const [visits, holds, atClinic] = await Promise.all([
    db.visit.findMany({
      // A hold that has run out no longer blocks the slot, even before it is marked EXPIRED.
      where: { doctorId, slotEnd: { gt: now }, status: LIVE, NOT: { status: 'PENDING_PAYMENT', holdExpiresAt: { lte: now } } },
      select,
    }),
    db.slotHold.findMany({ where: { doctorId, expiresAt: { gt: now }, ...(userId && { userId: { not: userId } }) }, select }),
    staffBusy(doctor),
  ]);
  if (!atClinic) return null;
  const taken = [...visits, ...holds, ...atClinic];
  return Object.fromEntries(
    days.map((day) => {
      const ahead = daySlots(day, doctor.slotMinutes, env().CLINIC_TZ).filter((s) => s.start > earliest);
      return [day, ahead.length ? ahead.filter((s) => !taken.some((v) => overlaps(s, v))).map((s) => s.start.toISOString()) : null];
    }),
  );
}

/**
 * The doctors this patient can book, with their free times. Next week opens once every doctor is full this
 * week. A specialist is for their own kind of problem, for a patient referred to them, or for everyone
 * while no general physician has a time left.
 */
export async function openDoctors(concern: Concern, asking: Asking = {}): Promise<OpenDoctor[]> {
  const [thisWeek, nextWeek] = onlineWeeks(new Date(), env().CLINIC_TZ);
  const rows = await db.doctorProfile.findMany({ where: { active: true }, orderBy: { displayName: 'asc' }, select: { id: true, displayName: true, specialty: true, slotMinutes: true } });
  const [times, referred] = await Promise.all([Promise.all(rows.map((d) => freeTimes(d, [...thisWeek, ...nextWeek], asking))), asking.userId ? referredTo(asking.userId, rows) : []]);
  const doctorsOn = (days: string[]) =>
    rows.flatMap((d, i) => (times[i] ? [{ id: d.id, name: d.displayName, specialty: d.specialty, times: Object.fromEntries(days.map((day) => [day, times[i]![day]!])) }] : []));
  const now = doctorsOn(thisWeek);
  const doctors = now.some(hasTimes) ? now : doctorsOn(nextWeek);
  const generalFree = doctors.some((d) => !SPECIALISTS[d.specialty] && hasTimes(d));
  return doctors.filter((d) => !generalFree || (SPECIALISTS[d.specialty] ?? concern) === concern || referred.some((r) => r.id === d.id));
}

/** What Medimo offers a new patient: only times that leave them the whole hold to sign in and pay. */
export const NEW_PATIENT: Asking = { leadMinutes: MEDIMO_HOLD_MINUTES };

/** Why this patient can't choose this doctor or day, or `null` if they can. */
export async function choiceProblem(input: { doctorId: string; slotStart: string; concern: Concern }, asking: Asking): Promise<'SPECIALIST_ONLY' | 'WEEK_CLOSED' | null> {
  const doctor = (await openDoctors(input.concern, asking)).find((d) => d.id === input.doctorId);
  if (!doctor) return 'SPECIALIST_ONLY';
  return clinicDate(new Date(input.slotStart), env().CLINIC_TZ) in doctor.times ? null : 'WEEK_CLOSED';
}

async function referredTo<D extends { displayName: string; specialty: string }>(userId: string, doctors: D[]): Promise<D[]> {
  const patient = await db.patientProfile.findUnique({ where: { userId }, select: { mrn: true } });
  return patient ? staffReferrals(patient.mrn, doctors) : [];
}

/** Serialises everything that adds or revives a visit on one doctor's clinic day. */
export async function lockDoctorDay(tx: Tx, doctorId: string, day: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`doctor-day:${doctorId}:${day}`}, 0))`;
}

interface WantedSlot {
  doctorId: string;
  day: string;
  grid: Slot[];
  slot: Slot;
}

/** The client names a slot; only one the server generated for this doctor on an online day is accepted. */
async function wantedSlot(client: DbOrTx, doctorId: string, slotStart: string | Date): Promise<WantedSlot | 'DOCTOR_UNAVAILABLE' | 'SLOT_TAKEN'> {
  const doctor = await client.doctorProfile.findFirst({ where: { id: doctorId, active: true }, select: { slotMinutes: true, displayName: true, specialty: true } });
  if (!doctor) return 'DOCTOR_UNAVAILABLE';
  const tz = env().CLINIC_TZ;
  const now = new Date();
  const start = new Date(slotStart);
  if (Number.isNaN(start.getTime()) || start <= now) return 'SLOT_TAKEN';
  const day = clinicDate(start, tz);
  const grid = daySlots(day, doctor.slotMinutes, tz);
  const slot = grid.find((s) => s.start.getTime() === start.getTime());
  if (!slot || !onlineWeeks(now, tz).flat().includes(day)) return 'SLOT_TAKEN';
  const atClinic = await staffBusy(doctor);
  if (!atClinic) return 'DOCTOR_UNAVAILABLE';
  return atClinic.some((v) => overlaps(slot, v)) ? 'SLOT_TAKEN' : { doctorId, day, grid, slot };
}

/** Call with the doctor-day lock held: clears stale holds, then says why `userId` can't have the slot. */
async function slotProblem(tx: Tx, w: WantedSlot, userId: string | null): Promise<'SLOT_TAKEN' | 'DAY_BUSY' | null> {
  await releaseStaleHolds(tx, { doctorId: w.doctorId });
  await tx.slotHold.deleteMany({ where: { doctorId: w.doctorId, expiresAt: { lte: new Date() } } });
  const sameDay = { doctorId: w.doctorId, slotStart: { lt: w.grid.at(-1)!.end }, slotEnd: { gt: w.grid[0]!.start } };
  const visits = await tx.visit.findMany({ where: { ...sameDay, status: LIVE }, select: { slotStart: true, slotEnd: true, status: true } });
  const holds = await tx.slotHold.findMany({ where: { ...sameDay, ...(userId && { userId: { not: userId } }) }, select: { slotStart: true, slotEnd: true } });
  if ([...visits, ...holds].some((v) => overlaps(w.slot, v))) return 'SLOT_TAKEN';
  const paid = visits.filter((v) => v.status !== 'PENDING_PAYMENT');
  const free = w.grid.filter((s) => !paid.some((v) => overlaps(s, v))).length;
  return visits.length - paid.length + holds.length >= maxUnpaidHolds(free) ? 'DAY_BUSY' : null;
}

/** Marks unpaid visits whose time ran out. Done when someone asks for a time, so no timer is needed. */
async function releaseStaleHolds(tx: Tx, where: { doctorId: string } | { patientId: string }): Promise<void> {
  const stale = await tx.visit.findMany({ where: { ...where, status: 'PENDING_PAYMENT', holdExpiresAt: { lte: new Date() } }, select: { id: true, patientId: true }, orderBy: { id: 'asc' } });
  for (const v of stale) {
    const r = await tx.visit.updateMany({ where: { id: v.id, status: 'PENDING_PAYMENT', holdExpiresAt: { lte: new Date() } }, data: { status: 'EXPIRED', version: { increment: 1 } } });
    if (r.count !== 1) continue;
    await tx.paymentIntent.updateMany({ where: { bill: { visitId: v.id }, status: 'CREATED' }, data: { status: 'EXPIRED' } });
    await audit({ action: 'VISIT_HOLD_EXPIRED', entityType: 'visit', entityId: v.id, patientId: v.patientId }, null, tx);
  }
}

// ---------------------------------------------------------------------------- Medimo's hold
export class SlotUnavailableError extends Error {
  constructor(readonly code: 'SLOT_TAKEN' | 'DAY_BUSY' | 'DOCTOR_UNAVAILABLE') {
    super(code);
  }
}

/** Locks the doctor's day and throws unless `userId` (or, with none, a newcomer) can have the slot. */
export async function requireOpenSlot(tx: Tx, userId: string | null, doctorId: string, slotStart: string): Promise<WantedSlot> {
  const w = await wantedSlot(tx, doctorId, slotStart);
  if (typeof w === 'string') throw new SlotUnavailableError(w);
  await lockDoctorDay(tx, doctorId, w.day);
  const problem = await slotProblem(tx, w, userId);
  if (problem) throw new SlotUnavailableError(problem);
  return w;
}

/** Keep a time for an account. One it already has stays: a booking can't be changed. Throws so the caller's transaction rolls back. */
export async function holdSlot(tx: Tx, userId: string, doctorId: string, slotStart: string): Promise<HeldSlot> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hold:${userId}`}, 0))`;
  const running = await myHeldSlot(userId, tx);
  if (running) return running;
  const w = await requireOpenSlot(tx, userId, doctorId, slotStart);
  const expiresAt = new Date(Math.min(Date.now() + MEDIMO_HOLD_MINUTES * 60_000, w.slot.start.getTime()));
  const data = { doctorId, slotStart: w.slot.start, slotEnd: w.slot.end, expiresAt };
  await tx.slotHold.upsert({ where: { userId }, create: { userId, ...data }, update: data }); // the update is for one that ran out
  await audit({ action: 'SLOT_HELD', entityType: 'user', entityId: userId, details: { doctorId, via: 'MEDIMO' } }, null, tx);
  return (await myHeldSlot(userId, tx))!;
}

export interface HeldSlot {
  doctorId: string;
  doctorName: string;
  slotStart: string;
  expiresAt: string;
}

/** The time Medimo is keeping for this account, if it has not run out. */
export async function myHeldSlot(userId: string, client: DbOrTx = db): Promise<HeldSlot | null> {
  const h = await client.slotHold.findFirst({
    where: { userId, expiresAt: { gt: new Date() } },
    select: { doctorId: true, slotStart: true, expiresAt: true, doctor: { select: { displayName: true } } },
  });
  return h && { doctorId: h.doctorId, doctorName: h.doctor.displayName, slotStart: h.slotStart.toISOString(), expiresAt: h.expiresAt.toISOString() };
}

// ---------------------------------------------------------------------------- booking
type Booked = ServiceResult<{ checkoutUrl: string }>;
const checkoutUrl = (intentId: string) => `/patient/checkout/${intentId}`;

export async function bookOnline(ctx: SessionContext, input: { doctorId: string; slotStart: string; concern: Concern; reason: string; challengeToken: string; honeypot: string }, meta: RequestMeta): Promise<Booked> {
  if (await challengeProblem(BOOKING_FORM, input)) return { ok: false, code: 'CHALLENGE_FAILED' };
  if (await myHeldSlot(ctx.user.id)) return { ok: false, code: 'TIME_FIXED' };
  const problem = await choiceProblem(input, { userId: ctx.user.id });
  if (problem) return { ok: false, code: problem };
  return placeVisit(ctx, input, meta);
}

/** Books the time Medimo is keeping. No bot check here: the hold itself was only given out after one. */
export async function bookHeldSlot(ctx: SessionContext, reason: string, meta: RequestMeta): Promise<Booked> {
  const held = await myHeldSlot(ctx.user.id);
  if (!held) return { ok: false, code: 'HOLD_ENDED' };
  return placeVisit(ctx, { doctorId: held.doctorId, slotStart: held.slotStart, reason }, meta);
}

async function placeVisit(ctx: SessionContext, input: { doctorId: string; slotStart: string; reason: string }, meta: RequestMeta): Promise<Booked> {
  if (!razorpayEnabled()) throw new Error('Razorpay is not configured');
  const userId = ctx.user.id;
  const limited = await overLimit(`book:${userId}`, LIMITS.bookingPerPatient);
  if (limited) return limited;
  if (!ctx.user.emailVerifiedAt) return { ok: false, code: 'EMAIL_NOT_VERIFIED' };
  const patient = await db.patientProfile.findFirst({ where: { userId, consents: { some: { withdrawnAt: null } } }, select: { id: true } });
  if (!patient) return { ok: false, code: 'CONSENT_REQUIRED' };
  const patientId = patient.id;

  const [w, fee] = await Promise.all([wantedSlot(db, input.doctorId, input.slotStart), consultationFee()]);
  if (typeof w === 'string') return { ok: false, code: w };
  if (!fee) return { ok: false, code: 'DOCTOR_UNAVAILABLE' };
  const { doctorId, day, slot } = w;
  const tz = env().CLINIC_TZ;
  const doctor = await db.doctorProfile.findUniqueOrThrow({ where: { id: doctorId }, select: { displayName: true, specialty: true } });
  const referred = (await referredTo(userId, [doctor])).length > 0;

  try {
    return await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`patient-booking:${patientId}`}, 0))`;
      await lockDoctorDay(tx, doctorId, day);
      await releaseStaleHolds(tx, { patientId });

      const now = new Date();
      const recent = await tx.visit.findMany({
        where: { patientId, status: LIVE, slotEnd: { gt: new Date(now.getTime() - 86_400_000) } },
        select: { status: true, doctorId: true, slotStart: true },
      });
      const mine = recent.filter((v) => clinicDate(v.slotStart, tz) >= clinicDate(now, tz)); // today's visits and those ahead
      if (mine.some((v) => v.status === 'PENDING_PAYMENT')) return { ok: false, code: 'HOLD_EXISTS' };
      if (mine.some((v) => clinicDate(v.slotStart, tz) === day)) return { ok: false, code: 'SAME_DAY_VISIT' };
      if (!referred && mine.some((v) => v.doctorId !== doctorId)) return { ok: false, code: 'NEEDS_REFERRAL' };
      if (mine.filter((v) => v.slotStart > now).length >= MAX_UPCOMING) return { ok: false, code: 'TOO_MANY_UPCOMING' };

      const problem = await slotProblem(tx, w, userId);
      if (problem) return { ok: false, code: problem };
      // From here the visit keeps the time, so Medimo's hold (this one or another) has done its job.
      // If it was for this same time, the patient was already told when it ends: never end sooner.
      const held = await tx.slotHold.findFirst({ where: { userId, doctorId, slotStart: slot.start }, select: { expiresAt: true } });
      await tx.slotHold.deleteMany({ where: { userId } });

      const visitId = randomUUID();
      const expiresAt = new Date(Math.max(Date.now() + HOLD_MINUTES * 60_000, held?.expiresAt.getTime() ?? 0));
      await tx.visit.create({
        data: {
          id: visitId,
          patientId,
          doctorId,
          slotStart: slot.start,
          slotEnd: slot.end,
          channel: 'ONLINE',
          status: 'PENDING_PAYMENT',
          holdExpiresAt: expiresAt,
          reasonForVisitEnc: encryptField(input.reason, { table: 'visit', column: 'reasonForVisitEnc', rowId: visitId }),
          createdByUserId: userId,
        },
      });
      const { amountMinor, currency } = fee;
      const bill = await tx.bill.create({
        data: {
          visitId,
          patientId,
          currency,
          subtotalMinor: amountMinor,
          items: { create: { serviceId: fee.id, source: 'CLINICAL', description: fee.name, unitPriceMinor: amountMinor } },
        },
        select: { id: true },
      });
      const id = randomUUID();
      await tx.paymentIntent.create({
        data: { id, billId: bill.id, patientUserId: userId, purpose: 'BOOKING_FEE', provider: 'RAZORPAY', amountMinor, currency, providerRef: `${NO_ORDER_YET}${id}`, expiresAt },
      });
      await audit({ action: 'VISIT_HELD', entityType: 'visit', entityId: visitId, actorUserId: userId, patientId, sessionId: ctx.sessionId, details: { intentId: id } }, meta, tx);
      return { ok: true, checkoutUrl: checkoutUrl(id) };
    });
  } catch (e) {
    // Last line of defence: the database itself refuses two visits at one time.
    if (JSON.stringify(e, Object.getOwnPropertyNames(e as object)).includes('visit_no_overlap')) return { ok: false, code: 'SLOT_TAKEN' };
    throw e;
  }
}

/** Back to the checkout, while the patient's visit is still held. */
export async function resumePayment(userId: string, visitId: string): Promise<Booked> {
  const open = await db.paymentIntent.findFirst({
    where: { patientUserId: userId, status: 'CREATED', bill: { visit: { id: visitId, status: 'PENDING_PAYMENT', holdExpiresAt: { gt: new Date() } } } },
    select: { id: true },
  });
  return open ? { ok: true, checkoutUrl: checkoutUrl(open.id) } : { ok: false, code: 'HOLD_ENDED' };
}

// ---------------------------------------------------------------------------- the patient's list
interface MyVisit {
  id: string;
  doctorName: string;
  slotStart: string;
  status: VisitStatus;
  reason: string | null;
}

/** This patient's own visits, newest first. */
export async function listMyVisits(userId: string): Promise<MyVisit[]> {
  const rows = await db.visit.findMany({
    where: { patient: { userId } },
    orderBy: { slotStart: 'desc' },
    take: 100,
    select: { id: true, slotStart: true, status: true, reasonForVisitEnc: true, doctor: { select: { displayName: true } } },
  });
  return rows.map((v) => ({
    id: v.id,
    doctorName: v.doctor.displayName,
    slotStart: v.slotStart.toISOString(),
    status: v.status,
    reason: v.reasonForVisitEnc && decryptField(v.reasonForVisitEnc, { table: 'visit', column: 'reasonForVisitEnc', rowId: v.id }),
  }));
}

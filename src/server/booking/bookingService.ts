import 'server-only';
import { randomUUID } from 'node:crypto';
import type { VisitStatus } from '@/generated/prisma/enums';
import { db, type DbOrTx, type Tx } from '../db';
import { env } from '../env';
import { audit } from '../audit/audit';
import { encryptField } from '../crypto/fieldEncryption';
import type { RequestMeta } from '../http/requestMeta';
import type { SessionContext } from '../auth/session';
import type { ServiceResult } from '../auth/authService';
import { NotFoundError, requireAccess } from '../authz/access';
import { bookableDays, clinicDate, clinicWeek, daySlots, maxUnpaidHolds, type Slot } from '../domain/slots';
import { hit, LIMITS } from '../security/rateLimit';
import { challenge } from '../security/challenge';
import { paymentProvider } from '../payments/provider';
import { staffBusy } from '../staff/client';

// Online booking (DESIGN §3.6 H3, §6.1, §6.2, §8.2, §20.2). A time can be kept in two ways:
//   SlotHold (30 min): Medimo keeps it while a new patient opens the email and signs in;
//   Visit PENDING_PAYMENT (10 min): the patient is at the checkout.
// Both block the time for everyone else and share the unpaid cap.
export const BOOKING_FORM = 'book';
export const HOLD_MINUTES = 10;
export const MEDIMO_HOLD_MINUTES = 30;
const MAX_UPCOMING = 2;
const CONSULT_CODE = 'CONSULT';

export interface DoctorDTO {
  id: string;
  name: string;
  specialty: string;
}

/** Public list: names and specialties of doctors who take bookings. */
export async function listDoctors(): Promise<DoctorDTO[]> {
  const rows = await db.doctorProfile.findMany({ where: { active: true }, orderBy: { displayName: 'asc' }, select: { id: true, displayName: true, specialty: true } });
  return rows.map((d) => ({ id: d.id, name: d.displayName, specialty: d.specialty }));
}

export async function consultationFee(): Promise<{ id: string; name: string; amountMinor: number; currency: string } | null> {
  const s = await db.serviceCatalog.findFirst({ where: { code: CONSULT_CODE, active: true }, select: { id: true, name: true, priceMinor: true, currency: true } });
  return s && { id: s.id, name: s.name, amountMinor: s.priceMinor, currency: s.currency };
}

const overlaps = (s: Slot, v: { slotStart: Date; slotEnd: Date }) => v.slotStart < s.end && v.slotEnd > s.start;

const LIVE = { notIn: ['CANCELLED', 'EXPIRED', 'NO_SHOW'] as VisitStatus[] };

/**
 * This week's days with their free, future slots: { 'YYYY-MM-DD': [ISO start, …] }. `null` = closed (the
 * day or its last slot has passed); `[]` = fully booked. `userId`'s own hold counts as free.
 */
export async function freeSlots(doctorId: string, opts: { userId?: string; leadMinutes?: number } = {}): Promise<Record<string, string[] | null>> {
  const now = new Date();
  const earliest = new Date(now.getTime() + (opts.leadMinutes ?? 0) * 60_000);
  const tz = env().CLINIC_TZ;
  const doctor = await db.doctorProfile.findFirst({ where: { id: doctorId, active: true }, select: { slotMinutes: true, displayName: true, specialty: true } });
  if (!doctor) return {};
  const select = { slotStart: true, slotEnd: true } as const;
  const [visits, holds, atClinic] = await Promise.all([
    db.visit.findMany({
      // A hold that has run out no longer blocks the slot, even before it is marked EXPIRED.
      where: { doctorId, slotEnd: { gt: now }, status: LIVE, NOT: { status: 'PENDING_PAYMENT', holdExpiresAt: { lte: now } } },
      select,
    }),
    db.slotHold.findMany({ where: { doctorId, expiresAt: { gt: now }, ...(opts.userId && { userId: { not: opts.userId } }) }, select }),
    staffBusy(doctor),
  ]);
  const taken = [...visits, ...holds, ...atClinic];
  return Object.fromEntries(
    clinicWeek(now, tz).map((day) => {
      const ahead = daySlots(day, doctor.slotMinutes, tz).filter((s) => s.start > earliest);
      return [day, ahead.length ? ahead.filter((s) => !taken.some((v) => overlaps(s, v))).map((s) => s.start.toISOString()) : null];
    }),
  );
}

/** Free times Medimo offers: only those that leave a new patient the whole hold to sign in and pay. */
export const timesForMedimo = (doctorId: string) => freeSlots(doctorId, { leadMinutes: MEDIMO_HOLD_MINUTES });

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

/** The client names a slot; only one the server generated for this doctor and this week is accepted. */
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
  if (!slot || !bookableDays(now, tz).includes(day)) return 'SLOT_TAKEN';
  return (await staffBusy(doctor)).some((v) => overlaps(slot, v)) ? 'SLOT_TAKEN' : { doctorId, day, grid, slot };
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

/** Lazy release (§6.2): a stale hold never blocks a slot, worker or no worker. */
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

/** Keep a time for an account, replacing any it already had. Throws so the caller's transaction rolls back. */
export async function holdSlot(tx: Tx, userId: string, doctorId: string, slotStart: string): Promise<Date> {
  const w = await requireOpenSlot(tx, userId, doctorId, slotStart);
  const expiresAt = new Date(Math.min(Date.now() + MEDIMO_HOLD_MINUTES * 60_000, w.slot.start.getTime()));
  const data = { doctorId, slotStart: w.slot.start, slotEnd: w.slot.end, expiresAt };
  await tx.slotHold.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  await audit({ action: 'SLOT_HELD', entityType: 'user', entityId: userId, details: { doctorId, via: 'MEDIMO' } }, null, tx);
  return expiresAt;
}

export interface HeldSlotDTO {
  doctorId: string;
  doctorName: string;
  slotStart: string;
  expiresAt: string;
}

/** The time Medimo is keeping for this account, if it has not run out. */
export async function myHeldSlot(userId: string): Promise<HeldSlotDTO | null> {
  const h = await db.slotHold.findFirst({
    where: { userId, expiresAt: { gt: new Date() } },
    select: { doctorId: true, slotStart: true, expiresAt: true, doctor: { select: { displayName: true } } },
  });
  return h && { doctorId: h.doctorId, doctorName: h.doctor.displayName, slotStart: h.slotStart.toISOString(), expiresAt: h.expiresAt.toISOString() };
}

// ---------------------------------------------------------------------------- booking
export async function bookOnline(
  ctx: SessionContext,
  input: { doctorId: string; slotStart: string; reason: string; challengeToken: string | null; honeypot: string | null; binding: string },
  meta: RequestMeta,
): Promise<ServiceResult<{ checkoutUrl: string }>> {
  if (ctx.state !== 'ACTIVE' || ctx.user.role !== 'PATIENT') throw new NotFoundError();
  const lim = await hit(`book:${ctx.user.id}`, LIMITS.bookingPerPatient.limit, LIMITS.bookingPerPatient.windowSec);
  if (!lim.allowed) return { ok: false, code: 'RATE_LIMITED', retryAfterSec: lim.retryAfterSec };
  const ch = await challenge.verify({ formId: BOOKING_FORM, binding: input.binding, token: input.challengeToken, honeypot: input.honeypot });
  if (!ch.ok) return { ok: false, code: 'CHALLENGE_FAILED' };
  return placeVisit(ctx, input, meta);
}

/** Book the time Medimo is keeping. No bot check here: the hold itself was only given out after one. */
export async function bookHeldSlot(ctx: SessionContext, reason: string, meta: RequestMeta): Promise<ServiceResult<{ checkoutUrl: string }>> {
  if (ctx.state !== 'ACTIVE' || ctx.user.role !== 'PATIENT') throw new NotFoundError();
  const lim = await hit(`book:${ctx.user.id}`, LIMITS.bookingPerPatient.limit, LIMITS.bookingPerPatient.windowSec);
  if (!lim.allowed) return { ok: false, code: 'RATE_LIMITED', retryAfterSec: lim.retryAfterSec };
  const held = await myHeldSlot(ctx.user.id);
  if (!held) return { ok: false, code: 'HOLD_ENDED' };
  return placeVisit(ctx, { doctorId: held.doctorId, slotStart: held.slotStart, reason }, meta);
}

async function placeVisit(ctx: SessionContext, input: { doctorId: string; slotStart: string; reason: string }, meta: RequestMeta): Promise<ServiceResult<{ checkoutUrl: string }>> {
  const me = await db.user.findUniqueOrThrow({
    where: { id: ctx.user.id },
    select: {
      emailVerifiedAt: true,
      onlineBookingBlockedUntil: true,
      patientProfile: { select: { id: true, consents: { where: { withdrawnAt: null }, select: { id: true }, take: 1 } } },
    },
  });
  if (!me.emailVerifiedAt) return { ok: false, code: 'EMAIL_NOT_VERIFIED' };
  if (!me.patientProfile?.consents.length) return { ok: false, code: 'CONSENT_REQUIRED' };
  if (me.onlineBookingBlockedUntil && me.onlineBookingBlockedUntil > new Date()) return { ok: false, code: 'BOOKING_BLOCKED' };
  const patientId = me.patientProfile.id;

  const [w, fee] = await Promise.all([wantedSlot(db, input.doctorId, input.slotStart), consultationFee()]);
  if (typeof w === 'string') return { ok: false, code: w };
  if (!fee) return { ok: false, code: 'DOCTOR_UNAVAILABLE' };
  const { doctorId, day, slot } = w;
  const tz = env().CLINIC_TZ;

  try {
    return await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`patient-booking:${patientId}`}, 0))`;
      await lockDoctorDay(tx, doctorId, day);
      await releaseStaleHolds(tx, { patientId });

      const mine = await tx.visit.findMany({
        where: { patientId, status: { in: ['PENDING_PAYMENT', 'BOOKED', 'CONFIRMED'] }, slotStart: { gt: new Date() } },
        select: { status: true, doctorId: true, slotStart: true },
      });
      if (mine.some((v) => v.status === 'PENDING_PAYMENT')) return { ok: false as const, code: 'HOLD_EXISTS' };
      if (mine.length >= MAX_UPCOMING) return { ok: false as const, code: 'TOO_MANY_UPCOMING' };
      if (mine.some((v) => v.doctorId === doctorId && clinicDate(v.slotStart, tz) === day)) return { ok: false as const, code: 'SAME_DAY_VISIT' };

      const problem = await slotProblem(tx, w, ctx.user.id);
      if (problem) return { ok: false as const, code: problem };
      // From here the visit keeps the time, so Medimo's hold (this one or another) has done its job.
      await tx.slotHold.deleteMany({ where: { userId: ctx.user.id } });

      const visitId = randomUUID();
      const holdExpiresAt = new Date(Date.now() + HOLD_MINUTES * 60_000);
      await tx.visit.create({
        data: {
          id: visitId,
          patientId,
          doctorId,
          slotStart: slot.start,
          slotEnd: slot.end,
          channel: 'ONLINE',
          status: 'PENDING_PAYMENT',
          holdExpiresAt,
          reasonForVisitEnc: encryptField(input.reason.trim(), { table: 'visit', column: 'reasonForVisitEnc', rowId: visitId }),
          createdByUserId: ctx.user.id,
        },
      });
      const bill = await tx.bill.create({
        data: {
          visitId,
          patientId,
          currency: fee.currency,
          subtotalMinor: fee.amountMinor,
          items: { create: { serviceId: fee.id, source: 'CLINICAL', description: fee.name, unitPriceMinor: fee.amountMinor } },
        },
        select: { id: true },
      });
      const intent = await createIntent(tx, { billId: bill.id, userId: ctx.user.id, amountMinor: fee.amountMinor, currency: fee.currency, expiresAt: holdExpiresAt });
      await audit({ action: 'VISIT_HELD', entityType: 'visit', entityId: visitId, actorUserId: ctx.user.id, actorRole: 'PATIENT', patientId, sessionId: ctx.sessionId, details: { intentId: intent.id } }, meta, tx);
      return { ok: true as const, checkoutUrl: intent.checkoutUrl };
    });
  } catch (e) {
    // Backstop: the visit_no_overlap exclusion constraint (M1).
    if (JSON.stringify(e, Object.getOwnPropertyNames(e as object)).includes('visit_no_overlap')) return { ok: false, code: 'SLOT_TAKEN' };
    throw e;
  }
}

async function createIntent(tx: Tx, i: { billId: string; userId: string; amountMinor: number; currency: string; expiresAt: Date }) {
  const provider = paymentProvider();
  const id = randomUUID();
  const providerRef = provider.newRef(id);
  await tx.paymentIntent.create({
    data: { id, billId: i.billId, patientUserId: i.userId, purpose: 'BOOKING_FEE', provider: provider.name, amountMinor: i.amountMinor, currency: i.currency, providerRef, expiresAt: i.expiresAt },
  });
  return { id, checkoutUrl: provider.checkoutUrl({ id, providerRef }) };
}

/** Back to the checkout for a visit that is still held: reuses the open intent, or replaces a failed one. */
export async function resumePayment(ctx: SessionContext, visitId: string, meta: RequestMeta): Promise<ServiceResult<{ checkoutUrl: string }>> {
  if (ctx.user.role !== 'PATIENT') throw new NotFoundError();
  const g = await requireAccess(ctx, 'visit:read', visitId, meta);
  const provider = paymentProvider();
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS ok FROM visit WHERE id = ${visitId}::uuid FOR UPDATE`;
    const v = await tx.visit.findUniqueOrThrow({
      where: { id: visitId },
      select: { status: true, holdExpiresAt: true, bill: { select: { id: true, subtotalMinor: true, discountMinor: true, paidMinor: true, currency: true, intents: { where: { status: 'CREATED', provider: provider.name }, select: { id: true, providerRef: true }, take: 1 } } } },
    });
    if (v.status !== 'PENDING_PAYMENT' || !v.bill || !v.holdExpiresAt || v.holdExpiresAt <= new Date()) return { ok: false as const, code: 'HOLD_ENDED' };
    const open = v.bill.intents[0];
    if (open) return { ok: true as const, checkoutUrl: provider.checkoutUrl(open) };
    const intent = await createIntent(tx, { billId: v.bill.id, userId: ctx.user.id, amountMinor: v.bill.subtotalMinor - v.bill.discountMinor - v.bill.paidMinor, currency: v.bill.currency, expiresAt: v.holdExpiresAt });
    await audit({ action: 'PAYMENT_RETRY', entityType: 'visit', entityId: visitId, actorUserId: ctx.user.id, actorRole: 'PATIENT', patientId: g.patientId, sessionId: ctx.sessionId, details: { intentId: intent.id } }, meta, tx);
    return { ok: true as const, checkoutUrl: intent.checkoutUrl };
  });
}

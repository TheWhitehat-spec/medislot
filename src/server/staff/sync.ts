import 'server-only';
import type { VisitStatus } from '@/generated/prisma/enums';
import { db } from '../db';
import { decryptField } from '../crypto/fieldEncryption';
import { logger } from '../log';
import { callStaff, staffLinked } from './client';

// Hands paid bookings to the staff side and brings back where each visit is now. Safe to repeat: the
// staff side knows each visit by its ID. Runs after a payment, when a patient opens their
// appointments, and every 30 seconds in case the staff side was off.

const OPEN: VisitStatus[] = ['BOOKED', 'VITALS_DONE', 'WITH_DOCTOR'];
// Reception may move a visit to a later day; this side still files it under its first time.
const FOLLOW_MS = 14 * 86_400_000;

/** The staff side's stages, as this side's status and what the patient reads. */
const STAGES: Record<string, { status: VisitStatus; label: string }> = {
  confirmed: { status: 'BOOKED', label: 'Booked' },
  waiting: { status: 'VITALS_DONE', label: 'With the nurse' },
  doctor: { status: 'WITH_DOCTOR', label: 'With the doctor' },
  lab: { status: 'WITH_DOCTOR', label: 'At the lab' },
  completed: { status: 'CLOSED', label: 'Completed' },
  needs_slot: { status: 'BOOKED', label: 'Paid. Reception will give you a new time' },
};

interface Progress {
  label: string;
  /** Reception can move a visit, so its time comes from the staff side. */
  slotStart: string;
}

async function syncStaff(patientId?: string): Promise<Map<string, Progress>> {
  const progress = new Map<string, Progress>();
  if (!staffLinked()) return progress;
  const visits = await db.visit.findMany({
    where: { status: { in: OPEN }, slotStart: { gt: new Date(Date.now() - FOLLOW_MS) }, ...(patientId && { patientId }) },
    orderBy: { slotStart: 'desc' },
    take: 200,
    select: {
      id: true,
      status: true,
      slotStart: true,
      reasonForVisitEnc: true,
      doctor: { select: { displayName: true, specialty: true } },
      patient: { select: { mrn: true, fullName: true, dob: true, phone: true } },
      bill: { select: { payments: { where: { intentId: { not: null } }, select: { intentId: true, amountMinor: true, receiptNo: true, receivedAt: true }, take: 1 } } },
    },
  });
  if (!visits.length) return progress;
  const intentIds = visits.flatMap((v) => v.bill?.payments[0]?.intentId ?? []);
  const [intents, booked] = await Promise.all([
    db.paymentIntent.findMany({ where: { id: { in: intentIds } }, select: { id: true, providerRef: true } }),
    // The audit log is where Razorpay's own payment ID is kept.
    db.auditLog.findMany({ where: { action: 'PAYMENT_BOOKED', entityId: { in: intentIds } }, select: { entityId: true, details: true } }),
  ]);
  const orderOf = new Map(intents.map((i) => [i.id, i.providerRef]));
  const paymentOf = new Map(booked.map((b) => [b.entityId, (b.details as { eventId?: string } | null)?.eventId]));

  const sent = visits.flatMap((v) => {
    const paid = v.bill?.payments[0];
    if (!paid?.intentId) return [];
    return {
      ref: v.id,
      start: v.slotStart.toISOString(),
      reason: v.reasonForVisitEnc ? decryptField(v.reasonForVisitEnc, { table: 'visit', column: 'reasonForVisitEnc', rowId: v.id }) : '',
      doctor: { name: v.doctor.displayName, specialty: v.doctor.specialty },
      patient: { id: v.patient.mrn, name: v.patient.fullName, dob: v.patient.dob.toISOString().slice(0, 10), phone: v.patient.phone },
      payment: { amount: Math.round(paid.amountMinor / 100), receipt: paid.receiptNo, order_id: orderOf.get(paid.intentId) ?? null, payment_id: paymentOf.get(paid.intentId) ?? '', paid_at: paid.receivedAt.toISOString() },
    };
  });
  if (!sent.length) return progress;
  const answer = await callStaff<{ visits: Record<string, { status: string; start: string }>; unknown_doctor: string[] }>('/medimo/sync/', { visits: sent });
  if (answer.unknown_doctor.length) logger.error({ visitIds: answer.unknown_doctor }, 'booking not at reception: the doctor is not on the staff side under this name and specialty');

  for (const v of visits) {
    const now = answer.visits[v.id];
    const stage = now && STAGES[now.status];
    if (!stage) continue;
    progress.set(v.id, { label: stage.label, slotStart: now.start });
    if (stage.status !== v.status) await db.visit.updateMany({ where: { id: v.id, status: v.status }, data: { status: stage.status, version: { increment: 1 } } });
  }
  return progress;
}

/** For pages and payments: the staff side being off must never break either. `null` = could not ask. */
export async function syncStaffQuietly(patientId?: string): Promise<Map<string, Progress> | null> {
  try {
    return await syncStaff(patientId);
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.name : 'unknown' }, 'staff side not reached; will try again');
    return null;
  }
}

const timer = globalThis as { medimoStaffTimer?: NodeJS.Timeout };

export function startStaffSync(): void {
  if (!staffLinked()) return;
  clearInterval(timer.medimoStaffTimer);
  timer.medimoStaffTimer = setInterval(() => void syncStaffQuietly(), 30_000);
  timer.medimoStaffTimer.unref();
}

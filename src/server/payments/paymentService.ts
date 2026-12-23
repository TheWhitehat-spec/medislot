import 'server-only';
import { db, type Tx } from '../db';
import { env } from '../env';
import { audit } from '../audit/audit';
import { raiseAlert } from '../audit/alerts';
import type { SessionContext } from '../auth/session';
import { NotFoundError } from '../authz/access';
import { lockDoctorDay } from '../booking/bookingService';
import { clinicDate } from '../domain/slots';
import { clearPendingRequest } from '../medimo/medimoService';
import { sendMail } from '../mail/mailer';
import { notify } from '../notify';
import { syncStaffQuietly } from '../staff/sync';
import { formatMoney, formatWhen } from '@/lib/format';
import type { PaymentEvent } from './provider';

// Only the gateway's own word marks anything paid, never the browser's: a signed webhook (mock, §8.2)
// or the payment as Razorpay reports it to our server (§20.3).

export type EventOutcome = 'BOOKED' | 'PAYMENT_FAILED' | 'DUPLICATE_EVENT' | 'DUPLICATE_PAYMENT' | 'SLOT_LOST' | 'MISMATCH' | 'UNKNOWN_REF' | 'IGNORED';

export async function applyPaymentEvent(provider: string, ev: PaymentEvent): Promise<EventOutcome> {
  const found = await db.paymentIntent.findUnique({
    where: { providerRef: ev.providerRef },
    select: { id: true, provider: true, bill: { select: { id: true, visit: { select: { id: true, doctorId: true, slotStart: true } } } } },
  });
  if (!found || found.provider !== provider) return 'UNKNOWN_REF';
  const visitRef = found.bill.visit;
  const day = clinicDate(visitRef.slotStart, env().CLINIC_TZ);

  const result = await db.$transaction(async (tx) => {
    // Lock order everywhere: doctor-day -> visit -> intent -> bill.
    await lockDoctorDay(tx, visitRef.doctorId, day);
    await tx.$queryRaw`SELECT 1 AS ok FROM visit WHERE id = ${visitRef.id}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 AS ok FROM payment_intent WHERE id = ${found.id}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 AS ok FROM bill WHERE id = ${found.bill.id}::uuid FOR UPDATE`;
    const seen = await tx.webhookEvent.findUnique({ where: { eventId: ev.eventId }, select: { id: true } });
    if (seen) return { outcome: 'DUPLICATE_EVENT' as EventOutcome };

    const r = await settle(tx, found.id, ev);
    await tx.webhookEvent.create({ data: { provider, eventId: ev.eventId, outcome: r.outcome } });
    await audit({ action: `PAYMENT_${r.outcome}`, entityType: 'payment_intent', entityId: found.id, patientId: r.patientId, details: { eventId: ev.eventId, visitId: visitRef.id } }, null, tx);
    return r;
  });

  if (result.outcome === 'BOOKED') await syncStaffQuietly(); // reception sees it now, not in 30 seconds
  if ('receipt' in result && result.receipt) await sendReceipt(result.receipt);
  return result.outcome;
}

interface Receipt {
  to: string;
  receiptNo: string;
  amount: string;
  /** null when the slot was lost and the money goes to the refund queue. */
  when: string | null;
}

async function settle(tx: Tx, intentId: string, ev: PaymentEvent): Promise<{ outcome: EventOutcome; patientId: string; receipt?: Receipt }> {
  const intent = await tx.paymentIntent.findUniqueOrThrow({
    where: { id: intentId },
    select: {
      status: true,
      amountMinor: true,
      currency: true,
      patientUserId: true,
      bill: {
        select: {
          id: true,
          patientId: true,
          subtotalMinor: true,
          discountMinor: true,
          paidMinor: true,
          visit: { select: { id: true, doctorId: true, status: true, slotStart: true, slotEnd: true, patient: { select: { email: true } } } },
        },
      },
    },
  });
  const { bill } = intent;
  const { visit } = bill;
  const patientId = bill.patientId;

  if (ev.amountMinor !== intent.amountMinor || ev.currency !== intent.currency) {
    await raiseAlert({ type: 'PAYMENT_MISMATCH', severity: 'HIGH', subjectUserId: intent.patientUserId, details: { intentId } }, tx);
    return { outcome: 'MISMATCH', patientId };
  }
  if (ev.status === 'FAILED') {
    const r = await tx.paymentIntent.updateMany({ where: { id: intentId, status: 'CREATED' }, data: { status: 'FAILED' } });
    return { outcome: r.count ? 'PAYMENT_FAILED' : 'IGNORED', patientId };
  }

  const receiptNo = await nextReceiptNo(tx);
  const alreadyPaid = intent.status === 'SUCCEEDED' || bill.paidMinor >= bill.subtotalMinor - bill.discountMinor;
  const payment = await tx.payment.create({
    data: { billId: bill.id, method: 'ONLINE', amountMinor: ev.amountMinor, receiptNo, intentId: intent.status === 'SUCCEEDED' ? null : intentId },
    select: { id: true },
  });
  if (intent.status !== 'SUCCEEDED') await tx.paymentIntent.update({ where: { id: intentId }, data: { status: 'SUCCEEDED' } });

  const refundLater = async (cause: 'DUPLICATE' | 'EXPIRED_HOLD') => {
    await tx.overpayment.create({ data: { billId: bill.id, paymentId: payment.id, amountMinor: ev.amountMinor, cause } });
    await raiseAlert({ type: 'OVERPAYMENT', severity: 'MEDIUM', subjectUserId: intent.patientUserId, details: { cause, intentId } }, tx);
  };
  if (alreadyPaid) {
    await refundLater('DUPLICATE');
    return { outcome: 'DUPLICATE_PAYMENT', patientId };
  }

  const amount = formatMoney(ev.amountMinor, ev.currency);
  const to = visit.patient.email;
  // PENDING_PAYMENT still owns its slot. EXPIRED can be revived only if nobody took it (§8.4).
  let bookable = visit.status === 'PENDING_PAYMENT';
  if (visit.status === 'EXPIRED') {
    const clash = await tx.visit.count({
      where: { id: { not: visit.id }, doctorId: visit.doctorId, status: { notIn: ['CANCELLED', 'EXPIRED', 'NO_SHOW'] }, slotStart: { lt: visit.slotEnd }, slotEnd: { gt: visit.slotStart } },
    });
    const held = await tx.slotHold.count({
      where: { userId: { not: intent.patientUserId }, doctorId: visit.doctorId, expiresAt: { gt: new Date() }, slotStart: { lt: visit.slotEnd }, slotEnd: { gt: visit.slotStart } },
    });
    bookable = clash + held === 0;
  }
  if (!bookable) {
    await refundLater('EXPIRED_HOLD');
    await notify(intent.patientUserId, { type: 'PAYMENT_LATE', title: 'Your payment arrived after the slot was released', body: `${amount} is queued for refund (receipt ${receiptNo}). Please pick another time.` }, tx);
    return { outcome: 'SLOT_LOST', patientId, receipt: to ? { to, receiptNo, amount, when: null } : undefined };
  }

  await tx.visit.update({ where: { id: visit.id }, data: { status: 'BOOKED', holdExpiresAt: null, version: { increment: 1 } } });
  const paidMinor = bill.paidMinor + ev.amountMinor;
  await tx.bill.update({
    where: { id: bill.id },
    data: { paidMinor, status: paidMinor >= bill.subtotalMinor - bill.discountMinor ? 'PAID' : 'PARTIALLY_PAID', version: { increment: 1 } },
  });
  await clearPendingRequest(intent.patientUserId, tx);
  const when = formatWhen(visit.slotStart, env().CLINIC_TZ);
  await notify(intent.patientUserId, { type: 'VISIT_BOOKED', title: 'Your appointment is booked', body: `${when}. Receipt ${receiptNo}.` }, tx);
  return { outcome: 'BOOKED', patientId, receipt: to ? { to, receiptNo, amount, when } : undefined };
}

/** Gap-free: the counter row stays locked until the payment commits or rolls back. */
async function nextReceiptNo(tx: Tx): Promise<string> {
  const year = clinicDate(new Date(), env().CLINIC_TZ).slice(0, 4);
  const key = `receipt:${year}`;
  const rows = await tx.$queryRaw<{ v: bigint }[]>`
    INSERT INTO counter ("key", "nextValue") VALUES (${key}, 2)
    ON CONFLICT ("key") DO UPDATE SET "nextValue" = counter."nextValue" + 1
    RETURNING "nextValue" - 1 AS v`;
  return `R${year}-${String(rows[0]!.v).padStart(6, '0')}`;
}

async function sendReceipt(r: Receipt) {
  const test = 'This was a test payment. No real money was taken.';
  await sendMail({
    to: r.to,
    kind: 'NOTICE',
    subject: r.when ? 'Your MediSlot appointment is booked' : 'Your MediSlot payment will be refunded',
    text: r.when
      ? `Your appointment is booked for ${r.when}.\n\nPaid: ${r.amount}\nReceipt: ${r.receiptNo}\n\n${test}\n\nSee it any time: ${env().APP_ORIGIN}/patient`
      : `Your payment of ${r.amount} (receipt ${r.receiptNo}) arrived after your held time was released, and someone else has it now. The payment is queued for refund.\n\n${test}\n\nPick another time: ${env().APP_ORIGIN}/patient/book`,
  });
}

// ---------------------------------------------------------------------------- patient views
export interface IntentDTO {
  intentId: string;
  provider: string;
  visitId: string;
  status: string;
  visitStatus: string;
  amountMinor: number;
  currency: string;
  expiresAt: string;
  doctorName: string;
  slotStart: string;
  receiptNo: string | null;
}

/** One of the caller's own payment intents, by id or provider reference; 404 for anyone else's. */
export async function getMyIntent(ctx: SessionContext, by: { id: string } | { providerRef: string }): Promise<IntentDTO> {
  if (ctx.state !== 'ACTIVE' || ctx.user.role !== 'PATIENT') throw new NotFoundError();
  if ('id' in by && !/^[0-9a-f-]{36}$/i.test(by.id)) throw new NotFoundError();
  const i = await db.paymentIntent.findUnique({
    where: 'id' in by ? { id: by.id } : { providerRef: by.providerRef },
    select: {
      id: true,
      provider: true,
      patientUserId: true,
      status: true,
      amountMinor: true,
      currency: true,
      expiresAt: true,
      bill: { select: { visit: { select: { id: true, status: true, slotStart: true, doctor: { select: { displayName: true } } } } } },
    },
  });
  if (!i || i.patientUserId !== ctx.user.id) throw new NotFoundError();
  const paid = await db.payment.findUnique({ where: { intentId: i.id }, select: { receiptNo: true } });
  const { visit } = i.bill;
  return {
    intentId: i.id,
    provider: i.provider,
    visitId: visit.id,
    status: i.status,
    visitStatus: visit.status,
    amountMinor: i.amountMinor,
    currency: i.currency,
    expiresAt: i.expiresAt.toISOString(),
    doctorName: visit.doctor.displayName,
    slotStart: visit.slotStart.toISOString(),
    receiptNo: paid?.receiptNo ?? null,
  };
}

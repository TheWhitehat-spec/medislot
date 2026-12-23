import 'server-only';
import { db, type Tx } from '../db';
import { env } from '../env';
import { audit } from '../audit/audit';
import { NotFoundError } from '../auth/guards';
import { LIVE, lockDoctorDay } from '../booking/bookingService';
import { clinicDate } from '../domain/slots';
import { logger } from '../log';
import { clearPendingRequest } from '../medimo/medimoService';
import { deliverMail, type Mail } from '../mail/mailer';
import { syncStaffQuietly } from '../staff/sync';
import { formatMoney, formatWhen } from '@/lib/format';

/** A payment as Razorpay reported it to our server. Never the browser's word for it. */
interface PaidOrder {
  orderId: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
}

type Outcome = 'BOOKED' | 'DUPLICATE_PAYMENT' | 'SLOT_LOST' | 'MISMATCH';

/** Records the payment and books the visit. Safe to repeat: each Razorpay payment counts once. */
export async function applyPayment(paid: PaidOrder): Promise<void> {
  const intent = await db.paymentIntent.findUniqueOrThrow({
    where: { providerRef: paid.orderId },
    select: { id: true, billId: true, bill: { select: { visit: { select: { id: true, doctorId: true, slotStart: true } } } } },
  });
  const { visit } = intent.bill;

  const result = await db.$transaction(async (tx) => {
    // Always locked in this order, so two payments can never wait for each other.
    await lockDoctorDay(tx, visit.doctorId, clinicDate(visit.slotStart, env().CLINIC_TZ));
    await tx.$queryRaw`SELECT 1 AS ok FROM visit WHERE id = ${visit.id}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 AS ok FROM payment_intent WHERE id = ${intent.id}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 AS ok FROM bill WHERE id = ${intent.billId}::uuid FOR UPDATE`;
    if (await tx.webhookEvent.findUnique({ where: { eventId: paid.paymentId }, select: { id: true } })) return null;

    const r = await settle(tx, intent.id, paid);
    await tx.webhookEvent.create({ data: { provider: 'RAZORPAY', eventId: paid.paymentId, outcome: r.outcome } });
    await audit({ action: `PAYMENT_${r.outcome}`, entityType: 'payment_intent', entityId: intent.id, patientId: r.patientId, details: { eventId: paid.paymentId, visitId: visit.id } }, null, tx);
    return r;
  });
  if (!result) return;

  if (result.outcome === 'BOOKED') await syncStaffQuietly(); // reception sees it now, not in 30 seconds
  else logger.error({ intentId: intent.id, outcome: result.outcome }, 'money received that did not book a visit');
  if (result.mail) await deliverMail(result.mail);
}

async function settle(tx: Tx, intentId: string, paid: PaidOrder): Promise<{ outcome: Outcome; patientId: string; mail?: Mail }> {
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
          paidMinor: true,
          visit: { select: { id: true, doctorId: true, status: true, slotStart: true, slotEnd: true } },
        },
      },
    },
  });
  const { bill, patientUserId } = intent;
  const { visit } = bill;
  const { patientId } = bill;
  if (paid.amountMinor !== intent.amountMinor || paid.currency !== intent.currency) return { outcome: 'MISMATCH', patientId };

  const again = intent.status === 'SUCCEEDED';
  const receiptNo = await nextReceiptNo(tx);
  const payment = await tx.payment.create({
    data: { billId: bill.id, method: 'ONLINE', amountMinor: paid.amountMinor, receiptNo, intentId: again ? null : intentId },
    select: { id: true },
  });
  const refundLater = (cause: 'DUPLICATE' | 'EXPIRED_HOLD') => tx.overpayment.create({ data: { billId: bill.id, paymentId: payment.id, amountMinor: paid.amountMinor, cause } });
  if (again) {
    await refundLater('DUPLICATE');
    return { outcome: 'DUPLICATE_PAYMENT', patientId };
  }
  await tx.paymentIntent.update({ where: { id: intentId }, data: { status: 'SUCCEEDED' } });

  const { email: to } = await tx.user.findUniqueOrThrow({ where: { id: patientUserId }, select: { email: true } });
  const amount = formatMoney(paid.amountMinor, paid.currency);
  if (!(await timeStillTheirs(tx, visit, patientUserId))) {
    await refundLater('EXPIRED_HOLD');
    return { outcome: 'SLOT_LOST', patientId, mail: refundMail(to, amount, receiptNo) };
  }
  await tx.visit.update({ where: { id: visit.id }, data: { status: 'BOOKED', holdExpiresAt: null, version: { increment: 1 } } });
  await tx.bill.update({ where: { id: bill.id }, data: { paidMinor: bill.paidMinor + paid.amountMinor, status: 'PAID', version: { increment: 1 } } });
  await clearPendingRequest(patientUserId, tx);
  return { outcome: 'BOOKED', patientId, mail: bookedMail(to, amount, receiptNo, formatWhen(visit.slotStart, env().CLINIC_TZ)) };
}

/** An unpaid visit keeps its time. One that ran out gets it back only if nobody has taken it. */
async function timeStillTheirs(tx: Tx, visit: { id: string; doctorId: string; status: string; slotStart: Date; slotEnd: Date }, userId: string): Promise<boolean> {
  if (visit.status !== 'EXPIRED') return visit.status === 'PENDING_PAYMENT';
  const sameTime = { doctorId: visit.doctorId, slotStart: { lt: visit.slotEnd }, slotEnd: { gt: visit.slotStart } };
  const visits = await tx.visit.count({ where: { ...sameTime, id: { not: visit.id }, status: LIVE } });
  const holds = await tx.slotHold.count({ where: { ...sameTime, userId: { not: userId }, expiresAt: { gt: new Date() } } });
  return visits + holds === 0;
}

/** Receipts are numbered without gaps: the counter row is locked until the payment is saved or undone. */
async function nextReceiptNo(tx: Tx): Promise<string> {
  const year = clinicDate(new Date(), env().CLINIC_TZ).slice(0, 4);
  const rows = await tx.$queryRaw<{ v: bigint }[]>`
    INSERT INTO counter ("key", "nextValue") VALUES (${`receipt:${year}`}, 2)
    ON CONFLICT ("key") DO UPDATE SET "nextValue" = counter."nextValue" + 1
    RETURNING "nextValue" - 1 AS v`;
  return `R${year}-${String(rows[0]!.v).padStart(6, '0')}`;
}

const TEST_NOTE = 'This was a test payment. No real money was taken.';

const bookedMail = (to: string, amount: string, receiptNo: string, when: string): Mail => ({
  to,
  subject: 'Your MediSlot appointment is booked',
  text: `Your appointment is booked for ${when}.\n\nPaid: ${amount}\nReceipt: ${receiptNo}\n\n${TEST_NOTE}\n\nSee it any time: ${env().APP_ORIGIN}/patient`,
});

const refundMail = (to: string, amount: string, receiptNo: string): Mail => ({
  to,
  subject: 'Your MediSlot payment will be refunded',
  text: `Your payment of ${amount} (receipt ${receiptNo}) arrived after your held time was released, and someone else has it now. The payment is queued for refund.\n\n${TEST_NOTE}\n\nPick another time: ${env().APP_ORIGIN}/patient/book`,
});

// ---------------------------------------------------------------------------- patient views
interface MyPayment {
  id: string;
  status: string;
  visitStatus: string;
  amountMinor: number;
  currency: string;
  expiresAt: string;
  doctorName: string;
  slotStart: string;
  receiptNo: string | null;
}

/** One of this patient's own payments. Anyone else's is "not found". */
export async function getMyPayment(userId: string, id: string): Promise<MyPayment> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundError();
  const i = await db.paymentIntent.findFirst({
    where: { id, patientUserId: userId },
    select: {
      status: true,
      amountMinor: true,
      currency: true,
      expiresAt: true,
      bill: { select: { visit: { select: { status: true, slotStart: true, doctor: { select: { displayName: true } } } } } },
    },
  });
  if (!i) throw new NotFoundError();
  const paid = await db.payment.findUnique({ where: { intentId: id }, select: { receiptNo: true } });
  const { visit } = i.bill;
  return {
    id,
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

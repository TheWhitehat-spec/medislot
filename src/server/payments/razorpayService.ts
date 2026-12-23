import 'server-only';
import { db } from '../db';
import { razorpayEnabled, razorpayKeys } from '../env';
import { NotFoundError } from '../auth/guards';
import type { Failure, ServiceResult } from '../auth/authService';
import { logger } from '../log';
import { LIMITS, overLimit } from '../security/rateLimit';
import { applyPayment, getMyPayment } from './paymentService';
import { capturePayment, createOrder, GatewayError, NO_ORDER_YET, orderPayments, signatureValid } from './razorpay';

// Razorpay cannot send messages to localhost, so MediSlot asks Razorpay instead. The browser only says
// "look now"; what was paid always comes from Razorpay over our own connection.

export interface RazorpayCheckout {
  keyId: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  secondsLeft: number;
}

const findIntent = (id: string) => db.paymentIntent.findUniqueOrThrow({ where: { id }, select: { status: true, providerRef: true, amountMinor: true, currency: true, expiresAt: true } });

/** The order to pay, created on first use, or `null` if this payment is already settled. */
export async function startRazorpay(userId: string, intentId: string): Promise<ServiceResult<{ checkout: RazorpayCheckout | null }>> {
  const refused = await checkRequest(userId, intentId);
  if (refused) return refused;
  try {
    // They may have paid and closed the page: never ask for the money twice.
    await syncRazorpay(intentId);
    const i = await findIntent(intentId);
    if (i.status === 'SUCCEEDED') return { ok: true, checkout: null };
    const secondsLeft = Math.floor((i.expiresAt.getTime() - Date.now()) / 1000);
    if (i.status !== 'CREATED' || secondsLeft < 1) return { ok: false, code: 'HOLD_ENDED' };

    let orderId = i.providerRef;
    if (orderId.startsWith(NO_ORDER_YET)) {
      const created = await createOrder({ intentId, amountMinor: i.amountMinor, currency: i.currency });
      // Two tabs at once: the first order saved wins, and both tabs use it.
      await db.paymentIntent.updateMany({ where: { id: intentId, providerRef: orderId }, data: { providerRef: created } });
      orderId = (await findIntent(intentId)).providerRef;
    }
    return { ok: true, checkout: { keyId: razorpayKeys().keyId, orderId, amountMinor: i.amountMinor, currency: i.currency, secondsLeft } };
  } catch (e) {
    return gatewayDown(e);
  }
}

/** The checkout says it is paid. Check its signature, then ask Razorpay. */
export async function confirmRazorpay(userId: string, i: { intentId: string; paymentId: string; signature: string }): Promise<ServiceResult> {
  const refused = await checkRequest(userId, i.intentId);
  if (refused) return refused;
  const { providerRef } = await findIntent(i.intentId);
  if (!signatureValid(providerRef, i.paymentId, i.signature)) {
    logger.warn({ intentId: i.intentId }, 'razorpay confirmation rejected: bad signature');
    return { ok: false, code: 'PAYMENT_UNVERIFIED' };
  }
  try {
    await syncRazorpay(i.intentId);
    return { ok: true };
  } catch (e) {
    return gatewayDown(e);
  }
}

/** Books the visit if Razorpay says this order is paid. */
async function syncRazorpay(intentId: string): Promise<void> {
  const { status, providerRef: orderId, amountMinor, currency } = await findIntent(intentId);
  if (status === 'SUCCEEDED' || orderId.startsWith(NO_ORDER_YET)) return;
  for (let p of await orderPayments(orderId)) {
    // Authorised only: the bank has reserved the money, and it goes back unless it is captured.
    if (p.status === 'authorized' && p.amount === amountMinor && p.currency === currency) p = await capturePayment(p);
    if (p.status === 'captured') await applyPayment({ orderId, paymentId: p.id, amountMinor: p.amount, currency: p.currency });
  }
}

/** For pages that wait or list: a problem at Razorpay never breaks the page. */
async function syncQuietly(intentId: string): Promise<void> {
  try {
    if (!(await overLimit(`rzplookup:${intentId}`, LIMITS.razorpayLookupPerIntent))) await syncRazorpay(intentId);
  } catch (e) {
    logger.warn({ intentId, err: e instanceof Error ? e.name : 'unknown' }, 'razorpay lookup failed');
  }
}

/** Looks up one payment this patient is waiting for. */
export async function checkPayment(intentId: string): Promise<void> {
  if (razorpayEnabled()) await syncQuietly(intentId);
}

/** Looks up what this patient left unfinished in the last day: they may have paid and closed the page. */
export async function checkUnfinishedPayments(userId: string): Promise<void> {
  if (!razorpayEnabled()) return;
  const open = await db.paymentIntent.findMany({
    where: { patientUserId: userId, status: { in: ['CREATED', 'EXPIRED'] }, providerRef: { startsWith: 'order_' }, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
    select: { id: true },
    orderBy: { createdAt: 'desc' },
    take: 3,
  });
  await Promise.all(open.map((i) => syncQuietly(i.id)));
}

/** The payment must be this patient's own, and they may not hammer Razorpay through us. */
async function checkRequest(userId: string, intentId: string): Promise<Failure | null> {
  if (!razorpayEnabled()) throw new NotFoundError();
  await getMyPayment(userId, intentId);
  return overLimit(`rzp:${userId}`, LIMITS.razorpayPerPatient);
}

function gatewayDown(e: unknown): Failure {
  if (!(e instanceof GatewayError)) throw e;
  logger.error({ status: e.status }, 'razorpay request failed');
  return { ok: false, code: 'GATEWAY_DOWN' };
}

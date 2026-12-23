import 'server-only';
import { db } from '../db';
import { razorpayEnabled, razorpayKeys } from '../env';
import type { ServiceResult } from '../auth/authService';
import type { SessionContext } from '../auth/session';
import { NotFoundError } from '../authz/access';
import { logger } from '../log';
import { hit, LIMITS } from '../security/rateLimit';
import { applyPaymentEvent, getMyIntent } from './paymentService';
import { NO_ORDER_YET } from './provider';
import { capturePayment, createOrder, GatewayError, orderPayments, signatureValid } from './razorpay';

// Razorpay cannot send webhooks to localhost, so MediSlot asks Razorpay instead (DESIGN §20.3). The
// browser only says "look now"; what was paid always comes from Razorpay's API over our own connection.

export interface RazorpayCheckout {
  keyId: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  secondsLeft: number;
}

/** The order to pay, created on first use, or `null` if this payment is already settled. */
export async function startRazorpay(ctx: SessionContext, intentId: string): Promise<ServiceResult<{ checkout: RazorpayCheckout | null }>> {
  const mine = await ownIntent(ctx, intentId);
  try {
    // They may have paid and closed the page: never ask for the money twice.
    await syncRazorpay(intentId);
    const i = await db.paymentIntent.findUniqueOrThrow({ where: { id: mine.intentId }, select: { status: true, providerRef: true, amountMinor: true, currency: true, expiresAt: true } });
    if (i.status === 'SUCCEEDED') return { ok: true, checkout: null };
    const secondsLeft = Math.floor((i.expiresAt.getTime() - Date.now()) / 1000);
    if (i.status !== 'CREATED' || secondsLeft < 1) return { ok: false, code: 'HOLD_ENDED' };

    let orderId = i.providerRef;
    if (orderId.startsWith(NO_ORDER_YET)) {
      const created = await createOrder({ intentId, amountMinor: i.amountMinor, currency: i.currency });
      // Two tabs at once: the first order saved wins, and both tabs use it.
      await db.paymentIntent.updateMany({ where: { id: intentId, providerRef: orderId }, data: { providerRef: created } });
      orderId = (await db.paymentIntent.findUniqueOrThrow({ where: { id: intentId }, select: { providerRef: true } })).providerRef;
    }
    return { ok: true, checkout: { keyId: razorpayKeys().keyId, orderId, amountMinor: i.amountMinor, currency: i.currency, secondsLeft } };
  } catch (e) {
    return gatewayDown(e);
  }
}

/** The checkout says it is paid. Check its signature, then ask Razorpay. */
export async function confirmRazorpay(ctx: SessionContext, i: { intentId: string; paymentId: string; signature: string }): Promise<ServiceResult<object>> {
  await ownIntent(ctx, i.intentId);
  const { providerRef } = await db.paymentIntent.findUniqueOrThrow({ where: { id: i.intentId }, select: { providerRef: true } });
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

/** Books the visit if Razorpay says this order is paid. Safe to repeat: each payment counts once. */
export async function syncRazorpay(intentId: string): Promise<void> {
  if (!razorpayEnabled()) return;
  const i = await db.paymentIntent.findUnique({ where: { id: intentId }, select: { provider: true, providerRef: true, status: true, amountMinor: true, currency: true } });
  if (i?.provider !== 'RAZORPAY' || i.providerRef.startsWith(NO_ORDER_YET) || !['CREATED', 'EXPIRED'].includes(i.status)) return;
  for (let p of await orderPayments(i.providerRef)) {
    if (p.order_id !== i.providerRef) continue;
    // Authorised only: the bank has reserved the money, and it goes back unless it is captured.
    if (p.status === 'authorized' && p.amount === i.amountMinor && p.currency === i.currency) p = await capturePayment(p);
    if (p.status !== 'captured') continue;
    await applyPaymentEvent('RAZORPAY', { eventId: p.id, providerRef: i.providerRef, status: 'SUCCEEDED', amountMinor: p.amount, currency: p.currency });
  }
}

/** For pages that wait or list: looks up unfinished payments, but a Razorpay problem never breaks the page. */
export async function syncQuietly(where: { intentId: string } | { userId: string }): Promise<void> {
  if (!razorpayEnabled()) return;
  const ids =
    'intentId' in where
      ? [where.intentId]
      : (
          await db.paymentIntent.findMany({
            where: { patientUserId: where.userId, provider: 'RAZORPAY', status: { in: ['CREATED', 'EXPIRED'] }, providerRef: { startsWith: 'order_' }, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
            select: { id: true },
            orderBy: { createdAt: 'desc' },
            take: 3,
          })
        ).map((r) => r.id);
  await Promise.all(
    ids.map(async (id) => {
      try {
        const { limit, windowSec } = LIMITS.razorpayLookupPerIntent;
        if ((await hit(`rzplookup:${id}`, limit, windowSec)).allowed) await syncRazorpay(id);
      } catch (e) {
        logger.warn({ intentId: id, err: e instanceof Error ? e.name : 'unknown' }, 'razorpay lookup failed');
      }
    }),
  );
}

async function ownIntent(ctx: SessionContext, intentId: string) {
  if (!razorpayEnabled()) throw new NotFoundError();
  const mine = await getMyIntent(ctx, { id: intentId });
  if (mine.provider !== 'RAZORPAY') throw new NotFoundError();
  return mine;
}

function gatewayDown(e: unknown): { ok: false; code: string } {
  if (!(e instanceof GatewayError)) throw e;
  logger.error({ status: e.status }, 'razorpay request failed');
  return { ok: false, code: 'GATEWAY_DOWN' };
}

import 'server-only';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { razorpayKeys } from '../env';
import { hmacSha256Hex, safeEqual } from '../crypto/tokens';

// The few Razorpay calls MediSlot needs. Nothing here decides whether a visit is booked.

const API = 'https://api.razorpay.com/v1';

export class GatewayError extends Error {
  constructor(readonly status: number) {
    super(`Razorpay request failed (${status || 'network'})`);
    this.name = 'GatewayError';
  }
}

const Order = z.object({ id: z.string().startsWith('order_') });
const Payment = z.object({ id: z.string().startsWith('pay_'), amount: z.number().int(), currency: z.string(), status: z.string(), order_id: z.string().nullable() });
export type RazorpayPayment = z.infer<typeof Payment>;

async function call<T>(schema: z.ZodType<T>, path: string, body?: object): Promise<T> {
  const { keyId, keySecret } = razorpayKeys();
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new GatewayError(0);
  }
  if (!res.ok) throw new GatewayError(res.status);
  const parsed = schema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new GatewayError(res.status);
  return parsed.data;
}

/** Razorpay learns the amount and our payment ID: never a name, a doctor or a medical concern. */
export async function createOrder(i: { intentId: string; amountMinor: number; currency: string }): Promise<string> {
  // Razorpay refuses a repeated receipt, so a retry after a lost reply needs a fresh ending (max 40 characters).
  const receipt = `${i.intentId.replaceAll('-', '')}-${randomBytes(3).toString('hex')}`;
  return (await call(Order, '/orders', { amount: i.amountMinor, currency: i.currency, receipt })).id;
}

export const orderPayments = async (orderId: string): Promise<RazorpayPayment[]> => (await call(z.object({ items: z.array(Payment) }), `/orders/${encodeURIComponent(orderId)}/payments`)).items;

/** Needed only when the Razorpay account does not capture automatically. */
export const capturePayment = (p: RazorpayPayment) => call(Payment, `/payments/${encodeURIComponent(p.id)}/capture`, { amount: p.amount, currency: p.currency });

export const signatureValid = (orderId: string, paymentId: string, signature: string) => safeEqual(signature, hmacSha256Hex(razorpayKeys().keySecret, `${orderId}|${paymentId}`));

import 'server-only';
import { razorpayEnabled } from '../env';

export interface PaymentEvent {
  eventId: string;
  providerRef: string;
  status: 'SUCCEEDED' | 'FAILED';
  amountMinor: number;
  currency: string;
}

export interface PaymentProvider {
  readonly name: 'RAZORPAY';
  /** Runs inside the booking transaction, so it must not call the gateway. */
  newRef(intentId: string): string;
  checkoutUrl(intent: { id: string; providerRef: string }): string;
}

/** Placeholder until the patient opens the checkout and a Razorpay order exists. */
export const NO_ORDER_YET = 'rzp_new_';
const razorpay: PaymentProvider = {
  name: 'RAZORPAY',
  newRef: (intentId) => `${NO_ORDER_YET}${intentId}`,
  checkoutUrl: ({ id }) => `/patient/checkout/${id}`,
};

export function paymentProvider(): PaymentProvider {
  if (!razorpayEnabled()) throw new Error('Razorpay is not configured');
  return razorpay;
}

import { notFound } from 'next/navigation';
import { NotFoundError } from '@/server/auth/guards';
import { getMyPayment } from '@/server/payments/paymentService';

/** The patient's payment for a page, or the 404 page when it is not theirs. */
export function paymentOr404(userId: string, id: string) {
  return getMyPayment(userId, id).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
}

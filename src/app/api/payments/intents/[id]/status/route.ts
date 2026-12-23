import { NextResponse } from 'next/server';
import { AuthError, NotFoundError, requireSession } from '@/server/auth/guards';
import { getMyPayment } from '@/server/payments/paymentService';
import { checkPayment } from '@/server/payments/razorpayService';

const json = (status: number, body: object) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** The result page asks this every two seconds while a payment is being confirmed. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user } = await requireSession();
    const { id } = await params;
    let payment = await getMyPayment(user.id, id);
    if (payment.status === 'CREATED') {
      await checkPayment(id);
      payment = await getMyPayment(user.id, id);
    }
    return json(200, { status: payment.status });
  } catch (e) {
    if (e instanceof AuthError) return json(401, { error: 'SIGN_IN' });
    if (e instanceof NotFoundError) return json(404, { error: 'NOT_FOUND' });
    throw e;
  }
}

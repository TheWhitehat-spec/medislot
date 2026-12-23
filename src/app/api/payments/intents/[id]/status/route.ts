import { NextResponse } from 'next/server';
import { AuthError, requireRole, requireSession } from '@/server/auth/guards';
import { getMyIntent } from '@/server/payments/paymentService';
import { syncQuietly } from '@/server/payments/razorpayService';

const json = (status: number, body: object) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** The return page polls this; it reads the database, never the redirect (DESIGN §8.2). */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireSession();
    requireRole(ctx, ['PATIENT']);
    const by = { id: (await params).id };
    let i = await getMyIntent(ctx, by);
    if (i.status === 'CREATED' && i.provider === 'RAZORPAY') {
      await syncQuietly({ intentId: i.intentId });
      i = await getMyIntent(ctx, by);
    }
    return json(200, { status: i.status, visitStatus: i.visitStatus });
  } catch (e) {
    return e instanceof AuthError ? json(401, { error: 'SIGN_IN' }) : json(404, { error: 'NOT_FOUND' });
  }
}

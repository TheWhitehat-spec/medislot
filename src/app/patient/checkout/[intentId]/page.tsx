import { notFound, redirect } from 'next/navigation';
import { RoleArea } from '@/components/AppShell';
import { RazorpayCheckout } from '@/components/RazorpayCheckout';
import { NotFoundError } from '@/server/authz/access';
import type { SessionContext } from '@/server/auth/session';
import { env, razorpayEnabled } from '@/server/env';
import { getMyIntent } from '@/server/payments/paymentService';
import { formatMoney, formatTime, formatWhen } from '@/lib/format';

/** Opens Razorpay's test checkout. src/proxy.ts and next.config.ts relax the security headers for this path only. */
export default async function CheckoutPage({ params }: { params: Promise<{ intentId: string }> }) {
  if (!razorpayEnabled()) notFound();
  const { intentId } = await params;
  return (
    <RoleArea roles={['PATIENT']} title="Pay for your visit">
      {(ctx) => <Checkout ctx={ctx} intentId={intentId} />}
    </RoleArea>
  );
}

async function Checkout({ ctx, intentId }: { ctx: SessionContext; intentId: string }) {
  const intent = await getMyIntent(ctx, { id: intentId }).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  if (intent.provider !== 'RAZORPAY') notFound();
  if (intent.status !== 'CREATED') redirect(`/patient/pay/${intent.intentId}`);
  const tz = env().CLINIC_TZ;
  const amount = formatMoney(intent.amountMinor, intent.currency);
  return (
    <div className="max-w-lg">
      <p className="testmode">Test payment. No real money will be taken.</p>
      <div className="card grid gap-4">
        <div>
          <p className="muted">Consultation fee</p>
          <p className="amount">{amount}</p>
        </div>
        <p>
          <strong>{intent.doctorName}</strong>
          <br />
          {formatWhen(intent.slotStart, tz)}
          <br />
          <span className="muted">Held for you until {formatTime(intent.expiresAt, tz)}</span>
        </p>
        <RazorpayCheckout intentId={intent.intentId} amount={amount} />
        <p className="muted">
          Use a test card, not your own: <strong>4100 2800 0000 1007</strong>, any future date and any CVV. Then press <strong>Success</strong> on the test bank’s page.
        </p>
      </div>
    </div>
  );
}

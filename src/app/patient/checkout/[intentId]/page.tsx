import { notFound, redirect } from 'next/navigation';
import { PatientArea } from '@/components/PatientArea';
import { RazorpayCheckout } from '@/components/RazorpayCheckout';
import { env, razorpayEnabled } from '@/server/env';
import { paymentOr404 } from '../../payment';
import { formatMoney, formatTime, formatWhen } from '@/lib/format';

/** Opens Razorpay's test checkout. src/proxy.ts and next.config.ts relax the security headers for this path only. */
export default async function CheckoutPage({ params }: { params: Promise<{ intentId: string }> }) {
  if (!razorpayEnabled()) notFound();
  const { intentId } = await params;
  return (
    <PatientArea title="Pay for your visit">
      {(ctx) => <Checkout userId={ctx.user.id} intentId={intentId} />}
    </PatientArea>
  );
}

async function Checkout({ userId, intentId }: { userId: string; intentId: string }) {
  const p = await paymentOr404(userId, intentId);
  if (p.status !== 'CREATED') redirect(`/patient/pay/${p.id}`);
  const tz = env().CLINIC_TZ;
  const amount = formatMoney(p.amountMinor, p.currency);
  return (
    <div className="max-w-lg">
      <p className="testmode">Test payment. No real money will be taken.</p>
      <div className="card grid gap-4">
        <div>
          <p className="muted">Consultation fee</p>
          <p className="amount">{amount}</p>
        </div>
        <p>
          <strong>{p.doctorName}</strong>
          <br />
          {formatWhen(p.slotStart, tz)}
          <br />
          <span className="muted">Held for you until {formatTime(p.expiresAt, tz)}</span>
        </p>
        <RazorpayCheckout intentId={p.id} amount={amount} />
        <p className="muted">
          Use a test card, not your own: <strong>4100 2800 0000 1007</strong>, any future date and any CVV. Then press <strong>Success</strong> on the test bank’s page.
        </p>
      </div>
    </div>
  );
}

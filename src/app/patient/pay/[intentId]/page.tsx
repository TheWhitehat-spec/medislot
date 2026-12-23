import Link from 'next/link';
import { Helper } from '@/components/medimo/Helper';
import { PatientArea } from '@/components/PatientArea';
import { PaymentWatcher } from '@/components/PaymentWatcher';
import { env } from '@/server/env';
import { paymentOr404 } from '../../payment';
import { formatMoney, formatWhen } from '@/lib/format';

export default async function PaymentResultPage({ params }: { params: Promise<{ intentId: string }> }) {
  const { intentId } = await params;
  return (
    <PatientArea title="Your payment">
      {(ctx) => <Result userId={ctx.user.id} intentId={intentId} />}
    </PatientArea>
  );
}

async function Result({ userId, intentId }: { userId: string; intentId: string }) {
  const i = await paymentOr404(userId, intentId);
  const amount = formatMoney(i.amountMinor, i.currency);
  const when = formatWhen(i.slotStart, env().CLINIC_TZ);

  if (i.status === 'SUCCEEDED' && i.visitStatus !== 'EXPIRED') {
    return (
      <div className="max-w-xl">
        <Helper title="You’re booked!" mood="happy">
          {i.doctorName} will see you on {when}.
        </Helper>
        <div className="card grid gap-3">
          <p className="amount">{amount}</p>
          <p>
            Paid. Receipt <strong>{i.receiptNo}</strong>
            <br />
            <span className="muted">This was a test payment. No real money was taken.</span>
          </p>
          <Link href="/patient" className="btn">
            See my appointments
          </Link>
        </div>
      </div>
    );
  }
  if (i.status === 'SUCCEEDED') {
    return (
      <div className="card max-w-xl">
        <p className="mb-4">
          Your payment of {amount} (receipt {i.receiptNo}) arrived after we released your time, and someone else has it now. The payment is queued for refund.
        </p>
        <Link href="/patient/book" className="btn">
          Pick another time
        </Link>
      </div>
    );
  }
  if (i.status === 'CREATED') {
    return (
      <div className="card max-w-xl">
        <PaymentWatcher intentId={i.id} />
      </div>
    );
  }
  return (
    <div className="card max-w-xl">
      <p className="mb-4">The payment was not finished in time. We’ve released the time you were holding.</p>
      <Link href="/patient/book" className="btn">
        Pick another time
      </Link>
    </div>
  );
}

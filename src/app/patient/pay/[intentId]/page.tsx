import Link from 'next/link';
import { notFound } from 'next/navigation';
import { resumePaymentAction } from '@/app/actions/booking';
import { RoleArea } from '@/components/AppShell';
import { ActionForm } from '@/components/forms';
import { Helper } from '@/components/medimo/Helper';
import { PaymentWatcher } from '@/components/PaymentWatcher';
import { NotFoundError } from '@/server/authz/access';
import type { SessionContext } from '@/server/auth/session';
import { env } from '@/server/env';
import { getMyIntent } from '@/server/payments/paymentService';
import { formatMoney, formatWhen } from '@/lib/format';

export default async function PaymentResultPage({ params }: { params: Promise<{ intentId: string }> }) {
  const { intentId } = await params;
  return (
    <RoleArea roles={['PATIENT']} title="Your payment">
      {(ctx) => <Result ctx={ctx} intentId={intentId} />}
    </RoleArea>
  );
}

async function Result({ ctx, intentId }: { ctx: SessionContext; intentId: string }) {
  const i = await getMyIntent(ctx, { id: intentId }).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  const amount = formatMoney(i.amountMinor, i.currency);
  const when = formatWhen(i.slotStart, env().CLINIC_TZ);

  if (i.status === 'SUCCEEDED' && !['EXPIRED', 'CANCELLED', 'PENDING_PAYMENT'].includes(i.visitStatus)) {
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
        <PaymentWatcher intentId={i.intentId} />
      </div>
    );
  }
  const held = i.visitStatus === 'PENDING_PAYMENT';
  return (
    <div className="card max-w-xl">
      <p className="mb-4">
        {i.status === 'FAILED' ? 'The payment was declined, so nothing was taken.' : 'The payment was not finished in time.'}{' '}
        {held ? `Your time on ${when} is still held for a few minutes.` : 'We’ve released the time you were holding.'}
      </p>
      {held ? (
        <ActionForm action={resumePaymentAction} submit="Try paying again">
          <input type="hidden" name="visitId" value={i.visitId} />
        </ActionForm>
      ) : (
        <Link href="/patient/book" className="btn">
          Pick another time
        </Link>
      )}
    </div>
  );
}

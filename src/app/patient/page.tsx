import Link from 'next/link';
import { resumePaymentAction } from '@/app/actions/booking';
import { RoleArea } from '@/components/AppShell';
import { ActionForm } from '@/components/forms';
import { Helper } from '@/components/medimo/Helper';
import type { SessionContext } from '@/server/auth/session';
import { myHeldSlot } from '@/server/booking/bookingService';
import { listMyVisits } from '@/server/dal/care';
import { db } from '@/server/db';
import { env } from '@/server/env';
import { pendingRequest } from '@/server/medimo/medimoService';
import { syncQuietly } from '@/server/payments/razorpayService';
import { staffLinked } from '@/server/staff/client';
import { syncStaffQuietly } from '@/server/staff/sync';
import { formatTime, formatWhen } from '@/lib/format';

export default async function PatientHome({ searchParams }: { searchParams: Promise<{ records?: string | string[] }> }) {
  const later = (await searchParams).records === 'later';
  return (
    <RoleArea roles={['PATIENT']} title="My appointments">
      {(ctx) => <Appointments ctx={ctx} recordsLater={later} />}
    </RoleArea>
  );
}

const STATUS: Record<string, string> = {
  PENDING_PAYMENT: 'Waiting for payment',
  BOOKED: 'Booked',
  CONFIRMED: 'Checked in',
  VITALS_DONE: 'With the nurse',
  WITH_DOCTOR: 'With the doctor',
  BILLING: 'At billing',
  CLOSED: 'Completed',
  CANCELLED: 'Cancelled',
  NO_SHOW: 'Missed',
  EXPIRED: 'Not paid in time',
};
const OVER = ['CLOSED', 'CANCELLED', 'NO_SHOW', 'EXPIRED'];

async function Appointments({ ctx, recordsLater }: { ctx: SessionContext; recordsLater: boolean }) {
  // Paid, then closed the page? Pick that up before showing the list.
  await syncQuietly({ userId: ctx.user.id });
  const me = staffLinked() ? await db.patientProfile.findUnique({ where: { userId: ctx.user.id }, select: { id: true } }) : null;
  const progress = me && (await syncStaffQuietly(me.id));
  const [visits, request, held] = await Promise.all([listMyVisits(ctx), pendingRequest(ctx.user.id), myHeldSlot(ctx.user.id)]);
  const tz = env().CLINIC_TZ;
  const seen = !!me && visits.some((v) => !['PENDING_PAYMENT', 'EXPIRED'].includes(v.status));
  const waiting = visits.some((v) => v.status === 'PENDING_PAYMENT');
  return (
    <>
      {!ctx.user.emailVerifiedAt && (
        <p className="notice">
          Verify your email before booking. <Link className="link" href="/verify-email">Resend the link</Link>
        </p>
      )}
      {held && (
        <Helper title={`I’m holding ${formatWhen(held.slotStart, tz)} with ${held.doctorName}`}>Pay before {formatTime(held.expiresAt, tz)} to confirm it.</Helper>
      )}
      {request && !held && !waiting && (
        <Helper title={`You haven’t picked a time with ${request.doctorName} yet`}>I kept your details. It takes about a minute.</Helper>
      )}
      {recordsLater && <p className="notice">Your record and bills can’t be opened right now. Please try again in a few minutes.</p>}
      <p className="mb-6 flex flex-wrap gap-3">
        <Link href="/patient/book" className="btn">
          {held ? 'Pay to confirm' : request ? 'Pick a time' : 'Book a visit'}
        </Link>
        {/* Plain links: these leave Medimo for the staff side, and must not be opened ahead of a click. */}
        {seen && (
          <>
            <a href="/patient/records" className="btn btn-secondary">
              Medical record
            </a>
            <a href="/patient/records?page=bills" className="btn btn-secondary">
              Bills
            </a>
          </>
        )}
      </p>
      {visits.length === 0 && <p className="muted">No appointments yet. Your bookings will show up here.</p>}
      <ul className="grid gap-3">
        {visits.map((v) => (
          <li key={v.visitId} className="card visit">
            <div>
              <h3>{v.doctorName}</h3>
              <p>{formatWhen(progress?.get(v.visitId)?.slotStart ?? v.slotStart, tz)}</p>
              {v.reasonForVisit && <p className="muted">{v.reasonForVisit}</p>}
            </div>
            <div className="grid justify-items-end gap-2">
              <span className={`status ${OVER.includes(v.status) ? 'status--off' : ''}`}>{progress?.get(v.visitId)?.label ?? STATUS[v.status] ?? v.status}</span>
              {v.status === 'PENDING_PAYMENT' && (
                <ActionForm action={resumePaymentAction} submit="Finish paying">
                  <input type="hidden" name="visitId" value={v.visitId} />
                </ActionForm>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

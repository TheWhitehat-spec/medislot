import Link from 'next/link';
import { cookies } from 'next/headers';
import { bookHeldAction } from '@/app/actions/booking';
import { RoleArea } from '@/components/AppShell';
import { BookingForm } from '@/components/BookingForm';
import { ActionForm } from '@/components/forms';
import { Helper } from '@/components/medimo/Helper';
import { BOOKING_FORM, consultationFee, freeSlots, listDoctors, myHeldSlot } from '@/server/booking/bookingService';
import { env } from '@/server/env';
import { pendingRequest } from '@/server/medimo/medimoService';
import { challenge } from '@/server/security/challenge';
import { HOURS_TEXT } from '@/lib/clinic';
import { PRE_SESSION_COOKIE } from '@/lib/constants';
import { formatMoney, formatTime, formatWhen } from '@/lib/format';

export default async function BookPage({ searchParams }: { searchParams: Promise<{ doctor?: string | string[]; change?: string | string[] }> }) {
  const { doctor, change } = await searchParams;
  return (
    <RoleArea roles={['PATIENT']} title="Book a visit">
      {(ctx) => <Booking userId={ctx.user.id} verified={!!ctx.user.emailVerifiedAt} wanted={typeof doctor === 'string' ? doctor : null} changing={!!(doctor || change)} />}
    </RoleArea>
  );
}

async function Booking({ userId, verified, wanted, changing }: { userId: string; verified: boolean; wanted: string | null; changing: boolean }) {
  if (!verified) {
    return (
      <p className="notice">
        Verify your email before booking. <Link className="link" href="/verify-email">Resend the link</Link>
      </p>
    );
  }
  const [doctors, request, fee, held] = await Promise.all([listDoctors(), pendingRequest(userId), consultationFee(), myHeldSlot(userId)]);
  const tz = env().CLINIC_TZ;
  const chosen = doctors.find((d) => d.id === wanted) ?? doctors.find((d) => d.id === request?.doctorId) ?? doctors[0];
  if (!chosen || !fee) return <p className="notice">No doctors are taking online bookings right now. Please call the front desk.</p>;
  if (held && !changing) {
    return (
      <>
        <Helper title={formatWhen(held.slotStart, tz)} mood="happy">
          I’m holding this time with {held.doctorName} until {formatTime(held.expiresAt, tz)}. Pay before then to confirm your appointment.
        </Helper>
        <div className="card">
          <ActionForm action={bookHeldAction} submit={`Continue to pay ${formatMoney(fee.amountMinor, fee.currency)}`}>
            <div className="field">
              <label htmlFor="reason">What should the doctor know?</label>
              <textarea id="reason" name="reason" rows={3} minLength={3} maxLength={500} required defaultValue={request?.reason ?? ''} />
            </div>
          </ActionForm>
        </div>
        <p className="mt-4">
          <Link className="link" href="/patient/book?change=1">
            Choose a different time or doctor
          </Link>
        </p>
      </>
    );
  }
  const slotsByDay = await freeSlots(chosen.id, { userId });
  const open = Object.values(slotsByDay).some((d) => d?.length);
  const binding = (await cookies()).get(PRE_SESSION_COOKIE)?.value ?? '';
  return (
    <>
      {request && !held && (
        <Helper title={`You asked to see ${request.doctorName}`}>I’ve filled in what you told me. Pick a time this week and pay to confirm it.</Helper>
      )}
      <section className="book-section">
        <h2>Doctor</h2>
        <ul className="doctors">
          {doctors.map((d) => (
            <li key={d.id}>
              <Link href={`/patient/book?doctor=${d.id}`} className="doctor" aria-current={d.id === chosen.id ? 'true' : undefined} scroll={false}>
                <strong>{d.name}</strong>
                <span>{d.specialty}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
      {open ? (
        <BookingForm
          key={chosen.id}
          doctorId={chosen.id}
          slotsByDay={slotsByDay}
          reason={request?.reason ?? ''}
          fee={formatMoney(fee.amountMinor, fee.currency)}
          tz={tz}
          challengeToken={challenge.issue(BOOKING_FORM, binding).token}
        />
      ) : (
        <p className="notice">
          {chosen.name} has no online times left this week, and next week isn’t open for booking yet. {HOURS_TEXT}
        </p>
      )}
    </>
  );
}

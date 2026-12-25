import Link from 'next/link';
import { bookHeldAction } from '@/app/actions/booking';
import { ActionForm } from '@/components/ActionForm';
import { BookingForm } from '@/components/BookingForm';
import { Helper } from '@/components/medimo/Helper';
import { PatientArea } from '@/components/PatientArea';
import { BOOKING_FORM, consultationFee, myHeldSlot, openDoctors } from '@/server/booking/bookingService';
import { env } from '@/server/env';
import { pendingRequest } from '@/server/medimo/medimoService';
import { issueChallenge } from '@/server/security/challenge';
import { HOURS_TEXT } from '@/lib/clinic';
import { formatMoney, formatTime, formatWhen } from '@/lib/format';
import { CONCERNS, hasTimes, isConcern, type Concern } from '@/lib/medimo';

export default async function BookPage({ searchParams }: { searchParams: Promise<{ doctor?: string | string[]; concern?: string | string[] }> }) {
  const { doctor, concern } = await searchParams;
  return (
    <PatientArea title="Book a visit">
      {(ctx) => <Booking userId={ctx.user.id} verified={!!ctx.user.emailVerifiedAt} wanted={typeof doctor === 'string' ? doctor : null} concern={isConcern(concern) ? concern : null} />}
    </PatientArea>
  );
}

async function Booking({ userId, verified, wanted, concern }: { userId: string; verified: boolean; wanted: string | null; concern: Concern | null }) {
  if (!verified) {
    return (
      <p className="notice">
        Verify your email before booking. <Link className="link" href="/verify-email">Resend the link</Link>
      </p>
    );
  }
  const [request, fee, held] = await Promise.all([pendingRequest(userId), consultationFee(), myHeldSlot(userId)]);
  const tz = env().CLINIC_TZ;
  const nobody = <p className="notice">No doctors are taking online bookings right now. Please call the front desk.</p>;
  if (!fee) return nobody;
  if (held) {
    return (
      <>
        <Helper title={formatWhen(held.slotStart, tz)} mood="happy">
          I’m holding this time with {held.doctorName} until {formatTime(held.expiresAt, tz)}. Pay before then to confirm your appointment. The time and the doctor can’t be changed.
        </Helper>
        <div className="card">
          <ActionForm action={bookHeldAction} submit={`Continue to pay ${formatMoney(fee.amountMinor, fee.currency)}`}>
            <div className="field">
              <label htmlFor="reason">What should the doctor know?</label>
              <textarea id="reason" name="reason" rows={3} minLength={3} maxLength={500} required defaultValue={request?.reason ?? ''} />
            </div>
          </ActionForm>
        </div>
      </>
    );
  }
  if (!concern) {
    return (
      <>
        <Helper title="Do you have a heart or lung problem?">We have a specialist for each. Your answer shows me who can see you.</Helper>
        <p className="flex flex-wrap gap-3">
          {Object.entries(CONCERNS).map(([key, label]) => (
            <Link key={key} href={`/patient/book?concern=${key}`} className="btn btn-secondary">
              {label}
            </Link>
          ))}
        </p>
      </>
    );
  }
  const doctors = await openDoctors(concern, { userId });
  const chosen = doctors.find((d) => d.id === wanted) ?? doctors.find((d) => d.id === request?.doctorId) ?? doctors[0];
  if (!chosen) return nobody;
  return (
    <>
      {request && (
        <Helper title={`You asked to see ${request.doctorName}`}>I’ve filled in what you told me. Pick a time and pay to confirm it.</Helper>
      )}
      <section className="book-section">
        <h2>Doctor</h2>
        <ul className="doctors">
          {doctors.map((d) => (
            <li key={d.id}>
              <Link href={`/patient/book?concern=${concern}&doctor=${d.id}`} className="doctor" aria-current={d.id === chosen.id ? 'true' : undefined} scroll={false}>
                <strong>{d.name}</strong>
                <span>{d.specialty}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
      {hasTimes(chosen) ? (
        <BookingForm
          key={chosen.id}
          doctorId={chosen.id}
          concern={concern}
          slotsByDay={chosen.times}
          reason={request?.reason ?? ''}
          fee={formatMoney(fee.amountMinor, fee.currency)}
          tz={tz}
          challengeToken={await issueChallenge(BOOKING_FORM)}
        />
      ) : (
        <p className="notice">
          {chosen.name} has no online times left. {HOURS_TEXT}
        </p>
      )}
    </>
  );
}

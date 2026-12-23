import Link from 'next/link';
import { redirect } from 'next/navigation';
import { MedimoDesk } from '@/components/medimo/MedimoDesk';
import { currentSession } from '@/server/auth/session';
import { listDoctors } from '@/server/booking/bookingService';
import { env, outboxEnabled } from '@/server/env';
import { MEDIMO_FORM } from '@/server/medimo/medimoService';
import { issueChallenge } from '@/server/security/challenge';
import { staffLinked } from '@/server/staff/client';

/** The front desk, where Medimo greets new patients. Signed-in patients go to their appointments. */
export default async function Home() {
  if (await currentSession()) redirect('/patient');
  return (
    <main className="home">
      <header className="home-bar">
        <span className="wordmark">MediSlot</span>
        <nav aria-label="Account">
          <Link href="/register">Use a form instead</Link>
          <Link href="/login">Sign in</Link>
          {staffLinked() && <a href="/staff/login/">Staff</a>}
        </nav>
      </header>
      <MedimoDesk doctors={await listDoctors()} challengeToken={await issueChallenge(MEDIMO_FORM)} devOutbox={outboxEnabled()} tz={env().CLINIC_TZ} />
    </main>
  );
}

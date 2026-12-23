import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { MedimoDesk } from '@/components/medimo/MedimoDesk';
import { currentSession } from '@/server/auth/guards';
import { listDoctors } from '@/server/booking/bookingService';
import { env, outboxEnabled } from '@/server/env';
import { MEDIMO_FORM } from '@/server/medimo/medimoService';
import { staffLinked } from '@/server/staff/client';
import { challenge } from '@/server/security/challenge';
import { PRE_SESSION_COOKIE } from '@/lib/constants';

/** Guard coverage (CP1-M6): Public front desk (Medimo); shows doctor names only and redirects signed-in users. */
export const access = 'public';

export default async function Home() {
  const ctx = await currentSession();
  if (ctx?.state === 'ACTIVE' || ctx?.state === 'SETUP_REQUIRED') redirect('/home');
  const binding = (await cookies()).get(PRE_SESSION_COOKIE)?.value ?? '';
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
      <MedimoDesk doctors={await listDoctors()} challengeToken={challenge.issue(MEDIMO_FORM, binding).token} devOutbox={outboxEnabled()} tz={env().CLINIC_TZ} />
    </main>
  );
}

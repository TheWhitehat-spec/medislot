import Link from 'next/link';
import { redirect } from 'next/navigation';
import { logoutAction } from '@/app/actions/auth';
import { currentSession, type SessionContext } from '@/server/auth/session';

/** The frame of every signed-in page. Sends everyone else to the page they need first. */
export async function PatientArea({ title, children }: { title: string; children: (ctx: SessionContext) => React.ReactNode }) {
  const ctx = await currentSession();
  if (!ctx) redirect('/login');
  if (ctx.state === 'SETUP_REQUIRED') redirect('/welcome');
  return (
    <div className="min-h-screen">
      <header className="border-b border-[var(--border)] bg-[var(--surface)]">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <nav className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Link href="/patient" className="brand text-xl font-bold">
              MediSlot
            </Link>
            <Link href="/patient" className="font-medium">
              My appointments
            </Link>
            <Link href="/patient/book" className="font-medium">
              Book a visit
            </Link>
          </nav>
          <div className="flex items-center gap-3 text-sm">
            <span className="muted">{ctx.user.email}</span>
            <form action={logoutAction}>
              <button className="btn btn-secondary" type="submit">
                Sign out
              </button>
            </form>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-8">
        <h1 className="mb-6 text-3xl font-bold">{title}</h1>
        {children(ctx)}
      </main>
    </div>
  );
}

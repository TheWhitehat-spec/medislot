import Link from 'next/link';
import { redirect } from 'next/navigation';
import { currentSession } from '@/server/auth/guards';
import type { ProductRole } from '@/server/auth/policy';
import type { SessionContext } from '@/server/auth/session';
import { logoutAction } from '@/app/actions/auth';

const NAV = [
  { href: '/patient', label: 'My appointments' },
  { href: '/patient/book', label: 'Book a visit' },
];

/**
 * Page-level gate + chrome for role areas. Pages are only UX: every Server Action re-checks
 * the session and role itself (DESIGN §3.4).
 */
export async function RoleArea({
  roles,
  title,
  children,
}: {
  roles: readonly ProductRole[];
  title: string;
  children: (ctx: SessionContext) => React.ReactNode;
}) {
  const ctx = await currentSession();
  if (ctx?.state === 'SETUP_REQUIRED') redirect('/welcome');
  if (!ctx || ctx.state !== 'ACTIVE') redirect('/login');
  if (!(roles as readonly string[]).includes(ctx.user.role)) redirect('/home');
  return (
    <div className="min-h-screen">
      <header className="border-b border-[var(--border)] bg-[var(--surface)]">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Link href="/home" className="brand text-xl font-bold">
              MediSlot
            </Link>
            {NAV.map((n) => (
              <Link key={n.href} href={n.href} className="font-medium">
                {n.label}
              </Link>
            ))}
          </div>
          <div className="flex items-center gap-3 text-sm">
            <span className="muted">
              {ctx.user.email}
            </span>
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

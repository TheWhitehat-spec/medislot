import { redirect } from 'next/navigation';
import { currentSession } from '@/server/auth/guards';

/** Guard coverage (CP1-M6): Router only: reads the session and redirects; renders nothing. */
export const access = 'public';

export default async function HomeRouter() {
  const ctx = await currentSession();
  if (!ctx) redirect('/login');
  if (ctx.state === 'SETUP_REQUIRED') redirect('/welcome');
  redirect(ctx.state === 'ACTIVE' && ctx.user.role === 'PATIENT' ? '/patient' : '/login');
}

import { NextResponse, type NextRequest } from 'next/server';
import { currentSession, SESSION_COOKIE } from '@/server/auth/session';
import { db } from '@/server/db';
import { env } from '@/server/env';
import { staffEntry, staffLinked } from '@/server/staff/client';
import { syncStaffQuietly } from '@/server/staff/sync';

/** Opens the signed-in patient's own medical record or bills on the staff side, without a second sign-in. */
export async function GET(request: NextRequest) {
  const go = (path: string) => NextResponse.redirect(new URL(path, env().APP_ORIGIN), { status: 303, headers: { 'Cache-Control': 'no-store' } });
  const ctx = await currentSession();
  if (ctx?.state !== 'ACTIVE') return go('/login');
  const me = await db.patientProfile.findUnique({ where: { userId: ctx.user.id }, select: { id: true, mrn: true } });
  if (!me || !staffLinked()) return go('/patient');
  // First visit just paid for: make sure it is there before the patient is.
  if (!(await syncStaffQuietly(me.id))) return go('/patient?records=later');
  const page = request.nextUrl.searchParams.get('page') === 'bills' ? 'bills' : 'visits';
  return go(staffEntry(me.mrn, page, request.cookies.get(SESSION_COOKIE)!.value));
}

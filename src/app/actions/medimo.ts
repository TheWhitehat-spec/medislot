'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { requirePublic, requireRole, requireSession } from '@/server/auth/guards';
import { requestMeta } from '@/server/http/requestMeta';
import { timesForMedimo } from '@/server/booking/bookingService';
import { completeSetup, MEDIMO_FORM, registerWithMedimo } from '@/server/medimo/medimoService';
import { challenge } from '@/server/security/challenge';
import { enforce, LIMITS, rateKeyIp } from '@/server/security/rateLimit';
import { PRE_SESSION_COOKIE } from '@/lib/constants';
import { emailField, patientFields, reasonField } from '@/lib/patientFields';
import { errorState, messageFor, setDeviceCookie, setSessionCookie, str, type FormState } from './common';

const MedimoSchema = z.object({
  fullName: patientFields.fullName,
  email: emailField,
  doctorId: z.string().uuid(),
  slotStart: z.iso.datetime().nullable(),
  reason: reasonField,
  consent: z.object({ treatment: z.boolean(), billing: z.boolean(), notifications: z.boolean() }),
  challengeToken: z.string().max(1000),
  honeypot: z.string().max(200),
});
export type MedimoRequest = z.input<typeof MedimoSchema>;

/** `nextToken` replaces the single-use challenge token so Medimo can try again in the same chat. */
export type MedimoReply = { ok: true; heldUntil: string | null; nextToken: string } | { ok: false; message: string; pickAgain?: boolean; nextToken: string };

/** This week's free times for one doctor. Public, like the doctor list: it shows times and nothing else. */
export async function medimoTimesAction(doctorId: string): Promise<Record<string, string[] | null> | null> {
  requirePublic();
  try {
    const id = z.string().uuid().parse(doctorId);
    await enforce(`times:ip:${rateKeyIp((await requestMeta()).ip)}`, LIMITS.freeTimesPerIp.limit, LIMITS.freeTimesPerIp.windowSec);
    return await timesForMedimo(id);
  } catch (e) {
    errorState(e); // logs anything unexpected
    return null;
  }
}

export async function medimoRegisterAction(input: MedimoRequest): Promise<MedimoReply> {
  requirePublic();
  const binding = (await cookies()).get(PRE_SESSION_COOKIE)?.value ?? '';
  const nextToken = challenge.issue(MEDIMO_FORM, binding).token;
  try {
    const parsed = MedimoSchema.safeParse(input);
    if (!parsed.success) return { ok: false, message: 'Something on your card doesn’t look right. Please check it and try again.', nextToken };
    const r = await registerWithMedimo({ ...parsed.data, binding }, await requestMeta());
    if (r.ok) return { ok: true, heldUntil: r.heldUntil, nextToken };
    return { ok: false, message: messageFor(r.code, r.retryAfterSec), pickAgain: r.code === 'SLOT_TAKEN' || r.code === 'DAY_BUSY', nextToken };
  } catch (e) {
    return { ok: false, message: errorState(e).error ?? 'Something went wrong.', nextToken };
  }
}

const SetupSchema = z.object(patientFields);

export async function completeSetupAction(_prev: FormState, fd: FormData): Promise<FormState> {
  try {
    const ctx = await requireSession(['SETUP_REQUIRED']);
    requireRole(ctx, ['PATIENT']);
    const password = str(fd, 'password');
    if (password !== str(fd, 'confirm')) return { error: 'The two passwords do not match.' };
    const parsed = SetupSchema.safeParse({ fullName: str(fd, 'fullName'), dob: str(fd, 'dob'), sex: str(fd, 'sex'), phone: str(fd, 'phone') });
    if (!parsed.success) {
      const names: Record<string, string> = { fullName: 'full name', dob: 'date of birth', sex: 'gender', phone: 'mobile number' };
      return { error: `Please check your ${[...new Set(parsed.error.issues.map((i) => names[String(i.path[0])] ?? 'details'))].join(' and ')}.` };
    }
    const r = await completeSetup({ userId: ctx.user.id, sessionId: ctx.sessionId, email: ctx.user.email }, { password, ...parsed.data }, await requestMeta());
    if (!r.ok) return { error: messageFor(r.code, r.retryAfterSec) };
    await setSessionCookie(r.token, r.expiresAt);
    await setDeviceCookie(ctx.user.id);
  } catch (e) {
    return errorState(e);
  }
  redirect('/patient/book');
}

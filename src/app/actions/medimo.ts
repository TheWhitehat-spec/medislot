'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { isConcern, type Concern, type OpenDoctor } from '@/lib/medimo';
import { consentField, emailField, nameField, PatientSchema, reasonField } from '@/lib/patientFields';
import { rememberDevice } from '@/server/auth/device';
import { requireSession } from '@/server/auth/guards';
import { setSessionCookie } from '@/server/auth/session';
import { NEW_PATIENT, openDoctors } from '@/server/booking/bookingService';
import { requestMeta } from '@/server/http/requestMeta';
import { completeSetup, MEDIMO_FORM, registerWithMedimo } from '@/server/medimo/medimoService';
import { issueChallenge } from '@/server/security/challenge';
import { LIMITS, overLimit, rateKeyIp } from '@/server/security/rateLimit';
import { errorText, fieldError, messageFor, str, type FormState } from './common';

const MedimoSchema = z.object({
  fullName: nameField,
  email: emailField,
  doctorId: z.uuid(),
  slotStart: z.iso.datetime().nullable(),
  concern: z.custom<Concern>(isConcern),
  reason: reasonField,
  consent: consentField,
  challengeToken: z.string().max(1000),
  honeypot: z.string().max(200),
});

/** `nextToken` replaces the single-use form token, so Medimo can try again in the same chat. */
type MedimoReply = { ok: true; heldUntil: string | null; kept: boolean; nextToken: string } | { ok: false; message: string; pickAgain?: boolean; nextToken: string };

/** The doctors for this kind of problem and their free times. Public: it shows names and times, nothing else. */
export async function medimoDoctorsAction(concern: Concern): Promise<OpenDoctor[] | null> {
  try {
    if (!isConcern(concern)) return null;
    if (await overLimit(`times:ip:${rateKeyIp((await requestMeta()).ip)}`, LIMITS.freeTimesPerIp)) return null;
    return await openDoctors(concern, NEW_PATIENT);
  } catch (e) {
    errorText(e); // writes it to the log
    return null;
  }
}

/** Refusals the patient settles by picking again. */
const PICK_AGAIN = ['SLOT_TAKEN', 'DAY_BUSY', 'WEEK_CLOSED', 'SPECIALIST_ONLY'];

export async function medimoRegisterAction(input: z.input<typeof MedimoSchema>): Promise<MedimoReply> {
  const nextToken = await issueChallenge(MEDIMO_FORM);
  try {
    const parsed = MedimoSchema.safeParse(input);
    if (!parsed.success) return { ok: false, message: 'Something on your card doesn’t look right. Please check it and try again.', nextToken };
    const r = await registerWithMedimo(parsed.data, await requestMeta());
    if (r.ok) return { ok: true, heldUntil: r.heldUntil, kept: r.kept, nextToken };
    return { ok: false, message: messageFor(r), pickAgain: PICK_AGAIN.includes(r.code), nextToken };
  } catch (e) {
    return { ok: false, message: errorText(e), nextToken };
  }
}

/** The welcome page: a new patient chooses their password and adds what the clinic needs. */
export async function completeSetupAction(_prev: FormState, fd: FormData): Promise<FormState> {
  try {
    const ctx = await requireSession('SETUP_REQUIRED');
    const password = str(fd, 'password');
    if (password !== str(fd, 'confirm')) return { error: 'The two passwords do not match.' };
    const parsed = PatientSchema.safeParse(Object.fromEntries(fd));
    if (!parsed.success) return { error: fieldError(parsed.error.issues) };
    const r = await completeSetup(ctx, { password, ...parsed.data }, await requestMeta());
    if (!r.ok) return { error: messageFor(r) };
    await setSessionCookie(r.session);
    await rememberDevice(ctx.user.id);
  } catch (e) {
    return { error: errorText(e) };
  }
  redirect('/patient/book'); // outside the try, because redirect() works by throwing
}
